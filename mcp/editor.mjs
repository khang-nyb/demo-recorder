/**
 * demo-recorder editor: turn a raw recording + an edit spec ("edit decision list") into a
 * polished MP4.
 *
 * Pipeline (one ffmpeg run):
 *   raw ─► fps ─► page layers (spotlight/outline, in page pixels)
 *       ─► camera (zoom/pan, eased)
 *       ─► frame style (padded background, rounded corners, shadow)
 *       ─► screen layers (captions, callouts — never zoomed, never cropped)
 *       ─► time pieces (cuts, speed-ups with a badge, freeze frames) ─► concat
 *       ─► intro / outro cards joined with xfade transitions ─► (music) ─► H.264
 *
 * Graphics (captions, callouts, cards, badges, spotlight masks) are rendered by headless
 * Chromium as PNGs, so typography and diacritics look like a web page, and animated in ffmpeg
 * (fade + slide). All effect times are in RAW-recording seconds, or references resolved
 * against the session: "mark:<name>", "event:<id>", "event:<id>.end", "start", "end", each
 * with an optional "+1.5" / "-0.5" offset.
 */
import { chromium } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FONT_STACK = `"Inter","Noto Sans","Segoe UI","Helvetica Neue","DejaVu Sans",system-ui,sans-serif`;
export const DEFAULT_FF_LABEL = process.env.DEMO_RECORDER_FF_LABEL || "tua nhanh";

// ───────────────────────── small utils
export function probeDuration(file) {
  const out = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(String(out.stdout).trim()) || 0;
}
const n4 = (v) => Number(v).toFixed(4);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pngSize = (file) => { const b = fs.readFileSync(file); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Escape, then allow **bold**, `code` and line breaks in overlay text. */
const rich = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>").replace(/\n/g, "<br>");
/** easeInOutCubic of an ffmpeg sub-expression p (uses expression variable 0). */
const easeExpr = (p) => `st(0,${p});if(lt(ld(0),0.5),4*pow(ld(0),3),1-pow(2-2*ld(0),3)/2)`;
/** easeOutCubic 1→0 over [t0, t0+d] — for slide-in offsets. */
const slideExpr = (t0, d) => `pow(1-clip((t-${n4(t0)})/${n4(d)},0,1),3)`;

// ───────────────────────── session (v2) + legacy upgrade
/**
 * Session v2 (session.json): { version, name, raw, width, height, duration, captionMode,
 * marks[{name,t}], events[{id,kind,t,tEnd,label,box,text,position}], edit{…}, lastRender{…} }.
 * v1 (demo-recorder 1.x) had { raw, output, width, height, segments, title, … } with captions
 * burned into the page.
 */
export function upgradeSession(json) {
  if (json.version >= 2) return json;
  const edit = defaultEdit({ segments: json.segments ?? [], events: [], directives: {} }, {
    title: json.title, subtitle: json.subtitle, footer: json.footer, titleSeconds: json.titleSeconds,
    fastForwardLabel: json.fastForwardLabel, output: json.output,
  });
  return {
    version: 2, name: path.basename(path.dirname(json.raw ?? "x/x")), raw: json.raw, width: json.width ?? 1440, height: json.height ?? 900,
    duration: json.raw ? probeDuration(json.raw) : 0, captionMode: "page", marks: json.marks ?? [], events: [], edit,
  };
}

/** The edit a fresh recording starts from: everything directed during recording, editable afterwards. */
export function defaultEdit(rec, opts = {}) {
  const captions = [];
  const captionEvents = (rec.events ?? []).filter((e) => e.kind === "caption");
  captionEvents.forEach((e, i) => {
    if (!e.text) return;
    const next = captionEvents[i + 1];
    captions.push({ start: `event:${e.id}`, end: next ? `event:${next.id}` : "end", text: e.text, ...(e.position ? { position: e.position } : {}) });
  });
  return {
    output: opts.output,
    fps: 30,
    canvas: null,
    style: { frame: opts.style ?? "none", background: null, accent: "#6366f1", radius: 14, padding: 0.05, shadow: true },
    intro: opts.title ? { title: opts.title, subtitle: opts.subtitle, footer: opts.footer, seconds: opts.titleSeconds ?? 4 } : null,
    outro: opts.outro ?? null,
    transition: { type: "fade", seconds: 0.5 },
    cuts: [],
    speed: (rec.segments ?? []).map((s) => ({ start: +n4(s.start), end: +n4(s.end), speed: s.speed })),
    freeze: [],
    zooms: rec.directives?.zooms ?? [],
    autoZoom: { enabled: Boolean(opts.autoZoom), zoom: 1.8, hold: 2.2, lead: 0.7, kinds: ["click", "fill", "select"] },
    highlights: rec.directives?.highlights ?? [],
    captions,
    captionStyle: { position: null, fontSize: null },
    callouts: rec.directives?.callouts ?? [],
    fastForwardLabel: opts.fastForwardLabel ?? DEFAULT_FF_LABEL,
    music: null,
    crf: 20,
  };
}

/** Merge an edit patch: top-level arrays replace, objects shallow-merge, null clears. */
export function mergeEdit(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null || Array.isArray(value) || typeof value !== "object" || typeof out[key] !== "object" || out[key] === null || Array.isArray(out[key])) out[key] = value;
    else out[key] = { ...out[key], ...value };
  }
  return out;
}

