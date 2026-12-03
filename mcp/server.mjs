#!/usr/bin/env node
/**
 * demo-recorder MCP server
 *
 * Drive a real browser (Playwright/Chromium, headless) step by step, record the session, and
 * turn it into an edited MP4: intro/outro cards, captions, callouts, spotlights, eased
 * zoom/pan, cuts, speed-ups with a badge and freeze frames (see editor.mjs).
 *
 * Every action is logged as an event (time + on-screen box), and directing tools
 * (demo_zoom / demo_highlight / demo_callout / demo_caption) add effects to an editable
 * timeline, so the cut can be rewritten afterwards without re-recording.
 *
 * Flow:  demo_auth (optional, not recorded) → demo_start → demo_goto / demo_caption /
 *        demo_click / demo_fill / demo_zoom / demo_wait … → demo_finish (MP4 + session.json)
 *        → demo_frames (verify) → demo_timeline + demo_render {edit} (re-edit) → demo_frames.
 *
 * stdout is the MCP channel: log only to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chromium } from "playwright";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultEdit, mergeEdit, rawToOutput, renderEdit, upgradeSession, makeResolver, probeDuration, DEFAULT_FF_LABEL } from "./editor.mjs";
import { ScreencastRecorder } from "./recorder.mjs";
import { writeProject, checkProject, snapshotProject, renderProject, finishAudio, writeSideFiles, runHf, ASPECTS } from "./studio.mjs";
import { writeResolvePackage } from "./resolve.mjs";

const log = (...args) => console.error("[demo-recorder]", ...args);
const DEFAULT_OUT = process.env.DEMO_RECORDER_OUT_DIR || path.join(os.homedir(), "demo-recordings");
const VERSION = "3.1.0";

/** One active recording session per server process. */
let session = null;

// ───────────────────────── page decorations (caption bar, arrow cursor, click ripple)
function decorations(opts = {}) {
  const drawCursor = opts.cursor !== false;
  const CURSOR = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M4 2l17 12.5-7.3 1.2 4.4 8.6-3.3 1.7-4.4-8.7L4 22.5z" fill="#111827" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>');
  const install = () => {
    if (document.getElementById("__demo_caption")) return;
    const style = document.createElement("style");
    style.textContent = "@keyframes __demo_ripple{from{transform:translate(-50%,-50%) scale(.2);opacity:.9}to{transform:translate(-50%,-50%) scale(1);opacity:0}}";
    document.head?.appendChild(style);
    const bar = document.createElement("div");
    bar.id = "__demo_caption";
    Object.assign(bar.style, {
      position: "fixed", left: "50%", top: "10px", transform: "translateX(-50%)", zIndex: 2147483647,
      maxWidth: "1100px", padding: "10px 18px", borderRadius: "10px", background: "rgba(15,23,42,.92)",
      color: "#fff", font: "600 17px/1.45 system-ui, sans-serif", boxShadow: "0 6px 24px rgba(0,0,0,.35)",
      pointerEvents: "none", display: "none", textAlign: "center",
    });
    document.body.appendChild(bar);
    if (window.__caption && window.__demoCaptionText) { /* restore after navigation */ }
    if (!drawCursor) { if (window.__demoCaptionText) window.__caption(window.__demoCaptionText, window.__demoCaptionPos); return; }
    const cursor = document.createElement("div");
    cursor.id = "__demo_cursor";
    Object.assign(cursor.style, {
      position: "fixed", width: "28px", height: "28px", marginLeft: "-4px", marginTop: "-2px", zIndex: 2147483647, pointerEvents: "none",
      left: `${window.__demoMouse?.x ?? -60}px`, top: `${window.__demoMouse?.y ?? -60}px`, background: `url("${CURSOR}") no-repeat`,
      filter: "drop-shadow(0 2px 3px rgba(0,0,0,.35))", transition: "transform .1s", transformOrigin: "4px 2px",
    });
    document.body.appendChild(cursor);
    document.addEventListener("mousemove", (e) => {
      window.__demoMouse = { x: e.clientX, y: e.clientY };
      cursor.style.left = `${e.clientX}px`; cursor.style.top = `${e.clientY}px`;
    }, true);
    document.addEventListener("mousedown", (e) => {
      cursor.style.transform = "scale(.82)";
      const ring = document.createElement("div");
      Object.assign(ring.style, {
        position: "fixed", left: `${e.clientX}px`, top: `${e.clientY}px`, width: "56px", height: "56px", borderRadius: "50%",
        border: "3px solid rgba(99,102,241,.9)", background: "rgba(99,102,241,.18)", zIndex: 2147483646, pointerEvents: "none",
        animation: "__demo_ripple .55s ease-out forwards",
      });
      document.body.appendChild(ring);
      setTimeout(() => ring.remove(), 600);
    }, true);
    document.addEventListener("mouseup", () => { cursor.style.transform = "scale(1)"; }, true);
    if (window.__demoCaptionText) window.__caption(window.__demoCaptionText, window.__demoCaptionPos);
  };
  window.__caption = (text, position = "top") => {
    window.__demoCaptionText = text; window.__demoCaptionPos = position;
    if (!document.body) return;
    install();
    const bar = document.getElementById("__demo_caption");
    bar.textContent = text || "";
    bar.style.display = text ? "block" : "none";
    bar.style.top = position === "bottom" ? "auto" : "10px";
    bar.style.bottom = position === "bottom" ? "18px" : "auto";
  };
  if (document.body) install(); else document.addEventListener("DOMContentLoaded", install);
}

// ───────────────────────── helpers
function requireSession() {
  if (!session) throw new Error("No demo session. Call demo_start first.");
  return session;
}
const now = () => (Date.now() - requireSession().t0) / 1000;
const r2 = (v) => Math.round(v * 100) / 100;

/** "/regex/flags" → RegExp, anything else stays a string. */
function textOrRegex(value) {
  if (typeof value !== "string") return value;
  const match = /^\/(.+)\/([a-z]*)$/s.exec(value);
  return match ? new RegExp(match[1], match[2]) : value;
}

const targetSchema = z.object({
  selector: z.string().optional().describe("CSS / Playwright selector, e.g. \"input[type=password]\" or \"summary\""),
  role: z.string().optional().describe("ARIA role: button, checkbox, combobox, option, link, textbox, row …"),
  name: z.string().optional().describe("Accessible name for role. Wrap in /…/ for a regex, e.g. \"/^Next/\""),
  text: z.string().optional().describe("Visible text (getByText). /…/ for regex"),
  placeholder: z.string().optional(),
  label: z.string().optional().describe("Form label (getByLabel)"),
  hasText: z.string().optional().describe("Filter the match to elements containing this text. /…/ for regex"),
  exact: z.boolean().optional(),
  nth: z.number().int().optional().describe("Pick the n-th match (0-based; -1 = last). Default: first"),
  within: z.string().optional().describe("Scope selector, e.g. \"[role=dialog]\""),
}).describe("What to act on. Give ONE of selector | role(+name) | text | placeholder | label; refine with within/hasText/nth.");

const boxSchema = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).describe("Region in page pixels (viewport coordinates)");

