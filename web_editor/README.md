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

- **Pages**: Media, Cut, Edit, Fusion, Color, Fairlight, Deliver along the bottom (Shift+2 to Shift+8). Edit (lite),
  Color and Deliver work; Media shows the pool; Cut, Fusion and Fairlight say they are not in this version.
- **Edit**: media pool (upload, drag and drop, generated test media), two video tracks with linked clip audio,
  drag to move (onto another track too), trim either edge, blade tool (B) and split at playhead (Ctrl+B), delete
  (Backspace) and ripple delete (Shift+Delete), insert (F9), overwrite (F10), place on top (F12), append
  (Shift+F12), snapping (N), In and Out (I, O, Alt+X), Inspector with Zoom, Position, Rotation Angle, Flip and
  Cropping, timeline settings (1920 x 1080 or 1080 x 1920, frame rate, "Scale entire image to fit" or "Scale full
  frame with crop"). Undo and redo (Ctrl+Z, Ctrl+Shift+Z), autosave.
- **Playback**: Space, J/K/L shuttle (press again to go faster, K with J or L for slow), arrows (frames, Shift for
  seconds), Up/Down to the previous or next edit, Home/End. Proxies play in `<video>` elements; the picture is
  composited and graded in WebGL2.
- **Color**: serial node graph (Alt+S add after, Shift+S add before, Ctrl+D disable, Delete, drag to reorder, right
  click menu, labels), Lift/Gamma/Gain/Offset wheels with master rings and Y R G B values, Temp, Tint, Contrast,
  Pivot, Sat, custom curves (Y and per channel), a LUT slot per node (.cube), Shift+D bypass, the clip strip, live
  scopes: waveform, RGB parade, vectorscope with 75 percent targets and a skin tone line, histogram (1 up or 2 up).
- **Deliver**: presets YouTube 1080p and Vertical 1080 x 1920 (Shorts), file name, Render with (Resolve, else
  ffmpeg / Resolve only / ffmpeg), Entire Timeline or In/Out Range, Add to Render Queue, Render All, progress,
  the log, and a download link.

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
| GET | `api/media`, `api/media/<id>/proxy`, `api/media/<id>/thumb` | the pool (proxies support Range) |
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
