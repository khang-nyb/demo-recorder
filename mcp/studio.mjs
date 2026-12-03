/**
 * demo-recorder "studio" engine: session + edit → a HyperFrames composition → MP4.
 *
 * Node side (this file) decides WHAT happens WHEN: the cut (pieces, speed ramps, freezes, dip
 * cuts), the camera (directed shots, Screen-Studio style auto shots clustered from actions,
 * follow-the-cursor pans), the cursor path, and a scheduler that enforces editing rules:
 * one focus at a time, camera → spotlight → callout stagger, exit before enter, reading time,
 * one line in the caption band at a time, nothing over a moving camera.
 *
 * Page side (RUNTIME, inlined in index.html) decides WHERE: once fonts are loaded it measures
 * every card, projects each target through the camera at that moment, places callouts on the
 * side with the least overlap (target, cursor, caption band, frame edge, other overlays), draws
 * connectors, and builds the GSAP timeline. HyperFrames seeks that timeline frame by frame, so
 * the render is deterministic, and `hyperframes check` audits layout and contrast.
 */
import { chromium } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPieces, makeResolver, probeDuration } from "./editor.mjs";

const require = createRequire(import.meta.url);
export const HF_VERSION = "0.9.61";
const HF_ENV = { DO_NOT_TRACK: "1", HYPERFRAMES_NO_TELEMETRY: "1", HF_CLI_TELEMETRY_DISABLED: "1", HYPERFRAMES_SKIP_SKILLS: "1" };

// ───────────────────────── looks (each colour has one job; no navy void, no purple gradient, no glow)
export const LOOKS = {
  light: { ground: "#E8E5DE", groundInk: "#1C1C1E", groundMuted: "#6B6A66", chrome: "#FBFBFA", chromeInk: "#3A3A3C", chromeLine: "rgba(0,0,0,.09)", url: "#EFEEEB",
    card: "#FFFFFF", cardInk: "#141416", cardMuted: "#55565C", band: "#141416", bandInk: "#FFFFFF", accent: "#2457F5", shadow: "rgba(25,22,15,.28)", grain: 0.035 },
  dark: { ground: "#1E1E1F", groundInk: "#F4F4F2", groundMuted: "#A1A1A6", chrome: "#2C2C2E", chromeInk: "#D8D8DC", chromeLine: "rgba(255,255,255,.08)", url: "#3A3A3C",
    card: "#FFFFFF", cardInk: "#141416", cardMuted: "#55565C", band: "#F4F4F2", bandInk: "#141416", accent: "#4D7CFF", shadow: "rgba(0,0,0,.55)", grain: 0.03 },
};
export const ASPECTS = { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080], "4:5": [1080, 1350] };