function locate(page, target) {
  const root = target.within ? page.locator(target.within).first() : page;
  let loc;
  if (target.selector) loc = root.locator(target.selector);
  else if (target.role) loc = root.getByRole(target.role, { ...(target.name ? { name: textOrRegex(target.name) } : {}), ...(target.exact ? { exact: true } : {}) });
  else if (target.text) loc = root.getByText(textOrRegex(target.text), target.exact ? { exact: true } : {});
  else if (target.placeholder) loc = root.getByPlaceholder(textOrRegex(target.placeholder));
  else if (target.label) loc = root.getByLabel(textOrRegex(target.label));
  else throw new Error("target needs selector, role, text, placeholder or label");
  if (target.hasText) loc = loc.filter({ hasText: textOrRegex(target.hasText) });
  if (target.nth === -1) return loc.last();
  return loc.nth(target.nth ?? 0);
}

const describe = (t) => !t ? "" : t.role ? `${t.role}${t.name ? ` "${t.name}"` : ""}` : t.text ? `text "${t.text}"` : t.label ? `label "${t.label}"` : t.placeholder ? `placeholder "${t.placeholder}"` : t.selector ?? "";

/**
 * On-screen box of an element, tightened to its content: a block element (<p>, <div>) spans the
 * full width, but what the viewer should look at is its text/children, so zooms frame that.
 */
async function boxOf(loc) {
  const b = await loc.evaluate((el) => {
    const outer = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const inner = range.getBoundingClientRect();
    const tight = inner.width > 4 && inner.height > 4 && inner.width * inner.height < outer.width * outer.height * 0.8;
    const r = tight ? inner : outer;
    const x = Math.max(r.left, outer.left), y = Math.max(r.top, outer.top);
    return { x, y, w: Math.min(r.right, outer.right) - x, h: Math.min(r.bottom, outer.bottom) - y };
  }).catch(() => null);
  return b && b.w > 0 && b.h > 0 ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) } : null;
}

/** Log an action with its on-screen box; returns the event (id usable as "event:<id>" in edits). */
function logEvent(kind, fields) {
  const current = requireSession();
  const event = { id: current.events.length + 1, kind, t: r2(now()), ...fields };
  event.t = r2(event.t);
  current.events.push(event);
  return event;
}
const finishEvent = (event) => { event.tEnd = r2(now()); return event; };

/** Glide the mouse to a point with ease-in-out, like a person (a teleporting cursor looks robotic). */
async function glide(page, x, y) {
  const current = requireSession();
  const from = current.mouse ?? { x: current.width / 2, y: current.height / 2 };
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.max(6, Math.min(36, Math.round(dist / 22)));
  const t0 = r2(now());
  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    const e = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
    await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await page.waitForTimeout(12);
  }
  current.mouse = { x, y };
  if (dist > 2) current.cursor.push({ t0, t1: r2(now()), x0: Math.round(from.x), y0: Math.round(from.y), x1: Math.round(x), y1: Math.round(y) });
}

/** The CSS cursor the page shows over an element (pointer / text / default) — the post-rendered cursor matches it. */
async function cursorStyleOf(loc) {
  const c = await loc.evaluate((el) => getComputedStyle(el).cursor).catch(() => "auto");
  if (c === "pointer") return "pointer";
  if (c === "text") return "text";
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase() + (el.getAttribute("role") ? ":" + el.getAttribute("role") : "")).catch(() => "");
  if (/^(a|button)|:(button|link|tab|option|menuitem|checkbox|radio|switch)/.test(tag)) return "pointer";
  if (/^(input|textarea)/.test(tag)) return "text";
  return "default";
}

async function humanClick(page, loc, pauseMs = 380, event = null) {
  await loc.scrollIntoViewIfNeeded();
  const box = await loc.boundingBox();
  if (box) await glide(page, box.x + box.width / 2, box.y + box.height / 2);
  else await loc.hover();
  await page.waitForTimeout(pauseMs);
  const current = requireSession();
  if (event) event.click = { t: r2(now()), x: Math.round(current.mouse.x), y: Math.round(current.mouse.y) };
  await loc.click();
}

const ok = (text, extra = {}) => ({ content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 2) }], ...extra });
const safe = (fn) => async (args) => {
  try { return await fn(args ?? {}); }
  catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
};

const readSession = (file) => upgradeSession(JSON.parse(fs.readFileSync(file, "utf8")));
const writeSession = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2));

function summarizeRender(result, specPath) {
  const { workDir, ...rest } = result;
  return { ...rest, session: specPath, next: "Look at it with demo_frames (session + at:[\"event:3\", \"mark:x\"] or output times). Re-edit with demo_render {session, edit:{…}} — demo_timeline lists events/marks to anchor effects to." };
}

/** Resolve a directing tool's region: a target element (scrolled into view) or an explicit box. */
async function regionOf(current, target, box, tool) {
  if (target) { const loc = locate(current.page, target); await loc.scrollIntoViewIfNeeded(); const b = await boxOf(loc); if (b) return b; }
  if (box) return box;
  throw new Error(`${tool} needs target or box`);
}

// ───────────────────────── server
const server = new McpServer({ name: "demo-recorder", version: VERSION });

server.registerTool("demo_auth", {
  title: "Log in once (not recorded) and save the browser session",
  description: "Opens a throwaway headless browser, logs in through a form and saves cookies/localStorage to statePath, so the recorded demo starts already signed in (no password on video). Reuse the saved state across demos until it expires.",
  inputSchema: {
    loginUrl: z.string().describe("Login page URL"),
    username: z.string(),
    password: z.string(),
    statePath: z.string().optional().describe(`Where to save the session (default ${DEFAULT_OUT}/state.json)`),
    usernameTarget: targetSchema.optional().describe("Default: first text/email input"),
    passwordTarget: targetSchema.optional().describe("Default: input[type=password]"),
    submitTarget: targetSchema.optional().describe("Default: button[type=submit]"),
    successUrlNotContains: z.string().optional().describe("Wait until the URL no longer contains this (default: the login path)"),
  },
}, safe(async (args) => {
  const statePath = args.statePath || path.join(DEFAULT_OUT, "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(args.loginUrl);
    await locate(page, args.usernameTarget ?? { selector: "input[type=email], input[type=text]" }).fill(args.username);
    await locate(page, args.passwordTarget ?? { selector: "input[type=password]" }).fill(args.password);
    await locate(page, args.submitTarget ?? { selector: "button[type=submit]", nth: -1 }).click();
    const marker = args.successUrlNotContains ?? new URL(args.loginUrl).pathname;
    await page.waitForURL((url) => !String(url).includes(marker), { timeout: 30_000 });
    await context.storageState({ path: statePath });
    return ok({ statePath, landedOn: page.url() });
  } finally { await browser.close(); }
}));

