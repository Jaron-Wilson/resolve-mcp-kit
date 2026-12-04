# Web editor: a browser editor that renders through DaVinci Resolve Studio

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
  the Media Pool with a bin list, thumbnail or list view and search. In the pool, drag on empty space to draw a
  selection rectangle (Shift adds, Ctrl or Cmd toggles); several selected clips drag onto the timeline together and
  land one after another (one undo step).
- **Edit**: toolbar toggles for Media Pool, Effects, Edit Index, Sound Library and Inspector. Dual viewers: the source
  viewer plays the pool clip with its own In and Out (click the viewer or press Q to make it active; I, O, Space and
  J/K/L then work on it), the timeline viewer shows the edit; both have timecode above, a scrub bar, a jog strip and
  transport under. Two video tracks with linked clip audio and waveforms; track headers with lock, auto track select,
  enable (a disabled video track is hidden and left out of renders) and, on audio, solo and mute (playback). The
  timeline toolbar: Selection (A), Trim Edit (T: dragging an edge ripples what follows, dragging the middle slips the
  source), Blade (B), Insert (F9), Overwrite (F10), Replace (F11), Place on Top (F12), Append (Shift+F12), Snapping
  (N), Position Lock, flags, markers (M, Shift+Up/Down), zoom to fit (Shift+Z) and the zoom slider. Drag to move
  (onto another track too), trim either edge, split at playhead (Ctrl+B), delete (Backspace) and ripple delete
  (Shift+Delete), In and Out (I, O, Alt+X).
  **Selection**: click a clip, Shift+click adds, Ctrl or Cmd+click toggles, Ctrl+A selects all, Esc clears, and a
  drag on empty timeline space draws a selection rectangle across tracks and time (every clip it touches is selected,
  video or its linked audio). Selected clips move together: frames and tracks, keeping their offsets, snapping on any
  edge, leaving clips on locked tracks where they are, overwriting what they land on; one undo step per move.
  Backspace and Shift+Delete delete or ripple delete the whole selection (a ripple closes time covered on several
  tracks once). , and . nudge the selection a frame (Shift: five).
  **Transitions** (Cross Dissolve, Dip to Color with a color, Wipe in four directions) sit on edit points as items
  with handles: drag one from Effects onto a clip edge, double-click it there, press Ctrl+T, or use Timeline > Add
  Cross Dissolve; drag its ends to change its length, click it for the Inspector's Transition tab (type, duration,
  color, direction, alignment), Delete removes it. Between two clips a transition centers on the cut when both have
  handles (source frames beyond the edit), moves to the side that has them otherwise, and says so when there are not
  enough; on a clip edge with no neighbour it fades or wipes from what is below (or dips from the color).
  **Titles**: Effects > Titles > Text (or Timeline > Add Text Title) puts a Text clip on the first free track above
  V1; the Inspector's Video tab edits its text (several lines), font (sans, serif, mono; bold), size, color, position,
  a background box with its opacity, and fade in and out in frames.
  **Audio**: each audio clip shows its clip gain as a line you drag up and down (double-click: 0 dB) and fade handles
  at its top corners; the waveform follows them. The Inspector's Audio tab has clip volume, fades and the track's
  fader and pan; the toolbar's Mixer opens the mixer next to the Inspector. The Inspector has Video, Audio, Effect, Transition and File tabs and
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
- **Cut**: one viewer with Source Clip, Source Tape (every pool clip one after another, scrubbed as one tape) and
  Timeline modes, the Media Pool, and two timelines that edit the same edit list as the Edit page: the whole edit on
  top and a zoomed one under it that keeps the playhead in the middle. The edit buttons: Smart Insert (inserts the
  source at the V1 edit point nearest the playhead), Append, Ripple Overwrite (replaces the clip under the playhead
  and moves what follows by the difference), Close Up (the source on the track above, punched in to 150 percent),
  Place on Top (the first free track above at the playhead) and Source Overwrite (the source on the track above,
  placed so the frame showing in the source viewer lands at the playhead: Resolve lines clips up by source timecode,
  which these files do not have). Split, Cross Dissolve, Dip to Color and Wipe at the nearest edit, a Text title, and
  Fast Review (plays the edit at 2x to 16x by its length; again or K stops).
- **Fusion** (lite): each clip has a comp, a node graph from MediaIn (the clip fitted to the timeline frame) to
  MediaOut, with Background, Text+, Transform, Merge (background, foreground, mask), Blur, Color Corrector (gain,
  lift, gamma, saturation) and Rectangle (a mask with soft edge and invert). Add nodes from the node toolbar, the
  Effects list or the right-click menu (a new node goes after the selected one; Text+ and Background are merged over
  the flow); drag nodes, drag from an output to an input to connect, click an input to disconnect, Delete removes a
  node. Viewer 1 shows MediaOut at the playhead, Viewer 2 the selected node (checkerboard where it is transparent).
  The Inspector edits the selected node; Transform and Text+ position and opacity take keyframes (the diamond at the
  playhead; once a value has keyframes, changing it adds or moves one), shown on the clip's ruler above the nodes.
  As in Resolve the comp comes first, then the Color page grade, then the Edit page sizing; the Edit and Color
  viewers show the comp's output.