// ───────────────────────── references
export function makeResolver(session) {
  const duration = session.duration;
  const marks = new Map((session.marks ?? []).map((m) => [m.name, m.t]));
  const events = new Map((session.events ?? []).map((e) => [String(e.id), e]));
  const base = (ref) => {
    if (ref === "start") return 0;
    if (ref === "end") return duration;
    if (ref.startsWith("mark:")) { const name = ref.slice(5); return marks.has(name) ? marks.get(name) : undefined; }
    const m = /^event:(\d+)(\.end)?$/.exec(ref);
    if (m) { const e = events.get(m[1]); if (!e) throw new Error(`Unknown event ${ref}`); return m[2] ? (e.tEnd ?? e.t) : e.t; }
    return undefined;
  };
  const time = (value, fallback) => {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value === "number") return value;
    const ref = String(value).trim();
    const direct = base(ref);
    if (direct !== undefined) return direct;
    const m = /^(.*?)\s*([+-])\s*(\d+(?:\.\d+)?)$/.exec(ref);
    if (m) { const b = base(m[1].trim()); if (b !== undefined) return b + (m[2] === "+" ? 1 : -1) * Number(m[3]); }
    if (/^-?\d+(\.\d+)?$/.test(ref)) return Number(ref);
    throw new Error(`Cannot resolve time "${value}" (use seconds, mark:<name>, event:<id>[.end], start, end, ±offset)`);
  };
  const box = (effect) => {
    if (effect.box) return effect.box;
    if (effect.target) {
      const m = /^event:(\d+)/.exec(String(effect.target));
      const e = m && events.get(m[1]);
      if (!e?.box) throw new Error(`target ${effect.target} has no box (only click/fill/select/scroll/zoom/highlight events have one)`);
      return e.box;
    }
    throw new Error("effect needs box {x,y,w,h} or target \"event:<id>\"");
  };
  return { time, box, events: [...events.values()] };
}

// ───────────────────────── time pieces (cuts, speed, freeze)
export function buildPieces(duration, { cuts = [], speed = [], freeze = [] }) {
  const points = new Set([0, duration]);
  const add = (t) => { if (t > 0 && t < duration) points.add(+n4(t)); };
  for (const c of cuts) { add(c.start); add(c.end); }
  for (const s of speed) { add(s.start); add(s.end); }
  for (const f of freeze) add(f.at);
  const sorted = [...points].sort((a, b) => a - b);
  const raw = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const [a, b] = [sorted[i], sorted[i + 1]];
    if (b - a < 0.04) continue;
    const mid = (a + b) / 2;
    if (cuts.some((c) => mid > c.start && mid < c.end)) continue;
    const seg = speed.find((s) => mid > s.start && mid < s.end && s.speed > 1);
    raw.push({ start: a, end: b, speed: seg ? seg.speed : 1, badge: seg ? seg.badge !== false : false, seg, freeze: 0 });
  }
  for (const f of freeze) {
    const piece = raw.find((p) => Math.abs(p.end - f.at) < 0.05) ?? (f.at >= duration - 0.05 ? raw[raw.length - 1] : null);
    if (piece) piece.freeze += f.seconds ?? 1.5;
  }
  const merged = [];
  for (const p of raw) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.end - p.start) < 0.001 && last.seg === p.seg && !last.freeze) { last.end = p.end; last.freeze = p.freeze; }
    else merged.push({ ...p });
  }
  let out = 0;
  for (const p of merged) { p.outStart = out; out += (p.end - p.start) / p.speed + p.freeze; p.outEnd = out; delete p.seg; }
  return { pieces: merged, duration: out };
}

export function rawToOutput(lastRender, t) {
  if (!lastRender) return null;
  for (const p of lastRender.pieces) if (t >= p.start - 1e-6 && t <= p.end + 1e-6) return +(lastRender.contentOffset + p.outStart + (t - p.start) / p.speed).toFixed(2);
  return null;
}

// ───────────────────────── camera (zoom / pan)
function zoomState(box, W, H, zoom, maxZoom = 3) {
  const margin = 0.35;
  const bw = box.w * (1 + 2 * margin) + 80, bh = box.h * (1 + 2 * margin) + 60;
  const fit = Math.min(W / bw, H / bh);
  // an explicit zoom wins (≥1, ≤4); otherwise fit the box with margin, never below 1 (= no zoom)
  const z = zoom ? clamp(zoom, 1, 4) : clamp(Math.min(fit, maxZoom, 2.2), 1, 4);
  const half = 1 / (2 * z);
  return { z, cx: clamp((box.x + box.w / 2) / W, half, 1 - half), cy: clamp((box.y + box.h / 2) / H, half, 1 - half) };
}

