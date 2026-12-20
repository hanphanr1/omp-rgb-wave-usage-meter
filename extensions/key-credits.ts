import { Database } from "bun:sqlite";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FETCH_MS = 8_000;
// Claude Code OAuth usage endpoint needs the same betas the CLI sends.
const CLAUDE_CODE_UA = "claude-cli/2.1.0 (external, cli)";
const CLAUDE_USAGE_BETAS =
  "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-06-27";
// Pin the Antigravity client version: the backend gates some models on it.
// Client version gates the model roster server-side: 2.8.0 returned a stale
// roster (19 rows, argon only as the "-disabled" placeholder). Current real
// client is 2.26.0 (cl=1005016104) - it exposes argon + Opus 5.5 rows.
const ANTIGRAVITY_UA = `antigravity/hub/${process.env.PI_AI_ANTIGRAVITY_VERSION || "2.26.0"} (aidev_client; os_type=darwin; arch=arm64; cl=1005016104)`;
const LOG = join(
  process.env.PI_CODING_AGENT_DIR || join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent"),
  "credits-debug.log",
);

function log(msg, extra) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`);
  } catch {
    /* ignore */
  }
}

log("module-eval");

function credentialOf(provider) {
  const dir =
    process.env.PI_CODING_AGENT_DIR ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent");
  const db = new Database(join(dir, "agent.db"), { readonly: true });
  try {
    const row = db
      .query(
        "SELECT credential_type, identity_key, data FROM auth_credentials WHERE disabled_cause IS NULL AND provider = ? ORDER BY id DESC LIMIT 1",
      )
      .get(provider);
    if (!row) return null;
    const data = JSON.parse(row.data);
    const token = row.credential_type === "oauth" ? String(data.access || "") : String(data.key || "");
    return token ? { token, data, identityKey: row.identity_key || "" } : null;
  } catch (err) {
    log("secret-err", String(err));
    return null;
  } finally {
    db.close();
  }
}

/** POST JSON and keep the status, so callers can tell a refusal from a body shape. */
async function postJson(url, body, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      log("http", { url, status: res.status });
      return { status: res.status, body: null };
    }
    return { status: res.status, body: await res.json() };
  } catch (err) {
    log("fetch-err", String(err));
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: ctrl.signal });
    if (!res.ok) {
      log("http", { url, status: res.status });
      return null;
    }
    return await res.json();
  } catch (err) {
    log("fetch-err", String(err));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function money(amount, currency) {
  const rounded = Number(amount.toFixed(2));
  const abs = Math.abs(rounded).toFixed(2);
  const sign = rounded < 0 ? "-" : "";
  if (currency === "CNY") return `${sign}¥${abs}`;
  if (currency === "USD") return `${sign}$${abs}`;
  return `${sign}${abs} ${currency}`;
}

// ── pretty rendering: icons + threshold colors (raw ANSI; the status segment
// wraps the text in an accent prefix, embedded codes take precedence) ──
const ANSI_RESET = "\x1b[39m";
const ANSI_DIM = "\x1b[90m";
const ANSI_GREEN = "\x1b[92m";
function pctColor(pct) {
  return pct >= 80 ? "\x1b[91m" : pct >= 50 ? "\x1b[93m" : ANSI_GREEN;
}
function pctTxt(pct) {
  return `${pctColor(pct)}${Math.round(pct)}%${ANSI_RESET}`;
}
function moneyTxt(amount, currency) {
  return `${ANSI_GREEN}${money(amount, currency)}${ANSI_RESET}`;
}

/** Icon + label + multi-auth account suffix for the active provider id. */
export function badgeOf(provider) {
  const family = provider.replace(/-\d+$/, "");
  const suffix = /-(\d+)$/.exec(provider);
  const tag = suffix ? `#${suffix[1]}` : "";
  if (family === "xai-oauth") return `⏱ Grok${tag}`;
  if (family === "deepseek") return `💰 DeepSeek${tag}`;
  if (family === "openrouter") return `💰 OpenRouter${tag}`;
  if (family === "zai") return `⏱ z.ai${tag}`;
  if (family === "google-antigravity") return `✦ Gemini${tag}`;
  return family;
}

