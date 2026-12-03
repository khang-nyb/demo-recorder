#!/usr/bin/env node
/**
 * End-to-end self check, the way Claude drives it: MCP over stdio → record a realistic app
 * (fixtures/demo-app.html) with captions, typing, a dropdown, a modal, a slow save that is
 * fast-forwarded, directed zoom / spotlight / callouts → demo_finish (studio engine) →
 * demo_preview stills → demo_render re-cut (chapters, freeze, outro) → demo_resolve → demo_frames.
 *   node selfcheck.mjs            full run (studio engine, ~2–4 min)
 *   node selfcheck.mjs --fast     ffmpeg engine only (no HyperFrames)
 * Exit 0 = everything works. Files stay in the printed folder.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const fast = process.argv.includes("--fast");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-recorder-check-"));
const app = `file://${path.join(import.meta.dirname, "fixtures", "demo-app.html")}`;

const client = new Client({ name: "selfcheck", version: "3.1.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(import.meta.dirname, "server.mjs")], env: { ...process.env, DEMO_RECORDER_OUT_DIR: dir } }));
const call = async (name, args = {}) => {
  const t = Date.now();
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 30 * 60_000 });
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (result.isError) throw new Error(`${name}: ${text}`);
  console.log(`✔ ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)${text ? ` → ${text.split("\n")[0].slice(0, 110)}` : ""}`);
  return { result, text };
};
const saveImage = (res, file) => { const img = res.result.content.find((c) => c.type === "image"); if (img) fs.writeFileSync(file, Buffer.from(img.data, "base64")); return file; };

try {
  const tools = await client.listTools();
  console.log(`tools (${tools.tools.length}): ${tools.tools.map((t) => t.name).join(", ")}\n`);
  await call("demo_start", { name: "orders", url: app });
  await call("demo_mark", { name: "find" });
  await call("demo_caption", { text: "Tìm nhanh một khách hàng ngay trên danh sách đơn", holdMs: 1800 });
  await call("demo_fill", { target: { placeholder: "Tìm theo khách hàng…" }, value: "Minh", typeDelayMs: 70 });
  await call("demo_wait", { ms: 900 });
  await call("demo_zoom", { target: { role: "row", name: "/Trần Minh Quân/" }, holdMs: 2400 });
  await call("demo_fill", { target: { placeholder: "Tìm theo khách hàng…" }, value: "" });
  await call("demo_select", { target: { label: "Trạng thái" }, option: "Đã giao" });
  await call("demo_caption", { text: "Lọc theo trạng thái: chỉ còn các đơn **đã giao**", holdMs: 2200 });
  await call("demo_select", { target: { label: "Trạng thái" }, option: "Mọi trạng thái" });
  await call("demo_mark", { name: "create" });
  await call("demo_caption", { text: "Tạo đơn mới mất chưa tới 10 giây", holdMs: 1500 });
  await call("demo_click", { target: { role: "button", name: "+ Tạo đơn" } });
  await call("demo_fill", { target: { label: "Khách hàng" }, value: "Công ty Sao Mai", typeDelayMs: 55 });
  await call("demo_fill", { target: { label: "Số tiền (₫)" }, value: "7500000", typeDelayMs: 60 });
  await call("demo_click", { target: { role: "button", name: "Lưu đơn" } });
  await call("demo_wait", { target: { selector: "#toast.show" }, fastForward: 6 });
  await call("demo_mark", { name: "result" });
  await call("demo_highlight", { target: { selector: "tr.new" }, holdMs: 1800 });
  await call("demo_callout", { target: { selector: "#rev" }, title: "Cập nhật ngay", text: "Doanh thu và số đơn tăng **tức thì**", holdMs: 2600 });
  await call("demo_press", { key: "Escape" });
  await call("demo_caption", { text: "Đơn mới nằm đầu danh sách, chờ xử lý", holdMs: 2000 });
  const shot = await call("demo_screenshot", {});
  if (!shot.result.content.some((c) => c.type === "image")) throw new Error("screenshot returned no image");

  const fin = await call("demo_finish", {
    title: "Quản lý đơn hàng **nhanh hơn**", kicker: "Acme Ops", subtitle: "Tìm, lọc và tạo đơn trong một màn hình",
    outro: { title: "Thử Acme Ops ngay hôm nay", subtitle: "acme.example/ops" }, ...(fast ? { engine: "fast" } : {}),
  });
  const info = JSON.parse(fin.text);
  if (!fs.existsSync(info.output) || !(info.duration > 10)) throw new Error(`bad output ${fin.text.slice(0, 600)}`);
  console.log(`\nfirst cut: ${info.output} ${info.duration?.toFixed?.(1)}s, notes: ${JSON.stringify(info.notes ?? [])}, check: ${JSON.stringify(info.check?.findings?.slice?.(0, 5) ?? null)}\n`);

  const tl = JSON.parse((await call("demo_timeline", { session: info.session })).text);
  const click = tl.events.find((e) => e.kind === "click");
  if (!click?.box || !click.clickAt) throw new Error("click event lacks box / click time");
  if (!(tl.cursorMoves > 4)) throw new Error("cursor path not logged");

  if (!fast) {
    const prev = await call("demo_preview", { session: info.session, at: [1.2, "mark:find+2", `event:${click.id}`, "mark:result+1", "mark:result+3.5", "end-0.5"] });
    saveImage(prev, path.join(dir, "preview.jpg"));
  }
  const re = await call("demo_render", {
    session: info.session,
    edit: {
      chapters: [{ at: "mark:find", kicker: "Bước 1", title: "Tìm & lọc" }, { at: "mark:create", kicker: "Bước 2", title: "Tạo đơn" }],
      freeze: [{ at: "mark:result+0.4", seconds: 1.2 }],
      ...(fast ? { engine: "fast" } : {}),
    },
  });
  const r2 = JSON.parse(re.text);
  if (!fast) {
    const music = path.join(dir, "music.wav");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=220:d=90", "-ac", "2", music]);
    const pack = JSON.parse((await call("demo_resolve", { session: info.session, edit: { music: { file: music } } })).text);
    const xml = fs.readFileSync(pack.files.timeline, "utf8");
    if (Math.abs(pack.frames / pack.fps - r2.duration) > 0.15) throw new Error(`Resolve picture is ${pack.frames / pack.fps}s, the MP4 ${r2.duration}s`);
    if (pack.scenes.reduce((n, c) => n + c.frames, 0) !== pack.frames) throw new Error("Resolve scenes do not add up to the picture");
    if (pack.files.audio.length !== 2 || !pack.files.subtitles || !xml.includes('name="Bước 2 - Tạo đơn"')) throw new Error(`Resolve package incomplete: ${JSON.stringify(pack.files)}`);
    for (const m of xml.matchAll(/src="([^"]+)"/g)) if (!fs.existsSync(fileURLToPath(m[1]))) throw new Error(`Resolve timeline points at a missing file: ${m[1]}`);
  }
  const frames = await call("demo_frames", { session: info.session, at: ["mark:find+1.5", `event:${click.id}`, "mark:result+2"] });
  saveImage(frames, path.join(dir, "frames.png"));
  console.log(`\nOK  final=${r2.output} ${r2.duration?.toFixed?.(1)}s  engine=${r2.engine}  render=${r2.renderSeconds}s\n    notes=${JSON.stringify(r2.notes ?? [])}\n    files=${JSON.stringify(r2.files ?? {})}\n    folder=${dir}`);
} finally {
  await client.close();
}
