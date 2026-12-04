# Web editor (step 1): a browser editor that renders through DaVinci Resolve Studio

A video editor in the browser, laid out the way DaVinci Resolve users expect (page tabs along the bottom, viewer on
top, node graph, primaries wheels, curves, scopes, the same terms and keyboard shortcuts), that does the editing and
grading in the browser and hands the render to DaVinci Resolve Studio running on the editor's computer, headless
when nobody has Resolve open. When Resolve cannot take the job it renders the same thing with ffmpeg.

It is this project's own design: the layout, workflow, terms and shortcuts follow Resolve so nobody is confused, but
the icons, colors and styling are drawn for this project. Nothing is copied from Blackmagic Design's artwork.

## Run it

Needs Python 3.10+ (standard library only), ffmpeg and ffprobe on PATH, and for Resolve renders DaVinci Resolve
Studio with Preferences > System > General > External scripting using: Local.

```
python -m web_editor serve            # http://127.0.0.1:8972/
python -m web_editor test-media       # a color chart, a test pattern clip and a gradient clip in the pool
python -m web_editor add <file>       # register a file on this computer (it stays where it is)
python -m web_editor colorcheck [--resolve]   # the color match check (below)
```

It listens on loopback only. To reach it from other computers put a private proxy in front, for example
`tailscale serve --bg --set-path=/web-editor http://127.0.0.1:8972` (the page works under a path prefix).
Requests that change anything need the header `X-Web-Editor: 1`.

On Windows, Resolve's scripting and a headless Resolve need the signed-in user's desktop session, not an ssh
session. `pc/start-web-editor.ps1` starts the connector there, hidden (a one-shot scheduled task runs
`run-hidden.vbs`, which runs `run-connector.cmd` with no window; the task is removed right away).
`pc/stop-web-editor.ps1 -Data <data folder>` quits a headless Resolve the connector started (never one a person
opened) and stops it. Settings go in `pc/web-editor.env.cmd` (not in git):

| Variable | Default | Meaning |
|---|---|---|
| `WEB_EDITOR_DATA` | `~/web-editor-data` | media, proxies, edits, LUTs, renders, job records |
| `WEB_EDITOR_PORT` / `WEB_EDITOR_HOST` | `8972` / `127.0.0.1` | where it listens |
| `WEB_EDITOR_RESOLVE_EXE`, `WEB_EDITOR_RESOLVE_ARGS` | Resolve's usual path, `-nogui` | how a headless Resolve is started |
| `WEB_EDITOR_IDLE_QUIT_S` | `600` | a Resolve the connector started quits after this long without jobs |
| `WEB_EDITOR_RESOLVE_FIRST_PROBE_S` | `75` | wait before the first scripting call to a freshly started Resolve |
| `WEB_EDITOR_PROJECT_FOLDER` | `Web editor` | Resolve project folder for the editor's projects |
| `WEB_EDITOR_GPU_BUSY_PCT`, `WEB_EDITOR_BUSY_GPUS` | `90`, all | a Resolve render waits while a watched GPU is this busy |
| `WEB_EDITOR_NVENC_GPU` | `0` | the GPU ffmpeg encodes on (an ffmpeg render only waits for that one) |
| `WEB_EDITOR_PAUSE_FILE` | `<data>/PAUSE` | while it exists, renders wait |
| `WEB_EDITOR_WAIT_RESOLVE_S` | `1800` | how long an "only Resolve" render waits for Resolve |

## What works in this step

- **Workspace**: the layout follows Resolve's pages. A menu bar (File, Edit, Trim, Timeline, Clip, Mark, View,
  Playback, Color, Workspace, Help), the interface toolbar with each page's panel toggles on the left and right and the
  edit's name in the middle, panels that fill the window with splitters between them (drag to resize, double-click to
  go back to the default), and the page bar along the bottom (Shift+2 to Shift+8). Which panels show and their sizes
  are kept in the browser until Workspace > Reset UI Layout. Help > Keyboard Shortcuts lists every key.
- **Media**: Media Storage (import, test media, drop anywhere), the source viewer, Metadata of the selected clip, and
  the Media Pool with a bin list, thumbnail or list view and search.
