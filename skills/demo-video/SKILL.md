---
name: demo-video
description: Record a captioned demo video (MP4) of any website or web app — a local project's feature, a staging/prod site, or a public website — with the demo-recorder MCP (Playwright + ffmpeg). Plans scenes, dry-runs with screenshots, records, fast-forwards waits, verifies frames, delivers, and keeps a per-project preset so the next demo of that project is quick. Use when the user asks to "quay video demo", "record a demo", "làm video test/demo", "quay website", "screen-record the feature", or wants video evidence of a flow working in a real app.
---

# Demo video with the demo-recorder MCP

The `demo-recorder` MCP (tools `demo_*`, shipped in this plugin — see the plugin README) drives headless Chromium, overlays a **caption bar** and a **visible cursor**, records the session and renders an **MP4** (title card + long waits fast-forwarded with a fast-forward badge (label via `DEMO_RECORDER_FF_LABEL`, default "tua nhanh")). No screen capture: Wayland / other windows / the user's desktop never appear.

If the `demo_*` tools are missing, the MCP server is not connected: run `/mcp` and reconnect `demo-recorder` (the first start installs npm packages + Chromium and can time out once). Self-check: `node <plugin dir>/mcp/selfcheck.mjs`. Rendering needs `ffmpeg` on PATH. Videos go to `~/demo-recordings/<name>/` unless `DEMO_RECORDER_OUT_DIR` is set; copy the final MP4 wherever the user wants it.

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
3. **Plan scenes** as a short story: *problem → action → visible result*. One caption per idea, in the user's language, ≤ ~120 characters, stating what the viewer should notice ("Result: edge path ranked first · …"), not what is being clicked.
4. **Authenticate once, off camera:** `demo_auth` → saves a storage state; pass it to `demo_start` so no password is typed on video.
5. **Dry run first:** `demo_start {record:false}` and go through the steps, using `demo_screenshot` at key points to check selectors and data. Fix selectors until the whole flow passes, then `demo_abort`/`demo_finish`.
   - Prefer role+name targets (`{role:"button", name:"Save joins"}`), scope with `within:"[role=dialog]"`, use `/regex/` names for dynamic labels, `nth` for duplicates.
   - When the page first auto-loads something, wait for it (`demo_wait {state:"enabled"}` on its button) before clicking again.
   - Pick demo data that *shows* the feature (filter to records that actually have joined content, open the richest row — `demo_eval` can compute which one).
6. **Record:** `demo_start {record:true}` and replay the steps. Give the viewer time: caption `holdMs` ≈ 60 ms/char, 3–6 s on result screens. Wrap every backend wait (schema discovery, previews, LLM calls) in `demo_wait {…, fastForward: 6–15}` so it plays fast with a badge instead of dead air. Use `demo_mark` at scene boundaries.
7. **Finish:** `demo_finish {title, subtitle, footer}` → MP4 + `session.json`.
8. **Verify before delivering:** `demo_frames` at the title, mid-scene, a fast-forwarded span and the final result; look at them. Check captions render with diacritics, badges show, nothing important is hidden behind the caption. Re-edit with `demo_render` (change title / segments) instead of re-recording when only the cut is wrong.
9. **Deliver & clean up:** copy the MP4 to the project's evidence folder, restore the snapshot from step 2, and report: path, duration, what each scene shows, anything found/fixed while recording, and what state the app/services were left in.

## Pitfalls seen in practice

- Captions at the **top** (default) — dialogs keep their actions at the bottom.
- A demo that exposes a bug is a result: fix it (with tests) or report it — never script around it silently.
- `pkill -f <pattern>` can kill your own shell when the pattern appears in the command line; kill by PID.
- Keep raw recordings: re-rendering is seconds, re-recording is minutes.

## Video types (pick per request)

- **Feature demo** (default): 2–5 min, title card, one caption per step, result screens held 3–6 s.
- **Bug / fix evidence**: before → after on the same data; caption states the expected vs actual; keep it < 90 s.
- **Website tour** (landing page, marketing site): no clicks needed beyond navigation — scroll sections with `demo_scroll {deltaY}` + short captions; 30–90 s; bigger viewport OK (1920×1080).
- **Mobile view**: `demo_start {width:390, height:844}` (iPhone-ish); captions shorter (≤ 60 chars).

## Project presets

- Public / deployed websites (no repo, no login or a given test account): `references/public-website.md`
- New project → fill `references/_template.md` into the project repo as `docs/demo-preset.md`