server.registerTool("demo_start", {
  title: "Start a recording session",
  description: "Launch headless Chromium with video recording, an arrow cursor that glides between targets and a click ripple. Every action is logged (time + on-screen box) for editing. Captions are post-rendered by default (captionMode 'post'), so zooms never crop them and they stay editable. One session at a time; call demo_finish to get the MP4 (or demo_abort).",
  inputSchema: {
    name: z.string().describe("Short slug for file names, e.g. join-fallback"),
    url: z.string().optional().describe("First page to open"),
    storageState: z.string().optional().describe("Session file from demo_auth"),
    width: z.number().int().optional().describe("Default 1440"),
    height: z.number().int().optional().describe("Default 900"),
    outDir: z.string().optional().describe(`Working dir for raw video/screenshots (default ${DEFAULT_OUT}/<name>)`),
    record: z.boolean().optional().describe("false = dry run (no video; use screenshots to debug the steps)"),
    captionMode: z.enum(["post", "page"]).optional().describe("post (default): captions are logged and rendered in the edit (editable, never cropped by zoom). page: burned into the page like v1"),
    scale: z.number().optional().describe("Capture pixel density (default 2 → a 1440×900 viewport is captured at 2880×1800, so zooms stay sharp). 1 = lighter"),
    fps: z.number().int().optional().describe("Capture frame rate (default 30)"),
    cursorMode: z.enum(["post", "page"]).optional().describe("post (default): no cursor in the page; a smooth cursor is drawn in the edit from the logged path (sizes with zoom, matches pointer/text). page: draw it in the page (v2)"),
  },
}, safe(async (args) => {
  if (session) throw new Error(`Session '${session.name}' is still open. Call demo_finish or demo_abort first.`);
  const width = args.width ?? 1440, height = args.height ?? 900;
  const outDir = args.outDir || path.join(DEFAULT_OUT, args.name);
  const rawDir = path.join(outDir, "raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const record = args.record !== false;
  const scale = args.scale ?? 2, fps = args.fps ?? 30;
  const cursorMode = args.cursorMode ?? "post";
  const browser = await chromium.launch({ args: [`--force-device-scale-factor=${scale}`] });
  const context = await browser.newContext({ viewport: { width, height }, ...(args.storageState ? { storageState: args.storageState } : {}) });
  await context.addInitScript(decorations, { cursor: cursorMode === "page" || !record });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  session = {
    name: args.name, browser, context, page, t0: Date.now(), segments: [], marks: [], events: [], cursor: [], pages: [],
    directives: { zooms: [], highlights: [], callouts: [] }, outDir, width, height, record, shots: 0, scale, fps, cursorMode,
    captionMode: args.captionMode ?? "post", mouse: { x: width / 2, y: height / 2 },
  };
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame() && session?.page === page) session.pages.push({ t: r2(now()), url: frame.url() }); });
  if (record) {
    const output = path.join(rawDir, "master.mp4");
    session.recorder = new ScreencastRecorder(page, context, { output, fps, scale, width, height });
    session.t0 = await session.recorder.start();
    session.video = output;
  }
  await page.mouse.move(width / 2, height / 2);
  if (args.url) { const e = logEvent("goto", { label: args.url }); await page.goto(args.url); finishEvent(e); }
  return ok({ started: args.name, record, capture: record ? `${width * scale}×${height * scale} @ ${fps}fps` : "dry run", captionMode: session.captionMode, cursorMode, outDir, url: page.url() });
}));

server.registerTool("demo_goto", {
  title: "Navigate",
  inputSchema: { url: z.string(), waitMs: z.number().int().optional().describe("Pause after load (default 1200)") },
}, safe(async ({ url, waitMs }) => {
  const { page } = requireSession();
  const e = logEvent("goto", { label: url });
  await page.goto(url);
  await page.waitForTimeout(waitMs ?? 1200);
  finishEvent(e);
  return ok(`at ${page.url()} (event ${e.id})`);
}));

server.registerTool("demo_caption", {
  title: "Show / clear the caption (narration line)",
  description: "The caption stays until the next one; pass empty text to hide. One idea per caption (~120 chars), in the user's language; **bold** works. In captionMode 'post' it is rendered in the edit (editable later in session.json → edit.captions); in a dry run it is also drawn in the page so screenshots show it. Holds for holdMs so the viewer can read it.",
  inputSchema: {
    text: z.string(),
    position: z.enum(["top", "bottom"]).optional().describe("Default top (dialogs usually have content at the bottom)"),
    holdMs: z.number().int().optional().describe("Pause after showing (default 2500; ~60ms per character is comfortable)"),
  },
}, safe(async ({ text, position, holdMs }) => {
  const current = requireSession();
  const e = logEvent("caption", { text, ...(position ? { position } : {}) });
  if (current.captionMode === "page" || !current.record) await current.page.evaluate(([value, pos]) => window.__caption?.(value, pos), [text, position ?? "top"]);
  await current.page.waitForTimeout(holdMs ?? (text ? 2500 : 300));
  finishEvent(e);
  return ok(`caption set (event ${e.id})`);
}));

server.registerTool("demo_click", {
  title: "Click like a person (scroll, glide the cursor, pause, click)",
  inputSchema: { target: targetSchema, afterMs: z.number().int().optional().describe("Pause after the click (default 700)"), timeoutMs: z.number().int().optional() },
}, safe(async ({ target, afterMs, timeoutMs }) => {
  const { page } = requireSession();
  const loc = locate(page, target);
  await loc.waitFor({ state: "visible", timeout: timeoutMs ?? 60_000 });
  await loc.scrollIntoViewIfNeeded();
  const e = logEvent("click", { label: describe(target), box: await boxOf(loc), cursorStyle: await cursorStyleOf(loc) });
  await humanClick(page, loc, 380, e);
  await page.waitForTimeout(afterMs ?? 700);
  finishEvent(e);
  return ok(`clicked (event ${e.id})`);
}));

server.registerTool("demo_fill", {
  title: "Type into a field",
  inputSchema: { target: targetSchema, value: z.string(), typeDelayMs: z.number().int().optional().describe("Type visibly with this per-key delay, e.g. 40 (default: instant fill)"), afterMs: z.number().int().optional() },
}, safe(async ({ target, value, typeDelayMs, afterMs }) => {
  const { page } = requireSession();
  const loc = locate(page, target);
  await loc.scrollIntoViewIfNeeded();
  const e = logEvent("fill", { label: describe(target), box: await boxOf(loc), cursorStyle: "text" });
  if (typeDelayMs) { await humanClick(page, loc, 200, e); await loc.fill(""); e.typing = { t: r2(now()), chars: value.length, delayMs: typeDelayMs }; await loc.pressSequentially(value, { delay: typeDelayMs }); }
  else { const b = await loc.boundingBox(); if (b) await glide(page, b.x + Math.min(40, b.width / 2), b.y + b.height / 2); await loc.fill(value); }
  await page.waitForTimeout(afterMs ?? 500);
  finishEvent(e);
  return ok(`filled (event ${e.id})`);
}));

server.registerTool("demo_select", {
  title: "Pick an option from a dropdown (native <select> or ARIA combobox/listbox)",
  inputSchema: {
    target: targetSchema.describe("The select / combobox trigger"),
    option: z.string().describe("Option label; /…/ for regex. For native <select> this is the label or value"),
    afterMs: z.number().int().optional(),
  },
}, safe(async ({ target, option, afterMs }) => {
  const { page } = requireSession();
  const loc = locate(page, target);
  await loc.scrollIntoViewIfNeeded();
  const e = logEvent("select", { label: `${describe(target)} → ${option}`, box: await boxOf(loc), cursorStyle: "pointer" });
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
  if (tag === "select") {
    const b = await loc.boundingBox(); if (b) await glide(page, b.x + b.width / 2, b.y + b.height / 2);
    await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
  } else {
    await humanClick(page, loc, 300, e);
    await humanClick(page, page.getByRole("option", { name: textOrRegex(option) }).first(), 250);
  }
  await page.waitForTimeout(afterMs ?? 500);
  finishEvent(e);
  return ok(`selected (event ${e.id})`);
}));