- **Edit**: toolbar toggles for Media Pool, Effects, Edit Index, Sound Library and Inspector. Dual viewers: the source
  viewer plays the pool clip with its own In and Out (click the viewer or press Q to make it active; I, O, Space and
  J/K/L then work on it), the timeline viewer shows the edit; both have timecode above, a scrub bar, a jog strip and
  transport under. Two video tracks with linked clip audio and waveforms; track headers with lock, auto track select,
  enable (a disabled video track is hidden and left out of renders) and, on audio, solo and mute (playback). The
  timeline toolbar: Selection (A), Trim Edit (T: dragging an edge ripples what follows, dragging the middle slips the
  source), Blade (B), Insert (F9), Overwrite (F10), Replace (F11), Place on Top (F12), Append (Shift+F12), Snapping
  (N), Position Lock, flags, markers (M, Shift+Up/Down), zoom to fit (Shift+Z) and the zoom slider. Drag to move
  (onto another track too), trim either edge, split at playhead (Ctrl+B), delete (Backspace) and ripple delete
  (Shift+Delete), In and Out (I, O, Alt+X). The Inspector has Video, Audio, Effect, Transition and File tabs and
  collapsible sections: Transform (Zoom, Position, Rotation Angle, Flip), Cropping and Timeline Settings (1920 x 1080
  or 1080 x 1920, frame rate, "Scale entire image to fit" or "Scale full frame with crop"). The Edit Index lists every
  event with source and record timecodes. Undo and redo (Ctrl+Z, Ctrl+Shift+Z), autosave.
- **Playback**: Space, J/K/L shuttle (press again to go faster, K with J or L for slow), arrows (frames, Shift for
  seconds), Up/Down to the previous or next edit, Home/End, loop (Ctrl+/). Proxies play in `<video>` elements; the
  picture is composited and graded in WebGL2.
- **Color**: toolbar toggles for Gallery, LUTs, Media Pool, Clips, Nodes and Lightbox. The viewer in the middle, the
  gallery on the left (Grab Still, Ctrl+Alt+G, keeps a frame and its grade; double-click a still to apply its grade),
  the node editor on the right (node boxes with number, label and picture, inputs and outputs, links; Alt+S add after,
  Shift+S add before, Ctrl+D disable, Delete, drag to reorder, right click menu, double-click to label), the clip
  strip with clip numbers, timecodes and track under it with a small timeline. The palettes along the bottom are
  grouped as in Resolve: Primaries (Lift/Gamma/Gain/Offset wheels with master rings and Y R G B values, Temp, Tint,
  Contrast, Pivot, Saturation), Curves (Y and per channel), Scopes (waveform, RGB parade, vectorscope with 75 percent
  targets and a skin tone line, histogram, 1 up or 2 up) and Info. Color Match, HDR, RGB Mixer, Motion Effects, Color
  Warper, Qualifier, Window, Tracker, Magic Mask, Blur, Key, Sizing and Keyframes have their tabs and say they are
  coming. A LUT slot per node (.cube), Shift+D bypass.
- **Deliver**: render settings on the left (the preset row with YouTube 1080p and Vertical 1080 x 1920, file name,
  location, Video, Audio and File tabs with format, codec, Render with: Resolve, else ffmpeg / Resolve only / ffmpeg,
  resolution, frame rate), the viewer and the Render Queue (Render All, progress, the log, a download link) on the
  right, the timeline under them with Render: Entire Timeline or In/Out Range.
- **Cut, Fusion, Fairlight**: their panel layout, dimmed, with a note that the page is coming and a button to the
  Edit page.

```mermaid
flowchart TB
  M["Menu bar: File, Edit, Trim, Timeline, Clip, Mark, View, Playback, Color, Workspace, Help"]
  T["Interface toolbar: panel toggles left and right, the edit name in the middle"]
  subgraph W["Workspace (panels with splitters, one page at a time)"]
    direction TB
    subgraph E["Edit page"]
      direction TB
      E1["Media Pool / Effects / Edit Index | Source viewer | Timeline viewer | Inspector"]
      E2["Timeline toolbar, track headers, ruler with markers, clips, playhead"]
      E1 --> E2
    end
    subgraph C["Color page"]
      direction TB
      C1["Gallery / LUTs | Viewer | Nodes"]
      C2["Clip strip and mini timeline"]
      C3["Primaries palette | Curves palette | Scopes and Info"]
      C1 --> C2 --> C3
    end
    subgraph D["Deliver page"]
      direction TB
      D1["Render Settings | Viewer | Render Queue"]
      D2["Timeline with Render: Entire Timeline or In/Out Range"]
      D1 --> D2
    end
  end
  P["Page bar: Media, Cut, Edit, Fusion, Color, Fairlight, Deliver"]
  M --> T --> W --> P
```