function zaiWindow(unit, count) {
  const n = typeof count === "number" && count > 0 ? count : 1;
  if (unit === 3) return `${n}h`;
  if (unit === 4) return `${n}d`;
  if (unit === 5) return n === 1 ? "1mo" : `${n}mo`;
  if (unit === 6) return "1w";
  return "";
}

function shortReset(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const hours = ms / 3_600_000;
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  if (hours >= 1) return `${Math.floor(hours)}h`;
  return `${Math.max(1, Math.floor(ms / 60_000))}m`;
}

/** Compact remaining-time label from an epoch-ms deadline. */
function shortResetMs(epochMs) {
  const ms = epochMs - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const hours = ms / 3_600_000;
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  if (hours >= 1) return `${Math.floor(hours)}h`;
  return `${Math.max(1, Math.floor(ms / 60_000))}m`;
}

/**
 * omp's own latest usage snapshot for an account (parsed from live response
 * headers, written hourly while the agent runs). Stale after 36h → null.
 */
function latestUsageSnapshot(baseProvider, identityKey) {
  const uuid = identityKey && identityKey.replace(/^account:/, "");
  if (!uuid) return null;
  const dir =
    process.env.PI_CODING_AGENT_DIR ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent");
  try {
    const db = new Database(join(dir, "agent.db"), { readonly: true });
    try {
      const row = db
        .query(
          "SELECT used_fraction, resets_at, recorded_at FROM usage_history WHERE provider = ? AND account_key LIKE ? AND status = 'ok' ORDER BY recorded_at DESC LIMIT 1",
        )
        .get(baseProvider, `%${uuid}%`);
      if (!row || typeof row.used_fraction !== "number") return null;
      if (Date.now() - Number(row.recorded_at) > 36 * 3_600_000) return null;
      return { used: row.used_fraction, reset: row.resets_at ? shortResetMs(Number(row.resets_at)) : "" };
    } finally {
      db.close();
    }
  } catch (err) {
    log("usage-snap-err", String(err));
    return null;
  }
}

/**
 * API key for a custom provider declared in models.yml (inline `apiKey:`,
 * no auth_credentials row). Grabs the provider's indented block and reads
 * apiKey from it — enough for the flat provider entries users write.
 */
/** baseUrl khai trong models.yml cho custom provider — dùng phân biệt platform/tiền tệ. */
function customProviderBaseUrl(provider) {
  const dir =
    process.env.PI_CODING_AGENT_DIR ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent");
  try {
    const text = readFileSync(join(dir, "models.yml"), "utf8");
    const block = new RegExp(`^  ${provider}:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(text);
    const base = block && /baseUrl:\s*(\S+)/.exec(block[1]);
    return base ? base[1] : "";
  } catch {
    return "";
  }
}

function customProviderKey(provider) {
  const dir =
    process.env.PI_CODING_AGENT_DIR ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent");
  try {
    const text = readFileSync(join(dir, "models.yml"), "utf8");
    const block = new RegExp(`^  ${provider}:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(text);
    if (!block) return null;
    const key = /apiKey:\s*(\S+)/.exec(block[1]);
    return key ? key[1] : null;
  } catch {
    return null;
  }
}


/**
 * omp's cached usage report (its poller backs off rate limits correctly).
 * Shared by Anthropic and OpenAI Codex: cache is the cheap, always-fresh-
 * enough source; the live endpoints are aggressively rate-limited (429 locks
 * Anthropic's /api/oauth/usage for minutes).
 * idLabels maps a limit id to its short display label ("5h" / "7d").
 */
function usageFromCache(providerFamily, badge, idLabels, accountFilter) {
  const dir =
    process.env.PI_CODING_AGENT_DIR ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".omp", "agent");
  try {
    const db = new Database(join(dir, "agent.db"), { readonly: true });
    try {
      const row = db
        .query(
          `SELECT value FROM cache WHERE (key LIKE 'usage_cache:report:%:${providerFamily}:%' OR key LIKE 'usage_cache:guarded-report:%:${providerFamily}:%') ${accountFilter ? `AND key LIKE '%${accountFilter.replace(/[%_]/g, "")}%'` : ""} ORDER BY expires_at DESC LIMIT 1`,
        )
        .get();
      if (!row) return "";
      const report = JSON.parse(row.value);
      const limits = report && report.value && Array.isArray(report.value.limits) ? report.value.limits : [];
      const parts = [];
      for (const limit of limits) {
        const label = idLabels[limit.id];
        if (!label) continue;
        const fraction = limit.amount && typeof limit.amount.usedFraction === "number" ? limit.amount.usedFraction : null;
        if (fraction === null) continue;
        const win = limit.window || {};
        const resetAt = typeof win.resetAt === "number" ? win.resetAt : typeof win.resetsAt === "number" ? win.resetsAt : null;
        const reset = resetAt ? shortResetMs(resetAt) : "";
        parts.push(`${label} ${pctTxt(fraction * 100)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`);
      }
      return parts.length ? `${badge} ${parts.join(" ")}` : "";
    } finally {
      db.close();
    }
  } catch {
    return "";
  }
}