/** Auto-zoom windows from recorded actions; nearby actions are merged into one shot. */
function autoZooms(events, auto, W, H) {
  const kinds = new Set(auto.kinds ?? ["click", "fill", "select"]);
  const shots = [];
  for (const e of events.filter((ev) => kinds.has(ev.kind) && ev.box).sort((a, b) => a.t - b.t)) {
    const start = e.t + 0.1, end = (e.tEnd ?? e.t) + (auto.hold ?? 2.2);
    const last = shots[shots.length - 1];
    if (last && start - last.end < 1.2) {
      const u = { x: Math.min(last.box.x, e.box.x), y: Math.min(last.box.y, e.box.y) };
      u.w = Math.max(last.box.x + last.box.w, e.box.x + e.box.w) - u.x;
      u.h = Math.max(last.box.y + last.box.h, e.box.y + e.box.h) - u.y;
      if (zoomState(u, W, H).z >= 1.3) { last.box = u; last.end = Math.max(last.end, end); continue; }
    }
    shots.push({ start, end, box: { ...e.box }, zoom: auto.zoom ?? 1.8, auto: true });
  }
  return shots.map((s) => ({ ...s, zoom: Math.min(s.zoom, zoomState(s.box, W, H).z) }));
}

/** Eased camera track → ffmpeg expressions for zoom Z(t) and centre CX(t), CY(t). */
function cameraExpressions(zooms, W, H, defaultEase = 0.7) {
  const baseState = { z: 1, cx: 0.5, cy: 0.5 };
  const moves = [];
  let cur = baseState, tCur = 0;
  const go = (t0, t1, to) => { moves.push({ t0, t1: Math.max(t1, t0 + 0.15), from: cur, to }); cur = to; tCur = Math.max(t1, t0 + 0.15); };
  for (const zm of [...zooms].sort((a, b) => a.start - b.start)) {
    const ease = zm.ease ?? defaultEase;
    const state = zoomState(zm.box, W, H, zm.zoom);
    if (zm.end <= tCur) continue;
    if (cur.z > 1 && zm.start - ease - tCur > ease) go(tCur, tCur + ease, baseState);
    if (cur.z > 1 && cur !== baseState) go(tCur, Math.max(zm.start, tCur + 0.5), state); // pan straight to the next shot
    else go(Math.max(tCur, zm.start - ease), Math.max(zm.start, tCur + 0.3), state);
    tCur = Math.max(tCur, zm.end);
    cur.ease = ease;
  }
  if (cur.z > 1) go(tCur, tCur + (cur.ease ?? defaultEase), baseState);
  const expr = (key) => {
    const terms = moves.filter((m) => Math.abs(m.to[key] - m.from[key]) > 1e-4)
      .map((m) => `${n4(m.to[key] - m.from[key])}*(${easeExpr(`clip((t-${n4(m.t0)})/${n4(m.t1 - m.t0)},0,1)`)})`);
    return terms.length ? `${n4(baseState[key])}+${terms.join("+")}` : n4(baseState[key]);
  };
  return { active: moves.length > 0, z: expr("z"), cx: expr("cx"), cy: expr("cy"), moves };
}

// ───────────────────────── graphics (rendered by Chromium)
const PAGE_CSS = `*{box-sizing:border-box;margin:0;padding:0}html,body{background:transparent;font-family:${FONT_STACK};-webkit-font-smoothing:antialiased}
b{font-weight:800}code{font-family:"JetBrains Mono","DejaVu Sans Mono",monospace;font-size:.92em;background:rgba(148,163,184,.18);padding:0 .3em;border-radius:4px}`;

function bgCss(background, accent) {
  return background || `radial-gradient(1200px 700px at 15% 10%, ${accent}55, transparent 60%), radial-gradient(900px 600px at 90% 90%, #0ea5e955, transparent 60%), linear-gradient(135deg,#0b1020,#111827 55%,#0b1020)`;
}