server.registerTool("demo_press", {
  title: "Press a key",
  inputSchema: { key: z.string().describe("e.g. Escape, Enter, Tab, PageDown"), afterMs: z.number().int().optional() },
}, safe(async ({ key, afterMs }) => {
  const { page } = requireSession();
  const e = logEvent("press", { label: key });
  await page.keyboard.press(key);
  await page.waitForTimeout(afterMs ?? 400);
  finishEvent(e);
  return ok(`pressed ${key} (event ${e.id})`);
}));

server.registerTool("demo_scroll", {
  title: "Scroll an element into view, or the page by pixels (smoothly)",
  inputSchema: { target: targetSchema.optional(), deltaY: z.number().optional().describe("Pixels when no target (default 600)"), afterMs: z.number().int().optional() },
}, safe(async ({ target, deltaY, afterMs }) => {
  const { page } = requireSession();
  const e = logEvent("scroll", { label: target ? describe(target) : `${deltaY ?? 600}px` });
  if (target) {
    const loc = locate(page, target);
    await loc.evaluate((el) => el.scrollIntoView({ behavior: "smooth", block: "center" }));
    await page.waitForTimeout(700);
    e.box = await boxOf(loc);
  } else {
    const total = deltaY ?? 600, steps = Math.max(8, Math.round(Math.abs(total) / 40));
    for (let i = 0; i < steps; i++) { await page.mouse.wheel(0, total / steps); await page.waitForTimeout(16); }
  }
  await page.waitForTimeout(afterMs ?? 600);
  finishEvent(e);
  return ok(`scrolled (event ${e.id})`);
}));

server.registerTool("demo_wait", {
  title: "Wait (fixed time, for an element, or for a button to become enabled) — long waits can be fast-forwarded",
  description: "Use fastForward for backend work the viewer should not sit through (schema discovery, previews, LLM calls): the waited span is played N× faster in the final MP4 with a badge. A plain pause (ms only) is for reading time.",
  inputSchema: {
    ms: z.number().int().optional().describe("Fixed pause"),
    target: targetSchema.optional().describe("Wait for this element"),
    state: z.enum(["visible", "hidden", "attached", "detached", "enabled"]).optional().describe("Default visible. 'enabled' waits until the target is no longer disabled"),
    timeoutMs: z.number().int().optional().describe("Default 180000"),
    fastForward: z.number().optional().describe("Speed factor for this span in the final video, e.g. 8"),
  },
}, safe(async ({ ms, target, state, timeoutMs, fastForward }) => {
  const current = requireSession();
  const { page } = current;
  const e = logEvent("wait", { label: "wait" });
  const start = now();
  if (target) {
    const loc = locate(page, target);
    const limit = timeoutMs ?? 180_000;
    if ((state ?? "visible") === "enabled") {
      const deadline = Date.now() + limit;
      await loc.waitFor({ state: "attached", timeout: limit });
      while (await loc.isDisabled()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for the target to become enabled");
        await page.waitForTimeout(500);
      }
    } else await loc.waitFor({ state: state ?? "visible", timeout: limit });
  }
  if (ms) await page.waitForTimeout(ms);
  const end = now();
  const fast = Boolean(fastForward && fastForward > 1 && end - start > 1.5);
  if (fast) { current.segments.push({ start: start + 0.3, end: end - 0.2, speed: fastForward }); e.label = `fast-forward ×${fastForward}`; }
  finishEvent(e);
  return ok({ event: e.id, waitedSeconds: +(end - start).toFixed(1), fastForwarded: fast });
}));

server.registerTool("demo_mark", {
  title: "Mark a scene boundary in the timeline",
  description: "Records the current time under a name. Edits can anchor to it: \"mark:<name>\" or \"mark:<name>+2\".",
  inputSchema: { name: z.string() },
}, safe(async ({ name }) => {
  const current = requireSession();
  const t = r2(now());
  current.marks.push({ name, t });
  return ok({ name, t });
}));

// ── directing tools: they add effects to the edit timeline (applied at render, editable later)
server.registerTool("demo_zoom", {
  title: "Direct: zoom the camera in on an element / region (post-production, eased)",
  description: "Adds a zoom shot to the edit: the camera eases in on the target now, holds for holdMs, then eases back (or pans straight to the next shot if one follows soon). Nothing changes in the live page — the zoom is rendered in demo_finish/demo_render, so captions are not cropped. Use for small details the viewer must read (a value, a badge, a status).",
  inputSchema: {
    target: targetSchema.optional(),
    box: boxSchema.optional(),
    zoom: z.number().optional().describe("Zoom factor (default: fit the element with margin, max 2.2)"),
    holdMs: z.number().int().optional().describe("How long to stay zoomed (default 2500). The recording waits this long"),
  },
}, safe(async ({ target, box, zoom, holdMs }) => {
  const current = requireSession();
  const region = await regionOf(current, target, box, "demo_zoom");
  const e = logEvent("zoom", { label: describe(target) || "box", box: region });
  const hold = Math.max(1, (holdMs ?? 2500) / 1000);
  current.directives.zooms.push({ start: `event:${e.id}+0.7`, end: `event:${e.id}+${r2(hold)}`, target: `event:${e.id}`, ...(zoom ? { zoom } : {}) });
  await current.page.waitForTimeout(hold * 1000);
  finishEvent(e);
  return ok(`zoom shot added (event ${e.id})`);
}));

server.registerTool("demo_highlight", {
  title: "Direct: spotlight / outline an element (post-production)",
  description: "Adds a highlight to the edit: 'spotlight' dims everything else, 'outline' draws a glowing ring. Lives in page pixels, so it follows zooms.",
  inputSchema: {
    target: targetSchema.optional(),
    box: boxSchema.optional(),
    style: z.enum(["spotlight", "outline"]).optional().describe("Default spotlight"),
    color: z.string().optional().describe("Ring colour (CSS), default #facc15"),
    holdMs: z.number().int().optional().describe("Default 2500. The recording waits this long"),
  },
}, safe(async ({ target, box, style, color, holdMs }) => {
  const current = requireSession();
  const region = await regionOf(current, target, box, "demo_highlight");
  const e = logEvent("highlight", { label: describe(target) || "box", box: region });
  current.directives.highlights.push({ start: `event:${e.id}`, end: `event:${e.id}+${r2((holdMs ?? 2500) / 1000)}`, target: `event:${e.id}`, style: style ?? "spotlight", ...(color ? { color } : {}) });
  await current.page.waitForTimeout(holdMs ?? 2500);
  finishEvent(e);
  return ok(`highlight added (event ${e.id})`);
}));