// ───────────────────────── small utils
const r3 = (v) => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const words = (s) => String(s ?? "").replace(/\*\*|`/g, "").trim().split(/\s+/).filter(Boolean).length;
/** Reading time: 0.5 s + 0.3 s a word (HyperFrames motion rules), floor 1.6 s. */
export const readTime = (text) => Math.max(1.6, 0.5 + 0.3 * words(text));
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const rich = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b class="hl">$1</b>').replace(/`(.+?)`/g, "<code>$1</code>").replace(/\n/g, "<br>");
/** Split text into word spans (per-word reveals), keeping **bold** as accent words. */
function wordSpans(text, cls = "w") {
  const parts = [];
  String(text ?? "").split(/(\*\*.+?\*\*)/).forEach((chunk) => {
    const hl = /^\*\*(.+)\*\*$/.exec(chunk);
    (hl ? hl[1] : chunk).split(/(\s+)/).forEach((w) => {
      if (!w) return;
      if (/^\s+$/.test(w)) parts.push(" ");
      else parts.push(`<span class="${cls}${hl ? " hl" : ""}">${esc(w)}</span>`);
    });
  });
  return parts.join("");
}
const ease = { inOut2: (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2) };

// ───────────────────────── geometry
/**
 * Canvas layout: a browser window (chrome + recorded viewport) on a ground, with a caption band
 * under it when the edit has band items. Everything is in canvas pixels.
 */
export function layoutFor(W, H, rec, { band, chrome = true }) {
  const portrait = H > W * 1.1;
  const m = Math.round(Math.min(W, H) * (portrait ? 0.04 : 0.035));
  const bandH = band ? Math.round(H * (portrait ? 0.16 : 0.1)) : 0;
  const chromeH = chrome ? Math.round(Math.min(W, H) * 0.04) : 0;
  const availW = W - 2 * m, availH = H - 2 * m - bandH;
  const s = Math.min(availW / rec.w, (availH - chromeH) / rec.h);
  const cw = Math.round(rec.w * s), ch = Math.round(rec.h * s);
  const win = { x: Math.round((W - cw) / 2), y: Math.round(m + (availH - ch - chromeH) / 2), w: cw, h: ch + chromeH };
  const content = { x: win.x, y: win.y + chromeH, w: cw, h: ch, s };
  const bandRect = !band ? null : portrait
    ? { x: m, y: H - m - bandH, w: W - 2 * m, h: bandH }           // vertical: band pinned to the bottom, the camera fills the rest
    : { x: m, y: win.y + win.h + Math.round(m * 0.35), w: W - 2 * m, h: H - (win.y + win.h + Math.round(m * 0.35)) - Math.round(m * 0.6) };
  const radius = Math.round(Math.min(W, H) * 0.012);
  // the camera's view stops above the caption band: zoomed content never runs under captions
  const viewH = bandRect ? bandRect.y - Math.round(m * 0.25) : H;
  return { W, H, m, portrait, chromeH, win, content, band: bandRect, radius, viewH };
}

/** Camera state that frames a canvas-space box at zoom z, clamped so the frame never shows past the window. */
function frameBox(L, box, z) {
  const viewH = L.viewH;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  let tx = L.W / 2 - z * cx, ty = viewH / 2 - z * cy;
  const R = L.win;
  const fit = (t, lo, hi) => (lo <= hi ? clamp(t, lo, hi) : clamp(t, hi, lo));
  tx = fit(tx, L.W - z * (R.x + R.w), -z * R.x);
  ty = fit(ty, viewH - z * (R.y + R.h), -z * R.y);
  return { z: r3(z), x: r3(tx), y: r3(ty) };
}
const toCanvas = (L, b) => ({ x: L.content.x + b.x * L.content.s, y: L.content.y + b.y * L.content.s, w: b.w * L.content.s, h: b.h * L.content.s });
/** Zoom that fits a (canvas) box with breathing room, capped. */
function fitZoom(L, box, cap) {
  const z = Math.min(L.W / (box.w * 1.6 + 120), L.viewH / (box.h * 1.8 + 120));
  return clamp(z, 1, cap);
}

// ───────────────────────── the cut: clips on the output timeline
/**
 * Pieces (cuts / speed / freeze) → clips with output times. Speed-ups get eased ramps
 * (in and out at a middle rate) instead of a hard jump.
 */
function buildCut(duration, edit, R, { offset }) {
  const span = (e) => ({ ...e, start: clamp(R.time(e.start, 0), 0, duration), end: clamp(R.time(e.end, duration), 0, duration) });
  const cuts = (edit.cuts ?? []).map(span).filter((c) => c.end - c.start > 0.05);
  const speed = (edit.speed ?? []).map(span).filter((s) => s.end - s.start > 0.05);
  const freeze = (edit.freeze ?? []).map((f) => ({ ...f, at: clamp(R.time(f.at), 0, duration) }));
  const { pieces } = buildPieces(duration, { cuts, speed, freeze });
  const clips = [], freezes = [], ff = [], seams = [];
  let out = offset;
  pieces.forEach((p, i) => {
    const raw = p.end - p.start;
    if (p.speed > 2 && raw / p.speed > 1.2) {
      const mid = Math.max(1.5, (1 + p.speed) / 3), rampOut = 0.3, rampRaw = rampOut * mid;
      const parts = [[p.start, p.start + rampRaw, mid], [p.start + rampRaw, p.end - rampRaw, p.speed], [p.end - rampRaw, p.end, mid]];
      const ffStart = out;
      for (const [a, b, rate] of parts) { clips.push({ rawStart: a, rawEnd: b, rate, outStart: out, outEnd: out + (b - a) / rate }); out += (b - a) / rate; }
      if (p.badge !== false) ff.push({ start: ffStart, end: out, speed: p.speed });
    } else {
      clips.push({ rawStart: p.start, rawEnd: p.end, rate: p.speed, outStart: out, outEnd: out + raw / p.speed });
      if (p.speed > 1.5 && raw / p.speed > 0.8 && p.badge !== false) ff.push({ start: out, end: out + raw / p.speed, speed: p.speed });
      out += raw / p.speed;
    }
    if (p.freeze) { freezes.push({ raw: p.end, outStart: out, outEnd: out + p.freeze }); out += p.freeze; }
    const next = pieces[i + 1];
    if (next && Math.abs(next.start - p.end) > 0.05) seams.push(out); // a real cut: dip before it
  });
  const toOut = (t) => {
    for (const c of clips) if (t >= c.rawStart - 1e-6 && t <= c.rawEnd + 1e-6) return c.outStart + (t - c.rawStart) / c.rate;
    const next = clips.find((c) => c.rawStart > t); // inside a cut → where the video resumes
    return next ? next.outStart : (clips.at(-1)?.outEnd ?? offset);
  };
  return { clips, freezes, ff, seams, toOut, end: out };
}

// ───────────────────────── camera
/** Screen-Studio style auto shots: cluster actions close in time and space into one held zoom. */
function autoShots(events, auto, L) {
  const kinds = new Set(auto.kinds ?? ["click", "fill", "select"]);
  const acts = events.filter((e) => kinds.has(e.kind) && e.box).sort((a, b) => a.t - b.t);
  const shots = [];
  for (const e of acts) {
    const last = shots.at(-1);
    const c = { x: e.box.x + e.box.w / 2, y: e.box.y + e.box.h / 2 };
    const u = last ? { x: Math.min(last.box.x, e.box.x), y: Math.min(last.box.y, e.box.y) } : null;
    if (u) { u.w = Math.max(last.box.x + last.box.w, e.box.x + e.box.w) - u.x; u.h = Math.max(last.box.y + last.box.h, e.box.y + e.box.h) - u.y; }
    const near = last && Math.hypot(c.x - last.c.x, c.y - last.c.y) <= (auto.distance ?? 320);
    // a click that opens a dialog and the typing in it: one shot, if both still fit a real zoom
    const quickFollow = last && e.t - last.lastT <= 1.8 && fitZoom(L, toCanvas(L, u), 2.2) >= 1.3;
    if (last && e.t - last.lastT <= (auto.gap ?? 2.5) && (near || quickFollow)) {
      last.box = u; last.lastT = e.t; last.end = Math.max(last.end, (e.tEnd ?? e.t) + (auto.hold ?? 0.9)); last.c = c; last.ids.push(e.id);
      continue;
    }
    shots.push({ start: e.t - 0.35, end: (e.tEnd ?? e.t) + (auto.hold ?? 0.9), box: { ...e.box }, lastT: e.t, c, ids: [e.id], auto: true });
  }
  // a shot ends when the next action starts, so the camera follows it at once (e.g. into a dialog the click opened)
  shots.forEach((s, i) => { const n = shots[i + 1]; if (n && s.end > n.start - 0.1) s.end = Math.max(s.start + 1.0, n.start - 0.1); });
  for (const s of shots) if (s.end - s.start < 1.5 && !shots.some((n) => n !== s && n.start > s.start && n.start < s.start + 1.6)) s.end = s.start + 1.5;
  return shots.map((s) => ({ ...s, zoom: Math.min(auto.zoom ?? 1.7, fitZoom(L, toCanvas(L, s.box), auto.zoom ?? 1.7)) })).filter((s) => s.zoom >= 1.25);
}

/**
 * Shots (output time, content-space boxes) → camera tweens. Moves ease both ways (power2.inOut),
 * shots close together pan straight across, a shot follows the cursor out of its dead zone.
 */
function cameraTweens(shots, L, glides, opts) {
  const base = opts.base ?? { z: 1, x: 0, y: 0 };
  const tweens = []; const warnings = [];
  let cur = base, tCur = 0;
  const IN = opts.in ?? 0.9, OUT = opts.out ?? 0.75, PAN = 0.8;
  const go = (t0, t1, to, kind) => { if (t1 - t0 < 0.2) t1 = t0 + 0.2; tweens.push({ t0: r3(t0), t1: r3(t1), from: cur, to, kind }); cur = to; tCur = t1; };
  const sorted = [...shots].sort((a, b) => a.start - b.start);
  sorted.forEach((s, i) => {
    const cb = toCanvas(L, s.box);
    let z = s.zoom ?? fitZoom(L, cb, opts.cap ?? 2.2);
    if (z < 1.2 && !opts.portrait) {
      if (s.auto) return;
      z = 1.4; // a directed shot on a wide target (a row, a panel): a gentle push-in centred on it
      warnings.push(`zoom at ${s.start.toFixed(1)}s: target is wide, using a 1.4× push-in (give a smaller target or box for a closer shot)`);
    }
    const state = frameBox(L, cb, Math.max(z, base.z));
    if (s.end <= tCur + 0.3) return;
    const zoomed = cur.z > base.z + 0.01;
    if (zoomed && s.start - IN - tCur > OUT + 0.4) go(tCur, tCur + OUT, base, "out");
    const fromZoomed = cur.z > base.z + 0.01;
    const t0 = Math.max(tCur, s.start - (fromZoomed ? PAN : IN));
    go(t0, Math.max(s.start, t0 + 0.45), state, fromZoomed ? "pan" : "in");
    // follow: glides inside the shot that leave the central 60% of the view re-centre the camera
    if (opts.follow !== false) {
      for (const g of glides.filter((g) => g.t0 > tCur && g.t1 < s.end - 0.4)) {
        const p = toCanvas(L, { x: g.x1, y: g.y1, w: 1, h: 1 });
        const sx = cur.x + cur.z * p.x, sy = cur.y + cur.z * p.y;
        if (sx < L.W * 0.2 || sx > L.W * 0.8 || sy < L.viewH * 0.2 || sy > L.viewH * 0.8) go(Math.max(tCur, g.t0), Math.max(g.t1, g.t0 + 0.7), frameBox(L, p, cur.z), "follow");
      }
    }
    tCur = Math.max(tCur, s.end);
    const next = sorted[i + 1];
    if (!next || next.start - IN - tCur > OUT + 0.4) go(tCur, tCur + OUT, base, "out");
  });
  const at = (t) => {
    let st = base;
    for (const tw of tweens) {
      if (t >= tw.t1) { st = tw.to; continue; }
      if (t > tw.t0) { const p = ease.inOut2((t - tw.t0) / (tw.t1 - tw.t0)); return { z: tw.from.z + (tw.to.z - tw.from.z) * p, x: tw.from.x + (tw.to.x - tw.from.x) * p, y: tw.from.y + (tw.to.y - tw.from.y) * p }; }
      break;
    }
    return st;
  };
  const moving = (a, b) => tweens.filter((tw) => tw.t0 < b && tw.t1 > a);
  return { tweens, at, moving, warnings, base };
}

// ───────────────────────── scheduler (editing rules)
/** One line in the caption band at a time; chapters and lower-thirds outrank captions. */
function scheduleBand(items, notes) {
  const GAP = 0.14;
  const rank = { chapter: 3, lower: 2, caption: 1 };
  const strong = items.filter((i) => i.kind !== "caption").sort((a, b) => a.start - b.start);
  for (let i = 1; i < strong.length; i++) {
    const p = strong[i - 1], c = strong[i];
    if (c.start < p.end + GAP) { const d = p.end + GAP - c.start; c.start += d; c.end += d; notes.push(`${c.kind} "${c.text ?? c.title}" moved ${d.toFixed(1)}s later (band busy)`); }
  }
  const caps = items.filter((i) => i.kind === "caption").sort((a, b) => a.start - b.start);
  for (const c of caps) {
    for (const s of strong) {
      if (s.start - GAP <= c.start && s.end + GAP > c.start) c.start = s.end + GAP;            // starts under a chapter: wait
      else if (s.start > c.start && s.start < c.end + GAP) c.end = Math.min(c.end, s.start - GAP); // a chapter arrives: leave first
    }
  }
  for (let i = 0; i < caps.length - 1; i++) caps[i].end = Math.min(caps[i].end, caps[i + 1].start - GAP);
  for (const c of caps) c.end = Math.min(c.end, c.start + readTime(c.text) + 3); // a line read long ago leaves the screen
  const all = [...strong, ...caps].filter((c) => c.end - c.start > 0.3);
  for (const c of all) {
    const need = readTime(c.kind === "caption" ? c.text : `${c.title ?? ""} ${c.text ?? ""}`);
    if (c.end - c.start < need - 0.05) notes.push(`${c.kind} "${String(c.text ?? c.title).slice(0, 40)}" shows ${(c.end - c.start).toFixed(1)}s but needs ~${need.toFixed(1)}s to read (hold longer while recording, freeze, or shorten the text)`);
  }
  void rank;
  return all.sort((a, b) => a.start - b.start);
}

/** Callouts: one at a time, never during a camera move, after their spotlight. */
function scheduleCallouts(callouts, highlights, cam, notes) {
  const GAP = 0.15;
  const list = [...callouts].sort((a, b) => a.start - b.start);
  for (const c of list) {
    for (const tw of cam.moving(c.start, c.start + 0.01)) c.start = Math.max(c.start, tw.t1 - 0.12);            // enter as the camera settles
    const h = highlights.find((h) => Math.abs(h.start - c.start) < 0.4 && c.targetKey && h.targetKey === c.targetKey);
    if (h) c.start = Math.max(c.start, h.start + 0.3);                                                          // spotlight first
    for (const tw of cam.moving(c.start + 0.2, c.end)) if (tw.t0 > c.start) c.end = Math.min(c.end, tw.t0 - 0.05); // leave before the camera moves
  }
  for (let i = 1; i < list.length; i++) {
    const p = list[i - 1], c = list[i];
    if (c.start < p.end + GAP) {
      const pNeed = p.start + Math.min(readTime(`${p.title ?? ""} ${p.text}`), 2.5);
      if (c.start - GAP >= pNeed) p.end = c.start - GAP;
      else { const d = p.end + GAP - c.start; c.start += d; c.end += d; notes.push(`callout "${String(c.text).slice(0, 40)}" moved ${d.toFixed(1)}s later (one callout at a time)`); }
    }
  }
  return list.filter((c) => {
    if (c.end - c.start < 0.8) { notes.push(`callout "${String(c.text).slice(0, 40)}" dropped: no calm moment to show it (camera moving)`); return false; }
    return true;
  });
}

// ───────────────────────── sound effects (noise transients, no tones)
export const SFX_LENGTH = { click: 0.04, whoosh: [0.62, 0.54], pop: 0.07 };
export function ensureSfx(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const make = (name, filter, d) => {
    const file = path.join(dir, `${name}.wav`);
    if (fs.existsSync(file)) return file;
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `anoisesrc=d=${d}:c=white:a=0.8:r=48000:s=${name.length * 7}`, "-af", filter, "-ac", "2", file]);
    if (r.status !== 0) throw new Error(`sfx ${name}: ${String(r.stderr).slice(-300)}`);
    return file;
  };
  return {
    click: [
      make("click-a", "highpass=f=2200,lowpass=f=7000,afade=t=in:d=0.001,afade=t=out:st=0.003:d=0.03,volume=0.55", 0.04),
      make("click-b", "highpass=f=1800,lowpass=f=5200,afade=t=in:d=0.001,afade=t=out:st=0.002:d=0.035,volume=0.5", 0.045),
    ],
    whoosh: [
      make("whoosh-a", "bandpass=f=900:w=1.4,afade=t=in:d=0.28:curve=qsin,afade=t=out:st=0.3:d=0.32:curve=qsin,volume=1.6", 0.62),
      make("whoosh-b", "bandpass=f=1300:w=1.2,afade=t=in:d=0.22:curve=qsin,afade=t=out:st=0.24:d=0.3:curve=qsin,volume=1.5", 0.54),
    ],
    pop: [make("pop-a", "bandpass=f=1400:w=0.8,afade=t=in:d=0.002,afade=t=out:st=0.005:d=0.06,volume=1.2", 0.07)],
  };
}

// ───────────────────────── cursor + chrome glyphs
const CURSORS = {
  arrow: '<svg viewBox="0 0 32 32" width="32" height="32"><path d="M7 3.5v21.2l5.1-5 3.3 7.6 3.6-1.6-3.3-7.5h7.1z" fill="#111" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  pointer: '<svg viewBox="0 0 32 32" width="32" height="32"><path d="M11.2 15V6.6a1.9 1.9 0 0 1 3.8 0v6.9l.1-1.3a1.9 1.9 0 0 1 3.7.3v1.3a1.9 1.9 0 0 1 3.7.2v1.4a1.9 1.9 0 0 1 3.6.6v5.4c0 4.1-2.6 7.1-6.9 7.1h-1.8c-2.4 0-4-1-5.4-2.9L7.3 20a1.9 1.9 0 0 1 3-2.4z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  text: '<svg viewBox="0 0 32 32" width="32" height="32"><path d="M12 5h3l1 1 1-1h3M16 6v20M12 27h3l1-1 1 1h3" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><path d="M12 5h3l1 1 1-1h3M16 6v20M12 27h3l1-1 1 1h3" fill="none" stroke="#111" stroke-width="1.8" stroke-linecap="round"/></svg>',
};
const HOTSPOT = { arrow: [7, 3.5], pointer: [13, 5], text: [16, 16] };
const keyLabel = (k) => String(k).split("+").map((p) => ({ Control: "Ctrl", Meta: "⌘", Shift: "⇧", Alt: "⌥", Enter: "Enter ↵", Escape: "Esc", ArrowDown: "↓", ArrowUp: "↑", ArrowLeft: "←", ArrowRight: "→", Backspace: "⌫", Tab: "Tab ⇥", " ": "Space" }[p] ?? p));

// ───────────────────────── build the plan
/**
 * @returns { plan, html, notes, warnings, total, toOut }
 */
export function buildStudio(session, edit, { projectDir, sfx, assets }) {
  const R = makeResolver(session);
  const duration = session.duration;
  const rec = { w: session.width, h: session.height };
  const look = { ...(LOOKS[edit.look?.theme ?? "light"] ?? LOOKS.light), ...(edit.look?.colors ?? {}), ...(edit.look?.accent ? { accent: edit.look.accent } : {}), ...(edit.look?.ground ? { ground: edit.look.ground } : {}) };
  const [W, H] = edit.canvas ? [edit.canvas.width, edit.canvas.height] : (ASPECTS[edit.aspect ?? "16:9"] ?? ASPECTS["16:9"]);
  const notes = [], warnings = [];
  const span = (e) => ({ ...e, start: clamp(R.time(e.start, 0), 0, duration), end: clamp(R.time(e.end, duration), 0, duration) });

  // intro/outro timing
  const intro = edit.intro?.title ? edit.intro : null;
  const outro = edit.outro?.title ? edit.outro : null;
  const introSec = intro ? Math.max(intro.seconds ?? 0, Math.min(4.2, 1.2 + 0.07 * words(intro.title) + 0.22 * words(intro.title) + (intro.subtitle ? 0.18 * words(intro.subtitle) : 0) + 0.9)) : 0;
  const ENTER = 1.05;
  const offset = intro ? introSec - ENTER : 0;
  const cut = buildCut(duration, edit, R, { offset });
  const contentEnd = cut.end;
  const outroSec = outro ? Math.max(outro.seconds ?? 0, 1.2 + 0.3 * words(outro.title) + (outro.subtitle ? 0.25 * words(outro.subtitle) : 0) + 1.2) : 0;
  const total = r3(contentEnd + (outro ? 0.55 + outroSec : 0.4));
  const toOut = cut.toOut;
  const mapSpan = (e) => ({ ...e, start: r3(toOut(e.start)), end: r3(toOut(e.end)) });

  // band items
  const bandRaw = [];
  for (const c of (edit.captions ?? []).map(span)) if (c.text && c.end - c.start > 0.2) bandRaw.push({ kind: "caption", ...mapSpan(c) });
  // chapters: edit.chapters [{at, title, kicker, text, seconds}] or callouts with style "chapter"
  const chapterList = [
    ...(edit.chapters ?? []).map((c) => ({ ...c, start: c.at ?? c.start })),
    ...(edit.callouts ?? []).filter((c) => c.style === "chapter"),
  ];
  for (const c of chapterList) {
    const rs = R.time(c.start, 0);
    const s0 = toOut(rs);
    const need = Math.max(c.seconds ?? 0, readTime(`${c.kicker ?? ""} ${c.title ?? c.text}`) + 0.2);
    const re = c.end !== undefined ? R.time(c.end, rs) : rs;
    bandRaw.push({ kind: "chapter", start: r3(s0), end: r3(Math.max(toOut(re), s0 + need)), title: c.title ?? c.text, kicker: c.kicker, text: c.title ? c.text : undefined });
  }
  for (const c of (edit.callouts ?? []).filter((c) => c.style === "lower-third").map(span)) bandRaw.push({ kind: "lower", ...mapSpan(c), title: c.title ?? c.text, text: c.title ? c.text : undefined });
  const L = layoutFor(W, H, rec, { band: bandRaw.length > 0, chrome: edit.look?.chrome !== false && !(H > W * 1.1) });
  const landed = intro ? offset + ENTER + 0.45 : 0; // nothing in the band while the window is still flying in
  for (const b of bandRaw) if (b.start < landed) { const d = b.end - b.start; b.start = landed; b.end = Math.max(b.end, landed + Math.min(d, readTime(b.text ?? b.title) + 0.3)); }
  const band = scheduleBand(bandRaw.filter((b) => b.end > b.start), notes);

  // cursor path (content px, output time)
  const glides = (session.cursor ?? []).map((g) => ({ ...g, t0: r3(toOut(g.t0)), t1: r3(toOut(g.t1)) })).filter((g) => g.t1 > g.t0);
  const clicks = (session.events ?? []).filter((e) => e.click).map((e) => ({ t: r3(toOut(e.click.t)), x: e.click.x, y: e.click.y, style: e.cursorStyle ?? "pointer", id: e.id }));
  const arrivals = (session.events ?? []).filter((e) => e.box && e.cursorStyle).map((e) => ({ t: r3(toOut(e.click?.t ?? e.t)), style: e.cursorStyle }));

  // camera
  const portrait = H > W * 1.1;
  const directed = (edit.zooms ?? []).map((z) => ({ ...span(z), box: R.box(z) })).filter((z) => z.end - z.start > 0.2);
  let shots = directed.map((z) => ({ ...z, start: toOut(z.start), end: toOut(z.end), targetKey: z.target ?? JSON.stringify(z.box) }));
  const auto = { enabled: portrait, zoom: portrait ? 2.2 : 1.7, ...(edit.autoZoom ?? {}) };
  if (auto.enabled) {
    const autos = autoShots(session.events ?? [], auto, L).map((s) => ({ ...s, start: toOut(s.start), end: toOut(s.end) }));
    shots.push(...autos.filter((a) => !shots.some((d) => a.start < d.end + 0.5 && a.end > d.start - 0.5)));
  }
  shots = shots.filter((s) => s.start >= offset - 0.01 && s.start < contentEnd);
  let base = { z: 1, x: 0, y: 0 };
  if (portrait) {
    const zb = clamp((L.viewH - L.m) / L.content.h, 1, 2.6);
    base = frameBox(L, L.content, zb);
  }
  const camOpts = { base, follow: edit.camera?.follow, cap: edit.camera?.maxZoom ?? 2.2, portrait };
  let cam = cameraTweens(shots, L, glides, camOpts);
  // a callout / spotlight whose target is out of the camera's view gets a shot that brings it in
  const inView = (b, t) => {
    const c = cam.at(t), x = c.x + c.z * (L.content.x + b.x * L.content.s), y = c.y + c.z * (L.content.y + b.y * L.content.s);
    return x >= 0 && y >= 0 && x + b.w * L.content.s * c.z <= L.W && y + b.h * L.content.s * c.z <= L.viewH;
  };
  const extra = [];
  for (const e of [...(edit.callouts ?? []), ...(edit.highlights ?? [])]) {
    let box = null; try { if (e.target || e.box) box = R.box(e); } catch { /* none */ }
    if (!box || ["chapter", "lower-third"].includes(e.style)) continue;
    const st = toOut(R.time(e.start, 0)), en = toOut(R.time(e.end, duration));
    if (!inView(box, st + 0.1) || !inView(box, (st + en) / 2)) extra.push({ start: st, end: en, box, zoom: Math.max(cam.at(st).z, portrait ? base.z : 1.3), targetKey: e.target });
  }
  if (extra.length) {
    shots = [...shots.filter((sh) => !extra.some((x) => sh.start < x.end && sh.end > x.start - 0.5)), ...extra];
    cam = cameraTweens(shots, L, glides, camOpts);
  }
  warnings.push(...cam.warnings);

  // highlights (content px) and callouts
  const highlights = (edit.highlights ?? []).map((h) => ({ ...span(h), box: R.box(h), targetKey: h.target ?? JSON.stringify(h.box) })).map(mapSpan)
    .map((h) => { for (const tw of cam.moving(h.start, h.start + 0.01)) if (tw.kind !== "out") h.start = Math.max(h.start, tw.t0 + 0.25); return h; })
    .filter((h) => h.end - h.start > 0.4);
  const calloutsIn = (edit.callouts ?? []).filter((c) => !["chapter", "lower-third"].includes(c.style ?? "note")).map(span).map(mapSpan).map((c) => {
    let box = null; try { if (c.target || c.box) box = R.box(c); } catch { /* free-floating */ }
    return { ...c, style: c.style ?? "note", box, targetKey: c.target ?? (c.box ? JSON.stringify(c.box) : null) };
  });
  const callouts = scheduleCallouts(calloutsIn, highlights, cam, notes);

  // keys HUD
  const keys = edit.keys === false ? [] : (session.events ?? []).filter((e) => e.kind === "press").map((e) => ({ start: r3(toOut(e.t)), end: r3(toOut(e.t) + 1.3), label: keyLabel(e.label) }));
  for (let i = 1; i < keys.length; i++) if (keys[i].start < keys[i - 1].end) keys[i - 1].end = keys[i].start - 0.05;

  // pages (URL in the chrome)
  const pages = (session.pages ?? []).map((p) => ({ ...p, start: r3(toOut(p.t)) }));
  const urlSegments = pages.map((p, i) => ({ url: p.url, start: i === 0 ? 0 : p.start, end: i < pages.length - 1 ? pages[i + 1].start : total })).filter((u) => u.end > u.start);

  // audio
  const sound = { clicks: true, whoosh: true, pops: true, ...(edit.sound ?? {}) };
  const audio = [];
  if (sound.clicks && sfx) clicks.forEach((c, i) => audio.push({ src: sfx.click[i % sfx.click.length], start: c.t + 1 / 30, volume: 0.5, length: SFX_LENGTH.click }));
  if (sound.whoosh && sfx) {
    if (intro) audio.push({ src: sfx.whoosh[0], start: offset - 0.12, volume: 0.35, length: SFX_LENGTH.whoosh[0] });
    if (outro) audio.push({ src: sfx.whoosh[1], start: contentEnd - 0.05, volume: 0.32, length: SFX_LENGTH.whoosh[1] });
  }
  if (sound.pops && sfx) callouts.filter((c) => c.style === "badge").forEach((c) => audio.push({ src: sfx.pop[0], start: c.start + 0.05, volume: 0.45, length: SFX_LENGTH.pop }));
  const music = edit.music?.file ? { src: edit.music.file, volume: edit.music.volume ?? 0.14, fadeOut: edit.music.fadeOut ?? 2.5 } : null;

  const plan = {
    W, H, fps: edit.fps ?? 30, total, offset: r3(offset), introSec: r3(introSec), contentEnd: r3(contentEnd), enter: ENTER,
    rec, scale: session.scale ?? 1, L, look, intro, outro, outroSec: r3(outroSec),
    clips: cut.clips.map((c) => ({ ...c, rawStart: r3(c.rawStart), rawEnd: r3(c.rawEnd), outStart: r3(c.outStart), outEnd: r3(c.outEnd) })),
    freezes: cut.freezes, ff: cut.ff, seams: cut.seams,
    camera: { base: cam.base, tweens: cam.tweens },
    cursor: { glides, clicks, arrivals, hidden: edit.cursor?.hide === true, size: edit.cursor?.size ?? 1, start: glides[0] ? { x: glides[0].x0, y: glides[0].y0 } : { x: rec.w / 2, y: rec.h / 2 } },
    highlights, callouts, band, keys, urlSegments,
    motionBlur: Boolean(edit.motionBlur),
    hideCaptions: edit.burnCaptions === false, // same layout and timing, captions delivered as .srt only
  };
  const html = renderHtml(plan, { assets, audio, music });
  return { plan, html, notes, warnings, total, toOut, layout: L };
}

// ───────────────────────── HTML
function renderHtml(plan, { assets, audio, music }) {
  const { W, H, L, look, total } = plan;
  const fps = plan.fps;
  const clip = (id, start, dur, extra = "", inner = "", tag = "div") => {
    const m = /class="([^"]*)"/.exec(extra);
    const cls = ["clip", ...(m ? m[1].split(/\s+/).filter((c) => c && c !== "clip") : [])].join(" ");
    return `<${tag} id="${id}" class="${cls}" data-start="${r3(start)}" data-duration="${r3(Math.max(0.04, dur))}" ${extra.replace(/class="[^"]*"/, "").trim()}>${inner}</${tag}>`;
  };
  const s = L.content.s;
  const grain = look.grain ? `url("data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' seed='7' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 ${look.grain} 0'/></filter><rect width='100%' height='100%' filter='url(#n)'/></svg>`)}")` : "none";

  const videos = plan.clips.map((c, i) => clip(`v${i}`, c.outStart, c.outEnd - c.outStart,
    `data-media-start="${r3(c.rawStart)}" ${c.rate !== 1 ? `data-playback-rate="${r3(c.rate)}"` : ""} data-track-index="0" muted playsinline src="${assets.video}" style="position:absolute;left:0;top:0;width:${plan.rec.w}px;height:${plan.rec.h}px"`, "", "video"));
  const stills = [...plan.freezes.map((f, i) => clip(`fz${i}`, f.outStart, f.outEnd - f.outStart, `src="${assets.freezes[i]}" data-track-index="0" style="position:absolute;left:0;top:0;width:${plan.rec.w}px;height:${plan.rec.h}px"`, "", "img"))];
  if (assets.first && plan.offset > 0) stills.push(clip("head", 0, plan.offset + 0.05, `src="${assets.first}" data-track-index="0" style="position:absolute;left:0;top:0;width:${plan.rec.w}px;height:${plan.rec.h}px"`, "", "img"));
  if (assets.last) stills.push(clip("tail", plan.contentEnd - 0.02, total - plan.contentEnd + 0.02, `src="${assets.last}" data-track-index="0" style="position:absolute;left:0;top:0;width:${plan.rec.w}px;height:${plan.rec.h}px"`, "", "img"));
  const spots = plan.highlights.map((h, i) => clip(`hl${i}`, h.start, h.end - h.start, `data-layout-allow-overflow data-layout-allow-overlap style="position:absolute;inset:0;overflow:hidden"`,
    `<div class="spot ${h.style === "outline" ? "outline" : ""}" style="left:${h.box.x - (h.padding ?? 8)}px;top:${h.box.y - (h.padding ?? 8)}px;width:${h.box.w + 2 * (h.padding ?? 8)}px;height:${h.box.h + 2 * (h.padding ?? 8)}px"></div>`));
  const dips = plan.seams.map((t, i) => clip(`dip${i}`, Math.max(0, t - 0.12), 0.12, `style="position:absolute;inset:0;background:#000;opacity:.4"`));
  const urls = plan.urlSegments.map((u, i) => clip(`url${i}`, u.start, u.end - u.start, `class="clip urltext"`, esc(u.url.replace(/^https?:\/\//, "").replace(/^file:\/\/.*\//, ""))));
  const ffs = plan.ff.map((f, i) => clip(`ff${i}`, f.start, f.end - f.start, `class="clip ffwrap"`, `<span class="ff"><svg width="22" height="14" viewBox="0 0 26 18"><path d="M0 0l12 9-12 9zM13 0l13 9-13 9z" fill="currentColor"/></svg>${f.speed}×</span>`));

  const callouts = plan.callouts.map((c, i) => {
    const body = c.style === "badge" ? `<div class="badge">${rich(c.text)}</div>`
      : `<div class="card">${c.title ? `<div class="ct">${rich(c.title)}</div>` : ""}<div class="cb">${rich(c.text)}</div></div>`;
    return clip(`co${i}`, c.start, c.end - c.start, `data-layout-allow-overlap style="position:absolute;left:0;top:0"`, `<div class="cwrap">${body}</div>`);
  });
  const wires = plan.callouts.map((c, i) => c.box ? clip(`wr${i}`, c.start, c.end - c.start, `data-layout-allow-overflow data-layout-allow-overlap style="position:absolute;inset:0;pointer-events:none"`,
    `<svg width="${W}" height="${H}" style="position:absolute;left:0;top:0;overflow:visible"><path class="wire" d="M0 0" fill="none"/><circle class="dot" r="6" cx="-20" cy="-20"/></svg>`) : "").filter(Boolean);
  const bandHtml = plan.band.map((b, i) => {
    if (b.kind === "caption") return clip(`bd${i}`, b.start, b.end - b.start, `class="clip bandslot"`, `<div class="cap">${rich(b.text)}</div>`);
    if (b.kind === "chapter") return clip(`bd${i}`, b.start, b.end - b.start, `class="clip bandslot"`, `<div class="chap">${b.kicker ? `<span class="kick">${esc(b.kicker)}</span>` : ""}<span class="ctitle">${wordSpans(b.title)}</span>${b.text ? `<span class="csub">${esc(b.text)}</span>` : ""}</div>`);
    return clip(`bd${i}`, b.start, b.end - b.start, `class="clip bandslot left"`, `<div class="lower"><span class="ltitle">${wordSpans(b.title, "lw")}</span>${b.text ? `<span class="lsub">${esc(b.text)}</span>` : ""}</div>`);
  });
  const keysHtml = plan.keys.map((k, i) => clip(`ky${i}`, k.start, k.end - k.start, `class="clip keyslot"`, `<div class="keys">${k.label.map((x) => `<kbd>${esc(x)}</kbd>`).join("")}</div>`));
  const introHtml = plan.intro ? clip("intro", 0, plan.introSec, `class="clip titleslot" data-hold`,
    `<div class="tblock">${plan.intro.kicker ? `<div class="tkick">${esc(plan.intro.kicker)}</div>` : ""}<h1 class="ttitle">${wordSpans(plan.intro.title, "tw")}</h1>${plan.intro.subtitle ? `<p class="tsub">${esc(plan.intro.subtitle)}</p>` : ""}${plan.intro.footer ? `<p class="tfoot">${esc(plan.intro.footer)}</p>` : ""}</div>`) : "";
  const outroHtml = plan.outro ? clip("outro", plan.contentEnd + 0.3, total - plan.contentEnd - 0.3, `class="clip titleslot" data-hold`,
    `<div class="tblock">${plan.outro.kicker ? `<div class="tkick">${esc(plan.outro.kicker)}</div>` : ""}<h1 class="ttitle">${wordSpans(plan.outro.title, "tw")}</h1>${plan.outro.subtitle ? `<p class="tsub">${esc(plan.outro.subtitle)}</p>` : ""}${plan.outro.footer ? `<p class="tfoot">${esc(plan.outro.footer)}</p>` : ""}</div>`) : "";
  const audioHtml = [
    ...audio.map((a, i) => `<audio id="sfx${i}" class="clip" src="${a.src}" data-start="${r3(Math.max(0, a.start))}" data-duration="${r3(a.length ?? 0.5)}" data-volume="${a.volume}" data-track-index="5"></audio>`),
    ...(music ? [`<audio id="music" class="clip" src="${music.src}" data-start="0" data-duration="${r3(total)}" data-volume="${music.volume}" data-fade-in="1" data-fade-out="${music.fadeOut}" data-track-index="6"></audio>`] : []),
  ];

  const cursorHtml = plan.cursor.hidden ? "" : `<div id="cpos" style="position:absolute;left:0;top:0;width:0;height:0;z-index:30"><div id="cscale"><div id="cpress">
    ${Object.entries(CURSORS).map(([k, svg]) => `<div class="cur cur-${k}" style="left:${-HOTSPOT[k][0]}px;top:${-HOTSPOT[k][1]}px">${svg}</div>`).join("")}</div></div></div>`;
  const U = Math.min(W, H); // type and spacing scale with the short side
  const fontScale = H > W * 1.1 ? 1.3 : 1;
  const css = `
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${W}px;height:${H}px;overflow:hidden;background:${look.ground}}
body{font-family:"Inter",sans-serif;-webkit-font-smoothing:antialiased;color:${look.groundInk}}
#ground{position:absolute;inset:0;background:${look.ground};background-image:${grain}, radial-gradient(120% 90% at 50% 0%, rgba(255,255,255,${look === LOOKS.dark ? 0.04 : 0.35}), transparent 60%)}
#view{position:absolute;left:0;top:0;width:${W}px;height:${L.viewH}px;overflow:hidden}
#world{position:absolute;left:0;top:0;width:${W}px;height:${H}px;transform-origin:0 0}
#win{position:absolute;left:${L.win.x}px;top:${L.win.y}px;width:${L.win.w}px;height:${L.win.h}px;border-radius:${L.radius}px;overflow:hidden;background:${look.chrome};
  box-shadow:0 1px 2px rgba(0,0,0,.08),0 ${Math.round(U * 0.012)}px ${Math.round(U * 0.03)}px -${Math.round(U * 0.008)}px ${look.shadow},0 ${Math.round(U * 0.04)}px ${Math.round(U * 0.08)}px -${Math.round(U * 0.03)}px ${look.shadow},0 0 0 1px ${look.chromeLine}}
#chrome{position:absolute;left:0;top:0;width:100%;height:${L.chromeH}px;display:flex;align-items:center;gap:${Math.round(L.chromeH * 0.22)}px;padding:0 ${Math.round(L.chromeH * 0.4)}px;border-bottom:1px solid ${look.chromeLine};background:${look.chrome}}
.tl{width:${Math.round(L.chromeH * 0.27)}px;height:${Math.round(L.chromeH * 0.27)}px;border-radius:50%}
#urlbar{position:relative;flex:0 1 ${Math.round(L.win.w * 0.46)}px;margin:0 auto;height:${Math.round(L.chromeH * 0.62)}px;border-radius:${Math.round(L.chromeH * 0.18)}px;background:${look.url};overflow:hidden}
.urltext{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:${Math.round(L.chromeH * 0.34)}px;color:${look.chromeInk};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 14px}
.ffwrap{position:absolute;right:${Math.round(L.chromeH * 0.4)}px;top:0;height:${L.chromeH}px;display:flex;align-items:center}
.ff{display:inline-flex;align-items:center;gap:6px;font-weight:700;font-size:${Math.round(L.chromeH * 0.36)}px;color:${look.accent}}
#content{position:absolute;left:0;top:${L.chromeH}px;width:${plan.rec.w}px;height:${plan.rec.h}px;transform:scale(${s});transform-origin:0 0;overflow:hidden;background:#fff}
.spot{position:absolute;border-radius:12px;box-shadow:0 0 0 4000px rgba(10,10,12,.5),inset 0 0 0 2px rgba(255,255,255,.9)}
.spot.outline{box-shadow:inset 0 0 0 3px ${look.accent},0 0 0 4px ${look.accent}33}
.cur{position:absolute;width:32px;height:32px;opacity:0}
.cur svg{display:block;filter:drop-shadow(0 2px 2.5px rgba(0,0,0,.35))}
#cpos .cur-arrow{opacity:1}
.cwrap{position:absolute;left:0;top:0}
.card{width:max-content;max-width:${Math.round(460 * fontScale)}px;padding:${Math.round(U * 0.017)}px ${Math.round(U * 0.021)}px;border-radius:${Math.round(U * 0.015)}px;background:${look.card};color:${look.cardInk};
  font-size:${Math.round(U * 0.026 * fontScale)}px;line-height:1.38;box-shadow:0 1px 2px rgba(0,0,0,.1),0 ${Math.round(U * 0.012)}px ${Math.round(U * 0.032)}px rgba(0,0,0,.2);border:1px solid rgba(0,0,0,.06)}
.ct{font-weight:700;color:${look.accent};margin-bottom:${Math.round(U * 0.004)}px}
.cb .hl,.cap .hl{color:${look.accent};font-weight:700}
.badge{display:inline-flex;align-items:center;gap:8px;padding:${Math.round(U * 0.009)}px ${Math.round(U * 0.015)}px;border-radius:${Math.round(U * 0.011)}px;background:${look.accent};color:#fff;font-weight:700;font-size:${Math.round(U * 0.024 * fontScale)}px;box-shadow:0 ${Math.round(U * 0.008)}px ${Math.round(U * 0.022)}px rgba(0,0,0,.22)}
code{font-family:"JetBrains Mono",monospace;font-size:.9em;background:rgba(0,0,0,.06);padding:0 .25em;border-radius:4px}
.wire{stroke:${look.accent};stroke-width:2.5;stroke-linecap:round}
.dot{fill:${look.accent};stroke:#fff;stroke-width:2.5}
.bandslot{position:absolute;left:${L.band?.x ?? 0}px;top:${L.band?.y ?? 0}px;width:${L.band?.w ?? 0}px;height:${L.band?.h ?? 0}px;display:flex;align-items:center;justify-content:center;text-align:center}
.bandslot.left{justify-content:flex-start;text-align:left}
.cap{display:inline-block;max-width:${Math.round(W * 0.78)}px;padding:${Math.round(U * 0.011)}px ${Math.round(U * 0.022)}px;border-radius:${Math.round(U * 0.012)}px;background:${look.band};color:${look.bandInk};font-weight:600;font-size:${Math.round(U * 0.031 * fontScale)}px;line-height:1.3;letter-spacing:-.005em}
.chap{display:flex;align-items:baseline;gap:${Math.round(U * 0.016)}px;color:${look.groundInk}}
.kick{font-weight:700;font-size:${Math.round(U * 0.024 * fontScale)}px;color:${look.accent}}
.ctitle{font-weight:800;font-size:${Math.round(U * 0.044 * fontScale)}px;letter-spacing:-.02em}
.csub{font-size:${Math.round(U * 0.024 * fontScale)}px;color:${look.groundMuted}}
.w,.tw,.lw{display:inline-block}
.w.hl,.tw.hl,.lw.hl{color:${look.accent}}
${plan.hideCaptions ? ".cap{display:none!important}" : ""}
.lower{display:flex;flex-direction:column;gap:2px;padding-left:${L.win.x - (L.band?.x ?? 0)}px}
.ltitle{font-weight:800;font-size:${Math.round(U * 0.034 * fontScale)}px;letter-spacing:-.015em;color:${look.groundInk}}
.lsub{font-size:${Math.round(U * 0.022 * fontScale)}px;color:${look.groundMuted}}
.keyslot{position:absolute;left:${L.content.x + Math.round(U * 0.02)}px;top:${L.content.y + L.content.h - Math.round(U * 0.075)}px;width:${Math.round(W * 0.4)}px;height:${Math.round(U * 0.06)}px}
.keys{display:flex;gap:8px}
kbd{font-family:"Inter",sans-serif;font-weight:600;font-size:${Math.round(U * 0.022 * fontScale)}px;padding:${Math.round(U * 0.006)}px ${Math.round(U * 0.012)}px;border-radius:${Math.round(U * 0.008)}px;background:#fff;color:#141416;border:1px solid rgba(0,0,0,.14);box-shadow:0 2px 0 rgba(0,0,0,.14),0 6px 16px rgba(0,0,0,.18)}
.titleslot{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
.tblock{max-width:${Math.round(W * (H > W ? 0.86 : 0.72))}px;text-align:${H > W ? "left" : "left"}}
.tkick{font-weight:700;font-size:${Math.round(U * 0.024 * fontScale)}px;color:${look.accent};margin-bottom:${Math.round(U * 0.018)}px}
.ttitle{font-weight:800;font-size:${Math.round(U * 0.072 * (H > W ? 1.15 : 1))}px;line-height:1.08;letter-spacing:-.03em;color:${look.groundInk}}
.tsub{margin-top:${Math.round(U * 0.024)}px;font-size:${Math.round(U * 0.03 * fontScale)}px;line-height:1.4;color:${look.groundMuted};max-width:${Math.round(W * 0.6)}px}
.tfoot{margin-top:${Math.round(U * 0.03)}px;font-size:${Math.round(U * 0.019 * fontScale)}px;color:${look.groundMuted}}
`;
  return `<!doctype html>
<html lang="vi" data-resolution="${W > H ? "landscape" : W < H ? "portrait" : "square"}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=${W}, height=${H}" />
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="${W}" data-height="${H}" data-fps="${fps}"${plan.motionBlur ? ' data-motion-blur="on"' : ""}>
  <div id="ground"></div>
  <div id="view" data-layout-allow-overflow data-layout-allow-overlap><div id="world" data-layout-allow-overflow data-layout-allow-overlap>
    <div id="win" data-layout-allow-overflow>
      <div id="chrome"><span class="tl" style="background:#FF5F57"></span><span class="tl" style="background:#FEBC2E"></span><span class="tl" style="background:#28C840"></span>
        <div id="urlbar">${urls.join("")}</div>${ffs.join("")}</div>
      <div id="content" data-layout-allow-overflow data-layout-allow-overlap>
        ${videos.join("\n        ")}
        ${stills.join("\n        ")}
        ${spots.join("\n        ")}
        ${dips.join("\n        ")}
        ${cursorHtml}
      </div>
    </div>
  </div></div>
  ${wires.join("\n  ")}
  ${callouts.join("\n  ")}
  ${keysHtml.join("\n  ")}
  ${bandHtml.join("\n  ")}
  ${introHtml}
  ${outroHtml}
  ${audioHtml.join("\n  ")}
</div>
<script id="plan" type="application/json">${JSON.stringify(plan).replace(/</g, "\\u003c")}</script>
<script>
${RUNTIME}
</script>
</body>
</html>`;
}

// ───────────────────────── page runtime (timeline + placement), runs inside HyperFrames
const RUNTIME = String.raw`
(async () => {
  const P = JSON.parse(document.getElementById("plan").textContent);
  const L = P.L;
  const tl = gsap.timeline({ paused: true });
  if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (e) {} }
  const q = (s) => document.querySelector(s);
  const inOut = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
  const camAt = (t) => {
    let st = P.camera.base;
    for (const tw of P.camera.tweens) {
      if (t >= tw.t1) { st = tw.to; continue; }
      if (t > tw.t0) { const p = inOut((t - tw.t0) / (tw.t1 - tw.t0)); return { z: tw.from.z + (tw.to.z - tw.from.z) * p, x: tw.from.x + (tw.to.x - tw.from.x) * p, y: tw.from.y + (tw.to.y - tw.from.y) * p }; }
      break;
    }
    return st;
  };
  const s = L.content.s;
  // content px → canvas px through the camera at time t
  const project = (b, t) => { const c = camAt(t); return { x: c.x + c.z * (L.content.x + b.x * s), y: c.y + c.z * (L.content.y + b.y * s), w: b.w * s * c.z, h: b.h * s * c.z }; };

  // ── intro: title words blur in, window carried in from below
  gsap.set("#world", { x: P.camera.base.x, y: P.camera.base.y, scale: P.camera.base.z, transformOrigin: "0 0" });
  if (P.intro) {
    const ws = gsap.utils.toArray("#intro .tw");
    // frame 0 is the social thumbnail: the kicker and first word are already there
    tl.fromTo(ws.slice(1), { opacity: 0, filter: "blur(10px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.16, stagger: 0.07, ease: "power2.out" }, 0.05);
    const after = 0.05 + ws.length * 0.07 + 0.2;
    if (q("#intro .tsub")) tl.fromTo("#intro .tsub", { opacity: 0, filter: "blur(8px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.2, ease: "power2.out" }, after);
    if (q("#intro .tfoot")) tl.fromTo("#intro .tfoot", { opacity: 0 }, { opacity: 1, duration: 0.3, ease: "power2.out" }, after + 0.25);
    const out = P.introSec - P.enter;
    tl.to(["#intro .tkick", "#intro .tsub", "#intro .tfoot"].filter(q), { opacity: 0, filter: "blur(6px)", duration: 0.18, ease: "power3.in" }, out - 0.05);
    tl.to(ws, { opacity: 0, filter: "blur(8px)", duration: 0.16, stagger: 0.025, ease: "power3.in" }, out);
    tl.fromTo("#win", { y: L.H * 0.09, scale: 0.9, opacity: 0, filter: "blur(10px)", transformOrigin: "50% 60%" },
      { y: 0, scale: 1, opacity: 1, filter: "blur(0px)", duration: P.enter + 0.2, ease: "expo.out" }, out + 0.22 + ws.length * 0.025);
  }
  // ── outro: window leaves as one smooth move, closing line lands
  if (P.outro) {
    tl.to("#win", { scale: 0.92, opacity: 0, filter: "blur(10px)", y: -L.H * 0.03, duration: 0.5, ease: "power3.in", transformOrigin: "50% 50%" }, P.contentEnd);
    const ws = gsap.utils.toArray("#outro .tw");
    const t0 = P.contentEnd + 0.4;
    if (q("#outro .tkick")) tl.fromTo("#outro .tkick", { opacity: 0 }, { opacity: 1, duration: 0.3 }, t0);
    tl.fromTo(ws, { opacity: 0, filter: "blur(10px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.16, stagger: 0.07, ease: "power2.out" }, t0 + 0.1);
    const after = t0 + 0.1 + ws.length * 0.07 + 0.15;
    if (q("#outro .tsub")) tl.fromTo("#outro .tsub", { opacity: 0, filter: "blur(8px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.2 }, after);
    if (q("#outro .tfoot")) tl.fromTo("#outro .tfoot", { opacity: 0 }, { opacity: 1, duration: 0.3 }, after + 0.25);
  }

  // ── camera (world) + cursor size compensation (stays legible, never giant)
  // displayed cursor ≈ 32px × z^0.45 on the canvas, whatever the content scale
  const comp = (z) => Math.pow(z, -0.55) * P.cursor.size / s;
  if (q("#cscale")) gsap.set("#cscale", { scale: comp(P.camera.base.z), transformOrigin: "0 0" });
  for (const tw of P.camera.tweens) {
    tl.to("#world", { x: tw.to.x, y: tw.to.y, scale: tw.to.z, duration: tw.t1 - tw.t0, ease: "power2.inOut" }, tw.t0);
    if (q("#cscale")) tl.to("#cscale", { scale: comp(tw.to.z), duration: tw.t1 - tw.t0, ease: "power2.inOut" }, tw.t0);
  }

  // ── cursor: glides as eased moves, style changes on arrival, press squash on click
  if (q("#cpos")) {
    gsap.set("#cpos", { x: P.cursor.start.x, y: P.cursor.start.y });
    tl.fromTo("#cpos", { opacity: 0 }, { opacity: 1, duration: 0.3 }, Math.max(0, P.offset + 0.2));
    for (const g of P.cursor.glides) {
      tl.fromTo("#cpos", { x: g.x0, y: g.y0 }, { x: g.x1, y: g.y1, duration: Math.max(0.12, g.t1 - g.t0), ease: "power2.inOut", immediateRender: false }, g.t0);
      tl.set(".cur", { opacity: 0 }, g.t0 + 0.06); tl.set(".cur-arrow", { opacity: 1 }, g.t0 + 0.06);
    }
    for (const a of P.cursor.arrivals) { tl.set(".cur", { opacity: 0 }, a.t - 0.12); tl.set(".cur-" + (a.style === "text" ? "text" : a.style === "default" ? "arrow" : "pointer"), { opacity: 1 }, a.t - 0.12); }
    for (const c of P.cursor.clicks) {
      tl.to("#cpress", { scale: 0.82, duration: 0.07, ease: "power2.out", transformOrigin: "0 0" }, c.t - 0.02);
      tl.to("#cpress", { scale: 1, duration: 0.2, ease: "power2.out" }, c.t + 0.06);
    }
    tl.to("#cpos", { opacity: 0, duration: 0.2 }, P.contentEnd - 0.2);
  }

  // ── spotlights: fade in after the camera started, leave fast
  P.highlights.forEach((h, i) => {
    const el = q("#hl" + i + " .spot"), d = h.end - h.start;
    tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: Math.min(0.35, d / 3), ease: "power2.out" }, h.start);
    tl.to(el, { opacity: 0, duration: Math.min(0.2, d / 4), ease: "power3.in" }, h.end - Math.min(0.2, d / 4));
  });

  // ── callouts: measure, place beside the target on the side that overlaps least, connect
  const placed = [];
  const area = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inflate = (b, d) => ({ x: b.x - d, y: b.y - d, w: b.w + 2 * d, h: b.h + 2 * d });
  const cursorAt = (t) => { let p = P.cursor.start; for (const g of P.cursor.glides) { if (t >= g.t1) p = { x: g.x1, y: g.y1 }; else if (t > g.t0) { const k = inOut((t - g.t0) / (g.t1 - g.t0)); return { x: g.x0 + (g.x1 - g.x0) * k, y: g.y0 + (g.y1 - g.y0) * k }; } } return p; };
  const bandAt = (t) => P.band.some((b) => b.start < t + 0.5 && b.end > t) && L.band ? L.band : null;
  const M = Math.round(Math.min(L.W, L.H) * 0.03);
  P.callouts.forEach((c, i) => {
    const wrap = q("#co" + i + " .cwrap"), inner = wrap.firstElementChild;
    const r = inner.getBoundingClientRect();
    const w = r.width, h = r.height;
    const tPlace = c.start + 0.05;
    let x, y, side = "free", target = null;
    const obstacles = [];
    const band = bandAt(tPlace); if (band) obstacles.push({ b: band, k: 3 });
    for (const p of placed) if (p.start < c.end && p.end > c.start) obstacles.push({ b: p.rect, k: 4 });
    const cur = project({ ...cursorAt(tPlace), w: 1, h: 1 }, tPlace); obstacles.push({ b: inflate({ x: cur.x - 4, y: cur.y - 4, w: 40, h: 46 }, 6), k: 2 });
    const frame = { x: M, y: M, w: L.W - 2 * M, h: L.viewH - 2 * M };
    if (c.box) {
      target = project(c.box, tPlace);
      obstacles.push({ b: inflate(target, 14), k: 6 });
      const g = Math.round(L.H * 0.05);
      const cy = target.y + target.h / 2 - h / 2, cx = target.x + target.w / 2 - w / 2;
      const cands = [
        ["right", target.x + target.w + g, cy], ["left", target.x - g - w, cy],
        ["below", cx, target.y + target.h + g], ["above", cx, target.y - g - h],
        ["right-low", target.x + target.w + g, target.y + target.h + g * 0.4], ["left-low", target.x - g - w, target.y + target.h + g * 0.4],
        ["right-high", target.x + target.w + g, target.y - h - g * 0.4], ["left-high", target.x - g - w, target.y - h - g * 0.4],
      ];
      let best = null;
      for (const [sd, cx0, cy0] of cands) {
        const nx = Math.min(Math.max(cx0, frame.x), frame.x + frame.w - w), ny = Math.min(Math.max(cy0, frame.y), frame.y + frame.h - h);
        const rect = { x: nx, y: ny, w, h };
        let cost = Math.hypot(nx - cx0, ny - cy0) * 3; // had to be pushed inside the frame
        for (const o of obstacles) cost += area(rect, o.b) * o.k / 100;
        const tc = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
        cost += Math.hypot(nx + w / 2 - tc.x, ny + h / 2 - tc.y) * 0.15 + (sd.startsWith("right") ? 0 : 8);
        if (!best || cost < best.cost) best = { sd, nx, ny, cost };
      }
      x = best.nx; y = best.ny; side = best.sd;
    } else {
      const at = c.at || (c.style === "badge" ? "top-right" : "top-right");
      const W = L.W, H = L.H, wx = L.win.x, wy = L.win.y, ww = L.win.w, wh = L.win.h, pad = Math.round(L.H * 0.03);
      const pos = typeof at === "object" ? [at.x <= 1 ? at.x * W : at.x, at.y <= 1 ? at.y * H : at.y] : ({
        "top-left": [wx + pad, wy + L.chromeH + pad], "top": [W / 2 - w / 2, wy + L.chromeH + pad], "top-right": [wx + ww - w - pad, wy + L.chromeH + pad],
        "left": [wx + pad, H / 2 - h / 2], "center": [W / 2 - w / 2, H / 2 - h / 2], "right": [wx + ww - w - pad, H / 2 - h / 2],
        "bottom-left": [wx + pad, wy + wh - h - pad], "bottom": [W / 2 - w / 2, wy + wh - h - pad], "bottom-right": [wx + ww - w - pad, wy + wh - h - pad],
      })[at] || [wx + ww - w - pad, wy + L.chromeH + pad];
      x = pos[0]; y = pos[1];
    }
    x = Math.round(x); y = Math.round(y);
    gsap.set(wrap, { x, y });
    (window.__demoLayout = window.__demoLayout || []).push({ i, side, x, y, w, h, target, tPlace });
    const rect = { x, y, w, h };
    placed.push({ start: c.start, end: c.end, rect });
    const d = c.end - c.start;
    const fromX = side.startsWith("right") ? -14 : side.startsWith("left") ? 14 : 0, fromY = side === "below" ? -12 : side === "above" ? 12 : (side === "free" ? 10 : 0);
    // connector first, then the card
    let tIn = c.start;
    const wire = q("#wr" + i + " .wire"), dot = q("#wr" + i + " .dot");
    if (target && wire) {
      const tx = Math.min(Math.max(x + w / 2, target.x), target.x + target.w), ty = Math.min(Math.max(y + h / 2, target.y), target.y + target.h);
      const ex = Math.min(Math.max(tx, x), x + w), ey = Math.min(Math.max(ty, y), y + h);
      const len = Math.hypot(ex - tx, ey - ty);
      if (len > 18) {
        wire.setAttribute("d", "M" + tx + " " + ty + " L" + ex + " " + ey);
        dot.setAttribute("cx", tx); dot.setAttribute("cy", ty);
        tl.fromTo(dot, { scale: 0, transformOrigin: tx + "px " + ty + "px" }, { scale: 1, duration: 0.2, ease: "power2.out" }, tIn);
        tl.fromTo(wire, { strokeDasharray: len, strokeDashoffset: len }, { strokeDashoffset: 0, duration: 0.26, ease: "power2.out" }, tIn + 0.05);
        tl.to([wire, dot], { opacity: 0, duration: 0.18, ease: "power3.in" }, c.end - 0.2);
        tIn += 0.2;
      } else { wire.style.display = "none"; dot.style.display = "none"; }
    }
    if (c.style === "badge") {
      tl.fromTo(inner, { opacity: 0, scale: 0.9, transformOrigin: "50% 50%" }, { opacity: 1, scale: 1, duration: 0.4, ease: "expo.out" }, tIn);
    } else {
      tl.fromTo(inner, { opacity: 0, x: fromX, y: fromY, scale: 0.97 }, { opacity: 1, x: 0, y: 0, scale: 1, duration: 0.5, ease: "expo.out" }, tIn);
    }
    tl.to(inner, { opacity: 0, duration: Math.min(0.22, d / 4), ease: "power3.in" }, c.end - Math.min(0.22, d / 4));
  });

  // ── caption band: one line at a time; chapters per word; lower-thirds grey → ink
  P.band.forEach((b, i) => {
    const el = q("#bd" + i), d = b.end - b.start, out = Math.min(0.16, d / 5);
    if (b.kind === "caption") {
      const c = el.querySelector(".cap");
      tl.fromTo(c, { opacity: 0, filter: "blur(8px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.2, ease: "power2.out" }, b.start);
      tl.to(c, { opacity: 0, filter: "blur(6px)", duration: out, ease: "power3.in" }, b.end - out);
    } else if (b.kind === "chapter") {
      const k = el.querySelector(".kick"), ws = el.querySelectorAll(".w"), sub = el.querySelector(".csub");
      if (k) tl.fromTo(k, { opacity: 0, x: -10 }, { opacity: 1, x: 0, duration: 0.35, ease: "expo.out" }, b.start);
      tl.fromTo(ws, { opacity: 0, filter: "blur(8px)" }, { opacity: 1, filter: "blur(0px)", duration: 0.14, stagger: 0.067, ease: "power2.out" }, b.start + 0.08);
      if (sub) tl.fromTo(sub, { opacity: 0 }, { opacity: 1, duration: 0.3 }, b.start + 0.1 + ws.length * 0.067);
      tl.to(el.querySelector(".chap"), { opacity: 0, filter: "blur(6px)", duration: out, ease: "power3.in" }, b.end - out);
    } else {
      const ws = el.querySelectorAll(".lw"), sub = el.querySelector(".lsub");
      tl.fromTo(ws, { opacity: 0.18 }, { opacity: 1, duration: 0.12, stagger: 0.08, ease: "none" }, b.start);
      if (sub) tl.fromTo(sub, { opacity: 0 }, { opacity: 1, duration: 0.3 }, b.start + ws.length * 0.08);
      tl.to(el.querySelector(".lower"), { opacity: 0, duration: out, ease: "power3.in" }, b.end - out);
    }
  });

  // ── keys + fast-forward indicator
  P.keys.forEach((k, i) => {
    const el = q("#ky" + i + " .keys"), d = k.end - k.start;
    tl.fromTo(el, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.25, ease: "expo.out" }, k.start);
    tl.to(el, { opacity: 0, duration: Math.min(0.18, d / 4), ease: "power3.in" }, k.end - Math.min(0.18, d / 4));
  });
  P.ff.forEach((f, i) => {
    const el = q("#ff" + i + " .ff");
    tl.fromTo(el, { opacity: 0, x: 8 }, { opacity: 1, x: 0, duration: 0.25, ease: "expo.out" }, f.start);
    tl.to(el, { opacity: 0, duration: 0.18, ease: "power3.in" }, f.end - 0.18);
  });

  tl.set({}, {}, P.total); // the timeline spans the whole video
  window.__timelines["main"] = tl;
})();
`;

// ───────────────────────── project + CLI
function hfBin() {
  try { return { cmd: process.execPath, pre: [path.join(path.dirname(require.resolve("hyperframes/package.json")), JSON.parse(fs.readFileSync(require.resolve("hyperframes/package.json"), "utf8")).bin?.hyperframes ?? "dist/cli.js")] }; }
  catch { return { cmd: "npx", pre: ["--yes", `hyperframes@${HF_VERSION}`] }; }
}

export function runHf(args, { cwd, timeoutMs = 30 * 60_000 } = {}) {
  const { cmd, pre } = hfBin();
  return new Promise((resolve) => {
    const child = spawn(cmd, [...pre, ...args], { cwd, env: { ...process.env, ...HF_ENV }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => { out += c; if (out.length > 4e6) out = out.slice(-2e6); });
    child.stderr.on("data", (c) => { err += c; if (err.length > 4e6) err = err.slice(-2e6); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

function linkOrCopy(src, dst) {
  fs.rmSync(dst, { force: true });
  try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
}

function extractFrame(video, t, file, scale) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", String(Math.max(0, t)), "-i", video, "-frames:v", "1", ...(scale ? ["-vf", scale] : []), file]);
  if (r.status !== 0 || !fs.existsSync(file)) {
    // past the end: take the last frame
    spawnSync("ffmpeg", ["-v", "error", "-y", "-sseof", "-0.2", "-i", video, "-frames:v", "1", file]);
  }
  return file;
}

/**
 * Write the HyperFrames project for a session + edit into dir.
 */
export function writeProject(session, edit, dir) {
  fs.mkdirSync(path.join(dir, "assets", "sfx"), { recursive: true });
  const video = session.video ?? session.raw;
  if (!video || !fs.existsSync(video)) throw new Error(`recording not found: ${video}`);
  session.duration ||= probeDuration(video);
  const ext = path.extname(video).toLowerCase();
  let master = path.join(dir, "assets", `master${ext === ".webm" ? ".mp4" : ext}`);
  if (ext === ".webm") {
    // v1/v2 recordings: re-encode once with a keyframe every second (seeking needs it)
    if (!fs.existsSync(master) || fs.statSync(master).mtimeMs < fs.statSync(video).mtimeMs) {
      const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", video, "-c:v", "libx264", "-preset", "fast", "-crf", "14", "-g", "30", "-pix_fmt", "yuv420p", master]);
      if (r.status !== 0) throw new Error(`transcode failed: ${String(r.stderr).slice(-500)}`);
    }
  } else linkOrCopy(video, master);
  const sfx = ensureSfx(path.join(dir, "assets", "sfx"));
  const rel = (f) => path.relative(dir, f).split(path.sep).join("/");
  const sfxRel = { click: sfx.click.map(rel), whoosh: sfx.whoosh.map(rel), pop: sfx.pop.map(rel) };
  // first pass to learn freezes / head / tail frames
  const dry = buildStudio(session, edit, { projectDir: dir, sfx: sfxRel, assets: { video: rel(master), freezes: [] } });
  const freezes = dry.plan.freezes.map((f, i) => rel(extractFrame(master, f.raw, path.join(dir, "assets", `freeze-${i}.png`))));
  const first = dry.plan.offset > 0 ? rel(extractFrame(master, 0, path.join(dir, "assets", "first.png"))) : null;
  const lastRaw = dry.plan.clips.at(-1)?.rawEnd ?? session.duration;
  const last = rel(extractFrame(master, Math.max(0, lastRaw - 0.05), path.join(dir, "assets", "last.png")));
  let musicRel = null;
  if (edit.music?.file) {
    if (!fs.existsSync(edit.music.file)) throw new Error(`music file not found: ${edit.music.file}`);
    const dst = path.join(dir, "assets", `music${path.extname(edit.music.file)}`);
    linkOrCopy(edit.music.file, dst); musicRel = rel(dst);
  }
  const editForBuild = musicRel ? { ...edit, music: { ...edit.music, file: musicRel } } : edit;
  const built = buildStudio(session, editForBuild, { projectDir: dir, sfx: sfxRel, assets: { video: rel(master), freezes, first, last } });
  fs.writeFileSync(path.join(dir, "index.html"), built.html);
  fs.writeFileSync(path.join(dir, "hyperframes.json"), JSON.stringify({ $schema: "https://hyperframes.heygen.com/schema/hyperframes.json", paths: { blocks: "compositions", components: "compositions/components", assets: "assets" }, media: { autoProxy: false } }, null, 2));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(built.plan, null, 2));
  return built;
}

/** hyperframes check → findings that matter (ignores what this engine does on purpose). */
export async function checkProject(dir) {
  const r = await runHf(["check", "--json"], { cwd: dir, timeoutMs: 10 * 60_000 });
  let json; try { json = JSON.parse(r.out.slice(r.out.indexOf("{"))); } catch { return { ok: false, error: (r.err || r.out).slice(-1500) }; }
  const ignore = new Set(["timeline_track_too_dense", "container_overflow", "escaped_container"]);
  const always = new Set(["timeline_track_too_dense", "nested_structure_needs_subcomposition"]);
  const findings = [];
  for (const sec of ["lint", "runtime", "layout", "motion", "contrast", "craft"]) for (const f of json[sec]?.findings ?? []) {
    if (ignore.has(f.code) && /#world|#win|#content|#hl|#wr|#cpos/.test(`${f.selector ?? ""}${f.containerSelector ?? ""}`)) continue;
    if (always.has(f.code)) continue;
    if (f.code === "text_below_floor" && /#url/.test(f.selector ?? "")) continue; // browser chrome URL is decoration-sized on purpose
    if (f.code === "text_occluded" && /#url/.test(f.selector ?? "")) continue;
    if (f.severity === "info") continue;
    findings.push({ section: sec, severity: f.severity, code: f.code, at: f.time ?? f.times?.[0], selector: f.selector, message: f.message, fix: f.fixHint });
  }
  return { ok: json.ok !== false && !findings.some((f) => f.severity === "error"), findings: findings.slice(0, 40), total: findings.length };
}

export async function snapshotProject(dir, times) {
  const r = await runHf(["snapshot", "--at", times.map((t) => r3(t)).join(",")], { cwd: dir, timeoutMs: 10 * 60_000 });
  const m = /(\S+contact-sheet\.(?:jpg|png))/.exec(r.out + r.err);
  const pngs = [...(r.out + r.err).matchAll(/(\S+frame-\d+-at-[\d.]+s\.png)/g)].map((x) => x[1]);
  if (!m && !pngs.length) throw new Error(`snapshot failed: ${(r.err || r.out).slice(-1200)}`);
  return { sheet: m?.[1], frames: pngs };
}

export async function renderProject(dir, output, { draft = false, fps = 30, crf, range } = {}) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const args = ["render", "-o", output, "--fps", String(fps), "--quality", draft ? "draft" : "delivery", "--video-frame-format", draft ? "jpg" : "png", "--quiet"];
  if (!draft) args.push("--crf", String(crf ?? 15));
  if (range?.start !== undefined) args.push("--start", String(r3(range.start)));
  if (range?.end !== undefined) args.push("--end", String(r3(range.end)));
  const started = Date.now();
  const r = await runHf(args, { cwd: dir });
  if (r.code !== 0 || !fs.existsSync(output)) throw new Error(`hyperframes render failed: ${(r.err || r.out).slice(-2500)}`);
  return { output, seconds: +((Date.now() - started) / 1000).toFixed(1), log: (r.out + r.err).split("\n").filter((l) => /rendered in|capture|gpu/i.test(l)).slice(-3).join(" | ") };
}

/** Loudness to -14 LUFS / -1 dBTP when the video has sound (video stream copied). */
export function finishAudio(file) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
  if (!String(probe.stdout).trim()) return { audio: false };
  const tmp = file.replace(/\.mp4$/, ".norm.mp4");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-c:v", "copy", "-af", "loudnorm=I=-14:TP=-1:LRA=11", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmp]);
  if (r.status === 0) fs.renameSync(tmp, file);
  return { audio: true, loudnorm: r.status === 0 };
}

/** Side files: captions (.srt/.vtt), YouTube chapters, poster. */
export function writeSideFiles(plan, output, { posterAt } = {}) {
  const base = output.replace(/\.mp4$/, "");
  const ts = (t, sep) => { const ms = Math.round(t * 1000); const h = Math.floor(ms / 3.6e6), m = Math.floor(ms / 6e4) % 60, s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${sep}${String(ms % 1000).padStart(3, "0")}`; };
  const caps = plan.band.filter((b) => b.kind === "caption");
  const files = {};
  if (caps.length) {
    const plain = (t) => String(t).replace(/\*\*|`/g, "");
    fs.writeFileSync(`${base}.srt`, caps.map((c, i) => `${i + 1}\n${ts(c.start, ",")} --> ${ts(c.end, ",")}\n${plain(c.text)}\n`).join("\n"));
    fs.writeFileSync(`${base}.vtt`, "WEBVTT\n\n" + caps.map((c) => `${ts(c.start, ".")} --> ${ts(c.end, ".")}\n${plain(c.text)}\n`).join("\n"));
    files.srt = `${base}.srt`; files.vtt = `${base}.vtt`;
  }
  const chapters = plan.band.filter((b) => b.kind === "chapter");
  if (chapters.length) {
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
    const lines = [`0:00 ${plan.intro?.title?.replace(/\*\*/g, "") ?? "Intro"}`, ...chapters.map((c) => `${mmss(c.start)} ${[c.kicker, c.title].filter(Boolean).join(" — ").replace(/\*\*/g, "")}`)];
    fs.writeFileSync(`${base}.chapters.txt`, lines.join("\n") + "\n");
    files.chapters = `${base}.chapters.txt`;
  }
  const at = posterAt ?? (plan.callouts[0]?.start ?? plan.offset + 2) + 0.6;
  files.poster = extractFrame(output, Math.min(at, plan.total - 0.1), `${base}.poster.jpg`);
  return files;
}

export { chromium };
void os;
