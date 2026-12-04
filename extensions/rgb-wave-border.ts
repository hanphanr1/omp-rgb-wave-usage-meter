/**
 * RGB Wave composer border for omp (ComposerShape contract, omp 19.4.x).
 *
 * Registers the composer shape "rgb-wave": rounded frame (╭╮╰╯) spanning the
 * full terminal width, painted with an animated truecolor gradient — global
 * hue wheel rotation, a bright comet that ping-pongs across the rail (đảo
 * chiều every sweep), breathing lightness. The top rail carries the status
 * line, rainbow-painted along the same hue wheel.
 *
 * A whole-terminal frame overlay was tried and REMOVED (2026-10-16): overlay
 * components with a `focused` field are treated as focusable by the TUI and
 * steal keyboard focus from the editor (typing died), and rails over blank
 * rows below the composer read as clutter. Do not re-add without a passive
 * focus story. See notes/2026-10-16_omp-rgb-wave-border.md.
 *
 * Env switches:
 *   PI_RGB_PROBE=1  — swap every painted cell for a hue-bucket glyph (0-9a-b)
 *                     so colorless captures prove the animation
 *   PI_RGB_DEBUG=<path> — append every paint call for debugging
 *
 * Select with: composer.shape: "rgb-wave" (Appearance → Composer Shape).
 */

import { appendFileSync } from "node:fs";
import type { ComposerShape, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type ChromeCtx = Parameters<NonNullable<ComposerShape["top"]>>[0];
type RowCtx = Parameters<ComposerShape["row"]>[0];

const GLYPH = { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" } as const; // rounded — corner cong

const SPATIAL_SPREAD = 300; // rainbow across the rail — wide bands, not per-cell stripes
const ROTATE_MS = 24000; // slow drift: tiny per-frame delta, the eye interpolates
const COMET_MS = 14000; // gentle comet sweep (one direction)
const COMET_SIGMA = 10; // comet glow half-width, cells — wide + soft
const BOXISH = /^[ ─│┌┐└┘╭╮╰╯█═║]+$/;
const PROBE = typeof process !== "undefined" && process.env?.PI_RGB_PROBE === "1";
const DBG_PATH = typeof process !== "undefined" ? process.env?.PI_RGB_DEBUG : undefined;

/** hsl(0..360, 0..1, 0..1) → `\x1b[38;2;r;g;bm`, quantized to 32-step buckets
 *  so near-identical neighbors collapse to one coalesced SGR run. */
function hsl(h: number, s: number, l: number): string {
	const hp = (((h % 360) + 360) % 360) / 60;
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const x = c * (1 - Math.abs((hp % 2) - 1));
	const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
	const m = l - c / 2;
	const rq = Math.min(240, Math.round(((r + m) * 255) / 32) * 32);
	const gq = Math.min(240, Math.round(((g + m) * 255) / 32) * 32);
	const bq = Math.min(240, Math.round(((b + m) * 255) / 32) * 32);
	return `\x1b[38;2;${rq};${gq};${bq}m`;
}

/** Hue, saturation, lightness for a cell at perimeter `pos` of `span` cells. */
function cellHsl(pos: number, span: number, now: number): [number, number, number] {
	const rotation = ((now / ROTATE_MS) % 1) * 360;
	const sweep = Math.abs(((now / COMET_MS) % 2) - 1); // ping-pong 0..1..0 — đảo chiều
	const head = sweep * span;
	const hue = rotation + (pos / Math.max(1, span)) * SPATIAL_SPREAD;
	const glow = Math.exp(-((pos - head) ** 2) / (2 * COMET_SIGMA ** 2));
	const breathe = 0.55 + 0.05 * Math.sin((now / 3400) * Math.PI * 2);
	return [hue, 1, breathe + glow * (0.88 - breathe)];
}

/** Probe glyph standing in for one colored cell (hue bucket, or ▓ under the comet). */
function probeCell(pos: number, span: number, now: number): string {
	const [hue, , light] = cellHsl(pos, span, now);
	if (light > 0.72) return "▓";
	return "0123456789ab"[Math.floor((((hue % 360) + 360) % 360) / 30)];
}

/**
 * Paint a run of border glyphs at perimeter position `offset` (cells), for a
 * rail of `span` cells total. Non-box text falls back to the host border
 * color; spaces pass through.
 */
function paint(text: string, offset: number, span: number, fallback: (s: string) => string): string {
	const matched = BOXISH.test(text);
	if (DBG_PATH) {
		try {
			appendFileSync(DBG_PATH, `${JSON.stringify({ text, offset, span, matched })}\n`);
		} catch {}
	}
	if (!matched) return fallback(text);
	const now = Date.now();
	let out = "";
	let lastSgr = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === " ") {
			out += c;
			continue;
		}
		if (PROBE) {
			out += probeCell(offset + i, span, now);
			continue;
		}
		const sgr = hsl(...cellHsl(offset + i, span, now));
		if (sgr !== lastSgr) {
			out += sgr;
			lastSgr = sgr;
		}
		out += c;
	}
	return PROBE ? out : `${out}\x1b[39m`;
}

/**
 * Rainbow-paint status text cell-by-cell along the rail, sharing the border's
 * hue wheel + comet sweep. ANSI SGR / OSC sequences pass through untouched
 * (immediately overridden by the next cell's color); spaces stay uncolored;
 * wide glyphs get one color for their full width.
 */