server.registerTool("demo_callout", {
  title: "Direct: a callout card or badge — beside an element (with a connector) or anchored on the frame",
  description: "Adds an animated overlay to the edit (never zoomed or cropped). With `target` it is placed beside that element on the side that overlaps least (target, cursor, captions, frame edge) with a connector line, after the camera settles. Styles: note (white card, optional title), badge (accent chip, e.g. \"✓ Saved\"), lower-third (scene name in the caption band), chapter (scene title in the caption band). **bold** = accent, `code` works.",
  inputSchema: {
    text: z.string(),
    title: z.string().optional(),
    kicker: z.string().optional().describe("chapter only: small label before the title, e.g. \"Bước 2\""),
    style: z.enum(["note", "badge", "lower-third", "chapter"]).optional().describe("Default note"),
    target: targetSchema.optional().describe("Element the callout points at (recommended for note/badge)"),
    box: boxSchema.optional(),
    at: z.union([z.enum(["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"]), z.object({ x: z.number(), y: z.number() })]).optional()
      .describe("Without a target: anchor inside the browser window, or {x,y} canvas px / 0–1 fractions"),
    holdMs: z.number().int().optional().describe("Default: reading time (0.5 s + 0.3 s a word, min 2.5 s). The recording waits this long"),
  },
}, safe(async ({ holdMs, target, box, ...callout }) => {
  const current = requireSession();
  let region = null;
  if (target || box) region = await regionOf(current, target, box, "demo_callout");
  const e = logEvent("callout", { label: callout.title ?? callout.text, ...(region ? { box: region } : {}) });
  const words = `${callout.title ?? ""} ${callout.text}`.trim().split(/\s+/).length;
  const hold = holdMs ?? Math.max(2500, Math.round((0.5 + 0.3 * words) * 1000) + 600);
  current.directives.callouts.push({ start: `event:${e.id}`, end: `event:${e.id}+${r2(hold / 1000)}`, ...(region ? { target: `event:${e.id}` } : {}), ...callout });
  await current.page.waitForTimeout(hold);
  finishEvent(e);
  return ok(`callout added (event ${e.id})`);
}));

server.registerTool("demo_eval", {
  title: "Run JavaScript in the page (read-only helpers)",
  description: "Evaluate an expression in the page and return its JSON result, e.g. to find which table row has the most content before clicking it. Do not use it to fake UI state.",
  inputSchema: { expression: z.string().describe("A JS expression or an IIFE, evaluated in the page") },
}, safe(async ({ expression }) => {
  const { page } = requireSession();
  const result = await page.evaluate((source) => { return (0, eval)(source); }, expression);
  return ok(JSON.stringify(result ?? null));
}));

server.registerTool("demo_screenshot", {
  title: "Screenshot the current page (for checking, not part of the video)",
  inputSchema: { fullPage: z.boolean().optional(), target: targetSchema.optional().describe("Screenshot only this element"), save: z.boolean().optional().describe("Also save the PNG in the session outDir") },
}, safe(async ({ fullPage, target, save }) => {
  const current = requireSession();
  const buffer = target ? await locate(current.page, target).screenshot() : await current.page.screenshot({ fullPage: Boolean(fullPage) });
  const content = [{ type: "image", data: buffer.toString("base64"), mimeType: "image/png" }];
  if (save) {
    const file = path.join(current.outDir, `shot-${String(++current.shots).padStart(2, "0")}.png`);
    fs.writeFileSync(file, buffer);
    content.push({ type: "text", text: file });
  }
  return { content };
}));

const cardSchema = z.object({ title: z.string(), subtitle: z.string().optional(), footer: z.string().optional(), kicker: z.string().optional(), seconds: z.number().optional() });

/** v3 defaults on top of the v2 edit: studio engine, light look, auto shots, sound. */
function studioDefaults(edit, args = {}) {
  return mergeEdit(edit, {
    engine: args.engine ?? edit.engine ?? "studio",
    aspect: args.aspect ?? edit.aspect ?? "16:9",
    look: { theme: "light", ...(edit.look ?? {}), ...(args.look ?? {}) },
    autoZoom: { ...(edit.autoZoom ?? {}), enabled: args.autoZoom ?? edit.autoZoom?.enabledSet ?? true },
    camera: { follow: true, maxZoom: 2.2, ...(edit.camera ?? {}) },
    sound: { clicks: true, whoosh: true, pops: true, ...(edit.sound ?? {}) },
    chapters: edit.chapters ?? [],
    keys: edit.keys ?? true,
    fps: edit.fps ?? 30,
  });
}

/**
 * Render a session with its edit on the chosen engine. studio = HyperFrames composition (quality),
 * fast = ffmpeg filtergraph (speed, no extra install). Writes side files and returns a summary.
 */
async function renderSession(s, edit, { specPath, output, draft = false, range = null, check = true }) {
  const engine = edit.engine ?? (s.version >= 3 ? "studio" : "fast");
  const dir = path.dirname(specPath ?? s.video ?? s.raw);
  const partial = Boolean(draft || range);
  const base = (output ?? edit.output ?? path.join(dir, `${s.name ?? "demo"}.mp4`)).replace(/\.mp4$/, "");
  const out = output ?? (partial ? `${base}${range ? "-preview" : "-draft"}.mp4` : `${base}.mp4`);
  if (engine === "fast") {
    const r = await renderEdit({ ...s, raw: s.video ?? s.raw }, edit, { output: out, draft, range, workDir: path.join(dir, "edit-assets") });
    const { workDir, ...rest } = r;
    return { engine, ...rest, lastRender: partial ? null : { output: r.output, duration: r.duration, contentOffset: r.contentOffset, pieces: r.pieces } };
  }
  const project = path.join(dir, "studio");
  const built = writeProject(s, edit, project);
  let checked = null;
  if (check) checked = await checkProject(project);
  const R = makeResolver(s);
  const rng = range ? { start: built.toOut(R.time(range.start, 0)) - 0.3, end: built.toOut(R.time(range.end, s.duration)) + 0.3 } : null;
  const rendered = await renderProject(project, out, { draft, fps: edit.fps ?? 30, crf: edit.crf, range: rng });
  const audio = finishAudio(out);
  const side = partial ? {} : writeSideFiles(built.plan, out);
  const pieces = built.plan.clips.map((c) => ({ start: c.rawStart, end: c.rawEnd, speed: c.rate, outStart: c.outStart }));
  return {
    engine, output: out, duration: probeDuration(out), renderSeconds: rendered.seconds, render: rendered.log, project,
    notes: built.notes, warnings: built.warnings, check: checked, audio, files: side,
    shots: built.plan.camera.tweens.length, callouts: built.plan.callouts.length, band: built.plan.band.length,
    lastRender: partial ? null : { output: out, duration: probeDuration(out), contentOffset: 0, pieces, engine },
  };
}

