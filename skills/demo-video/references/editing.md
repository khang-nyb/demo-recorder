# Editing a recording (demo-recorder 3.x)

Read this before the first cut and before every edit pass. Everything here is applied in
post-production from `session.json`; changing the cut never needs a re-recording.

## How it fits together

```
recording ─────────► session.json ─────────► studio engine (HyperFrames) ─► MP4 + .srt/.vtt + chapters + poster
 2× screencast        ├ video: master.mp4 (2880×1800, CFR 30)   │  composition in <session>/studio/index.html
 + event log          ├ events[]: id, kind, t, tEnd, box, click, cursorStyle
 + cursor path        ├ cursor[]: every glide (t0,t1,x0,y0,x1,y1)
                      ├ pages[], marks[]
                      └ edit{}: the script of the cut (what you directed + what you patch)
```

- `demo_timeline {session}` — events/marks/edit and where each event lands in the last render.
- `demo_preview {session, at:[…], edit?}` — stills of the composition + layout/contrast check +
  scheduler notes, **in seconds, without rendering**. Use it after every edit pass.
- `demo_render {session, edit:{…}}` — merge the patch, render, save. Arrays replace; objects
  merge; `null` clears. Long patches: write a JSON file, pass `editFile`.
- `demo_studio {session}` — the same composition in the HyperFrames Studio preview (browser) for the
  user to scrub and judge. Hand edits there are overwritten by the next render.
- `demo_export {session, preset}` — platform deliveries (ffmpeg-skill when installed).

## The look (defaults, and why)

A product demo is the product's UI working. The defaults are chosen to keep it the hero and to
avoid what makes generated video look generated:

| Part | Default | Rule |
|---|---|---|
| Ground | flat warm grey `#E8E5DE` with 3.5 % grain (`look.theme: "light"`), or neutral `#1E1E1F` (`dark`) | never a navy void, purple/blue gradient, glow, particles |
| Window | browser chrome (traffic lights, live URL), radius 1.2 % of the short side, layered soft shadow | the UI fills ≥ 70 % of the width |
| Accent | `look.accent` (brand colour, default `#2457F5`) | one focus per frame: the bold word, the connector, the badge |
| Type | Inter; captions 3.1 % of height (≥ 33 px at 1080), cards 2.6 %, chapter 4.4 % | text that must be read ≥ 28 px at 1080; never shrink type to fit — cut words |
| Caption band | under the window, one line at a time | captions never cover the UI |
| Cursor | macOS-style arrow / hand / I-beam drawn from the logged path, `z^0.45` size under zoom | no click rings; a press squash + a click sound |

## Edit spec (v3)

```jsonc
{
  "engine": "studio",                     // studio (quality) | fast (ffmpeg only)
  "aspect": "16:9",                        // 16:9 | 9:16 | 1:1 | 4:5 — 9:16 keeps the camera on the action
  "look": { "theme": "light", "accent": "#2457F5", "ground": null, "chrome": true },
  "intro":  { "kicker": "Acme Ops", "title": "Quản lý đơn hàng **nhanh hơn**", "subtitle": "…", "footer": "v2.4 · staging" },
  "outro":  { "title": "Thử ngay hôm nay", "subtitle": "acme.example/ops" },

  "chapters": [ { "at": "mark:create", "kicker": "Bước 2", "title": "Tạo đơn" } ],      // band title per scene
  "captions": [ { "start": "event:3", "end": "event:8", "text": "Lọc theo trạng thái: chỉ còn đơn **đã giao**" } ],

  "zooms":  [ { "start": "event:12+0.6", "end": "event:12+3", "target": "event:12", "zoom": 2 } ],
  "autoZoom": { "enabled": true, "zoom": 1.7, "gap": 2.5, "distance": 320, "hold": 0.9 },
  "camera": { "follow": true, "maxZoom": 2.2 },

  "highlights": [ { "start": "event:16", "end": "event:16+2", "target": "event:16", "style": "spotlight" } ],
  "callouts": [
    { "start": "event:17", "end": "event:17+3", "target": "event:17", "style": "note", "title": "Cập nhật ngay", "text": "Doanh thu tăng **tức thì**" },
    { "start": "event:21", "end": "event:21+2", "target": "event:21", "style": "badge", "text": "✓ Đã lưu" },
    { "start": "mark:api", "end": "mark:api+4", "style": "lower-third", "title": "API v1", "text": "code-to-code" }
  ],

  "cuts":   [ { "start": "event:9.end", "end": "event:11-0.5" } ],   // dip cut (3 frames darken) at the seam
  "speed":  [ { "start": 40.2, "end": 71, "speed": 10 } ],           // eased ramp in/out + "▶▶ 10×" in the chrome
  "freeze": [ { "at": "mark:result+0.4", "seconds": 1.5 } ],

  "keys": true,                            // key caps for demo_press (Esc, Enter ↵, ⌘ K)
  "cursor": { "hide": false, "size": 1 },
  "sound": { "clicks": true, "whoosh": true, "pops": true },
  "music": { "file": "/path/bed.mp3", "volume": 0.14, "fadeOut": 2.5 },
  "motionBlur": false,                     // HyperFrames page motion blur on fast moves (slower render)
  "fps": 30, "crf": 15, "output": "/path/final.mp4"
}
```

