#!/usr/bin/env node
/**
 * End-to-end self check: starts the MCP server over stdio (like Claude Code does), records a
 * small local page (caption, fill, select, click, a fast-forwarded wait), renders the MP4 and
 * a contact sheet. Exit code 0 = everything works (Playwright + Chromium + ffmpeg + MCP).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-recorder-check-"));
const page = path.join(dir, "page.html");
fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:120px 60px">
<h1>Demo recorder self-check</h1>
<label>Tên <input id="name" placeholder="Nhập tên"></label>
<select id="kind"><option>Edge</option><option>Key join</option></select>
<button id="go" onclick="this.disabled=true;setTimeout(()=>{document.getElementById('out').textContent='Xong: '+document.getElementById('name').value+' · '+document.getElementById('kind').value;this.disabled=false},4000)">Chạy</button>
<p id="out"></p><section style="margin-top:900px"><h2 id="pricing">Pricing</h2><p>Section further down (website-tour scroll)</p></section></body>`);

const client = new Client({ name: "selfcheck", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(import.meta.dirname, "server.mjs")], env: { ...process.env, DEMO_RECORDER_OUT_DIR: dir } }));
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (result.isError) throw new Error(`${name}: ${text}`);
  console.log(`✔ ${name}${text ? ` → ${text.split("\n")[0].slice(0, 120)}` : ""}`);
  return result;
};
try {
  const tools = await client.listTools();
  console.log(`tools: ${tools.tools.map((t) => t.name).join(", ")}`);
  await call("demo_start", { name: "selfcheck", url: `file://${page}`, width: 1280, height: 720 });
  await call("demo_caption", { text: "Tự kiểm tra: gõ, chọn, bấm và chờ (đoạn chờ được tua nhanh)", holdMs: 1500 });
  await call("demo_fill", { target: { placeholder: "Nhập tên" }, value: "Khang", typeDelayMs: 60 });
  await call("demo_select", { target: { selector: "#kind" }, option: "Key join" });
  await call("demo_click", { target: { role: "button", name: "Chạy" } });
  await call("demo_wait", { target: { selector: "#go" }, state: "enabled", fastForward: 8 });
  await call("demo_mark", { name: "done" });
  await call("demo_scroll", { target: { text: "Pricing" } });
  await call("demo_scroll", { deltaY: -400 });
  const shot = await call("demo_screenshot", {});
  if (!shot.content.some((c) => c.type === "image")) throw new Error("screenshot returned no image");
  await call("demo_caption", { text: "Hoàn tất", holdMs: 1200 });
  const finished = await call("demo_finish", { title: "Demo recorder", subtitle: "Self-check · caption · cursor · tua nhanh", footer: "tools/demo-recorder-mcp" });
  const info = JSON.parse(finished.content[0].text);
  if (!fs.existsSync(info.output) || info.duration < 5) throw new Error(`bad output ${JSON.stringify(info)}`);
  if (!(info.duration < info.rawDuration + 4)) throw new Error("fast-forward did not shorten the video");
  const sheet = await call("demo_frames", { video: info.output, times: [1, 5, info.duration - 1], width: 480 });
  fs.writeFileSync(path.join(dir, "sheet.png"), Buffer.from(sheet.content[0].data, "base64"));
  console.log(`\nOK  mp4=${info.output}  raw=${info.rawDuration.toFixed(1)}s → final=${info.duration.toFixed(1)}s (incl. 4s title)\n    sheet=${path.join(dir, "sheet.png")}`);
} finally {
  await client.close();
}