server.registerTool("demo_finish", {
  title: "Stop recording and render the edited MP4",
  description: "Stops capture, writes session.json (sharp 2× master video, every event with its on-screen box, cursor path, pages, marks, and an editable `edit` built from everything directed while recording), then renders the first cut with the studio engine (HyperFrames: browser-window frame on a clean ground, eased camera with auto shots clustered from actions, smooth cursor, captions band, callouts placed beside their target, chapter titles, intro/outro, sound). Returns the MP4, layout/check notes and side files (.srt, chapters, poster). Re-edit with demo_render.",
  inputSchema: {
    output: z.string().optional().describe("MP4 path (default <outDir>/<name>.mp4)"),
    title: z.string().optional().describe("Intro title (omit for no intro). **word** = accent word"),
    subtitle: z.string().optional(),
    kicker: z.string().optional().describe("Small line above the intro title, e.g. product name"),
    footer: z.string().optional().describe("Small third line, e.g. branch / version"),
    titleSeconds: z.number().optional(),
    outro: cardSchema.optional().describe("Closing card, e.g. {title:\"Try it today\", subtitle:\"…\"}"),
    engine: z.enum(["studio", "fast"]).optional().describe("studio (default, best quality) | fast (ffmpeg only, quicker)"),
    aspect: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional().describe("Default 16:9. 9:16 follows the action with the camera"),
    theme: z.enum(["light", "dark"]).optional().describe("Ground/chrome look (default light)"),
    accent: z.string().optional().describe("Brand accent colour (hex), used for one focus per frame"),
    autoZoom: z.boolean().optional().describe("Auto camera shots on clustered clicks/typing (default true in studio)"),
    style: z.enum(["none", "padded"]).optional().describe("fast engine only: padded frame"),
    fastForwardLabel: z.string().optional().describe(`fast engine badge text (default "${DEFAULT_FF_LABEL}")`),
    draft: z.boolean().optional().describe("Quick low-quality render for review"),
  },
}, safe(async (args) => {
  const current = requireSession();
  await current.page.evaluate(() => window.__caption?.("")).catch(() => {});
  await current.page.waitForTimeout(500);
  let capture = null;
  if (current.recorder) capture = await current.recorder.stop();
  await current.context.close();
  await current.browser.close();
  session = null;
  if (!current.record) return ok({ dryRun: true, marks: current.marks, events: current.events.length, note: "Dry run finished (record:false) — no video." });
  const video = current.video;
  const spec = {
    version: 3, name: current.name, video, raw: video, width: current.width, height: current.height, scale: current.scale, fps: current.fps,
    duration: probeDuration(video), captionMode: current.captionMode, cursorMode: current.cursorMode,
    marks: current.marks, events: current.events, cursor: current.cursor, pages: current.pages,
  };
  let edit = defaultEdit({ segments: current.segments, events: current.events, directives: current.directives }, {
    output: args.output || path.join(current.outDir, `${current.name}.mp4`), title: args.title, subtitle: args.subtitle, footer: args.footer,
    titleSeconds: args.titleSeconds, outro: args.outro, style: args.style, autoZoom: args.autoZoom, fastForwardLabel: args.fastForwardLabel,
  });
  if (edit.intro && args.kicker) edit.intro.kicker = args.kicker;
  edit = studioDefaults(edit, { engine: args.engine, aspect: args.aspect, look: { ...(args.theme ? { theme: args.theme } : {}), ...(args.accent ? { accent: args.accent } : {}) }, autoZoom: args.autoZoom });
  spec.edit = edit;
  const specPath = path.join(current.outDir, "session.json");
  writeSession(specPath, spec);
  const result = await renderSession(spec, edit, { specPath, draft: args.draft });
  if (result.lastRender) spec.lastRender = result.lastRender;
  writeSession(specPath, spec);
  const { lastRender, ...rest } = result;
  return ok({ ...rest, session: specPath, capture, events: current.events.length, marks: current.marks,
    next: "Look: demo_preview {session, at:[…]} (fast stills) or demo_frames on the MP4. Re-cut: demo_render {session, edit:{…}}. Hand-tune: demo_studio." });
}));

server.registerTool("demo_abort", {
  title: "Close the session without rendering",
  inputSchema: {},
}, safe(async () => {
  if (!session) return ok("no session");
  const { context, browser, name, recorder } = session;
  session = null;
  await recorder?.abort();
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  return ok(`aborted ${name}`);
}));

server.registerTool("demo_timeline", {
  title: "Show a recording's timeline (events, marks, current edit) to plan an edit",
  description: "Read session.json: duration, marks, every logged event (id, kind, time, label, on-screen box, cursor style) and the current edit, plus where each event lands in the last render (outT). Use ids as anchors (\"event:7\", \"event:7.end+1\").",
  inputSchema: { session: z.string().describe("session.json path") },
}, safe(async ({ session: file }) => {
  const s = readSession(file);
  const events = (s.events ?? []).map((e) => ({
    id: e.id, kind: e.kind, t: e.t, ...(e.tEnd ? { tEnd: e.tEnd } : {}), label: e.text ?? e.label, ...(e.box ? { box: e.box } : {}), ...(e.click ? { clickAt: e.click.t } : {}),
    ...(s.lastRender ? { outT: rawToOutput({ contentOffset: 0, ...s.lastRender }, e.t) } : {}),
  }));
  return ok({ version: s.version, video: s.video ?? s.raw, duration: s.duration, size: [s.width, s.height], scale: s.scale ?? 1, captionMode: s.captionMode, marks: s.marks, events, cursorMoves: (s.cursor ?? []).length, pages: s.pages ?? [], edit: s.edit, lastRender: s.lastRender ?? null });
}));

const editPatchDoc = [
  "Applies `edit` (and/or `editFile`) on top of the session's edit, renders, saves the merged edit back (save:false to try without saving).",
  "Merge rule: top-level arrays REPLACE (send the whole captions list to change one), objects merge, null clears.",
  "Keys: engine studio|fast; aspect 16:9|9:16|1:1|4:5; look {theme light|dark, accent, ground, chrome:false}; intro/outro {kicker,title,subtitle,footer,seconds};",
  "chapters [{at, kicker, title, text}] (band title per scene); captions [{start,end,text}] (band, one line at a time, **bold** = accent);",
  "zooms [{start,end, target:\"event:N\"|box, zoom}]; autoZoom {enabled, zoom 1.7, gap 2.5, distance 320, hold 0.9}; camera {follow, maxZoom};",
  "highlights [{start,end,target|box, style spotlight|outline}]; callouts [{start,end,text,title, style note|badge|lower-third|chapter, target?:\"event:N\" (placed beside it with a connector) | at?}];",
  "cuts [{start,end}] (dip cut); speed [{start,end,speed}] (eased ramps + indicator); freeze [{at,seconds}]; keys true|false (key caps for demo_press);",
  "cursor {hide, size}; sound {clicks, whoosh, pops}; music {file, volume 0.14, fadeOut}; motionBlur; fps; crf; output.",
  "Times: raw seconds or \"mark:<name>\", \"event:<id>\", \"event:<id>.end\", \"start\", \"end\", ±offset.",
  "The scheduler enforces: one line in the caption band, one callout at a time, callouts never during camera moves, camera → spotlight → callout stagger, reading time (0.5 s + 0.3 s/word) — what it moved or dropped comes back in `notes`.",
  "range {start,end} + draft renders a quick preview of one part. v1/v2 sessions still work (fast engine by default).",
].join("\n");

