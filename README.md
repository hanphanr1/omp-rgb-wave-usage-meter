# omp-rgb-wave-usage-meter

Two TUI extensions for [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi): an animated RGB composer frame and a multi-provider usage/balance meter for the status line.

## Preview

**`rgb-wave` composer shape** — rounded full-width frame, hue-wheel gradient, comet sweep reversing direction, status line riding the top rail:

![rgb-wave composer shape](docs/rgb-wave-frame.png)

**`key-credits` status-line segments** — live values, coloured by threshold (green < 50 %, yellow < 80 %, red ≥ 80 %); label = plan of the account in use:

![key-credits status-line segments](docs/usage-meter.png)

*(Both images are rendered from the extensions' own output — captured 2026-12-04.)*

## What's inside

| Extension | What it does |
|---|---|
| `extensions/rgb-wave-border.ts` | Registers the composer shape **`rgb-wave`**: a rounded full-width frame painted with an animated truecolor gradient — global hue-wheel rotation, a bright comet that ping-pongs across the rail (reverses direction every sweep), breathing lightness. The status line rides the top rail, rainbow-painted on the same wheel. |
| `extensions/key-credits.ts` | Status-line meter that reads **usage / quota / balance** for every connected provider and paints it as a live segment (e.g. `⏱ plus 5h 2% (4h) 7d 0%`, `💰 Kimi $20.81`, `⏱ MM 35% (4h) w3%`). Also registers `/credits` to refresh the meter. |

## Install

Copy the files into omp's extensions directory, then restart omp:

```bash
# macOS / Linux
cp extensions/*.ts ~/.omp/agent/extensions/

# Windows (PowerShell)
Copy-Item extensions\*.ts $env:USERPROFILE\.omp\agent\extensions\
```

### rgb-wave-border

Select the shape in **Appearance → Composer Shape**, or set it in `~/.omp/agent/config.yml`:

```yaml
composer:
  shape: rgb-wave
```

Env switches:

- `PI_RGB_PROBE=1` — replace every painted cell with a hue-bucket glyph (`0-9a-b`, `▓` under the comet) so colorless captures still prove the animation.
- `PI_RGB_DEBUG=<path>` — append every paint call as JSON lines.

Requires **omp ≥ 19.4** (the `ComposerShape` contract: `id`, `label`, `top()`, `bottom()`, `row()`, `sideWidth()`). Older builds used a `style: { renderTop, renderRow }` object — that API was removed in 19.3/19.4.

### key-credits

No configuration — it discovers credentials itself:

- OAuth / API-key rows in `~/.omp/agent/agent.db` (`auth_credentials`, `disabled_cause IS NULL`)
- inline `apiKey:` entries in `~/.omp/agent/models.yml`

Supported families:

| Family | Source |
|---|---|
| Claude (OAuth) | `api.anthropic.com/api/oauth/usage`, falling back to omp's cached usage report |
| OpenAI Codex | omp's cached usage report, else live `chatgpt.com/backend-api/wham/usage` per account |
| Gemini / Antigravity | `retrieveUserQuotaSummary` (pinned client UA) |
| z.ai (GLM) | `api.z.ai/api/monitor/usage/quota/limit` |
| MiniMax (global + CN) | `token_plan/remains` with region probing |
| Grok (xAI OAuth) | `cli-chat-proxy.grok.com/v1/billing` + omp usage snapshots |
| DeepSeek, OpenRouter, Moonshot/Kimi (CN + global), MiMo | balance / credit endpoints |
| Stencil Cloud | `cloud.stencil.so/v1/usage` — 5-hour / weekly windows + banked reset count (live, cache fallback) |
| OpenCode Go | `opencode.ai/zen/go/v1/usage` — 5-hour / weekly / monthly windows (cache first, live fallback) |

Labels show the **plan of the account in use** (`team` / `plus` / `free`), and windows are labelled from their real length (a free plan's 30-day window prints `30d`, not `5h`).

**No credentials are stored in this repository** — the extensions only read omp's own credential store and provider config at runtime.

## License

MIT
