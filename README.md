# demo-recorder — demo videos for Claude Code

A Claude Code **plugin** that records **captioned demo videos (MP4)** of any website or web app.

- **Browser:** Playwright drives headless Chromium, so no screen capture is involved; other windows never appear, and it works on Wayland, over SSH and in CI.
- **In-video overlays:** a caption bar and a visible cursor.
- **Rendering:** ffmpeg adds a title card, fast-forwards long waits with a badge, and outputs H.264 `+faststart`.

It ships two things:

| | |
|---|---|
| **MCP server `demo-recorder`** | 17 tools covering the whole recording: `demo_auth` (log in off-camera), `demo_start`, `demo_caption`, `demo_click`, `demo_fill`, `demo_select`, `demo_scroll`, `demo_wait` (with `fastForward`), `demo_screenshot`, `demo_finish` (→ MP4), `demo_render` (re-edit without re-recording), `demo_frames` (contact sheet to verify) … |
| **Skill `demo-video`** | The workflow Claude follows: plan scenes, dry-run with screenshots, record, verify frames, deliver, and restore whatever the demo changed. It includes a per-project **preset** system, so the second demo of a project is fast, plus recipes for feature demos, bug-fix evidence, website tours and mobile views. |

## Install

Requirements: Claude Code, Node.js ≥ 20, **ffmpeg** (with `ffprobe`) and fontconfig (`fc-match`) on PATH.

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

Videos are written to `~/demo-recordings/<name>/<name>.mp4`. Set `DEMO_RECORDER_OUT_DIR` to change the location, and `DEMO_RECORDER_FF_LABEL` to change the fast-forward badge text (default: `tua nhanh`).

### Tool flow

```text
demo_auth    { loginUrl, username, password }                      → state.json (login is never on video)
demo_start   { name, url, storageState, record:false }             ← dry run: demo_screenshot to check each step
demo_abort
demo_start   { name, url, storageState }                           ← record for real
demo_caption { text:"Click Suggest: the app ranks join options on real data" }
demo_click   { target:{ role:"button", name:"Suggest", within:"[role=dialog]" } }
demo_wait    { target:{ role:"button", name:"Use" }, fastForward:8 }  ← this wait plays 8× faster
demo_finish  { title:"My feature", subtitle:"What it shows", footer:"branch / URL" }
demo_frames  { video:"…/name.mp4", times:[2, 60, 120] }               ← look before you send
demo_render  { session:"…/session.json", title:"New title" }           ← re-edit in seconds
```

**Targets:** use one of `selector`, `role` (+ `name`), `text`, `placeholder` or `label`. Refine the match with `within`, `hasText` or `nth` (−1 = last). A string in the form `"/…/"` is treated as a regex.

## Presets for your projects

The first time you demo a project, the skill works out how to run it and how to log in, learns the selectors, and writes a preset into your repo as `docs/demo-preset.md` (template: `skills/demo-video/references/_template.md`). The next demo of that project starts from the preset. For deployed or public sites, see `skills/demo-video/references/public-website.md`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No `demo_*` tools | `/mcp` → reconnect `demo-recorder`; run `selfcheck.mjs` to see the error |
| `Executable doesn't exist … chromium` | `cd <plugin>/mcp && npx playwright install chromium` |
| `strict mode violation … resolved to 2 elements` | Narrow the target: `within`, `hasText`, `nth`, or a `/regex/` name |
| Click times out on a disabled button | A required field is still empty, or the page is still loading: `demo_wait { state:"enabled" }` |
| Title text shows boxes | Install a font with the needed glyphs (DejaVu/Liberation); `fc-match` must return a font file |
| `ffmpeg failed` | Install ffmpeg; `demo_render` the saved `session.json` afterwards (the raw video is kept) |

Please be respectful: record only sites you own or are allowed to record, use test accounts, and don't try to get past captchas or bot protection.

---

## Tiếng Việt (tóm tắt)

**Cài:** trong Claude Code gõ

```text
/plugin marketplace add khang-nyb/demo-recorder
/plugin install demo-recorder@demo-recorder
```

Sau đó khởi động lại Claude Code. Máy cần có Node ≥ 20 và ffmpeg. Lần chạy đầu, plugin tự cài thư viện và Chromium; nếu `/mcp` báo lỗi hay timeout ở lần đó thì bấm reconnect.

**Dùng:** nói với Claude, ví dụ *"quay video demo luồng đăng ký trên http://localhost:5173"* hoặc *"quay tour 1 phút website https://…"*. Video nằm ở `~/demo-recordings/<tên>/<tên>.mp4`.

**Cách hoạt động:** Claude chạy thử (chụp màn hình từng bước), rồi quay thật với caption và con trỏ. Các đoạn chờ backend được tua nhanh. Claude soát lại khung hình trước khi giao video. Lần đầu làm với một project, Claude lưu preset vào `docs/demo-preset.md` trong repo để lần sau nhanh hơn.

## License

MIT
