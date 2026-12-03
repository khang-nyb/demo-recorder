# Finishing in DaVinci Resolve

Use Resolve when the video needs what the studio engine does not do: colour grading, a real sound mix
(Fairlight), voice-over, extra footage (camera, B-roll), Fusion titles, delivery specs. For camera
moves, captions, callouts, chapters, cuts and 9:16, stay in `demo_render`: it is faster and repeatable.

Facts below were checked in December 2026 (Resolve 21.2). Sources at the end. Resolve changes its
scripting rules between point releases, so confirm against the user's installed version.

## 1. Make the package

`demo_resolve {session}` (after the cut is approved) renders once more and writes `<session folder>/resolve/`:

| File | What it is in Resolve |
|---|---|
| `<name>.fcpxml` | The timeline: V1 cut at the intro, every chapter, real cuts and the outro; SFX and music on their own audio tracks |
| `media/<name>-picture.mov` | ProRes 422 HQ, no sound, **no burned captions** (the empty band stays, so subtitles have a place). About 1.2 GB per minute at 1080p |
| `media/<name>-sfx.wav`, `-music.wav` | 24-bit stems. Music level and fades are baked in to match the MP4 |
| `<name>.srt` | Captions for a subtitle track: editable text, timing and style |
| `<name>.markers.edl` | Blue markers at scenes, yellow markers over callouts |

- ProRes and WAV on purpose: Resolve on Linux reads no AAC in either edition, and H.264/H.265 only in Studio.
- Cursor, zooms, callouts, chapter titles, intro and outro are **in the picture**. To change one: `demo_render`, then `demo_resolve` again (same file names; Resolve may need the clips relinked or refreshed).
- The stems are not loudness-normalised. Set the target in Resolve (YouTube: −14 LUFS) or on the way out.
- Vertical: `demo_resolve {session, edit:{aspect:"9:16"}, output:"…/resolve-9x16"}`.

## 2. Import (Free and Studio, no scripting)

1. New project. Set the timeline frame rate to the package's `fps` (30) **before** importing: Resolve locks it once the project has media.
2. File > Import > Timeline → `<name>.fcpxml`. On another computer, copy the whole `resolve/` folder and point Resolve at `media/` when it asks for the clips.
3. Media Pool: right-click > Import Subtitle → the `.srt`. Right-click the subtitle clip > Insert Selected Subtitles to Timeline Using Timecode (the timeline starts at 00:00:00:00, like the `.srt`).
4. Media Pool: right-click the timeline > Timelines > Import > Timeline Markers from EDL → the `.markers.edl`.
5. Check: the timeline length equals the MP4, the last caption matches its action, all clips are online.

## 3. Can Claude drive Resolve itself?

| Route | Edition | Status |
|---|---|---|
| **Built-in MCP server**: File > Setup AI Assistants, then restart Claude Code | **Studio 21.1+** | Official, first choice. Blackmagic's manual names Claude Desktop and Claude Code |
| `samuelgursky/davinci-resolve-mcp` (community, MIT): `npx davinci-resolve-mcp setup`, with Preferences > General > External scripting using = Local | Studio 18.5+ | For older Studio versions or more helpers. Third-party code: review it and ask the user before installing |
| Own Python script through `DaVinciResolveScript` | Studio | Resolve must be running, External scripting = Local |
| The package above, imported by hand | **Free** and Studio | Always works; Claude prepares, the user clicks |
| Community bridges for Free (Lua / in-app scripts) | Free | Fragile. 21.1 moved Python scripting to Studio and later builds restrict Lua further. Blackmagic's notes say this is deliberate, so do not look for a way around it |

If Resolve tools are connected, look at the tool list in the session; do not assume tool names from this page.

**Working order with live tools:** read the project and timeline first → duplicate the timeline (or the project) → import the package → compare clip count and length with the `demo_resolve` result → one change at a time, reading back each one → save → render → look at frames of the render.