function graphicHtml(kind, o, ctx) {
  const { CW, CH, accent } = ctx;
  const u = CH / 900; // scale typography with the canvas
  switch (kind) {
    case "caption":
      return `<div id="c" style="display:inline-block;max-width:${Math.round(CW * 0.82)}px;padding:${Math.round(12 * u)}px ${Math.round(24 * u)}px;border-radius:${Math.round(14 * u)}px;
        background:rgba(15,23,42,.9);color:#fff;font-weight:600;font-size:${Math.round((o.fontSize ?? 24) * u)}px;line-height:1.45;text-align:center;
        box-shadow:0 8px 30px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.08)">${rich(o.text)}</div>`;
    case "badge":
      return `<div id="c" style="display:inline-flex;align-items:center;gap:${Math.round(8 * u)}px;padding:${Math.round(8 * u)}px ${Math.round(18 * u)}px;border-radius:999px;
        background:${o.color ?? accent};color:#fff;font-weight:700;font-size:${Math.round((o.fontSize ?? 20) * u)}px;box-shadow:0 6px 20px rgba(0,0,0,.3)">${rich(o.text)}</div>`;
    case "ff":
      return `<div id="c" style="display:inline-flex;align-items:center;gap:${Math.round(10 * u)}px;padding:${Math.round(10 * u)}px ${Math.round(18 * u)}px;border-radius:${Math.round(12 * u)}px;
        background:rgba(15,23,42,.9);color:#fff;font-weight:700;font-size:${Math.round(22 * u)}px;border:1px solid rgba(255,255,255,.12)">
        <svg width="${Math.round(26 * u)}" height="${Math.round(18 * u)}" viewBox="0 0 26 18"><path d="M0 0l12 9-12 9zM13 0l13 9-13 9z" fill="${accent}"/></svg>${esc(o.text)}</div>`;
    case "note":
      return `<div id="c" style="width:${Math.round(o.width ?? 420 * u)}px;padding:${Math.round(16 * u)}px ${Math.round(20 * u)}px;border-radius:${Math.round(14 * u)}px;background:#fff;color:#0f172a;
        border-left:${Math.round(6 * u)}px solid ${o.color ?? accent};box-shadow:0 14px 40px rgba(2,6,23,.35);font-size:${Math.round((o.fontSize ?? 19) * u)}px;line-height:1.45">
        ${o.title ? `<div style="font-weight:800;font-size:1.08em;margin-bottom:${Math.round(4 * u)}px;color:${o.color ?? accent}">${rich(o.title)}</div>` : ""}<div>${rich(o.text)}</div></div>`;
    case "lower-third":
      return `<div id="c" style="display:inline-block;min-width:${Math.round(380 * u)}px;max-width:${Math.round(CW * 0.6)}px;padding:${Math.round(14 * u)}px ${Math.round(24 * u)}px;
        border-radius:${Math.round(12 * u)}px;background:linear-gradient(90deg,${o.color ?? accent},${o.color ?? accent}dd);color:#fff;box-shadow:0 12px 34px rgba(2,6,23,.4)">
        <div style="font-weight:800;font-size:${Math.round(26 * u)}px;line-height:1.25">${rich(o.title ?? o.text)}</div>
        ${o.title && o.text ? `<div style="opacity:.92;font-size:${Math.round(18 * u)}px;margin-top:${Math.round(4 * u)}px">${rich(o.text)}</div>` : ""}</div>`;
    case "chapter":
      return `<div id="c" style="display:inline-block;text-align:center;padding:${Math.round(22 * u)}px ${Math.round(44 * u)}px;border-radius:${Math.round(20 * u)}px;
        background:rgba(15,23,42,.88);color:#fff;box-shadow:0 20px 60px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.1)">
        ${o.kicker ? `<div style="font-size:${Math.round(16 * u)}px;letter-spacing:.18em;text-transform:uppercase;color:color-mix(in srgb,${o.color ?? accent} 55%,#fff);font-weight:800;margin-bottom:${Math.round(6 * u)}px">${rich(o.kicker)}</div>` : ""}
        <div style="font-weight:800;font-size:${Math.round(40 * u)}px;line-height:1.2">${rich(o.title ?? o.text)}</div>
        ${o.title && o.text ? `<div style="opacity:.8;font-size:${Math.round(20 * u)}px;margin-top:${Math.round(8 * u)}px">${rich(o.text)}</div>` : ""}</div>`;
    case "card-bg":
      return `<div id="c" style="width:${CW}px;height:${CH}px;background:${bgCss(o.background, accent)};position:relative;overflow:hidden">
        <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:${Math.round(48 * u)}px ${Math.round(48 * u)}px"></div></div>`;
    case "card-text":
      return `<div id="c" style="display:inline-block;max-width:${Math.round(CW * 0.84)}px;text-align:center;color:#fff">
        ${o.kicker ? `<div style="display:inline-block;padding:${Math.round(6 * u)}px ${Math.round(14 * u)}px;border-radius:999px;background:${accent}33;color:color-mix(in srgb,${accent} 40%,#fff);font-weight:700;font-size:${Math.round(17 * u)}px;margin-bottom:${Math.round(22 * u)}px;border:1px solid ${accent}66">${rich(o.kicker)}</div>` : ""}
        <div style="font-weight:800;font-size:${Math.round((o.titleSize ?? 58) * u)}px;line-height:1.18;letter-spacing:-.01em">${rich(o.title)}</div>
        ${o.subtitle ? `<div style="margin-top:${Math.round(18 * u)}px;font-size:${Math.round(27 * u)}px;line-height:1.45;color:#cbd5e1">${rich(o.subtitle)}</div>` : ""}
        ${o.footer ? `<div style="margin-top:${Math.round(26 * u)}px;font-size:${Math.round(17 * u)}px;color:#94a3b8">${rich(o.footer)}</div>` : ""}</div>`;
    case "frame-bg": {
      const r = o.rect;
      return `<div id="c" style="width:${CW}px;height:${CH}px;background:${bgCss(o.background, accent)};position:relative">
        ${o.shadow ? `<div style="position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;border-radius:${o.radius}px;box-shadow:0 ${Math.round(24 * u)}px ${Math.round(70 * u)}px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.08)"></div>` : ""}</div>`;
    }
    case "cursor":
      return `<div id="c" style="width:30px;height:30px"><svg viewBox="0 0 32 32" width="30" height="30" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M7 3.5v21.2l5.1-5 3.3 7.6 3.6-1.6-3.3-7.5h7.1z" fill="#111" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg></div>`;
    case "frame-mask":
      return `<div id="c" style="width:${o.w}px;height:${o.h}px;background:#000"><div style="width:100%;height:100%;border-radius:${o.radius}px;background:#fff"></div></div>`;
    case "spotlight": {
      const { b, pad, style, color } = o;
      const ring = `outline:${Math.max(2, Math.round(3 * u))}px solid ${color};outline-offset:2px;box-shadow:0 0 0 ${Math.round(6 * u)}px ${color}44`;
      const dim = style === "spotlight" ? `,0 0 0 4000px rgba(2,6,23,.55)` : "";
      return `<div id="c" style="width:${o.W}px;height:${o.H}px;position:relative;overflow:hidden">
        <div style="position:absolute;left:${b.x - pad}px;top:${b.y - pad}px;width:${b.w + 2 * pad}px;height:${b.h + 2 * pad}px;border-radius:${Math.round(10 * u)}px;${ring}${dim}"></div></div>`;
    }
    default: throw new Error(`unknown graphic ${kind}`);
  }
}

