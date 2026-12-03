/**
 * DaVinci Resolve hand-off: a self-contained folder that Resolve Free and Studio import without
 * scripting (File > Import > Timeline). Picture without captions (ProRes), sound effects and music
 * as separate WAVs, a timeline cut at every scene, captions as .srt, markers as .edl.
 * ProRes + PCM because Resolve on Linux reads no AAC, and H.264 only in Studio.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const plain = (s) => String(s ?? "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();

function run(tool, args) {
  const r = spawnSync(tool, ["-v", "error", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${tool} failed: ${(r.stderr || String(r.error)).slice(-1200)}`);
  return r.stdout.trim();
}

/** Scene starts in frames: intro, chapters, real cuts, outro. Scenes under half a second merge. */
export function sceneCuts(plan, frames, fps) {
  const points = [{ t: 0, name: plan.intro ? "Intro" : "Start" }];
  if (plan.intro) points.push({ t: plan.offset + plan.enter, name: "Demo" });
  for (const b of plan.band.filter((b) => b.kind === "chapter")) points.push({ t: b.start, name: plain([b.kicker, b.title].filter(Boolean).join(" - ")) });
  for (const t of plan.seams) points.push({ t, name: "Cut" });
  if (plan.outro) points.push({ t: plan.contentEnd, name: "Outro" });
  const min = Math.round(fps / 2), out = [];
  for (const p of points.map((p) => ({ name: p.name, at: Math.round(p.t * fps) })).sort((a, b) => a.at - b.at)) {
    const last = out.at(-1);
    if (last && p.at - last.at < min) { if (["Cut", "Demo", "Start"].includes(last.name)) last.name = p.name; }
    else if (frames - p.at >= min) out.push(p);
  }
  return out.map((p, i) => ({ ...p, frames: (out[i + 1]?.at ?? frames) - p.at }));
}

/** FCPXML 1.8: the last version where an asset carries `src` itself, the form Resolve reads. */
export function buildFcpxml({ name, fps, width, height, frames, scenes, picture, audio }) {
  const t = (f) => (f === 0 ? "0s" : `${f}/${fps}s`);
  const url = (f) => esc(pathToFileURL(f).href);
  const beds = audio.map((a, i) => `<asset-clip name="${esc(a.name)}" ref="a${i}" lane="${-(i + 1)}" offset="0s" start="0s" duration="${t(Math.min(a.frames, frames))}" audioRole="${a.role}"/>`).join("");
  const spine = scenes.map((s, i) => `            <asset-clip name="${esc(s.name)}" ref="v" offset="${t(s.at)}" start="${t(s.at)}" duration="${t(s.frames)}"${i === 0 && beds ? `>${beds}</asset-clip>` : "/>"}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.8">
  <resources>
    <format id="f" frameDuration="1/${fps}s" width="${width}" height="${height}"/>
    <asset id="v" name="${esc(path.basename(picture))}" src="${url(picture)}" start="0s" duration="${t(frames)}" hasVideo="1" format="f"/>
${audio.map((a, i) => `    <asset id="a${i}" name="${esc(path.basename(a.file))}" src="${url(a.file)}" start="0s" duration="${t(a.frames)}" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"/>`).join("\n")}
  </resources>
  <library>
    <event name="${esc(name)}">
      <project name="${esc(name)}">
        <sequence format="f" duration="${t(frames)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
${spine}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}

/** Resolve's marker EDL (Timelines > Import > Timeline Markers from EDL). */
export function buildMarkerEdl(name, markers, fps) {
  const p2 = (n) => String(n).padStart(2, "0");
  const tc = (f) => { const s = Math.floor(f / fps); return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(f % fps)}`; };
  const rows = markers.map((m, i) => {
    const span = `${tc(m.at)} ${tc(m.at + 1)}`;
    return `${String(i + 1).padStart(3, "0")}  001      V     C        ${span} ${span}  \n |C:ResolveColor${m.color} |M:${plain(m.name).replaceAll("|", "/")} |D:${m.frames}\n`;
  });
  return `TITLE: ${plain(name)}\nFCM: NON-DROP FRAME\n\n${rows.join("\n")}`;
}

/**
 * @param {object} o  name, plan (studio plan), clean (MP4 rendered without captions and music),
 *                    srt (path or null), music (edit.music or null), dir (package folder)
 */
export function writeResolvePackage({ name, plan, clean, srt, music, dir }) {
  const media = path.join(dir, "media");
  fs.mkdirSync(media, { recursive: true });
  const { fps } = plan;
  const picture = path.join(media, `${name}-picture.mov`);
  run("ffmpeg", ["-y", "-i", clean, "-map", "0:v:0", "-an", "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0", "-r", String(fps), picture]);
  const frames = Number(run("ffprobe", ["-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", picture]).split(",")[0]);
  const audio = [];
  const wav = (file, label, role, args) => {
    run("ffmpeg", ["-y", ...args, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s24le", file]);
    const seconds = Number(run("ffprobe", ["-show_entries", "format=duration", "-of", "csv=p=0", file]));
    audio.push({ file, name: label, role, frames: Math.floor(seconds * fps + 1e-3) });
  };
  if (run("ffprobe", ["-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", clean])) {
    wav(path.join(media, `${name}-sfx.wav`), "SFX", "effects", ["-i", clean, "-map", "0:a:0", "-vn"]);
  }
  if (music?.file) {
    // level and fades are baked in (24-bit), so the mix starts where the MP4 was
    const total = frames / fps, fade = music.fadeOut ?? 2.5;
    wav(path.join(media, `${name}-music.wav`), "Music", "music", ["-i", music.file, "-vn", "-t", String(total), "-af", `volume=${music.volume ?? 0.14},afade=t=in:d=1,afade=t=out:st=${Math.max(0, total - fade)}:d=${fade}`]);
  }
  const scenes = sceneCuts(plan, frames, fps);
  const at = (s) => Math.round(s * fps);
  const markers = [
    ...scenes.map((s) => ({ at: s.at, frames: 1, color: "Blue", name: s.name })),
    ...plan.callouts.map((c) => ({ at: at(c.start), frames: Math.max(1, at(c.end) - at(c.start)), color: "Yellow", name: `Callout: ${plain(c.title ?? c.text)}` })),
  ].sort((a, b) => a.at - b.at).filter((m, i, all) => i === 0 || m.at !== all[i - 1].at); // Resolve keeps one marker per frame
  const files = { timeline: path.join(dir, `${name}.fcpxml`), markers: path.join(dir, `${name}.markers.edl`), picture, audio: audio.map((a) => a.file) };
  fs.writeFileSync(files.timeline, buildFcpxml({ name, fps, width: plan.W, height: plan.H, frames, scenes, picture, audio }));
  fs.writeFileSync(files.markers, buildMarkerEdl(name, markers, fps));
  if (srt) { files.subtitles = path.join(dir, `${name}.srt`); fs.copyFileSync(srt, files.subtitles); }
  return { dir, files, frames, fps, scenes, markers: markers.length };
}