Times are raw-recording seconds or anchors: `"event:7"`, `"event:7.end"`, `"mark:result"`, `"start"`,
`"end"`, each with `±offset`. Prefer anchors: they survive a re-recording of the same script.
`target: "event:N"` reuses the on-screen box logged for that action.

## What the scheduler enforces (and reports in `notes`)

1. **The caption band carries one line at a time.** Chapters and lower-thirds outrank captions:
   a caption that would start under a chapter waits; one that would run into a chapter leaves first.
   Nothing enters the band while the window is still flying in after the intro.
2. **Reading time**: 0.5 s + 0.3 s a word. A line shown for less is reported; a caption read long
   ago leaves after reading time + 3 s.
3. **One callout at a time.** A new one waits for the previous to be read, or cuts it short once it
   has been read.
4. **Nothing over a moving camera.** Callouts enter as the camera settles and leave before it moves
   again; if there is no calm moment the callout is dropped (reported).
5. **Camera → spotlight → callout.** Spotlight +0.25 s after the camera starts; a callout on the same
   target +0.3 s after its spotlight, its connector drawn first.
6. **Camera**: moves ease both ways (`power2.inOut`, in 0.9 s, out 0.75 s, pan 0.8 s), never bounce;
   auto shots cluster actions ≤ 2.5 s / ≤ 320 px apart (a click that opens a dialog joins the typing
   in it); shots < 1.5 s are extended; shots close together pan across instead of zooming out and in;
   inside a shot the camera follows the cursor out of the central 60 %. A directed zoom on a wide
   target becomes a 1.4× push-in (reported).
7. **Callout placement** (in the page, after fonts load): beside the target on the side with the
   least overlap with the target (+14 px), cursor, caption band, frame edge and other overlays;
   right is preferred; the side is locked for the callout's life.

## Directing rules (what a good editor does)

- **One hero per moment.** The thing that proves the point (a value, a status, a new row) gets the
  zoom *or* the spotlight, then a short callout if the screen does not say it. Not all three at
  once — the scheduler staggers them, but you decide whether they are needed.
- **The caption says what to notice, not what is clicked.** "Doanh thu cập nhật ngay" beats "Bấm Lưu".
- **Chapters mark scenes**, 2–5 per video, 1–3 words + a kicker ("Bước 2").
- **Waits are fast-forwarded, not cut**, in evidence videos; cut only dead time nobody needs.
- **Hold the result.** Freeze 1–2 s on the payoff if the app moves on.
- **Hold while recording**: give each caption its reading time (`holdMs` ≈ 0.5 s + 0.3 s/word);
  the notes list every line that came out too short — fix by `freeze`, a shorter text, or re-record.
- **Sound** is on by default (clicks on real clicks, whoosh on the intro/outro, pop on badges). Music
  only from a file the user gives.
- **Banned** (defaults that make a video look generated): navy/purple gradient grounds, glow,
  floating particles, every element fading and sliding up the same way, click rings, text that moves
  while it is read, titles that keep drifting, a HUD of decorative labels, a logo docked in a corner,
  three cards in a row, a title over a dimmed screenshot.

## Quality loop

1. `demo_finish` → first cut (+ `notes`, `warnings`, `check`).
2. Read the notes. Fix the edit: chapters, caption texts/timing, zoom targets, callouts, cuts.
3. `demo_preview {session, at:[…every hero moment, each chapter, intro, outro…]}` and **look** at the
   sheet: is the hero readable? does anything cover what it explains? does the band hold one line?
   is anything cut off by the zoom? Then `check` findings: fix every error, weigh warnings.
4. `demo_render` once the stills are right, then `demo_frames` on the MP4 at the same moments.
5. Deliver; offer `demo_studio` so the user can scrub it, and `demo_export` for platforms.

## Recipes

**Launch / feature video (audience):** intro with kicker + accent word, chapters per scene, captions,
autoZoom on, 2–3 directed zooms on hero values, one note callout per scene max, a badge on the
payoff, freeze 1.5 s on the result, outro with a call to action, music if provided. 45–120 s.

**Bug-fix evidence:** no intro beyond a title; lower-third "Trước fix" / "Sau fix"; spotlight the
wrong value, then the right one; speed-ups (not cuts) for waits; autoZoom off; < 90 s.

**Tutorial:** autoZoom on, `keys` on, note callouts for tips, chapters per step, slower holds.

**Vertical (Reels/Shorts):** `demo_render {edit:{aspect:"9:16"}, output:"…-9x16.mp4"}` — the camera
stays zoomed on the action and follows it; captions sit in a taller band.

**Old (v1/v2) recordings**: render with `engine:"fast"`, or `studio` (no cursor path; captions
burned into v1 pages get cropped by zooms).
