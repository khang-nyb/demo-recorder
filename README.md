# demo-recorder — demo videos for Claude Code

A Claude Code **plugin** that lets Claude **script, record and edit professional demo videos** of any website or web app — cut the way a motion designer would cut a product video, not a screen recording with captions on top.

- **Sharp capture:** Chromium's compositor frames at 2× pixel density (a 1440×900 viewport → 2880×1800, CFR 30 fps H.264), so zoomed text stays crisp. Headless: no screen capture, works on Wayland, over SSH, in CI.
- **Everything is logged:** every action with its time and on-screen box, the cursor path, the pages, the marks. Claude directs while recording (zoom, spotlight, callout, caption) and all of it lands in an editable `session.json`.
- **Studio engine ([HyperFrames](https://github.com/heygen-com/hyperframes)):** the UI in a browser window on a clean ground; eased camera with Screen-Studio-style auto shots clustered from the actions, follow-the-cursor pans and a view that stops above the captions; a smooth macOS-style cursor (arrow / hand / I-beam, sized for zoom, press squash); a one-line caption band; callouts placed beside their target on the least-crowded side with a connector (the camera brings off-screen targets in); spotlights; chapter titles; kinetic-type intro/outro; eased speed ramps with an indicator; freeze frames; dip cuts; key caps; click/whoosh/pop sounds; music; loudness to −14 LUFS; `.srt`/`.vtt`, YouTube chapters and a poster; 16:9, 9:16 (the camera follows the action), 1:1, 4:5.
- **Editing rules, enforced:** one line in the caption band, one callout at a time, nothing over a moving camera, camera → spotlight → callout stagger, reading time 0.5 s + 0.3 s/word — what the scheduler moved or dropped is reported. `hyperframes check` audits layout and contrast; `demo_preview` shows stills in seconds.
- **Fast engine (ffmpeg only)** as a fallback, and [ffmpeg-skill](https://github.com/kajisho5/ffmpeg-skill) (optional) for platform deliveries and upload checks.

It ships two things:

| | |
|---|---|
| **MCP server `demo-recorder`** | 25 tools. Recording: `demo_auth`, `demo_start`, `demo_goto`, `demo_caption`, `demo_click`, `demo_fill`, `demo_select`, `demo_press`, `demo_scroll`, `demo_wait` (`fastForward`), `demo_mark`, `demo_eval`, `demo_screenshot`. Directing: `demo_zoom`, `demo_highlight`, `demo_callout`. Editing: `demo_finish` (first cut), `demo_timeline`, `demo_preview` (stills + checks, no render), `demo_render` (re-cut from an edit patch), `demo_frames`, `demo_studio` (HyperFrames Studio in the browser). Delivery: `demo_export` (YouTube, Reels, Shorts, TikTok, X, LinkedIn, GIF, ProRes), `demo_resolve` (DaVinci Resolve timeline package). |
| **Skill `demo-video`** | The workflow: write the script (scenes, hero moments, captions), dry-run, record while directing, cut in passes with previews, verify, deliver, restore. `references/editing.md` holds the edit spec, the scheduler rules, the look and the banned defaults. Per-project presets make the second demo of a project fast. |

## Install

Requirements: Claude Code, Node.js ≥ 22, **ffmpeg ≥ 5** (with `ffprobe`) on PATH. The studio engine uses HyperFrames (Apache-2.0), installed with the MCP's npm packages; its telemetry is switched off. Optional: `npx ffmpeg-skill` (MIT) for platform exports and upload checks.

In Claude Code:

```text
/plugin marketplace add khang-nyb/demo-recorder
/plugin install demo-recorder@demo-recorder
```

Or from a terminal:

```bash
claude plugin marketplace add khang-nyb/demo-recorder
claude plugin install demo-recorder@demo-recorder
```

Restart Claude Code. On the first start the MCP server installs its npm packages and the Playwright Chromium build (~150 MB). If `/mcp` shows it failed or timed out on that first start, just reconnect it.

Check that it works end to end (MCP over stdio → record → MP4):

```bash
node ~/.claude/plugins/marketplaces/demo-recorder/mcp/selfcheck.mjs
```

The path may differ on your machine. `claude plugin list` shows where the plugin was installed.

Install ffmpeg if you don't have it:

| System | Command |
|---|---|
| macOS | `brew install ffmpeg` |
| Debian/Ubuntu | `sudo apt install ffmpeg fontconfig fonts-dejavu` |
| Arch | `sudo pacman -S ffmpeg ttf-dejavu` |
| Windows | `winget install ffmpeg` |

## Use

Ask Claude, for example:

- "Record a demo video of the checkout flow on http://localhost:3000"
- "Make a 60-second tour video of https://example.com"
- "Quay video demo tính năng X giúp mình" (Vietnamese works too; captions follow your language)
- "Write a script for a 2-minute launch video of feature X, then record and edit it"
- "In that video, zoom in on the status column at the result, add a chapter title per step and cut the loading at 0:40"

Videos are written to `~/demo-recordings/<name>/<name>.mp4`. Set `DEMO_RECORDER_OUT_DIR` to change the location, and `DEMO_RECORDER_FF_LABEL` to change the fast-forward badge text (default: `tua nhanh`).

### Tool flow

```text
demo_auth      { loginUrl, username, password }                      → state.json (login is never on video)
demo_start     { name, url, storageState, record:false }             ← dry run: demo_screenshot to check each step
demo_abort
demo_start     { name, url, storageState }                           ← record for real
demo_mark      { name:"suggest" }                                    ← scene boundary (edits anchor to "mark:suggest")
demo_caption   { text:"Click Suggest: the app ranks join options on real data" }
demo_click     { target:{ role:"button", name:"Suggest", within:"[role=dialog]" } }   → event 5
demo_wait      { target:{ role:"button", name:"Use" }, fastForward:8 }  ← this wait plays 8× faster
demo_zoom      { target:{ role:"cell", name:"edge" }, holdMs:2500 }   ← eased zoom in post, captions not cropped
demo_highlight { target:{ role:"row", nth:0 }, style:"spotlight" }
demo_callout   { style:"badge", text:"✓ Saved" }
demo_finish    { title:"My feature", subtitle:"What it shows", outro:{title:"Try it"}, style:"padded" }
demo_frames    { session:"…/session.json", at:["event:5", "mark:suggest+2"] }   ← look before you send
demo_timeline  { session:"…/session.json" }                          ← events, marks, current edit
demo_render    { session:"…/session.json", edit:{ cuts:[{start:"event:9.end", end:"event:11"}],
                 callouts:[{start:"mark:suggest", end:"mark:suggest+2.5", style:"chapter", title:"Step 2"}] } }
demo_render    { session:"…", range:{start:"event:12-1", end:"event:14+2"}, draft:true }  ← quick preview of one effect
```

**Targets:** use one of `selector`, `role` (+ `name`), `text`, `placeholder` or `label`. Refine the match with `within`, `hasText` or `nth` (−1 = last). A string in the form `"/…/"` is treated as a regex.

### Editing

`demo_finish` writes `session.json`: the raw recording, every logged event (`id`, `kind`, `t`, `tEnd`, `label`, `box`), the marks, and an `edit` built from what was directed during recording. `demo_render {session, edit}` merges a patch into it (top-level arrays replace, objects merge, `null` clears), renders and saves. Times are raw seconds or anchors such as `"event:7"`, `"event:7.end+1"`, `"mark:result-0.5"`, `"end"`. The full spec, with render order and recipes, is in [`skills/demo-video/references/editing.md`](skills/demo-video/references/editing.md).

Rendering a 3-minute recording with zooms, a padded frame and overlays takes about 30–40 s on a laptop. Session files from 1.x still render (their captions are burned into the page).

### Finish in DaVinci Resolve

`demo_resolve {session}` writes a folder that DaVinci Resolve (Free or Studio) opens with **File > Import > Timeline**: ProRes picture without burned captions, sound effects and music as separate WAVs, a timeline cut at every scene, captions as `.srt` and markers as `.edl`. Grade, mix and add footage there. With Resolve **Studio 21.1+**, Claude can also drive Resolve through its built-in MCP server (File > Setup AI Assistants). Steps, the routes compared and known traps: [`skills/demo-video/references/davinci-resolve.md`](skills/demo-video/references/davinci-resolve.md).

The timeline is validated against Apple's FCPXML 1.8 DTD and read back with OpenTimelineIO. It has not been tested inside Resolve yet: please open an issue if an import looks wrong.

## Presets for your projects

The first time you demo a project, the skill works out how to run it and how to log in, learns the selectors, and writes a preset into your repo as `docs/demo-preset.md` (template: `skills/demo-video/references/_template.md`). The next demo of that project starts from the preset. For deployed or public sites, see `skills/demo-video/references/public-website.md`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No `demo_*` tools | `/mcp` → reconnect `demo-recorder`; run `selfcheck.mjs` to see the error |
| `Executable doesn't exist … chromium` | `cd <plugin>/mcp && npx playwright install chromium` |
| `strict mode violation … resolved to 2 elements` | Narrow the target: `within`, `hasText`, `nth`, or a `/regex/` name |
| Click times out on a disabled button | A required field is still empty, or the page is still loading: `demo_wait { state:"enabled" }` |
| Text shows boxes | Install a font with the needed glyphs (Noto Sans / DejaVu); graphics are rendered by Chromium with system fonts |
| A zoom does nothing / warning "almost no effect" | The target is screen-wide; target the cell/text, or pass `box` / `zoom` |
| `ffmpeg failed` | Install ffmpeg; `demo_render` the saved `session.json` afterwards (the raw video is kept) |

Please be respectful: record only sites you own or are allowed to record, use test accounts, and don't try to get past captchas or bot protection.

---

## Tiếng Việt (tóm tắt)

**Cài:** trong Claude Code gõ

```text
/plugin marketplace add khang-nyb/demo-recorder
/plugin install demo-recorder@demo-recorder
```

Sau đó khởi động lại Claude Code. Máy cần có Node ≥ 22 và ffmpeg. Lần chạy đầu, plugin tự cài thư viện và Chromium; nếu `/mcp` báo lỗi hay timeout ở lần đó thì bấm reconnect.

**Dùng:** nói với Claude, ví dụ *"quay video demo luồng đăng ký trên http://localhost:5173"* hoặc *"quay tour 1 phút website https://…"*. Video nằm ở `~/demo-recordings/<tên>/<tên>.mp4`.

**Cách hoạt động (v3):** quay nét gấp đôi (2×), dựng bằng HyperFrames như một editor thật: cửa sổ trình duyệt trên nền sạch, camera zoom/lia mượt theo thao tác, con trỏ mượt, dải phụ đề riêng không đè UI, callout đặt cạnh đúng đối tượng có đường nối, tiêu đề chương, intro/outro chữ động, âm thanh click, bản dọc 9:16 cho Reels/Shorts. Claude viết kịch bản theo từng cảnh, chạy thử (chụp màn hình từng bước), rồi quay thật và "đạo diễn" ngay lúc quay (zoom, spotlight, callout). Sau đó Claude dựng video: intro/outro, chuyển cảnh, caption, tiêu đề chương, zoom/pan mượt, cắt đoạn thừa, tua nhanh đoạn chờ, dừng hình ở kết quả, khung nền bo góc, nhạc nền. Mọi thứ nằm trong `session.json` nên bạn chỉ cần nói "zoom vào cột X ở đoạn kết quả", "bỏ đoạn loading" là Claude dựng lại, không phải quay lại. Claude soát khung hình trước khi giao video. Lần đầu làm với một project, Claude lưu preset vào `docs/demo-preset.md` trong repo để lần sau nhanh hơn.

**Dựng tiếp trong DaVinci Resolve:** nói *"xuất sang DaVinci Resolve"*, Claude tạo một thư mục gồm timeline cắt sẵn theo cảnh, hình ProRes không dính phụ đề, hiệu ứng âm thanh và nhạc tách riêng, phụ đề `.srt` và marker. Trong Resolve (Free hay Studio đều được) chọn File > Import > Timeline rồi chỉnh màu, mix tiếng, chèn cảnh quay. Với Resolve Studio 21.1 trở lên, Claude điều khiển được Resolve qua MCP có sẵn (File > Setup AI Assistants).

## License

MIT