function paintText(text: string, offset: number, span: number): string {
	const now = Date.now();
	let out = "";
	let lastSgr = "";
	let x = 0;
	for (let i = 0; i < text.length; ) {
		if (text[i] === "\x1b") {
			const sgr = /^\x1b\[[0-9;?]*m/.exec(text.slice(i));
			if (sgr) {
				out += sgr[0];
				i += sgr[0].length;
				continue;
			}
			const osc = /^\x1b\][^\x07]*(?:\x07|\x1b\\)/.exec(text.slice(i));
			if (osc) {
				out += osc[0];
				i += osc[0].length;
				continue;
			}
		}
		const cp = text.codePointAt(i) ?? 0;
		const ch = String.fromCodePoint(cp);
		i += cp > 0xffff ? 2 : 1;
		if (ch === " ") {
			out += ch;
			x += 1;
			continue;
		}
		const cw = visible(ch);
		if (PROBE) {
			for (let k = 0; k < cw; k++) out += probeCell(offset + x + k, span, now);
		} else {
			const sgr = hsl(...cellHsl(offset + x, span, now));
			if (sgr !== lastSgr) {
				out += sgr;
				lastSgr = sgr;
			}
			out += ch;
		}
		x += cw;
	}
	return PROBE ? out : `${out}\x1b[39m`;
}

// ── minimal width helpers (same semantics as the built-in box style) ──

/** Visible terminal width of a string, ANSI SGR sequences excluded. */
function visible(s: string): number {
	let w = 0;
	for (let i = 0; i < s.length; ) {
		if (s[i] === "\x1b") {
			const m = /^\x1b\[[0-9;?]*m/.exec(s.slice(i));
			if (m) {
				i += m[0].length;
				continue;
			}
		}
		const cp = s.codePointAt(i) ?? 0;
		w += cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd)) ? 2 : 1;
		i += cp > 0xffff ? 2 : 1;
	}
	return w;
}

/** Truncate styled text to a visible width, keeping ANSI sequences whole. */
function truncate(s: string, max: number): string {
	let out = "";
	let w = 0;
	for (let i = 0; i < s.length; ) {
		if (s[i] === "\x1b") {
			const m = /^\x1b\[[0-9;?]*m/.exec(s.slice(i));
			if (m) {
				out += m[0];
				i += m[0].length;
				continue;
			}
		}
		const cp = s.codePointAt(i) ?? 0;
		const ch = String.fromCodePoint(cp);
		const cw = visible(ch);
		if (w + cw > max) break;
		out += ch;
		w += cw;
		i += cp > 0xffff ? 2 : 1;
	}
	return out;
}

const SIDE_CHROME = (paddingX: number) => paddingX + 1;

const rgbWave: ComposerShape & { label: string } = {
	id: "rgb-wave", // kept stable: persisted composer.shape keeps working
	label: "RGB Wave",
	description: "Rounded full-width frame; hue wheel rotation + reversing comet sweep",
	statusAttachment: "top-border",
	bottomBar: "none",
	bottomBarGap: false,
	sideBorders: true,
	paddingX: 2,
	sideWidth: SIDE_CHROME,

	/** Top rail: corners + padding + status content (rainbow) + fill. */
	top(cx: ChromeCtx): string {
		const { paddingX, width } = cx;
		const rail = Math.max(1, width - 2);
		const topLeft = paint(`${GLYPH.tl}${GLYPH.h.repeat(paddingX)}`, 0, rail, cx.border);
		const topRight = paint(`${GLYPH.h.repeat(paddingX)}${GLYPH.tr}`, rail, rail, cx.border);
		const topFillWidth = Math.max(0, width - SIDE_CHROME(paddingX) * 2);
		const status = cx.status;
		if (!status || status.width <= 0) {
			return topLeft + paint(GLYPH.h.repeat(topFillWidth), paddingX, rail, cx.border) + topRight;
		}
		if (status.width <= topFillWidth) {
			const fillWidth = topFillWidth - status.width;
			return (
				topLeft +
				paintText(status.content, paddingX, rail) +
				paint(GLYPH.h.repeat(fillWidth), rail - fillWidth, rail, cx.border) +
				topRight
			);
		}
		const clipped = truncate(status.content, Math.max(0, topFillWidth - 1));
		const fillWidth = Math.max(0, topFillWidth - visible(clipped));
		return (
			topLeft +
			paintText(clipped, paddingX, rail) +
			paint(GLYPH.h.repeat(fillWidth), rail - fillWidth, rail, cx.border) +
			topRight
		);
	},

	/** Bottom rail: rounded corners + full rainbow rail. */
	bottom(cx: ChromeCtx): string {
		const rail = Math.max(1, cx.width - 2);
		return paint(`${GLYPH.bl}${GLYPH.h.repeat(rail)}${GLYPH.br}`, 0, rail, cx.border);
	},

	/** Content rows: side chrome with padding; right side fills the exact remainder. */
	row(cx: RowCtx): string[] {
		const { paddingX, width, text, pad } = cx;
		const rail = Math.max(1, width - 2);
		const left = paint(`${GLYPH.v}${" ".repeat(paddingX)}`, 0, rail, cx.border);
		const used = 1 + paddingX + visible(text) + visible(pad);
		const rightCells = Math.max(1, width - used);
		const thumb = "scrollbarThumb" in cx && cx.scrollbarThumb === true;
		const rightGlyph = thumb ? "█" : GLYPH.v;
		const right = paint(`${" ".repeat(Math.max(0, rightCells - 1))}${rightGlyph}`, rail, rail, cx.border);
		return [left + text + pad + right];
	},
};

export default function (pi: ExtensionAPI): void {
	pi.registerComposerShape(rgbWave);
}