class Graphics {
  constructor(dir, ctx) { this.dir = dir; this.ctx = ctx; this.count = 0; }
  async open() {
    this.browser = await chromium.launch();
    this.page = await this.browser.newPage({ viewport: { width: Math.max(this.ctx.CW, this.ctx.W), height: Math.max(this.ctx.CH, this.ctx.H) } });
  }
  async close() { await this.browser?.close().catch(() => {}); }
  async render(kind, opts = {}) {
    const html = graphicHtml(kind, opts, this.ctx);
    await this.page.setContent(`<!doctype html><meta charset="utf-8"><style>${PAGE_CSS}</style><body>${html}</body>`);
    await this.page.evaluate(() => document.fonts.ready);
    const file = path.join(this.dir, `${String(++this.count).padStart(3, "0")}-${kind}.png`);
    await this.page.locator("#c").screenshot({ path: file, omitBackground: kind !== "frame-mask" });
    return { file, ...pngSize(file) };
  }
}

function anchorPosition(at, w, h, CW, CH, margin) {
  if (at && typeof at === "object") return { x: Math.round(at.x <= 1 ? at.x * CW : at.x), y: Math.round(at.y <= 1 ? at.y * CH : at.y) };
  const m = margin;
  const pos = {
    "top-left": [m, m], "top": [(CW - w) / 2, m], "top-right": [CW - w - m, m],
    "left": [m, (CH - h) / 2], "center": [(CW - w) / 2, (CH - h) / 2], "right": [CW - w - m, (CH - h) / 2],
    "bottom-left": [m, CH - h - m], "bottom": [(CW - w) / 2, CH - h - m], "bottom-right": [CW - w - m, CH - h - m],
  }[at ?? "top-right"];
  if (!pos) throw new Error(`unknown position "${at}"`);
  return { x: Math.round(pos[0]), y: Math.round(pos[1]) };
}

// ───────────────────────── main render
/**
 * @param session  session v2 object (see upgradeSession)
 * @param edit     edit spec (see defaultEdit / references/editing.md)
 * @param options  { output, draft, range:{start,end}, workDir }
 */
