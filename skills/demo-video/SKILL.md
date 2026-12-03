---
name: demo-video
description: Script, record and edit a professional demo video (MP4) of any website or web app — a local project's feature, a staging/prod site, or a public website — with the demo-recorder MCP (Playwright + ffmpeg). Writes a scene-by-scene script, dry-runs with screenshots, records while directing zooms/spotlights/callouts, then edits in post (intro/outro cards, transitions, captions, eased zoom/pan, chapter titles, cuts, speed-ups, freeze frames, padded frame, music), verifies frames and delivers; keeps a per-project preset. Use when the user asks to "quay video demo", "record a demo", "làm video test/demo", "quay website", "edit / dựng / biên tập video demo", "thêm zoom / hiệu ứng / animation vào video", "viết kịch bản video", or wants video evidence of a flow working in a real app.
---

# Demo video with the demo-recorder MCP

The `demo-recorder` MCP (tools `demo_*`, shipped in this plugin — see the plugin README) records a web app with headless Chromium at **2× pixel density** (sharp under zoom), logs every action with its on-screen box, the cursor path and the pages visited, and edits it into a finished video with the **studio engine** (HyperFrames): the UI in a browser window on a clean ground, an eased camera with auto shots clustered from the actions, a smooth cursor that matches pointer/text, a caption band, callouts placed beside their target with a connector, chapter titles, intro/outro with kinetic type, speed ramps, freeze frames, dip cuts, click/whoosh sounds, loudness to −14 LUFS, plus `.srt`/`.vtt`, YouTube chapters and a poster. A scheduler enforces editing rules (one line in the band, one callout at a time, nothing over a moving camera, reading time) and `hyperframes check` audits layout and contrast. The `fast` engine (ffmpeg only) is the fallback. No screen capture: Wayland / other windows / the user's desktop never appear.

You are the **writer, director and editor**: script the video, direct while recording (`demo_zoom`, `demo_highlight`, `demo_callout`, `demo_caption`, `demo_mark`), then cut it in passes with `demo_preview` (stills in seconds) and `demo_render` — never a re-recording for an edit. **Read `references/editing.md` before the first cut**: edit spec, scheduler rules, look, banned defaults, quality loop.

If the `demo_*` tools are missing, the MCP server is not connected: run `/mcp` and reconnect `demo-recorder` (the first start installs npm packages + Chromium and can time out once). Self-check: `node <plugin dir>/mcp/selfcheck.mjs`. Needs Node ≥ 22 and `ffmpeg`. Videos go to `~/demo-recordings/<name>/` unless `DEMO_RECORDER_OUT_DIR` is set. Optional: `npx ffmpeg-skill` adds platform exports and upload checks to `demo_export`.

## Step 0 — which project / site?

A **preset** records, per project, the URLs, how to start it, login, selectors, data that demos well and slow spots. Pick the target:

| Target | Do this |
|---|---|
| A project with a preset (`docs/demo-preset.md` or `.claude/demo-preset.md` in the repo) | Read it and follow it |
| A **local project without a preset** (repo in the working directory) | Onboard it (below), then continue |
| A **public / deployed website** (URL only, no repo) | Read `references/public-website.md` |

**Onboarding a new local project** (≈5 minutes, once):
1. Find how it runs: `README*`, `RUNNING*`, `package.json` scripts (`dev`, `start`, `preview`), `docker-compose*.yml`, `.env*` ports, framework config (`vite.config.*` port, `next.config.*`, Django/Rails/Laravel defaults 8000/3000/8000). Check what is already listening (`ss -ltnp`) before starting anything; start missing services in the background with logs in the scratchpad.
2. Find login: seeded users / test accounts in README, fixtures, seeds, `.env.example`. No test account → ask the user; never create accounts in shared/prod systems without asking.
3. Dry-run the target flow (`demo_start {record:false}` + `demo_screenshot`) to learn selectors and find demo-worthy data.
4. Save what you learned as a preset so the next demo of that project starts from there: write it into the project repo as `docs/demo-preset.md` (or `.claude/demo-preset.md`), following `references/_template.md`, and read that file first next time. Never put passwords or secrets in a preset — point to where they are kept.

## Workflow

1. **Make sure the app runs the code being demoed.** A backend started before a branch switch (no watch mode) still serves old code — check the process start time / branch and restart it if needed. Say so in the final report.
2. **Snapshot anything the demo will change** (config files, DB rows, registered connections) so you can restore it afterwards. Demos save things.
3. **Write the script (biên kịch)** before touching the browser; save it as `script.md` in the session folder. Show it to the user when the video is for an audience; for quick evidence just go.
   - A **story**: context/problem → action → visible result → takeaway. 3–6 scenes, 45 s–3 min (evidence < 90 s).
   - One row per scene: | # | Chapter (kicker + 1–3 words) | What the viewer must understand | Actions | Caption(s) — what to *notice*, ≤ ~12 words | Hero moment + direction (zoom / spotlight / note / badge / freeze) | ~s |
   - The **hero moment** of each scene (the value/state that proves the point) — that is where the camera goes. One focus at a time.
   - The look: intro (kicker, title with one **accent** word, subtitle), outro (call to action), `theme`, brand `accent`, aspect (16:9; 9:16 for Reels/Shorts).
