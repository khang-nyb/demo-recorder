/**
 * High-quality capture for demo-recorder 3.
 *
 * Playwright's recordVideo is VP8 at a low bitrate and 1× pixels: text turns to mush as soon as
 * the edit zooms in. Instead we take Chrome's compositor frames through CDP screencast at
 * deviceScaleFactor 2 (a 1440×900 viewport → 2880×1800 frames, JPEG q92), and turn the
 * variable-rate frame stream into a constant-rate H.264 master on the fly (a frame is repeated
 * until the next one arrives, so idle pages cost nothing to capture).
 *
 * The frames carry wall-clock timestamps, so the video and the event log share one clock:
 * session time 0 = the moment capture started.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";

export class ScreencastRecorder {
  /**
   * @param page    Playwright page
   * @param context its BrowserContext (for the CDP session)
   * @param opts    { output, fps=30, scale=2, width, height, quality=92, crf=14 }
   */
  constructor(page, context, opts) {
    this.page = page; this.context = context;
    this.opts = { fps: 30, scale: 2, quality: 92, crf: 14, ...opts };
    this.written = 0; this.last = null; this.frames = 0; this.queue = Promise.resolve();
    this.stopped = false;
  }

  async start() {
    const { output, fps, crf, width, height, scale } = this.opts;
    this.ffmpeg = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
      "-vf", `scale=${width * scale}:${height * scale}:flags=lanczos,format=yuv420p`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-g", String(fps), "-tune", "stillimage",
      "-movflags", "+faststart", output], { stdio: ["pipe", "ignore", "pipe"] });
    this.stderr = "";
    this.ffmpeg.stderr.on("data", (c) => { this.stderr = (this.stderr + c).slice(-4000); });
    this.ffmpeg.stdin.on("error", () => {});
    this.done = new Promise((resolve) => this.ffmpeg.on("close", (code) => resolve(code)));
    this.cdp = await this.context.newCDPSession(this.page);
    this.cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      this.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      if (this.stopped) return;
      const buf = Buffer.from(data, "base64");
      const ts = metadata.timestamp ?? Date.now() / 1000;
      this.frames++;
      this.queue = this.queue.then(() => this.#push(buf, ts));
    });
    this.t0 = Date.now();
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg", quality: this.opts.quality, everyNthFrame: 1,
      maxWidth: width * scale, maxHeight: height * scale,
    });
    return this.t0;
  }

  /** Write frames up to the slot of timestamp ts, then remember buf as the current picture. */
  async #push(buf, ts) {
    const idx = Math.floor((ts * 1000 - this.t0) / 1000 * this.opts.fps);
    if (!this.last) { this.last = buf; }
    while (this.written < idx) await this.#write(this.last);
    this.last = buf;
  }

  #write(buf) {
    this.written++;
    if (this.ffmpeg.stdin.write(buf)) return Promise.resolve();
    return new Promise((resolve) => this.ffmpeg.stdin.once("drain", resolve));
  }

  /** Stop capture, fill up to now with the last frame and finish the file. Returns seconds. */
  async stop() {
    const end = Date.now();
    this.stopped = true;
    await this.cdp.send("Page.stopScreencast").catch(() => {});
    await this.queue;
    if (!this.last) {
      // nothing ever painted (blank page): grab one screenshot so the file is valid
      this.last = await this.page.screenshot({ type: "jpeg", quality: 92 }).catch(() => null);
    }
    const target = Math.max(1, Math.floor((end - this.t0) / 1000 * this.opts.fps));
    if (this.last) while (this.written < target) await this.#write(this.last);
    this.ffmpeg.stdin.end();
    const code = await this.done;
    if (code !== 0) throw new Error(`capture encoder failed: ${this.stderr.slice(-1500)}`);
    if (!fs.existsSync(this.opts.output)) throw new Error("capture produced no file");
    return { seconds: this.written / this.opts.fps, frames: this.frames, written: this.written };
  }

  async abort() {
    this.stopped = true;
    await this.cdp?.send("Page.stopScreencast").catch(() => {});
    try { this.ffmpeg?.stdin.end(); this.ffmpeg?.kill("SIGKILL"); } catch { /* gone */ }
  }
}