export async function renderEdit(session, edit, options = {}) {
  const raw = session.raw;
  if (!raw || !fs.existsSync(raw)) throw new Error(`raw recording not found: ${raw}`);
  const W = session.width, H = session.height;
  const duration = session.duration || probeDuration(raw);
  session.duration = duration;
  const R = makeResolver(session);
  const fps = edit.fps ?? 30;
  const style = { frame: "none", accent: "#6366f1", radius: 14, padding: 0.05, shadow: true, ...(edit.style ?? {}) };
  const accent = style.accent;
  const CW = edit.canvas?.width ?? W, CH = edit.canvas?.height ?? H;
  const draft = Boolean(options.draft);
  const warnings = [];

  const span = (e, defEnd) => ({ ...e, start: clamp(R.time(e.start, 0), 0, duration), end: clamp(R.time(e.end, defEnd ?? duration), 0, duration) });
  const valid = (e) => e.end - e.start > 0.05;

  // time pieces
  let cuts = (edit.cuts ?? []).map((c) => span(c)).filter(valid);
  const speed = (edit.speed ?? []).map((s) => span(s)).filter(valid);
  const freeze = (edit.freeze ?? []).map((f) => ({ ...f, at: clamp(R.time(f.at), 0, duration) }));
  let intro = edit.intro?.title ? edit.intro : null;
  let outro = edit.outro?.title ? edit.outro : null;
  if (options.range) {
    const rs = R.time(options.range.start, 0), re = R.time(options.range.end, duration);
    cuts = [...cuts, ...(rs > 0 ? [{ start: 0, end: rs }] : []), ...(re < duration ? [{ start: re, end: duration }] : [])];
    intro = options.range.withCards ? intro : null; outro = options.range.withCards ? outro : null;
  }
  const { pieces, duration: contentDuration } = buildPieces(duration, { cuts, speed, freeze });
  if (!pieces.length) throw new Error("Everything was cut — nothing to render");

  // camera
  const zooms = (edit.zooms ?? []).map((z) => ({ ...span(z), box: R.box(z) })).filter(valid);
  if (edit.autoZoom?.enabled) zooms.push(...autoZooms(R.events, edit.autoZoom, W, H).filter((a) => !zooms.some((z) => a.start < z.end && a.end > z.start)));
  for (const z of zooms) if (!z.auto && zoomState(z.box, W, H, z.zoom).z < 1.15) warnings.push(`zoom ${z.target ?? JSON.stringify(z.box)} at ${z.start.toFixed(1)}s has almost no effect: the region is nearly screen-sized — give a smaller box or an explicit zoom`);
  const camera = cameraExpressions(zooms, W, H);
  if (camera.active && session.captionMode === "page") warnings.push("This recording has captions burned into the page; zooming crops them. Re-record (captions are post-rendered by default now) or avoid zooms.");

  // placement of the content on the canvas
  const framed = style.frame === "padded";
  let rect = { x: 0, y: 0, w: CW, h: CH };
  if (framed || CW !== W || CH !== H) {
    const pad = framed ? Math.round(Math.min(CW, CH) * (style.padding ?? 0.05)) : 0;
    const scale = Math.min((CW - 2 * pad) / W, (CH - 2 * pad) / H);
    const w = Math.round(W * scale / 2) * 2, h = Math.round(H * scale / 2) * 2;
    rect = { x: Math.round((CW - w) / 2), y: Math.round((CH - h) / 2), w, h };
  }
  const radius = framed ? Math.round((style.radius ?? 14) * CH / 900) : 0;

  const workDir = options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "demo-edit-"));
  fs.mkdirSync(workDir, { recursive: true });
  const gfx = new Graphics(workDir, { CW, CH, W, H, accent });
  const inputs = [["-i", raw]];
  const filters = [];
  const addImage = (file, loopSeconds) => {
    inputs.push(loopSeconds ? ["-loop", "1", "-framerate", String(fps), "-t", n4(loopSeconds), "-i", file] : ["-i", file]);
    return inputs.length - 1;
  };
  let label = "v0";
  let seq = 0;
  let total = contentDuration, contentOffset = 0;
  const next = () => `v${++seq}`;
  /** Overlay a still PNG for [start,end] with fade (+ optional slide) on the current stream. */
  const layer = (g, x, y, start, end, { fade = 0.3, slide = 0, slideAxis = "y" } = {}) => {
    const d = end - start;
    const f = Math.min(fade, d / 3);
    const idx = addImage(g.file, d);
    const l = `l${idx}`;
    filters.push(`[${idx}:v]format=rgba,fade=t=in:st=0:d=${n4(f)}:alpha=1,fade=t=out:st=${n4(d - f)}:d=${n4(f)}:alpha=1,setpts=PTS-STARTPTS+${n4(start)}/TB[${l}]`);
    const ox = slide && slideAxis === "x" ? `${x}+${slide}*${slideExpr(start, 0.45)}` : String(x);
    const oy = slide && slideAxis === "y" ? `${y}+${slide}*${slideExpr(start, 0.45)}` : String(y);
    const out = next();
    filters.push(`[${label}][${l}]overlay=x='${ox}':y='${oy}':eof_action=pass:enable='between(t,${n4(start)},${n4(end)})'[${out}]`);
    label = out;
  };

  try {
    await gfx.open();
    filters.push(`[0:v]setpts=PTS-STARTPTS,fps=${fps},scale=${W}:${H}:flags=lanczos,format=yuv420p,setsar=1[v0]`);

    // 0. post-rendered cursor (v3 recordings have no cursor in the page): eased glides from the log
    if (session.cursorMode === "post" && (session.cursor ?? []).length) {
      const g0 = session.cursor;
      const g = await gfx.render("cursor", {});
      const idx = addImage(g.file);
      const track = (k0, k1) => `${n4(g0[0][k0])}+` + g0.map((m) => `${n4(m[k1] - m[k0])}*(${easeExpr(`clip((t-${n4(m.t0)})/${n4(Math.max(0.05, m.t1 - m.t0))},0,1)`)})`).join("+");
      const out = next();
      filters.push(`[${label}][${idx}:v]overlay=x='${track("x0", "x1")}-6':y='${track("y0", "y1")}-3':eval=frame[${out}]`);
      label = out;
    }

    // 1. page layers — highlights live in page pixels so they zoom with the content
    for (const h of (edit.highlights ?? []).map((e) => ({ ...span(e), box: R.box(e) })).filter(valid)) {
      const g = await gfx.render("spotlight", { W, H, b: h.box, pad: h.padding ?? 8, style: h.style ?? "spotlight", color: h.color ?? "#facc15" });
      layer(g, 0, 0, h.start, h.end, { fade: 0.35 });
    }

    // 2. camera
    if (camera.active) {
      const out = next();
      filters.push(`[${label}]scale=w='trunc(iw*(${camera.z})/2)*2':h='trunc(ih*(${camera.z})/2)*2':eval=frame:flags=bicubic,`
        + `crop=w=${W}:h=${H}:x='clip((${camera.cx})*iw-${W / 2},0,iw-${W})':y='clip((${camera.cy})*ih-${H / 2},0,ih-${H})',setsar=1[${out}]`);
      label = out;
    }

    // 3. frame style / canvas
    if (rect.w !== W || rect.h !== H || CW !== W || CH !== H) {
      const bg = await gfx.render("frame-bg", { rect, radius, shadow: framed && style.shadow !== false, background: style.background });
      const bgIdx = addImage(bg.file, duration + 1);
      let content = next();
      filters.push(`[${label}]scale=${rect.w}:${rect.h}:flags=lanczos[${content}]`);
      if (radius) {
        const mask = await gfx.render("frame-mask", { w: rect.w, h: rect.h, radius });
        const mIdx = addImage(mask.file, duration + 1);
        const rounded = next();
        filters.push(`[${mIdx}:v]format=gray[m${mIdx}];[${content}]format=yuva420p[c${mIdx}];[c${mIdx}][m${mIdx}]alphamerge[${rounded}]`);
        content = rounded;
      }
      const out = next();
      filters.push(`[${bgIdx}:v]format=yuv420p[b${bgIdx}];[b${bgIdx}][${content}]overlay=x=${rect.x}:y=${rect.y}:shortest=1,format=yuv420p,setsar=1[${out}]`);
      label = out;
    }

    // 4. screen layers — captions + callouts on the canvas (not zoomed)
    const cs = edit.captionStyle ?? {};
    const capMargin = Math.round(CH * 0.025);
    for (const c of (edit.captions ?? []).map((e) => span(e)).filter(valid).filter((e) => e.text)) {
      const g = await gfx.render("caption", { text: c.text, fontSize: cs.fontSize ?? undefined });
      const pos = c.position ?? cs.position ?? "top";
      const x = Math.round((CW - g.w) / 2);
      // framed: sit in the padding when it fits, otherwise just inside the recording's edge
      const fitsPad = framed && rect.y >= g.h + 12;
      const y = pos === "bottom"
        ? (fitsPad ? Math.round(rect.y + rect.h + (CH - rect.y - rect.h - g.h) / 2) : rect.y + rect.h - g.h - capMargin)
        : (fitsPad ? Math.round((rect.y - g.h) / 2) : rect.y + capMargin);
      layer(g, x, y, c.start, c.end, { fade: 0.25, slide: pos === "bottom" ? 14 : -14 });
    }
    for (const c of (edit.callouts ?? []).map((e) => span(e)).filter(valid)) {
      const kind = c.style ?? "note";
      if (!["note", "badge", "lower-third", "chapter"].includes(kind)) throw new Error(`callout style "${kind}" — use note | badge | lower-third | chapter`);
      const g = await gfx.render(kind, c);
      const defaultAt = { note: "top-right", badge: "top-right", "lower-third": "bottom-left", chapter: "center" }[kind];
      const margin = framed ? Math.max(24, rect.x + 24) : Math.round(CH * 0.045);
      const { x, y } = anchorPosition(c.at ?? defaultAt, g.w, g.h, CW, CH, margin);
      const anim = c.anim ?? (kind === "lower-third" ? "slide-left" : kind === "chapter" ? "fade" : "slide-up");
      layer(g, x, y, c.start, c.end, {
        fade: 0.35,
        slide: anim === "slide-up" ? 24 : anim === "slide-left" ? -60 : anim === "slide-right" ? 60 : 0,
        slideAxis: anim === "slide-up" ? "y" : "x",
      });
    }

    // 5. time pieces
    const ffLabel = edit.fastForwardLabel ?? DEFAULT_FF_LABEL;
    const pieceLabels = [];
    if (pieces.length > 1) filters.push(`[${label}]split=${pieces.length}${pieces.map((_, i) => `[s${i}]`).join("")}`);
    for (const [i, p] of pieces.entries()) {
      const src = pieces.length > 1 ? `s${i}` : label;
      let chain = `[${src}]trim=start=${n4(p.start)}:end=${n4(p.end)},setpts=(PTS-STARTPTS)/${p.speed},fps=${fps}`;
      if (p.freeze) chain += `,tpad=stop_mode=clone:stop_duration=${n4(p.freeze)}`;
      if (p.speed > 1 && p.badge) {
        const g = await gfx.render("ff", { text: `${ffLabel} ×${p.speed}` });
        const idx = addImage(g.file);
        const m = framed ? Math.max(16, rect.x + 16) : Math.round(CH * 0.03);
        filters.push(`${chain}[q${i}]`);
        filters.push(`[q${i}][${idx}:v]overlay=x=${CW - g.w - m}:y=${CH - g.h - m},format=yuv420p[p${i}]`);
      } else filters.push(`${chain},format=yuv420p[p${i}]`);
      pieceLabels.push(`[p${i}]`);
    }
    filters.push(`${pieceLabels.join("")}concat=n=${pieceLabels.length}:v=1:a=0,fps=${fps},format=yuv420p,setsar=1[content]`);
    label = "content";

    // 6. intro / outro cards with transitions
    const T = clamp(edit.transition?.seconds ?? 0.5, 0, 1.5);
    const tType = edit.transition?.type ?? "fade";
    const card = async (c, name) => {
      const secs = c.seconds ?? (name === "intro" ? 4 : 3);
      const bg = await gfx.render("card-bg", { background: c.background ?? style.background });
      const text = await gfx.render("card-text", c);
      const bIdx = addImage(bg.file, secs), tIdx = addImage(text.file, secs);
      const x = Math.round((CW - text.w) / 2), y = Math.round((CH - text.h) / 2);
      filters.push(`[${tIdx}:v]format=rgba,fade=t=in:st=0.25:d=0.6:alpha=1[t${tIdx}];[${bIdx}:v]format=yuv420p[b${bIdx}];`
        + `[b${bIdx}][t${tIdx}]overlay=x=${x}:y='${y}+30*${slideExpr(0.25, 0.8)}',fps=${fps},format=yuv420p,setsar=1[${name}]`);
      return secs;
    };
    if (intro) {
      const secs = await card(intro, "intro");
      const t = Math.min(T, secs / 2, contentDuration / 2);
      filters.push(t > 0.05 ? `[intro][${label}]xfade=transition=${tType}:duration=${n4(t)}:offset=${n4(secs - t)}[wi]` : `[intro][${label}]concat=n=2:v=1:a=0[wi]`);
      label = "wi"; contentOffset = secs - (t > 0.05 ? t : 0); total = contentOffset + contentDuration;
    }
    if (outro) {
      const secs = await card(outro, "outro");
      const t = Math.min(T, secs / 2, contentDuration / 2);
      filters.push(t > 0.05 ? `[${label}][outro]xfade=transition=${tType}:duration=${n4(t)}:offset=${n4(total - t - 0.04)}[wo]` : `[${label}][outro]concat=n=2:v=1:a=0[wo]`);
      label = "wo"; total = total + secs - (t > 0.05 ? t + 0.04 : 0);
    }
    if (draft) { filters.push(`[${label}]scale=trunc(iw/4)*2:trunc(ih/4)*2[draft]`); label = "draft"; }
  } finally {
    await gfx.close();
  }

  // 7. music (optional): looped, trimmed to the video, faded in/out
  const audioArgs = [];
  if (edit.music?.file) {
    if (!fs.existsSync(edit.music.file)) throw new Error(`music file not found: ${edit.music.file}`);
    inputs.push(["-stream_loop", "-1", "-i", edit.music.file]);
    const a = inputs.length - 1;
    const fadeOut = Math.min(edit.music.fadeOut ?? 2, total / 3);
    filters.push(`[${a}:a]atrim=0:${n4(total)},asetpts=PTS-STARTPTS,volume=${edit.music.volume ?? 0.25},afade=t=in:d=1,afade=t=out:st=${n4(total - fadeOut)}:d=${n4(fadeOut)}[aout]`);
    audioArgs.push("-map", "[aout]", "-c:a", "aac", "-b:a", "160k");
  }

  const output = options.output ?? edit.output ?? path.join(path.dirname(path.dirname(raw)), `${session.name ?? "demo"}${draft ? "-draft" : ""}.mp4`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const graphFile = path.join(workDir, "filtergraph.txt");
  fs.writeFileSync(graphFile, filters.join(";\n"));
  const args = ["-v", "error", "-y", ...inputs.flat(), "-filter_complex", filters.join(";"), "-map", `[${label}]`, ...audioArgs,
    "-c:v", "libx264", "-preset", draft ? "ultrafast" : "medium", "-crf", String(draft ? 30 : (edit.crf ?? 20)), "-pix_fmt", "yuv420p", "-r", String(fps), "-movflags", "+faststart", output];
  const started = Date.now();
  // async, so the MCP server stays responsive (pings, other calls) during long renders
  const result = await new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
  if (result.status !== 0) throw new Error(`ffmpeg failed (filtergraph: ${graphFile}): ${result.stderr.slice(-2500)}`);
  return {
    output, draft, duration: probeDuration(output), rawDuration: duration, renderSeconds: +((Date.now() - started) / 1000).toFixed(1),
    contentOffset: +contentOffset.toFixed(3), introSeconds: intro ? (intro.seconds ?? 4) : 0,
    pieces: pieces.map((p) => ({ start: +p.start.toFixed(3), end: +p.end.toFixed(3), speed: p.speed, freeze: p.freeze, outStart: +p.outStart.toFixed(3) })),
    zoomShots: zooms.map((z) => ({ start: +z.start.toFixed(2), end: +z.end.toFixed(2), auto: Boolean(z.auto) })),
    layers: { captions: (edit.captions ?? []).length, callouts: (edit.callouts ?? []).length, highlights: (edit.highlights ?? []).length },
    warnings, workDir,
  };
}