export async function meterText(provider) {
  // moonshot-global(-N) = Moonshot GLOBAL (api.moonshot.ai) — cùng flow balance .cn,
  // khác tiền tệ (tự nhận qua baseUrl). Chuẩn hoá về family "moonshot".
  const family = provider.replace(/-\d+$/, "").replace(/^moonshot-global$/, "moonshot");
  const cred = credentialOf(provider);
  const customKey = cred ? null : customProviderKey(provider);
  if (!cred && !customKey) {
    log("no-secret", provider);
    return "";
  }
  const secret = cred ? cred.token : customKey;
  if (family === "anthropic") {
    // Claude OAuth (Claude Code) quota lives at /api/oauth/usage and needs the
    // Claude Code beta headers; API-key credentials have no balance endpoint.
    const access = cred && cred.data && cred.data.access;
    if (!access) return "";
    const body = await getJson("https://api.anthropic.com/api/oauth/usage", {
      Accept: "application/json",
      "Content-Type": "application/json",
      "anthropic-beta": CLAUDE_USAGE_BETAS,
      Authorization: `Bearer ${access}`,
      "User-Agent": CLAUDE_CODE_UA,
    });
    if (!body) return usageFromCache("anthropic", "⏱ Claude", { "anthropic:5h": "5h", "anthropic:7d": "7d" });
    const window = (id) => {
      const bucket = body[id];
      if (!bucket || typeof bucket.utilization !== "number") return null;
      const reset = bucket.resets_at ? shortReset(bucket.resets_at) : "";
      return { pct: bucket.utilization, reset, label: id === "five_hour" ? "5h" : id === "seven_day" ? "7d" : id.replace("seven_day_", "") };
    };
    const windows = [window("five_hour"), window("seven_day"), window("seven_day_opus"), window("seven_day_sonnet")].filter(Boolean);
    if (!windows.length) return "";
    // Show the windows that are actually in use; otherwise report the 7d plan.
    const used = windows.filter((w) => w.pct > 0);
    // Nothing used yet: show 5h + 7d so the weekly reset countdown is visible.
    const show = used.length ? used : windows.slice(0, 2);
    return `⏱ Claude ${show.map((w) => `${w.label} ${pctTxt(w.pct)}${w.reset ? ` ${ANSI_DIM}(${w.reset})${ANSI_RESET}` : ""}`).join(" ")}`;
  }
  if (family === "openai-codex") {
    // Codex usage: cache omp chỉ có row cho acc gốc — acc multi-auth (-N) phải
    // gọi live /backend-api/wham/usage bằng token + accountId của chính nó.
    // Badge = plan của acc (team/plus/free, ưu tiên plan_type live).
    const fallbackPlan =
      cred && cred.data && typeof cred.data.orgName === "string" && cred.data.orgName ? cred.data.orgName : "Codex";
    const account = cred && cred.data && typeof cred.data.accountId === "string" ? cred.data.accountId : "";
    const cached = usageFromCache(
      "openai-codex",
      `⏱ ${fallbackPlan}`,
      { "openai-codex:primary": "5h", "openai-codex:secondary": "7d" },
      account,
    );
    if (cached) return cached;
    if (!account) return "";
    const body = await getJson("https://chatgpt.com/backend-api/wham/usage", {
      Authorization: `Bearer ${secret}`,
      "ChatGPT-Account-Id": account,
      "User-Agent": "codex-cli/1.0.0",
      originator: "codex_cli_rs",
    });
    const rl = body && body.rate_limit;
    if (!rl) return "";
    const win = (w, fallbackLabel) => {
      if (!w || typeof w.used_percent !== "number") return null;
      // reset_at là epoch GIÂY; label theo độ dài window thật (5h/7d/Nd — free là 30d)
      const hours = typeof w.limit_window_seconds === "number" ? w.limit_window_seconds / 3600 : 0;
      const label = hours >= 24 ? `${Math.round(hours / 24)}d` : fallbackLabel;
      const reset = typeof w.reset_at === "number" ? shortResetMs(w.reset_at * 1000) : "";
      return `${label} ${pctTxt(w.used_percent)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
    };
    const parts = [win(rl.primary_window, "5h"), win(rl.secondary_window, "7d")].filter(Boolean).map((p, i) => (i === 0 ? p : p.replace(/ \x1b\[90m\([^)]*\)\x1b\[39m/, "")));
    const plan = typeof body.plan_type === "string" && body.plan_type ? body.plan_type : fallbackPlan;
    return parts.length ? `⏱ ${plan} ${parts.join(" ")}` : "";
  }
  if (family === "google-antigravity") {
    const res = await postJson(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      { project: cred.data.projectId },
      { Authorization: `Bearer ${secret}`, "User-Agent": ANTIGRAVITY_UA },
    );
    const groups = res.body && res.body.groups;
    if (!Array.isArray(groups) || !groups.length) return "";
    const hasArgon = groups.some((group) => /argon/i.test(String((group && group.displayName) || "")));
    // Antigravity charges both a weekly and a 5h bucket per group; the number
    // shown is the tighter one. Wide terminals get the window tag (5h / wk),
    // narrow ones keep the short form so the segment is not dropped.
    const wide =
      process.env.PI_CREDITS_WIDE === "1"
        ? true
        : process.env.PI_CREDITS_WIDE === "0"
          ? false
          : (process.stdout.columns || 120) >= 150;
    const parts = [];
    for (const group of groups) {
      const buckets = (group.buckets || []).filter((bucket) => typeof bucket.remainingFraction === "number");
      if (!buckets.length) continue;
      const tightest = buckets.reduce((best, bucket) => (bucket.remainingFraction < best.remainingFraction ? bucket : best));
      const name = String(group.displayName || "");
      const label = /argon/i.test(name) ? "Argon" : name.split(" ")[0];
      if (!label) continue;
      const usedPct = (1 - tightest.remainingFraction) * 100;
      const bucketId = String(tightest.bucketId || "");
      const windowTag = /weekly|wtu/i.test(bucketId) ? "wk" : /5h|five/i.test(bucketId) ? "5h" : "";
      const tag = wide && windowTag ? ` ${windowTag}` : "";
      parts.push(
        hasArgon
          ? `${label} ${pctTxt(usedPct)}${tag}`
          : `${label} ${pctTxt(usedPct)}${ANSI_DIM} left${ANSI_RESET}${wide && windowTag ? ` (${windowTag})` : ""}`,
      );
    }
    return hasArgon ? parts.slice(0, 3).join(" / ") : parts.slice(0, 2).join(" / ");
  }
  if (family === "deepseek") {
    const body = await getJson("https://api.deepseek.com/user/balance", { Authorization: `Bearer ${secret}` });
    const infos = body && body.balance_infos;
    if (!infos || !infos.length) return "";
    return `${badgeOf(provider)} ${infos.map((info) => moneyTxt(Number(info.total_balance), info.currency || "USD")).join("/")}`;
  }
  if (family === "openrouter") {
    const body = await getJson("https://openrouter.ai/api/v1/credits", { Authorization: `Bearer ${secret}` });
    const data = body && body.data;
    if (!data || typeof data.total_credits !== "number" || typeof data.total_usage !== "number") return "";
    return `${badgeOf(provider)} ${moneyTxt(data.total_credits - data.total_usage, "USD")}`;
  }
  if (family === "zai") {
    const body = await getJson("https://api.z.ai/api/monitor/usage/quota/limit", { Authorization: secret });
    if (!body || body.success !== true) return "";
    const windows = [];
    for (const limit of body.data && body.data.limits ? body.data.limits : []) {
      if (typeof limit.percentage !== "number") continue;
      const window = zaiWindow(limit.unit, limit.number);
      const resetMs = typeof limit.nextResetTime === "number" ? limit.nextResetTime : undefined;
      windows.push({
        label: window ? `${window}` : "",
        pct: limit.percentage,
        resetMs,
        reset: resetMs !== undefined ? shortResetMs(resetMs) : "",
      });
    }
    if (!windows.length) return "";
    // Shortest reset first — the 5h coding window is the one that matters.
    windows.sort((a, b) => (a.resetMs || Infinity) - (b.resetMs || Infinity));
    const main = windows[0];
    // Coding-plan tier ("lite"/"pro"/"max"); account badge as fallback.
    const tier = typeof body.data.level === "string" && body.data.level ? body.data.level : badgeOf(provider);
    const reset = main.reset ? ` ${ANSI_DIM}(${main.reset})${ANSI_RESET}` : "";
    return `⏱ ${tier} ${ANSI_DIM}${main.label}${ANSI_RESET} ${pctTxt(main.pct)}${reset}`;
  }
  if (family.startsWith("minimax")) {
    // MiniMax Token Plan: per-model buckets; "general" is the shared chat quota.
    // Keys are region-bound (global→api.minimax.io, CN→api.minimax.cn /
    // api.minimaxi.com, same backend; cross-region = HTTP 200 with
    // base_resp.status_code 2049 "invalid api key"). Probe the suffix-preferred
    // host first, then the others — same dance as MiniMax CLI's detectRegion.
    const hosts = family.endsWith("-cn")
      ? ["https://api.minimaxi.com", "https://api.minimax.cn", "https://api.minimax.io"]
      : ["https://api.minimax.io", "https://api.minimaxi.com", "https://api.minimax.cn"];
    let body = null;
    for (const base of hosts) {
      const candidate = await getJson(`${base}/v1/token_plan/remains`, { Authorization: `Bearer ${secret}` });
      const code = candidate && candidate.base_resp ? candidate.base_resp.status_code : undefined;
      if (code === 0 && Array.isArray(candidate.model_remains)) {
        body = candidate;
        break;
      }
    }
    if (!body) return "";
    const buckets = body.model_remains;
    if (!buckets.length) return "";
    const bucket =
      buckets.find((item) => typeof item.model_name === "string" && item.model_name.trim().toLowerCase() === "general") ||
      buckets[0];
    const rem = bucket.current_interval_remaining_percent;
    const weekRem = bucket.current_weekly_remaining_percent;
    if (typeof rem !== "number" && typeof weekRem !== "number") return "";
    // MiniMax timestamps arrive as epoch seconds (or ms) — normalize to ms.
    const endMs = typeof bucket.end_time === "number" ? (bucket.end_time < 1e12 ? bucket.end_time * 1000 : bucket.end_time) : undefined;
    const reset = endMs !== undefined ? shortResetMs(endMs) : "";
    const interval = typeof rem === "number" ? `${pctTxt(100 - rem)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}` : "";
    const weekly = typeof weekRem === "number" ? `${ANSI_DIM}w${ANSI_RESET}${pctTxt(100 - weekRem)}` : "";
    return `⏱ MM ${interval}${interval && weekly ? " " : ""}${weekly}`;
  }
  if (family === "moonshot") {
    // Moonshot platform balance. CN keys live on api.moonshot.cn, intl on
    // api.moonshot.ai — wrong region 401s, so probe both. Global provider
    // (moonshot-global*) ưu tiên .ai và hiển thị USD; .cn là CNY.
    const global = /moonshot\.ai/.test(customProviderBaseUrl(provider));
    const bases = global
      ? ["https://api.moonshot.ai", "https://api.moonshot.cn"]
      : ["https://api.moonshot.cn", "https://api.moonshot.ai"];
    for (const base of bases) {
      const body = await getJson(`${base}/v1/users/me/balance`, { Authorization: `Bearer ${secret}` });
      const avail = body && body.code === 0 && body.data ? Number(body.data.available_balance) : NaN;
      if (Number.isFinite(avail)) return `💰 Kimi ${moneyTxt(avail, global ? "USD" : "CNY")}`;
    }
    return "";
  }
  if (family === "xiaomimimo") {
    // No balance API for keys: platform.xiaomimimo.com/api/v1/* (balance,
    // quota, usage) all 401 with a Xiaomi account loginUrl; the api host has
    // no billing paths (404). /v1/models is the only free auth-checked GET,
    // so report key validity — ✗ means revoked (402 hết tiền vẫn ✓).
    const list = await getJson("https://api.xiaomimimo.com/v1/models", { Authorization: `Bearer ${secret}` });
    return Array.isArray(list && list.data) ? `✦ MiMo ${ANSI_GREEN}✓${ANSI_RESET}` : `✦ MiMo \x1b[91m✗${ANSI_RESET}`;
  }
  if (family === "xai-oauth") {
    const headers = { Authorization: `Bearer ${secret}`, "X-XAI-Token-Auth": "xai-grok-cli" };
    const weekly = await getJson("https://cli-chat-proxy.grok.com/v1/billing?format=credits", headers);
    const config = weekly && weekly.config;
    if (config && typeof config.creditUsagePercent === "number") {
      const reset = config.billingPeriodEnd ? shortReset(config.billingPeriodEnd) : "";
      return `⏱ Grok ${pctTxt(config.creditUsagePercent)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
    }
    // Unified billing (2026-10-16+) dropped creditUsagePercent: the billing API
    // no longer reports weekly usage at all (monthlyLimit=0, prepaid=0). Read
    // omp's own latest usage snapshot instead — it tracks live response headers
    // per account (`oauth|account:<uuid>|email:…` matches identity_key).
    const snap = latestUsageSnapshot(family, cred && cred.identityKey);
    if (snap) return `⏱ Grok ${pctTxt(snap.used * 100)}${snap.reset ? ` ${ANSI_DIM}(${snap.reset})${ANSI_RESET}` : ""}`;
    // Unified-billing accounts omit creditUsagePercent and carry the included
    // monthly quota (`monthlyLimit`/`used`) on the default billing URL instead.
    const monthly = await getJson("https://cli-chat-proxy.grok.com/v1/billing", headers);
    const plan = monthly && monthly.config;
    const limit = plan && plan.monthlyLimit && plan.monthlyLimit.val;
    const used = plan && plan.used && plan.used.val;
    if (typeof limit === "number" && limit > 0 && typeof used === "number") {
      const reset = plan.billingPeriodEnd ? shortReset(plan.billingPeriodEnd) : "";
      return `⏱ Grok ${pctTxt((used / limit) * 100)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
    }
    const prepaid = config && config.prepaidBalance && config.prepaidBalance.val;
    if (typeof prepaid === "number" && prepaid > 0) return `⏱ Grok ${moneyTxt(prepaid, "credit")}`;
    // Weekly window alive, no numeric quota anywhere. Mirror omp's own usage
    // provider: active currentPeriod + monthly counter not over limit ⇒ the
    // weekly credits are treated as fresh (0%), not "hết credit".
    if (config && config.currentPeriod && config.currentPeriod.end) {
      const reset = shortReset(config.currentPeriod.end);
      const monthlyExhausted = typeof limit === "number" && limit > 0 && typeof used === "number" && used >= limit;
      const state = monthlyExhausted ? `${ANSI_DIM}exhausted${ANSI_RESET}` : pctTxt(0);
      return `⏱ Grok ${state}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
    }
    // Both billing endpoints refused the stored token (401/revoked) — omp
    // refreshes OAuth on use, so this clears once the account runs a turn.
    return !config && !monthly ? `⏱ Grok ${ANSI_DIM}!token${ANSI_RESET}` : "";
  }
  if (family === "opencode-go") {
    // OpenCode Go: GET https://opencode.ai/zen/go/v1/usage (Bearer API key) trả
    // usage.rolling/weekly/monthly = {status, percent, resetsAt ISO}. omp tự poll
    // và cache (limit ids rolling-5h/weekly/monthly) → ưu tiên đọc cache.
    const ident = cred && cred.identityKey ? cred.identityKey : "";
    const cached = usageFromCache(
      "opencode-go",
      "⏱ Go",
      { "rolling-5h": "5h", weekly: "wk", monthly: "mo" },
      ident,
    );
    if (cached) return cached;
    const body = await getJson("https://opencode.ai/zen/go/v1/usage", { Authorization: `Bearer ${secret}` });
    const usage = body && body.usage;
    if (!usage) return "";
    const win = (w, label) => {
      if (!w || typeof w.percent !== "number") return null;
      const reset = typeof w.resetsAt === "string" ? shortReset(w.resetsAt) : "";
      return `${label} ${pctTxt(w.percent)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
    };
    const parts = [win(usage.rolling, "5h"), win(usage.weekly, "wk"), win(usage.monthly, "mo")].filter(Boolean);
    return parts.length ? `⏱ Go ${parts.join(" ")}` : "";
  }
  if (family === "stencil") {
    // Stencil Cloud: GET https://cloud.stencil.so/v1/usage (Bearer OAuth access)
    // trả windows.rolling5h / weekly7d = {usedFraction, resetsAt (giây), state}
    // kèm plan{tier,name} và resets.available (số lượt reset đã bank).
    const access = cred && cred.data && cred.data.access;
    const ident = cred && cred.identityKey ? cred.identityKey : "";
    const badge = "⏱ Stencil";
    if (access) {
      const body = await getJson("https://cloud.stencil.so/v1/usage", { Authorization: `Bearer ${access}` });
      const windows = body && body.windows;
      if (windows) {
        const win = (w, label) => {
          if (!w || typeof w.usedFraction !== "number") return null;
          const reset = typeof w.resetsAt === "number" ? shortResetMs(w.resetsAt * 1000) : "";
          return `${label} ${pctTxt(w.usedFraction * 100)}${reset ? ` ${ANSI_DIM}(${reset})${ANSI_RESET}` : ""}`;
        };
        const parts = [win(windows.rolling5h, "5h"), win(windows.weekly7d, "7d")].filter(Boolean);
        const banked = body.resets && typeof body.resets.available === "number" && body.resets.available > 0 ? ` ${ANSI_DIM}↺${body.resets.available}${ANSI_RESET}` : "";
        if (parts.length) return `${badge} ${parts.join(" ")}${banked}`;
      }
    }
    return usageFromCache("stencil", badge, { "stencil:5h": "5h", "stencil:7d": "7d" }, ident);
  }
  log("skip-family", family);
  return "";
}

function providerOf(ctx) {
  return (ctx.model && ctx.model.provider) || (ctx.models && ctx.models.current() && ctx.models.current().provider) || "";
}



const CACHE_MS = 15_000;
// Anthropic's /api/oauth/usage rate-limits (429) for minutes after any 429 —
// poll it far less often and keep the last good reading on failure.
const ANTHROPIC_CACHE_MS = 600_000;
const STICKY_MS = 3_600_000;
const cache = new Map();
const inflight = new Map();

/** Shared cached meter read; concurrent callers join one request. */
export async function meter(provider, force) {
  const hit = cache.get(provider);
  const family = provider.replace(/-\d+$/, "");
  const ttl = family === "anthropic" || family === "openai-codex" ? ANTHROPIC_CACHE_MS : CACHE_MS;
  if (!force && hit && Date.now() - hit.at < ttl) return hit.text;
  const pending = inflight.get(provider);
  if (pending) return pending;
  const request = meterText(provider)
    .then((text) => {
      // A failed fetch (429/5xx) blanks the meter; keep the previous reading
      // for up to an hour instead of letting the segment disappear.
      const effective = text || (hit && Date.now() - hit.at < STICKY_MS ? hit.text : "");
      if (effective) cache.set(provider, { text: effective, at: text ? Date.now() : hit.at });
      return effective;
    })
    .finally(() => {
      inflight.delete(provider);
    });
  inflight.set(provider, request);
  return request;
}

export default function (pi) {
  log("factory");
  const shown = new WeakMap();
  const lastProvider = new WeakMap();
  const live = new Set();

  function paint(ui, text) {
    try {
      if (typeof ui.setStatus === "function") ui.setStatus("zzz-credits", text || undefined);
    } catch (err) {
      log("setStatus-err", String(err));
    }
    try {
      if (typeof ui.setWidget === "function") ui.setWidget("codex-meter", undefined);
    } catch {
      /* dọn widget fallback nếu còn */
    }
  }

  async function refresh(ctx, force) {
    const provider = providerOf(ctx);
    if (!provider) {
      lastProvider.delete(ctx);
      shown.delete(ctx);
      paint(ctx.ui, "");
      return;
    }
    if (lastProvider.get(ctx) !== provider) {
      lastProvider.set(ctx, provider);
      paint(ctx.ui, `${badgeOf(provider)} ...`);
    }
    try {
      const text = await meter(provider, force);
      shown.set(ctx, text);
      paint(ctx.ui, text);
    } catch (err) {
      log("refresh-err", String(err));
    }
  }

  function attach(ctx) {
    if (!live.has(ctx)) {
      live.add(ctx);
      ctx.setInterval(() => {
        if (live.has(ctx)) void refresh(ctx, false);
      }, 1000);
      // Fast repaint: re-assert the current status text at the app's own
      // 33ms animation tick (~30fps) so the composer chrome (RGB wave border +
      // rainbow status text) re-renders smoothly instead of 1 fps.
      ctx.setInterval(() => {
        if (live.has(ctx)) paint(ctx.ui, shown.get(ctx) || "");
      }, 33);
    }
    void refresh(ctx, true);
  }

  pi.on("session_start", async (_event, ctx) => {
    log("session_start", { hasUI: ctx.hasUI, model: ctx.model && ctx.model.provider });
    attach(ctx);
  });

  pi.on("session_switch", async (_event, ctx) => {
    attach(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    live.delete(ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    attach(ctx);
    await refresh(ctx, true);
  });

  pi.registerCommand("credits", {
    description: "Refresh the usage/balance line for the active model",
    handler: async (_args, ctx) => {
      attach(ctx);
      await refresh(ctx, true);
      if (ctx.ui && ctx.ui.notify) ctx.ui.notify(shown.get(ctx) || "no meter", "info");
    },
  });
}