**Good to hand over:** import, bins and names, markers, applying a LUT the user chose, render queue, several deliverables.
**Leave to the user:** the creative grade, the final mix, relinking or deleting media.

Prompts that work well:
- "Import resolve/orders.fcpxml into a new 30 fps project, then tell me the clip count, length and any offline clips."
- "Duplicate the current timeline as a backup, then colour the clips by scene name."
- "Render the timeline as ProRes 422 HQ and as a 1080p H.264 review copy into ./deliver."

## 4. Traps

- Projects opened in 21.1+ no longer open in 20.3. Back up the project library before an upgrade.
- An open dialog in Resolve blocks script and MCP calls: if calls hang, ask the user to look at the window.
- Scripts an assistant writes have its access to disk and network. Work on a copy of the project.
- `AppendToTimeline` with an `.srt` and a frame range has crashed Resolve 20.3; append the subtitle clip bare, with the playhead at the start of the timeline (captions land at the playhead).
- `DuplicateTimeline` makes the copy current. Switch back before editing.
- `InsertFusionTitleIntoTimeline` inserts on V1 at the playhead and pushes everything after it.
- Screen recordings are already display-referred (sRGB / Rec.709): no log-to-Rec.709 LUT, keep the grade light, check that text stays readable and brand colours stay right.

## 5. Out of Resolve

- Windows / macOS: Deliver page, H.264 or ProRes. Linux Free has no H.264/H.265 export: render ProRes or DNxHR with PCM audio.
- Then `demo_export {video:"…/final.mov", preset:"youtube"}` for the platform file, and `demo_frames {video, times:[…]}` to check it.

## 6. Installing Resolve

- Download only from Blackmagic: <https://www.blackmagicdesign.com/products/davinciresolve>. The user does this: the download asks for their details, and Studio needs a licence (about US$295, one-time).
- Other sites (for example davinciresolveclub.com, an independent guide site) are fine for reading, not for installers.
- Linux: Blackmagic names Rocky Linux 8.6, 32 GB RAM and a discrete GPU with 4 GB VRAM. Arch uses the AUR packages `davinci-resolve` / `davinci-resolve-studio`, which need the ZIP from Blackmagic. Integrated GPUs are outside the official requirements on Linux; a Windows or Mac machine can open the same package.

## Sources

- Blackmagic release notes 21.1: [Studio](https://www.blackmagicdesign.com/support/content/readme/baf7c071c0524fbf8ccc961925c9f443) ("Native MCP server for interacting with AI assistants"), [Free](https://www.blackmagicdesign.com/support/content/readme/59dd4eef1f4941c29fb8dc48b33f5c87) (Python scripting moved to Studio)
- Guides: [DaVinci Resolve Club: scripting API](https://davinciresolveclub.com/davinci-resolve-scripting-api/), [codecs](https://davinciresolveclub.com/davinci-resolve-supported-codecs-formats/), [Linux](https://davinciresolveclub.com/davinci-resolve-for-linux/), [subtitles](https://davinciresolveclub.com/auto-subtitles-davinci-resolve-free/); [Grainzilla: Claude and the built-in server](https://grainzilla.com/how-to-let-claude-drive-davinci-resolve-21-1-through-its-built-in-mcp-server/); [Eddie AI: four routes compared](https://www.heyeddie.ai/learn/eddie/claude-chatgpt-davinci-resolve); [ChatCut: setup and prompts](https://chatcut.io/blog/davinci-resolve-mcp) (the last two sell competing tools)
- Community code: [samuelgursky/davinci-resolve-mcp](https://github.com/samuelgursky/davinci-resolve-mcp), [emircbngl/davinci-resolve-mcp-free](https://github.com/emircbngl/davinci-resolve-mcp-free) (source of the measured traps), [scripting API README mirror](https://gist.github.com/X-Raym/2f2bf453fc481b9cca624d7ca0e19de8)
- Measured on Linux Free 21.1.1: [Hatada](https://tech.hatada.jp/en/posts/resolve-free-what-ai-can-still-do-en)