- **Fairlight**: monitoring meters per audio track and the master bus along the top (Web Audio analysers during
  playback, -60 to 0 dBFS), the audio tracks tall enough to work on clip gain lines and fades, the Inspector for
  the selected clip's audio, and the mixer: a channel strip per audio track (3 band EQ: low shelf 100 Hz, peak 1 kHz,
  high shelf 8 kHz, plus or minus 24 dB; a compressor toggle, threshold -24 dB, ratio 4:1; balance pan; mute; solo;
  a fader from -60 to +12 dB with its meter) and the master bus (fader, meter, loudness). Loudness: Measure Mix
  measures the whole mix as it renders with ffmpeg's ebur128 on the connector (integrated LUFS, loudness range, true
  peak); while playing, an approximate figure from the browser (unweighted RMS in 400 ms blocks, gated). Playback
  goes through Web Audio with the same strip as the render, so what you hear is what renders.

```mermaid
flowchart TB
  M["Menu bar: File, Edit, Trim, Timeline, Clip, Mark, View, Playback, Color, Workspace, Help"]
  T["Interface toolbar: panel toggles left and right, the edit name in the middle"]
  subgraph W["Workspace (panels with splitters, one page at a time)"]
    direction TB
    subgraph CU["Cut page"]
      direction TB
      CU1["Media Pool | Viewer: Source Clip, Source Tape or Timeline"]
      CU2["Edit buttons, transitions, title, Fast Review"]
      CU3["Upper timeline (the whole edit) and lower timeline (zoomed, follows the playhead)"]
      CU1 --> CU2 --> CU3
    end
    subgraph E["Edit page"]
      direction TB
      E1["Media Pool / Effects / Edit Index | Source viewer | Timeline viewer | Mixer | Inspector"]
      E2["Timeline toolbar, track headers, ruler with markers, clips, titles, transitions, gain lines, playhead"]
      E1 --> E2
    end
    subgraph F["Fusion page"]
      direction TB
      F1["Viewer 1 (MediaOut) | Viewer 2 (selected node)"]
      F2["Keyframes: the clip's ruler"]
      F3["Effects | Nodes | Inspector"]
      F1 --> F2 --> F3
    end
    subgraph C["Color page"]
      direction TB
      C1["Gallery / LUTs | Viewer | Nodes"]
      C2["Clip strip and mini timeline"]
      C3["Primaries palette | Curves palette | Scopes and Info"]
      C1 --> C2 --> C3
    end
    subgraph FL["Fairlight page"]
      direction TB
      FL1["Monitoring meters and loudness"]
      FL2["Audio tracks | Inspector | Mixer: channel strips and the master bus"]
      FL1 --> FL2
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
[Fairlight](../docs/screens/fairlight.png), [Deliver](../docs/screens/deliver.png); and three states: a group
selected with a rectangle and the mixer open ([edit-selection-mixer](../docs/screens/edit-selection-mixer.png)), a
cross dissolve selected with the Inspector's Transition tab ([edit-transition](../docs/screens/edit-transition.png))
and the Cut page in Source Tape mode ([cut-source-tape](../docs/screens/cut-source-tape.png)).

```
cd <a folder with playwright-core in node_modules>
node <repo>/web_editor/tools/shots.mjs http://127.0.0.1:8972/ <out folder>     # VIEWPORT=1440x900 for another size
```

`tools/clickthrough.mjs` drives the editor the way a person does (mouse drags, keys, buttons and Inspector fields)
and checks the renders with ffmpeg: a selection rectangle, a group move and its undo, nudges, a cross dissolve with
Ctrl+T, a Text title from the Cut page edited in the Inspector, a Fusion Text+ node, a fader on the Fairlight mixer,
a rubber band in the Media Pool and a multi-clip drop, then two renders from the Deliver page. It checks that the
dissolve frame is the blend of both clips, that title and Fusion text pixels are in the frame, and that the fader at
-12 dB lowers the render's audio by 12 dB (16 checks; all pass on the development server, 2026-12-03).

```
WEB_EDITOR_DATA=<data folder> node <repo>/web_editor/tools/clickthrough.mjs http://127.0.0.1:8972/ <out folder>
```

## What renders where

Transitions, titles, Fusion comps and the mix are one edit list (`edit.py`); `fx.py` turns it into ffmpeg filters and
`static/js/editops.js`, `titles.js`, `fusion.js` and `audio.js` do the same things in the browser, so the viewer and
the speakers show what renders. Edits saved before these existed load and render as before (every new field is
optional).

| | ffmpeg (the fallback, and the pre-render for Resolve) | DaVinci Resolve |
|---|---|---|
| Cross dissolve, wipe | the incoming clip's layer starts early (and the outgoing one runs late) by the handles, with `fade=...:alpha=1` or a `geq` alpha wipe over the window, laid over the clips below | pre-rendered window (below) |
| Dip to color | a `color` layer with an alpha ramp up to the cut and down after it | pre-rendered window |
| Text titles | `drawtext` on a transparent frame (the text through a file, so any characters work; the box with `boxcolor`), fades as alpha fades, then the clip's grade and sizing like any clip | pre-rendered window |
| Fusion comps | a filter graph per clip: the clip fitted to the frame, then `color`, `drawtext`, `scale`/`rotate`/`overlay` with keyframe expressions, `overlay` merges, `gblur`, `lutrgb` and `colorchannelmixer`, rectangle masks through `maskedmerge`; then the grade and the Edit sizing | pre-rendered window |
| Clip gain and fades | `volume` with a per sample envelope expression | the ffmpeg mix (below) |
| Track EQ, compressor, fader, pan, mute, solo, master | per track: `amix` of its clips, `lowshelf`/`equalizer`/`highshelf`, `acompressor`, `volume`, `pan`; muted (or not soloed) tracks left out; `amix` of the tracks, then the master `volume` | the ffmpeg mix |
| Loudness | `ebur128` on the same mix (`POST api/loudness`) | the same figure (the mix is ffmpeg's) |

On the Resolve side the clips, transforms and grades go in through the scripting API as before. What it cannot
build is pre-rendered by ffmpeg from the same edit list and placed in the Resolve timeline, and this is the fallback
chosen for everything new, for these reasons:

- **Transitions**: Resolve 21's scripting API has no call to add a transition (there is no `AddTransition`). So each
  window where a transition changes the
  picture is rendered by ffmpeg, all tracks composited and graded with the same baked LUTs, as ProRes 422 HQ, and
  laid on a video track above the edit (`patch-<a>-<b>.mov` in the job's folder). Overlapping windows are merged.
- **Titles and Fusion comps**: the API has `InsertTitleIntoTimeline` / `InsertFusionTitleIntoTimeline` and
  Fusion comp scripting on a timeline item (`AddFusionComp`, `GetFusionCompByIndex`, then `comp:AddTool`,
  `ConnectInput`, `SetInput`). They could rebuild Text+, Merge, Transform, Blur and the rest, but the title calls
  insert at the playhead on a track Resolve picks, keyframes need spline tools wired by hand, and none of it can be
  checked here (the server has no Resolve, and the development PC's Resolve is not used for automated runs). A
  pre-rendered window matches the browser and the ffmpeg render exactly, so that is what renders now; rebuilding
  comps natively in Resolve is listed in the plan below. The clip under a comp still goes into the Resolve timeline,
  so the project stays editable in Resolve.
- **The mix**: the API has no audio mixer, clip volume or fade calls. When any audio setting differs from its default,
  ffmpeg renders the mix to a 24-bit WAV, it goes on a new audio track, and the clip audio tracks are turned off with
  `Timeline.SetTrackEnable("audio", n, False)`. A Resolve without `SetTrackEnable` makes the job fail on the Resolve
  side, so "Resolve, else ffmpeg" renders it with ffmpeg instead and "Resolve only" reports why.

The ffmpeg Fusion path works in 8-bit RGBA (the comp's filters do not take 16-bit), so a graded clip with a comp
has slightly coarser grading than one without; clips without comps keep the 16-bit path measured below.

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
| POST | `api/loudness` | an edit list: integrated loudness (LUFS), loudness range and true peak of its mix (ffmpeg ebur128) |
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
    T2["done: titles, transitions, audio mix, Cut, Fusion lite, Fairlight<br/>next: native Resolve titles and comps, roll and slide trims,<br/>speed changes, power windows, qualifiers"]
  end
  subgraph S3["Step 3: Clipper and other people"]
    CL["Clipper Edit button opens a clip<br/>as an edit"] --> REL["relay on the Clipper server"]
    REL --> PC1["each person's connector<br/>paired to their account"]
    PC1 --> R2["their own Resolve Studio"]
  end
  S1 --> S2 --> S3
```

Step 2, the timeline editor: done in this pass are group selection and moves, transitions, titles, clip audio,
the mixer, the Cut page and Fusion lite. Next: rebuilding titles and Fusion comps natively in Resolve (Text+ and the
comp's tools through Fusion scripting, checked against a real Resolve) instead of pre-rendered windows, audio
transitions, audio-only clips on the timeline, roll and slide trims, speed changes, keyframes for the Edit page
transform, more Fusion tools (Ellipse and Polygon masks, Glow, Text+ layout), then on the Color page: Color Warper
style controls, qualifiers and power windows (masks baked per frame are out of reach for a LUT, so these need node by
node rendering in Resolve: the plan is to generate DRX grades rather than LUTs once there is a template set).

Step 3, Clipper integration and a connector per person: Clipper's "Edit" button creates an edit from a clip (media
already on the server) and opens this editor. People who have Resolve Studio install the connector (this package,
packaged with a small installer) on their own computer and pair it with their Clipper account with a one-time code;
the connector keeps an outgoing WebSocket to a relay on the Clipper server, so it needs no open port, and renders
come back as uploads. Media goes to the connector by signed download links; proxies are made on the server so the
browser does not depend on the connector being online. Each connector only ever touches its own `Web editor`
project folder, the same rules as here.
