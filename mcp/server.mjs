#!/usr/bin/env node
/**
 * demo-recorder MCP server
 *
 * Drive a real browser (Playwright/Chromium, headless) step by step, record the session,
 * and render a presentable MP4 with ffmpeg: a title card, an on-page caption bar, a visible
 * cursor, and every long wait fast-forwarded with a "fast-forward ×N" badge.
 *
 * Flow:  demo_auth (optional, not recorded) → demo_start → demo_goto / demo_caption /
 *        demo_click / demo_fill / demo_select / demo_wait … → demo_screenshot (check) →
 *        demo_finish (MP4) → demo_frames (verify) → demo_render (re-edit if needed).
 *
 * stdout is the MCP channel: log only to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chromium } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const log = (...args) => console.error("[demo-recorder]", ...args);
const DEFAULT_OUT = process.env.DEMO_RECORDER_OUT_DIR || path.join(os.homedir(), "demo-recordings");
const DEFAULT_FF_LABEL = process.env.DEMO_RECORDER_FF_LABEL || "tua nhanh";

/** One active recording session per server process. */
let session = null;

// ───────────────────────── page decorations (caption bar + visible cursor)
function decorations() {
  const install = () => {
    if (document.getElementById("__demo_caption")) return;
    const bar = document.createElement("div");
    bar.id = "__demo_caption";
    Object.assign(bar.style, {
      position: "fixed", left: "50%", top: "10px", transform: "translateX(-50%)", zIndex: 2147483647,
      maxWidth: "1100px", padding: "10px 18px", borderRadius: "10px", background: "rgba(15,23,42,.92)",
      color: "#fff", font: "600 17px/1.45 system-ui, sans-serif", boxShadow: "0 6px 24px rgba(0,0,0,.35)",
      pointerEvents: "none", display: "none", textAlign: "center",
    });
    document.body.appendChild(bar);
    const dot = document.createElement("div");
    dot.id = "__demo_cursor";
    Object.assign(dot.style, {
      position: "fixed", width: "22px", height: "22px", marginLeft: "-11px", marginTop: "-11px", borderRadius: "50%",
      background: "rgba(239,68,68,.35)", border: "2px solid rgba(239,68,68,.95)", zIndex: 2147483647, pointerEvents: "none",
      left: "-50px", top: "-50px", transition: "transform .12s",
    });
    document.body.appendChild(dot);
    document.addEventListener("mousemove", (e) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    document.addEventListener("mousedown", () => { dot.style.transform = "scale(.7)"; }, true);
    document.addEventListener("mouseup", () => { dot.style.transform = "scale(1)"; }, true);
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

function locate(page, target) {
  let root = target.within ? page.locator(target.within).first() : page;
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

async function humanClick(page, loc, pauseMs = 450) {
  await loc.scrollIntoViewIfNeeded();
  await loc.hover();
  await page.waitForTimeout(pauseMs);
  await loc.click();
}

const ok = (text, extra = {}) => ({ content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 2) }], ...extra });
const safe = (fn) => async (args) => {
  try { return await fn(args ?? {}); }
  catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
};

function fontFile() {
  for (const query of ["DejaVu Sans:bold", "Liberation Sans:bold", "sans:bold"]) {
    try { const file = execFileSync("fc-match", ["-f", "%{file}", query]).toString().trim(); if (file && fs.existsSync(file)) return file; } catch { /* fc-match missing */ }
  }
  return null;
}

function probeDuration(file) {
  const out = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(String(out.stdout).trim()) || 0;
}

/** ffmpeg drawtext needs ':' , '\'' and '%' escaped. */
const drawtextEscape = (value) => String(value).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\u2019").replace(/%/g, "\\%");

/**
 * Render raw video → MP4: optional title card, fast-forward segments (setpts) with a badge,
 * concatenated. Segments are merged/clamped; everything else plays at 1×.
 */
function render({ raw, output, width, height, segments = [], title, subtitle, footer, titleSeconds = 4, fastForwardLabel = DEFAULT_FF_LABEL, crf = 23 }) {
  const duration = probeDuration(raw);
  if (!duration) throw new Error(`Cannot read raw video duration: ${raw}`);
  const font = fontFile();
  const fontArg = font ? `fontfile=${font}:` : "";
  const fast = segments
    .map((s) => ({ start: Math.max(0, s.start), end: Math.min(duration, s.end), speed: Math.max(1, s.speed) }))
    .filter((s) => s.end - s.start > 0.5 && s.speed > 1)
    .sort((a, b) => a.start - b.start);
  const pieces = [];
  let cursor = 0;
  for (const segment of fast) {
    if (segment.start < cursor) segment.start = cursor;
    if (segment.end <= segment.start) continue;
    if (segment.start > cursor) pieces.push({ start: cursor, end: segment.start, speed: 1 });
    pieces.push(segment);
    cursor = segment.end;
  }
  if (cursor < duration) pieces.push({ start: cursor, end: duration, speed: 1 });

  const filters = [];
  const inputs = [];
  if (title) {
    const lines = [
      `drawtext=${fontArg}text='${drawtextEscape(title)}':fontcolor=white:fontsize=${Math.round(height / 17)}:x=(w-tw)/2:y=h*0.37`,
      ...(subtitle ? [`drawtext=${fontArg}text='${drawtextEscape(subtitle)}':fontcolor=0xcbd5e1:fontsize=${Math.round(height / 32)}:x=(w-tw)/2:y=h*0.47`] : []),
      ...(footer ? [`drawtext=${fontArg}text='${drawtextEscape(footer)}':fontcolor=0x94a3b8:fontsize=${Math.round(height / 41)}:x=(w-tw)/2:y=h*0.54`] : []),
    ];
    filters.push(`color=c=0x0f172a:s=${width}x${height}:d=${titleSeconds},${lines.join(",")},format=yuv420p,fps=25[title]`);
    inputs.push("[title]");
  }
  pieces.forEach((piece, index) => {
    let chain = `[0:v]trim=start=${piece.start.toFixed(3)}:end=${piece.end.toFixed(3)},setpts=(PTS-STARTPTS)/${piece.speed},fps=25,scale=${width}:${height}`;
    if (piece.speed > 1) {
      const label = drawtextEscape(`>> ${fastForwardLabel} x${piece.speed}`);
      chain += `,drawbox=x=iw-280:y=ih-80:w=260:h=56:color=0x0f172a@0.88:t=fill,drawtext=${fontArg}text='${label}':fontcolor=white:fontsize=26:x=w-265:y=h-66`;
    }
    filters.push(`${chain},format=yuv420p[p${index}]`);
    inputs.push(`[p${index}]`);
  });
  filters.push(`${inputs.join("")}concat=n=${inputs.length}:v=1:a=0[out]`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const result = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", raw, "-filter_complex", filters.join(";"), "-map", "[out]",
    "-c:v", "libx264", "-preset", "medium", "-crf", String(crf), "-movflags", "+faststart", output], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${String(result.stderr).slice(-2000)}`);
  return { output, rawDuration: duration, duration: probeDuration(output), pieces };
}

// ───────────────────────── server
const server = new McpServer({ name: "demo-recorder", version: "1.0.0" });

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
  description: "Launch headless Chromium with video recording, a caption bar and a visible cursor. One session at a time; call demo_finish to get the MP4 (or demo_abort).",
  inputSchema: {
    name: z.string().describe("Short slug for file names, e.g. join-fallback"),
    url: z.string().optional().describe("First page to open"),
    storageState: z.string().optional().describe("Session file from demo_auth"),
    width: z.number().int().optional().describe("Default 1440"),
    height: z.number().int().optional().describe("Default 900"),
    outDir: z.string().optional().describe(`Working dir for raw video/screenshots (default ${DEFAULT_OUT}/<name>)`),
    record: z.boolean().optional().describe("false = dry run (no video; use screenshots to debug the steps)"),
  },
}, safe(async (args) => {
  if (session) throw new Error(`Session '${session.name}' is still open. Call demo_finish or demo_abort first.`);
  const width = args.width ?? 1440, height = args.height ?? 900;
  const outDir = args.outDir || path.join(DEFAULT_OUT, args.name);
  const rawDir = path.join(outDir, "raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const record = args.record !== false;
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width, height },
    ...(args.storageState ? { storageState: args.storageState } : {}),
    ...(record ? { recordVideo: { dir: rawDir, size: { width, height } } } : {}),
  });
  await context.addInitScript(decorations);
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  session = { name: args.name, browser, context, page, t0: Date.now(), segments: [], marks: [], outDir, width, height, record, shots: 0 };
  if (args.url) await page.goto(args.url);
  return ok({ started: args.name, record, outDir, url: page.url() });
}));

server.registerTool("demo_goto", {
  title: "Navigate",
  inputSchema: { url: z.string(), waitMs: z.number().int().optional().describe("Pause after load (default 1200)") },
}, safe(async ({ url, waitMs }) => {
  const { page } = requireSession();
  await page.goto(url);
  await page.waitForTimeout(waitMs ?? 1200);
  return ok(`at ${page.url()}`);
}));

server.registerTool("demo_caption", {
  title: "Show / clear the caption bar",
  description: "Caption text stays until replaced; pass empty text to hide. Keep captions to one idea (~120 chars). Holds for holdMs so the viewer can read it.",
  inputSchema: {
    text: z.string(),
    position: z.enum(["top", "bottom"]).optional().describe("Default top (dialogs usually have content at the bottom)"),
    holdMs: z.number().int().optional().describe("Pause after showing (default 2500; ~60ms per character is comfortable)"),
  },
}, safe(async ({ text, position, holdMs }) => {
  const { page } = requireSession();
  await page.evaluate(([value, pos]) => window.__caption?.(value, pos), [text, position ?? "top"]);
  await page.waitForTimeout(holdMs ?? (text ? 2500 : 300));
  return ok("caption set");
}));

server.registerTool("demo_click", {
  title: "Click like a person (scroll, hover, pause, click)",
  inputSchema: { target: targetSchema, afterMs: z.number().int().optional().describe("Pause after the click (default 700)"), timeoutMs: z.number().int().optional() },
}, safe(async ({ target, afterMs, timeoutMs }) => {
  const { page } = requireSession();
  const loc = locate(page, target);
  await loc.waitFor({ state: "visible", timeout: timeoutMs ?? 60_000 });
  await humanClick(page, loc);
  await page.waitForTimeout(afterMs ?? 700);
  return ok("clicked");
}));

server.registerTool("demo_fill", {
  title: "Type into a field",
  inputSchema: { target: targetSchema, value: z.string(), typeDelayMs: z.number().int().optional().describe("Type visibly with this per-key delay (default: instant fill)"), afterMs: z.number().int().optional() },
}, safe(async ({ target, value, typeDelayMs, afterMs }) => {
  const { page } = requireSession();
  const loc = locate(page, target);
  await loc.scrollIntoViewIfNeeded();
  if (typeDelayMs) { await loc.click(); await loc.fill(""); await loc.pressSequentially(value, { delay: typeDelayMs }); }
  else await loc.fill(value);
  await page.waitForTimeout(afterMs ?? 500);
  return ok("filled");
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
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
  if (tag === "select") await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
  else {
    await humanClick(page, loc, 350);
    await humanClick(page, page.getByRole("option", { name: textOrRegex(option) }).first(), 250);
  }
  await page.waitForTimeout(afterMs ?? 500);
  return ok("selected");
}));

server.registerTool("demo_press", {
  title: "Press a key",
  inputSchema: { key: z.string().describe("e.g. Escape, Enter, Tab, PageDown"), afterMs: z.number().int().optional() },
}, safe(async ({ key, afterMs }) => {
  const { page } = requireSession();
  await page.keyboard.press(key);
  await page.waitForTimeout(afterMs ?? 400);
  return ok(`pressed ${key}`);
}));

server.registerTool("demo_scroll", {
  title: "Scroll an element into view, or the page by pixels",
  inputSchema: { target: targetSchema.optional(), deltaY: z.number().optional().describe("Mouse-wheel pixels when no target"), afterMs: z.number().int().optional() },
}, safe(async ({ target, deltaY, afterMs }) => {
  const { page } = requireSession();
  if (target) await locate(page, target).scrollIntoViewIfNeeded();
  else await page.mouse.wheel(0, deltaY ?? 600);
  await page.waitForTimeout(afterMs ?? 600);
  return ok("scrolled");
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
  if (fastForward && fastForward > 1 && end - start > 1.5) current.segments.push({ start: start + 0.3, end: end - 0.2, speed: fastForward });
  return ok({ waitedSeconds: +(end - start).toFixed(1), fastForwarded: Boolean(fastForward && end - start > 1.5) });
}));

server.registerTool("demo_mark", {
  title: "Mark a point in the timeline",
  description: "Records the current video time under a name (returned by demo_finish) — handy for re-editing with demo_render.",
  inputSchema: { name: z.string() },
}, safe(async ({ name }) => {
  const current = requireSession();
  const t = +now().toFixed(1);
  current.marks.push({ name, t });
  return ok({ name, t });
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

server.registerTool("demo_finish", {
  title: "Stop recording and render the MP4",
  description: "Closes the browser, then renders: optional title card + recording with fast-forwarded waits → H.264 MP4. Returns the MP4 path, durations and a session.json you can re-render from with demo_render.",
  inputSchema: {
    output: z.string().optional().describe("MP4 path (default <outDir>/<name>.mp4)"),
    title: z.string().optional().describe("Title card headline (omit for no title card)"),
    subtitle: z.string().optional(),
    footer: z.string().optional().describe("Small third line, e.g. branch name"),
    titleSeconds: z.number().optional().describe("Default 4"),
    fastForwardLabel: z.string().optional().describe(`Badge text (default "${DEFAULT_FF_LABEL}")`),
  },
}, safe(async (args) => {
  const current = requireSession();
  const video = current.record ? current.page.video() : null;
  await current.page.evaluate(() => window.__caption?.("")).catch(() => {});
  await current.page.waitForTimeout(600);
  await current.context.close();
  await current.browser.close();
  session = null;
  if (!video) return ok({ dryRun: true, marks: current.marks, note: "Dry run finished (record:false) — no video." });
  const raw = await video.path();
  const output = args.output || path.join(current.outDir, `${current.name}.mp4`);
  const spec = {
    raw, output, width: current.width, height: current.height, segments: current.segments,
    title: args.title, subtitle: args.subtitle, footer: args.footer, titleSeconds: args.titleSeconds ?? 4,
    fastForwardLabel: args.fastForwardLabel ?? DEFAULT_FF_LABEL, marks: current.marks,
  };
  const specPath = path.join(current.outDir, "session.json");
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
  const result = render(spec);
  return ok({ ...result, session: specPath, marks: current.marks });
}));

server.registerTool("demo_abort", {
  title: "Close the session without rendering",
  inputSchema: {},
}, safe(async () => {
  if (!session) return ok("no session");
  const { context, browser, name } = session;
  session = null;
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  return ok(`aborted ${name}`);
}));

server.registerTool("demo_render", {
  title: "Re-render an MP4 from a raw recording (re-edit)",
  description: "Render again from session.json (written by demo_finish) with changed title/segments, or from any raw video with manual fast-forward segments.",
  inputSchema: {
    session: z.string().optional().describe("session.json from demo_finish"),
    raw: z.string().optional().describe("Raw .webm (if no session.json)"),
    output: z.string().optional(),
    segments: z.array(z.object({ start: z.number(), end: z.number(), speed: z.number() })).optional().describe("Replace the fast-forward spans (seconds in the raw video)"),
    title: z.string().optional(), subtitle: z.string().optional(), footer: z.string().optional(),
    titleSeconds: z.number().optional(), fastForwardLabel: z.string().optional(),
    width: z.number().int().optional(), height: z.number().int().optional(),
  },
}, safe(async (args) => {
  const base = args.session ? JSON.parse(fs.readFileSync(args.session, "utf8")) : {};
  const spec = { width: 1440, height: 900, segments: [], fastForwardLabel: DEFAULT_FF_LABEL, ...base };
  for (const key of ["raw", "output", "segments", "title", "subtitle", "footer", "titleSeconds", "fastForwardLabel", "width", "height"]) if (args[key] !== undefined) spec[key] = args[key];
  if (!spec.raw) throw new Error("Give session or raw");
  spec.output ||= spec.raw.replace(/\.webm$/, ".mp4");
  return ok(render(spec));
}));

server.registerTool("demo_frames", {
  title: "Contact sheet of an MP4 at given times (to verify the result)",
  inputSchema: {
    video: z.string(),
    times: z.array(z.number()).min(1).max(9).describe("Seconds in the video"),
    width: z.number().int().optional().describe("Width of each frame (default 640)"),
  },
}, safe(async ({ video, times, width }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-frames-"));
  const frames = times.map((t, i) => {
    const file = path.join(dir, `f${i}.png`);
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", String(t), "-i", video, "-frames:v", "1", "-vf", `scale=${width ?? 640}:-2`, file]);
    if (r.status !== 0 || !fs.existsSync(file)) throw new Error(`frame at ${t}s failed: ${String(r.stderr).slice(-400)}`);
    return file;
  });
  const cols = Math.min(3, frames.length);
  const sheet = path.join(dir, "sheet.png");
  const args = frames.flatMap((f) => ["-i", f]);
  const rows = [];
  for (let i = 0; i < frames.length; i += cols) {
    const chunk = frames.slice(i, i + cols).map((_, j) => `[${i + j}]`);
    while (chunk.length < cols) chunk.push(null);
    rows.push(chunk.filter(Boolean));
  }
  let filter = rows.map((row, r) => row.length > 1 ? `${row.join("")}hstack=${row.length}[r${r}]` : `${row[0]}null[r${r}]`).join(";");
  if (rows.length > 1) {
    const widest = Math.max(...rows.map((row) => row.length));
    filter += ";" + rows.map((row, r) => row.length < widest ? `[r${r}]pad=iw*${widest}/${row.length}:ih[q${r}]` : `[r${r}]null[q${r}]`).join(";");
    filter += `;${rows.map((_, r) => `[q${r}]`).join("")}vstack=${rows.length}[out]`;
  } else filter = filter.replace(/\[r0\]$/, "[out]");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, "-filter_complex", filter, "-map", "[out]", sheet]);
  if (r.status !== 0) throw new Error(`contact sheet failed: ${String(r.stderr).slice(-600)}`);
  return { content: [{ type: "image", data: fs.readFileSync(sheet).toString("base64"), mimeType: "image/png" }, { type: "text", text: `frames at ${times.join(", ")}s (left→right, top→bottom)` }] };
}));

process.on("SIGINT", async () => { if (session) await session.browser.close().catch(() => {}); process.exit(0); });
await server.connect(new StdioServerTransport());
log("ready");