server.registerTool("demo_render", {
  title: "Re-edit: render again from session.json with changes to the edit",
  description: editPatchDoc,
  inputSchema: {
    session: z.string().optional().describe("session.json from demo_finish"),
    raw: z.string().optional().describe("A video file (if no session.json)"),
    edit: z.record(z.any()).optional().describe("Patch on top of the current edit"),
    editFile: z.string().optional().describe("JSON file with an edit patch (applied before `edit`)"),
    output: z.string().optional(),
    draft: z.boolean().optional(),
    range: z.object({ start: z.union([z.number(), z.string()]), end: z.union([z.number(), z.string()]) }).optional(),
    check: z.boolean().optional().describe("Run the HyperFrames layout/contrast check (default true)"),
    save: z.boolean().optional().describe("Persist the merged edit (default true)"),
    segments: z.array(z.object({ start: z.number(), end: z.number(), speed: z.number() })).optional().describe("(v1) fast-forward spans"),
    title: z.string().optional(), subtitle: z.string().optional(), footer: z.string().optional(), titleSeconds: z.number().optional(),
    fastForwardLabel: z.string().optional(), width: z.number().int().optional(), height: z.number().int().optional(),
  },
}, safe(async (args) => {
  let s;
  if (args.session) s = readSession(args.session);
  else if (args.raw) s = upgradeSession({ raw: args.raw, width: args.width ?? 1440, height: args.height ?? 900 });
  else throw new Error("Give session or raw");
  let edit = s.edit;
  if (args.editFile) edit = mergeEdit(edit, JSON.parse(fs.readFileSync(args.editFile, "utf8")));
  if (args.edit) edit = mergeEdit(edit, args.edit);
  if (args.segments) edit = mergeEdit(edit, { speed: args.segments });
  const card = {};
  for (const [from, to] of [["title", "title"], ["subtitle", "subtitle"], ["footer", "footer"], ["titleSeconds", "seconds"]]) if (args[from] !== undefined) card[to] = args[from];
  if (Object.keys(card).length) edit = mergeEdit(edit, { intro: { ...(edit.intro ?? {}), ...card } });
  if (args.fastForwardLabel) edit = mergeEdit(edit, { fastForwardLabel: args.fastForwardLabel });
  if (edit.engine === "studio" && !(s.version >= 3)) edit = { ...edit }; // v1/v2 footage can use studio too (no cursor path)
  const specPath = args.session ?? path.join(path.dirname(args.raw), "session.json");
  const result = await renderSession(s, edit, { specPath, output: args.output, draft: args.draft, range: args.range, check: args.check !== false });
  if (args.session && args.save !== false) {
    s.edit = edit;
    if (result.lastRender) s.lastRender = result.lastRender;
    writeSession(args.session, s);
  }
  const { lastRender, ...rest } = result;
  return ok({ ...rest, session: args.session ?? null });
}));

server.registerTool("demo_preview", {
  title: "Preview stills of the edit without rendering (studio engine)",
  description: "Builds the studio composition for the session's edit (optionally with a patch, not saved) and returns a contact sheet of stills at the given moments, plus the layout/contrast check and the scheduler's notes. Seconds — use it after every edit pass before a full render. Moments: output seconds, or raw refs (\"event:7\", \"mark:result+1\") mapped through the edit.",
  inputSchema: {
    session: z.string(),
    at: z.array(z.union([z.number(), z.string()])).min(1).max(12).describe("Numbers = output seconds; strings = raw refs (event:/mark:/start/end ± offset)"),
    edit: z.record(z.any()).optional().describe("Patch to try (not saved)"),
    check: z.boolean().optional().describe("Run the HyperFrames check too (default true)"),
  },
}, safe(async ({ session: file, at, edit: patch, check }) => {
  const s = readSession(file);
  const edit = patch ? mergeEdit(s.edit, patch) : s.edit;
  const project = path.join(path.dirname(file), "studio");
  const built = writeProject(s, edit, project);
  const R = makeResolver(s);
  const times = at.map((a) => (typeof a === "number" ? a : built.toOut(R.time(a)))).map((t) => Math.min(Math.max(0, t), built.total - 0.05));
  const snap = await snapshotProject(project, times);
  const checked = check === false ? null : await checkProject(project);
  const content = [];
  if (snap.sheet && fs.existsSync(snap.sheet)) content.push({ type: "image", data: fs.readFileSync(snap.sheet).toString("base64"), mimeType: snap.sheet.endsWith(".png") ? "image/png" : "image/jpeg" });
  content.push({ type: "text", text: JSON.stringify({ times: times.map((t) => +t.toFixed(2)), total: built.total, notes: built.notes, warnings: built.warnings, check: checked, frames: snap.frames }, null, 2) });
  return { content };
}));

server.registerTool("demo_studio", {
  title: "Open the edit in the HyperFrames Studio preview (hand-tuning in a browser)",
  description: "Writes the studio project for the session and starts `hyperframes preview` in the background. Returns the local URL — the user can scrub, tweak timings and text visually. Hand edits live in <session dir>/studio/index.html and are overwritten by the next demo_render; fold lasting changes back into the edit.",
  inputSchema: { session: z.string(), stop: z.boolean().optional().describe("Stop a running preview") },
}, safe(async ({ session: file, stop }) => {
  const s = readSession(file);
  const project = path.join(path.dirname(file), "studio");
  if (stop) { const r = await runHf(["preview", "--stop"], { cwd: project, timeoutMs: 60_000 }); return ok((r.out + r.err).trim().slice(-600)); }
  writeProject(s, s.edit, project);
  const r = await runHf(["preview", "--background"], { cwd: project, timeoutMs: 120_000 });
  const url = /(https?:\/\/(?:localhost|127\.0\.0\.1):\d+\S*)/.exec(r.out + r.err)?.[1];
  return ok({ project, url, log: (r.out + r.err).trim().slice(-800) });
}));

/** ffmpeg-skill (kajisho5/ffmpeg-skill) when installed: platform exports, loudness, checks. */
function ffmpegSkillDir() {
  for (const d of [process.env.FFMPEG_SKILL_DIR, path.join(os.homedir(), ".claude", "skills", "ffmpeg-skill"), path.join(os.homedir(), ".agents", "skills", "ffmpeg-skill")].filter(Boolean)) {
    if (fs.existsSync(path.join(d, "scripts", "export.py"))) return d;
  }
  return null;
}

server.registerTool("demo_export", {
  title: "Deliver: platform exports (YouTube, Reels, Shorts, TikTok, X, LinkedIn, GIF, ProRes) and checks",
  description: "Exports a rendered MP4 for a destination. With ffmpeg-skill installed (`npx ffmpeg-skill`) it runs its export.py (platform presets, loudness, size limits) and check.py; without it, built-in presets cover youtube / gif / web. For a vertical or square version re-render instead (demo_render {edit:{aspect:\"9:16\"}, output:…}) — the camera follows the action, which a crop cannot.",
  inputSchema: {
    video: z.string().optional().describe("MP4 to export (default: the session's last render)"),
    session: z.string().optional(),
    preset: z.enum(["youtube", "reels", "shorts", "tiktok", "x", "linkedin", "facebook", "gif", "prores", "web"]),
    output: z.string().optional(),
    maxMb: z.number().optional().describe("Fit under this size (ffmpeg-skill)"),
  },
}, safe(async ({ video, session: file, preset, output, maxMb }) => {
  if (!video && file) video = readSession(file).lastRender?.output;
  if (!video || !fs.existsSync(video)) throw new Error("No video to export (render first)");
  const ext = preset === "gif" ? ".gif" : preset === "prores" ? ".mov" : ".mp4";
  const out = output ?? video.replace(/\.(mp4|mov)$/i, "") + `.${preset}${ext}`;
  const skill = ffmpegSkillDir();
  if (skill && preset !== "web") {
    const args = [path.join(skill, "scripts", "export.py"), video, "--preset", preset, "-o", out, "--json-brief", "--overwrite", ...(maxMb ? ["--max-mb", String(maxMb)] : []), ...(["gif", "prores"].includes(preset) ? [] : ["--normalize"])];
    const r = spawnSync("python3", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`ffmpeg-skill export failed: ${(r.stdout + r.stderr).slice(-1500)}`);
    let checkOut = null;
    if (!["gif", "prores"].includes(preset)) {
      const c = spawnSync("python3", [path.join(skill, "scripts", "check.py"), out, "--platform", preset, "--json-brief"], { encoding: "utf8" });
      checkOut = (c.stdout || c.stderr).trim().slice(-1500);
    }
    return ok({ via: "ffmpeg-skill", output: out, export: r.stdout.trim().slice(-1200), check: checkOut });
  }
  let args;
  if (preset === "gif") args = ["-i", video, "-vf", "fps=15,scale=960:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", "-loop", "0", out];
  else if (preset === "prores") args = ["-i", video, "-c:v", "prores_ks", "-profile:v", "3", "-c:a", "pcm_s16le", out];
  else args = ["-i", video, "-c:v", "libx264", "-preset", "slow", "-crf", preset === "web" ? "22" : "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "192k", ...(preset === "web" ? ["-vf", "scale=-2:720"] : []), out];
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`export failed: ${r.stderr.slice(-1200)}`);
  return ok({ via: "built-in", output: out, sizeMb: +(fs.statSync(out).size / 1e6).toFixed(1), note: skill ? undefined : "Install ffmpeg-skill (npx ffmpeg-skill) for platform presets with loudness + upload checks." });
}));