Screenshots of every page (made with `tools/shots.mjs`, which seeds a demo edit from the generated test media):
[Media](../docs/screens/media.png), [Cut](../docs/screens/cut.png), [Edit](../docs/screens/edit.png),
[Fusion](../docs/screens/fusion.png), [Color](../docs/screens/color.png),
[Fairlight](../docs/screens/fairlight.png), [Deliver](../docs/screens/deliver.png).

```
cd <a folder with playwright-core in node_modules>
node <repo>/web_editor/tools/shots.mjs http://127.0.0.1:8972/ <out folder>     # VIEWPORT=1440x900 for another size
```

## The color pipeline: one source of truth

```mermaid
flowchart TB
  A["grade.js: the node chain math<br/>(Temp/Tint, Offset, Lift, Gain, Gamma,<br/>Contrast and Pivot, Sat, curves, LUT)"] --> B["bake: 33 x 33 x 33 LUT"]
  B --> C["browser viewer<br/>WebGL2, float trilinear"]
  B --> D[".cube with the render request"]
  D --> E["Resolve: SetLUT on the clip's node<br/>(Resolve's LUT folder, Web editor subfolder)"]
  D --> F["ffmpeg fallback: lut3d, trilinear"]
  A --> G["per node CDL fit<br/>(for tweaking in Resolve, see below)"]
```

`static/js/grade.js` is the only place the grade math lives. Every clip's node chain is baked into a 33 point 3D LUT
from that math; the browser shows the picture through that LUT (sampled with exact float trilinear interpolation,
like Resolve's default and ffmpeg's `lut3d interp=trilinear`), and the same LUT goes to Resolve (`Graph.SetLUT` on
the clip's node, written into Resolve's LUT folder under `Web editor` and found after `RefreshLUTList`) and to the
ffmpeg fallback. The project is a DaVinci YRGB project without color management, so all three apply the LUT to the
same code values. Proxies are tagged with the sRGB transfer so the browser shows their code values unchanged.

Resolve 21's scripting API has no call to add nodes, so each clip gets the LUT on node 1. `nodeCdl()` fits each
browser node's primaries as an ASC CDL and the render request carries them; when a grade with enough serial nodes
is saved as `<data>/drx/serial-<n>.drx` (made once in Resolve: n serial nodes, Grab Still, export the still), the
connector applies it (`ApplyGradeFromDRX`), writes each CDL with `SetCDL` on its own node, disables those nodes and
puts the LUT on the last one, so the grade can be picked apart in Resolve without changing the render.

### The measured match

`python -m web_editor colorcheck` puts a 3 node test grade on the generated chart (24 checker patches, a 12 step grey
ramp, 12 saturated hues), renders it in headless Chrome through the real editor page, renders it through the
connector, and compares each patch with CIEDE2000 (sRGB, D65). Measured 2026-12-02 on the development PC:

| Comparison | still chart: mean / max dE2000 | H.264 chart: mean / max |
|---|---|---|
| browser vs the exact math | 0.12 / 0.50 | 0.65 / 1.54 |
| 33 point LUT vs the exact math | 0.02 / 0.19 | 0.02 / 0.22 |
| ffmpeg render vs browser | 0.23 / 0.76 | 0.33 / 0.75 |
| Resolve render vs browser | pending (below) | pending |

The H.264 row includes video decoding: the browser plays the proxy (a second encode), the renderers read the
original. A dE2000 under 1 is not visible side by side. The Resolve row needs a Resolve that is not busy with
someone's own project: run `python -m web_editor colorcheck --resolve` and it is filled in
(`<data>/colorcheck/<still|video>/report.json`).

## Headless Resolve and the person's own Resolve