4. **Authenticate once, off camera:** `demo_auth` → storage state → `demo_start {storageState}`.
5. **Dry run:** `demo_start {record:false}`, play the script, `demo_screenshot` at key points. Fix selectors until the whole flow passes; adjust the script if the real data tells a better story. Prefer role+name targets, `within` for dialogs, `/regex/` for dynamic labels.
6. **Record and direct:** `demo_start {name, url}` (records at 2×), then per scene:
   - `demo_mark {name}` → `demo_caption {text, holdMs ≈ 0.5 s + 0.3 s/word}`.
   - Act: `demo_click`, `demo_fill {typeDelayMs: 45–70}` (visible typing), `demo_select`, `demo_press`, `demo_scroll`. The cursor glides; each action gets an event id and box.
   - Hero moment: `demo_zoom {target}` for a small detail, `demo_highlight {target}` for one element among many, `demo_callout {target, title, text}` for what the screen doesn't say, `style:"badge"` for a confirmation. Each holds long enough to read.
   - Backend waits: `demo_wait {…, fastForward: 6–15}`.
7. **First cut:** `demo_finish {title, kicker, subtitle, outro, accent?}` → MP4 + `session.json` + `notes`/`warnings`/`check`.
8. **Edit passes** (`references/editing.md`): read the notes; add `chapters` at the marks, fix caption texts/timing, retarget zooms, add/remove callouts, `freeze` on the payoff, `cuts` for dead time. After each pass: `demo_preview {session, at:[intro, each chapter, each hero moment, outro]}` and look at the sheet; fix every `check` error. Then `demo_render`.
9. **Verify the MP4:** `demo_frames {session, at:[…]}` at the same moments. Hero readable, nothing covering what it explains, band one line, no cut-off text, diacritics fine.
10. **Deliver & clean up:** copy the MP4 (+ `.srt`, chapters, poster) to the project's evidence folder; restore the snapshot from step 2; report path, duration, the scene list, anything found/fixed while recording, the app state. Offer `demo_studio` (scrub it in the browser) and `demo_export` (YouTube / Reels / GIF …); a vertical version is a re-render with `aspect:"9:16"`, not a crop. When the user wants grading, a sound mix, voice-over or extra footage in **DaVinci Resolve**: `demo_resolve {session}` and `references/davinci-resolve.md`.

## Pitfalls seen in practice

- Captions at the **top** (default) — dialogs keep their actions at the bottom.
- A demo that exposes a bug is a result: fix it (with tests) or report it — never script around it silently.
- `pkill -f <pattern>` can kill your own shell when the pattern appears in the command line; kill by PID.
- Keep raw recordings: re-rendering is seconds, re-recording is minutes.
- Old (v1/v2) recordings: `engine:"fast"` (or studio without a cursor path); v1 captions are burned into the page and get cropped by zooms.
- A callout without `target` floats in a corner of the window — give a target whenever it is about one element.
- Studio renders need the HyperFrames CLI (installed with the MCP's npm packages); telemetry is switched off by the MCP.
- A zoom target that is screen-wide (a full-width block, a whole table) cannot be zoomed — target the cell/text, or pass a `box` (the render result lists such warnings).
- Captions are timed in raw seconds: a caption inside a 12× fast-forward flashes by. End narration before the span.

## Video types (pick per request)

- **Feature demo** (default): 45 s–3 min, intro + outro, chapter per scene, one caption per step, auto shots + 2–4 directed zooms on hero moments, a badge on the payoff, freeze on the result.
- **Bug / fix evidence**: before → after on the same data; caption states the expected vs actual; spotlight the wrong then the right value; speed-ups not cuts; keep it < 90 s.
- **Tutorial / walkthrough**: auto shots on, key caps on, `note` callouts for tips, slower captions.
- **Social vertical**: same recording, `demo_render {edit:{aspect:"9:16"}, output:"…-9x16.mp4"}`, captions short (≤ 8 words).
- **Website tour** (landing page, marketing site): no clicks needed beyond navigation — scroll sections with `demo_scroll {deltaY}` + short captions; 30–90 s; bigger viewport OK (1920×1080).
- **Mobile view**: `demo_start {width:390, height:844}` (iPhone-ish); captions shorter (≤ 60 chars).

## Project presets

- Editing reference (edit spec, anchors, recipes): `references/editing.md`
- Finishing in DaVinci Resolve (package, import, Claude + Resolve MCP, traps): `references/davinci-resolve.md`
- Public / deployed websites (no repo, no login or a given test account): `references/public-website.md`
- New project → fill `references/_template.md` into the project repo as `docs/demo-preset.md`