server.registerTool("demo_resolve", {
  title: "Hand off to DaVinci Resolve: editable timeline, stems, subtitles, markers",
  description: "Builds a folder that DaVinci Resolve (Free or Studio) imports with File > Import > Timeline: ProRes picture without burned captions, sound effects and music as separate WAVs, an .fcpxml timeline cut at every scene, captions as .srt (Resolve subtitle track) and scene/callout markers as .edl. For grading, sound mix, extra footage, and titles in Resolve. Camera moves, cursor, callouts and chapter titles are part of the picture: change those with demo_render, then run this again. Studio engine only. Needs a fresh render of the same edit, so it takes about as long as demo_render.",
  inputSchema: {
    session: z.string().describe("session.json from demo_finish"),
    output: z.string().optional().describe("Package folder (default <session folder>/resolve)"),
    edit: z.record(z.any()).optional().describe("Edit patch for this export only (not saved), e.g. {aspect:\"9:16\"}"),
  },
}, safe(async ({ session: file, output, edit: patch }) => {
  const s = readSession(file);
  const edit = patch ? mergeEdit(s.edit, patch) : s.edit;
  if ((edit.engine ?? (s.version >= 3 ? "studio" : "fast")) !== "studio") throw new Error("demo_resolve needs the studio engine: pass edit:{engine:\"studio\"}");
  const root = path.dirname(file), dir = path.resolve(output ?? path.join(root, "resolve"));
  const name = s.name ?? "demo";
  const project = path.join(root, "studio-resolve");
  const built = writeProject(s, { ...edit, burnCaptions: false, music: null }, project);
  const clean = path.join(project, "clean.mp4");
  await renderProject(project, clean, { fps: built.plan.fps, crf: 10 });
  const { srt } = writeSideFiles(built.plan, clean);
  const pack = writeResolvePackage({ name, plan: built.plan, clean, srt, music: edit.music, dir });
  return ok({ ...pack, warnings: built.warnings,
    next: [
      "Resolve (Free or Studio): File > Import > Timeline → the .fcpxml. If the folder was moved to another machine, point Resolve at its media/ folder when it asks for the clips.",
      ...(srt ? ["Media Pool: right-click > Import Subtitle → the .srt, then right-click it > Insert Selected Subtitles to Timeline Using Timecode."] : []),
      "Media Pool: right-click the timeline > Timelines > Import > Timeline Markers from EDL → the .markers.edl.",
      "Resolve Studio 21.1+ connected through File > Setup AI Assistants: ask its MCP tools to do the import, grade and render. See references/davinci-resolve.md.",
      "Final file from Resolve → demo_export {video, preset} for the platform version.",
    ] });
}));

server.registerTool("demo_frames", {
  title: "Contact sheet of an MP4 at given times (to verify the result)",
  description: "Give output-video seconds in `times`, or give `session` + `at` with raw refs (\"event:7\", \"mark:result+2\", 31.5) and they are mapped through the last full render.",
  inputSchema: {
    video: z.string().optional().describe("MP4 (default: the session's last render)"),
    times: z.array(z.number()).max(9).optional().describe("Seconds in the output video"),
    session: z.string().optional(),
    at: z.array(z.union([z.number(), z.string()])).max(9).optional().describe("Raw-recording times/refs, mapped to output time (needs session)"),
    width: z.number().int().optional().describe("Width of each frame (default 640)"),
  },
}, safe(async ({ video, times, session: file, at, width }) => {
  let list = times ?? [];
  if (at?.length) {
    if (!file) throw new Error("`at` needs `session`");
    const s = readSession(file);
    if (!s.lastRender) throw new Error("No full render recorded in session.json yet — run demo_render first");
    const R = makeResolver(s);
    list = [...list, ...at.map((ref) => { const o = rawToOutput({ contentOffset: 0, ...s.lastRender }, R.time(ref)); if (o === null) throw new Error(`${ref} falls in a cut`); return o; })];
    video ??= s.lastRender.output;
  }
  if (!video) throw new Error("Give video (or session)");
  if (!list.length) throw new Error("Give times or at");
  list = list.slice(0, 9);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-frames-"));
  const frames = list.map((t, i) => {
    const out = path.join(dir, `f${i}.png`);
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", String(t), "-i", video, "-frames:v", "1", "-vf", `scale=${width ?? 640}:-2`, out]);
    if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`frame at ${t}s failed: ${String(r.stderr).slice(-400)}`);
    return out;
  });
  const cols = Math.min(3, frames.length);
  const sheet = path.join(dir, "sheet.png");
  const inputArgs = frames.flatMap((f) => ["-i", f]);
  const rows = [];
  for (let i = 0; i < frames.length; i += cols) rows.push(frames.slice(i, i + cols).map((_, j) => `[${i + j}]`));
  let filter = rows.map((row, r) => row.length > 1 ? `${row.join("")}hstack=${row.length}[r${r}]` : `${row[0]}null[r${r}]`).join(";");
  if (rows.length > 1) {
    const widest = Math.max(...rows.map((row) => row.length));
    filter += ";" + rows.map((row, r) => row.length < widest ? `[r${r}]pad=iw*${widest}/${row.length}:ih[q${r}]` : `[r${r}]null[q${r}]`).join(";");
    filter += `;${rows.map((_, r) => `[q${r}]`).join("")}vstack=${rows.length}[out]`;
  } else filter = filter.replace(/\[r0\]$/, "[out]");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...inputArgs, "-filter_complex", filter, "-map", "[out]", sheet]);
  if (r.status !== 0) throw new Error(`contact sheet failed: ${String(r.stderr).slice(-600)}`);
  return { content: [{ type: "image", data: fs.readFileSync(sheet).toString("base64"), mimeType: "image/png" }, { type: "text", text: `${video}\nframes at ${list.join(", ")}s (left→right, top→bottom)` }] };
}));

process.on("SIGINT", async () => { if (session) await session.browser.close().catch(() => {}); process.exit(0); });
await server.connect(new StdioServerTransport());
log(`ready v${VERSION}`);