- Resolve is running with its window: the connector attaches through the scripting API and only renders when the
  project open in it is one of its own (`WebEditor <edit id>`). It never switches, saves, closes or changes a
  project of the person's. With "Resolve, else ffmpeg" the job renders with ffmpeg instead; with "Resolve only" it
  waits.
- Resolve is not running: the connector starts `Resolve.exe -nogui` in the desktop session, waits 75 s before the
  first scripting call, renders, and quits it after `WEB_EDITOR_IDLE_QUIT_S` without jobs. While that headless
  Resolve runs, opening Resolve by hand does not give a window (one Resolve at a time): press "Quit headless" on
  the Deliver page, or wait for the idle quit.
- `-nogui` on Resolve Studio 21.1 on Windows: the API's README documents it, and earlier automation on this
  setup ran `Resolve.exe -nogui` from a one-shot scheduled task in the user session with no window and scripting
  answering after about 60 to 75 s (probing earlier broke attaching; long single renders on a shared GPU could hang,
  so keep renders short or the GPU free). The connector records what it saw on each start (seconds until scripting
  answered, any visible window, whether focus moved) in `/api/info` under `resolve.launch`.
- Renders wait while a game runs (fullscreen foreground app or a Steam/Epic game process), while the pause file
  exists, or while a watched GPU is nearly fully used.

## API

| Method | Path | |
|---|---|---|
| GET | `api/info` | Resolve state, busy reason, presets, NVENC |
| GET | `api/media`, `api/media/<id>/proxy`, `api/media/<id>/thumb`, `api/media/<id>/wave` | the pool (proxies support Range; wave: audio peaks, 50 per second) |
| POST | `api/media/upload?name=`, `api/media/test` | upload a file (raw body), make test media |
| GET/POST | `api/luts`, `api/luts/<name>.cube`, `api/luts/upload?name=` | user LUTs |
| GET/POST | `api/edits`, `api/edits/<id>` | saved edits (the browser's state) |
| POST | `api/render` | an edit list (see `edit.py`), returns a job |
| GET | `api/jobs`, `api/jobs/<id>`, `api/jobs/<id>/file` | progress, log, download |
| POST | `api/jobs/<id>/cancel`, `api/resolve/quit` | cancel a waiting job, quit our headless Resolve |

## The plan after this step

```mermaid
flowchart TB
  subgraph S1["Step 1 (this): one computer"]
    UI["Browser editor<br/>Edit lite, Color, Deliver"] -->|"edit list + baked LUTs"| CON["Connector<br/>HTTP on loopback"]
    CON --> RES["Resolve Studio<br/>attached or -nogui"]
    CON --> FF["ffmpeg fallback"]
  end
  subgraph S2["Step 2: the timeline editor"]
    T2["more tracks, titles, transitions,<br/>audio levels, source viewer, ripple and roll trims,<br/>keyframes, power windows, qualifiers"]
  end
  subgraph S3["Step 3: Clipper and other people"]
    CL["Clipper Edit button opens a clip<br/>as an edit"] --> REL["relay on the Clipper server"]
    REL --> PC1["each person's connector<br/>paired to their account"]
    PC1 --> R2["their own Resolve Studio"]
  end
  S1 --> S2 --> S3
```

Step 2, the timeline editor: more video and audio tracks, a source viewer with its own In/Out (F9/F10 from it),
ripple, roll, slip and slide trims, transitions and titles (Resolve's Cross Dissolve and Text+ through the API),
audio levels and fades, speed changes, keyframes for transforms, then on the Color page: Color Warper style
controls, qualifiers and power windows (masks baked per frame are out of reach for a LUT, so these need node by
node rendering in Resolve: the plan is to generate DRX grades rather than LUTs once there is a template set).

Step 3, Clipper integration and a connector per person: Clipper's "Edit" button creates an edit from a clip (media
already on the server) and opens this editor. People who have Resolve Studio install the connector (this package,
packaged with a small installer) on their own computer and pair it with their Clipper account with a one-time code;
the connector keeps an outgoing WebSocket to a relay on the Clipper server, so it needs no open port, and renders
come back as uploads. Media goes to the connector by signed download links; proxies are made on the server so the
browser does not depend on the connector being online. Each connector only ever touches its own `Web editor`
project folder, the same rules as here.
