# Telemetry Studio

A local desktop editor for overlaying telemetry on video. Import GoPro footage or pair a
standard MP4/MOV with a VBO recording, position the widgets, and export an MP4 or a
transparent HUD for compositing. Switch between English and Simplified Chinese on the
welcome screen or in the editor.

[简体中文使用说明 · 外部遥测、同步和工程恢复](docs/external-telemetry.zh-CN.md) · [G 力模式与高频 IMU](docs/motion.zh-CN.md)

Built with Electron, React, and TypeScript. Runs on Windows, macOS, and Linux.

See [CHANGELOG.md](CHANGELOG.md) for release history.

## Demo

![Telemetry Studio demo](docs/demo.gif)

**[▶ Watch the full demo video with audio](https://youtu.be/YtDYg4stG4M)**

Shows the GPS track, sector timer, timing tower, delta time, apex speed callout, and digital
speedometer widgets running together over real footage.

## Features

- **High-rate GoPro motion** — in Sources, compare GPS-derived G, static calibration,
  VQF 6D gravity compensation, an experimental HERO8 CORI reference, and a VQF/GPS blend.
  Older projects keep the existing G-force source. Read high-rate IMU from the original
  videos to try the new modes. These vehicle-plane readings are estimates.
- **External telemetry** — choose Video + VBO for ordinary footage, or open Sources in a
  GoPro project. Choose GPS and G-force sources, inspect coverage and gaps, match speed
  traces or align by hand, then correct drift over the recording. The project keeps the
  camera track and parsed log so that alignment stays editable.
- **Recoverable saves** — keep the .gpo, its .previous backup and matching .telemetry.json
  files together. New saves verify data identity on load. If the current save fails to open,
  the app can offer the last readable backup. Source videos still need to be available.

- **Multi-clip import** — select every part of a chapter-split GoPro recording
  (`GH010230.MP4`, `GH020230.MP4`, ...) at once; they're stitched into a single timeline with
  continuous telemetry. Chapters are automatically put in the right order and validated (rejecting
  a selection that mixes clips from two different recordings, or is missing a chapter) instead of
  relying on whatever order the file picker happens to return. A clip with no GPS fix yet (commonly
  the very first chapter, started before the GPS module locked) no longer blocks the rest of the
  import — it just contributes a blank stretch on GPS-driven widgets for its own duration.
- **GPS continuity and noise filtering** — reject malformed timestamps and implausible position
  jumps, remove unsupported reacquisition bursts, and preserve independently supported track
  branches when neither dominates. Gaps longer than 2 seconds and implausible transitions split
  the map and smoothing windows; they add no distance and produce no interpolated GPS readings.
  Incomplete laps do not contribute lap/sector bests, fastest-lap selection, speed traces, or delta
  and predicted-lap comparisons.
- **Preview seeking on release** — the timeline playhead and trim handles use local drafts while
  dragging. Release commits the trim/time and submits the latest seek; same-source decoder work
  waits for the previous operation to settle. GPS map geometry and color caches are reused between
  frames and rebuilt when their sampler, trim range, style, or dimensions change.
- **Older project recovery** — reopening discovers missing or stale LRV sidecar paths beside the
  source. Legacy GPS caches are cleaned in memory per chapter, with manual crossing nudges and
  deleted-crossing decisions matched by original crossing timestamp. Saving records the filter
  version and crossing references so cleaned caches reopen without repeated reclassification.
- **18 widgets** (17 telemetry-driven, plus a freeform text/logo widget), each fully configurable
  (colors, fonts, size, smoothing) via the property panel — see [Widgets](#widgets) below for what
  each one shows and its own options.
- **Font picker** — a project-wide default font (Project Settings, in the File menu), picked from
  your real OS-installed fonts alongside the built-in Formula1 look, with a per-widget override
  available in each widget's own Style panel.
- **Lap & sector detection** from a start/finish line you place on the GPS track — everything
  (timer, sector timer, delta time, predictive lap timer, speed graph, session summary, lap
  consistency) derives from it automatically.
- **Fixed sectors and shared delta timing** — Sector Timer, Delta Time and Predicted Lap use
  one reference circuit and fixed S1/S2 locations. Set markers from the video or edit their
  coordinates under **WIDGETS → Sectors & Delta**. S3 ends at the shared lap start/finish line.
  See [timing settings](docs/fixed-sector-timing.md).
- **Local personal bests** — under **Widgets → Sectors & Delta → Personal bests**, compare the
  current session with saved results on the same layout, direction and timing line. A successful
  manual project save updates the fastest eligible lap for that video sequence. See the
  [PB guide and track roadmap (中文)](docs/roadmap.zh-CN.md).
- **Cross-project reference laps** — under **Widgets → Sectors & Delta → Reference lap**, load
  another saved session on the same layout and timing line. Use its best lap or any verified
  lap for distance-aligned Delta, Predicted Lap and broadcast splits at the current gates.
  Save the selection with the project. Reopening and exporting both verify the source.
- **Session theoretical best** — open **Widgets → Sectors & Delta → Session theoretical best**
  to compare your fastest eligible lap with the sum of this session’s best S1, S2 and S3 times.
  Each split shows its source lap and potential gain. This requires a unique GPS match to a
  saved layout with the same timing line. Only actual laps enter PB history or serve as references.
- **Session history** — open **Widgets → Sectors & Delta → Session history** to view saved
  sessions by layout, direction and timing conditions. Filter by driving date or optional kart model,
  search by project, video, session ID or note, then compare each session’s fastest actual lap with a baseline of your
  choice. Expand a result to inspect eligible laps, average lap time and source details. A
  verified full recording can replace an earlier chapter. Conflicting records stay out of PBs
  and reference selection until you resolve them.
- **Session notes** — save a project with eligible laps, then choose **Add note** in **Personal bests**
  or expand a result in **Session history**. Edit or delete the note there. Notes stay with the local
  result across Save As and have no effect on PBs, references or Delta. If chapters have different
  notes, review their original text before merging. If a save would delete notes, the app writes
  the project first, then asks you to confirm the number of results and notes affected, including
  notes from separately saved chapters. Cancel to keep the local records. Restoring laps cannot
  recover deleted notes. If the library becomes unavailable, keep the editor open and retry or
  copy your draft. A conflicting edit in another window leaves your draft intact for comparison.
- **Manual lap results** — open **Lap results** beside **Fastest lap** to exclude or restore a
  completed result without deleting its crossings or changing its lap number. Timing references,
  best sectors, the tower, fastest-lap actions, comparison graphs and recap respect the selection.
  Slow/stopped intervals suggest a review; the user decides whether their results count.
- **Timeline lap navigation** — a "Jump to fastest lap" button, a clickable marker for every
  detected lap on the scrub bar (hover for the lap number and time), and a speed sparkline strip
  under the timeline so you can spot braking zones/corners without scrubbing blind.
- **Whole-layout color themes** — recolor every widget currently on the frame in one click from a
  small set of built-in palettes; only touches color fields, never position/size, and leaves
  semantic colors (faster/slower, braking/accelerating) alone.
- **Widget lock** — pin a widget's position/size so it can't be accidentally dragged or resized
  while working on neighbors, still editable in the property panel.
- **Multi-select** — shift-click widgets (on the canvas or in the widget list) to build a
  selection; drag any member to move the whole group together, and align/center/delete/arrow-key
  nudge all apply to the whole selection at once.
- **Widget alignment tools** — snap-to-edge/center dragging (against the frame's own edges/center
  *and* other widgets' edges/centers, whichever's closer) with configurable padding, one-click
  align/center buttons, and arrow-key nudge (1px, 10px with Shift) for pixel-precise placement.
- **Per-lap start/finish crossing nudge** — the automatic lap-crossing detection can register a
  crossing a few frames early or late on a given lap; click a lap marker on the timeline to select
  it, then nudge it ±1 frame with a live offset readout and a Reset button. Every widget, live
  preview and export alike, reflects the correction immediately.
- **Adjustable start/finish detection radius, and false-crossing delete/restore** — if your track's own
  layout passes close to the line somewhere that isn't the actual line (a pit lane, a hairpin), a
  false lap can get detected; tighten the detection radius (Property Panel, 3–40m) to stop it from
  happening, or click any lap marker on the timeline and delete it directly if one still slips
  through. **Delete crossing** merges adjacent intervals and keeps a dimmed marker for restoration;
  **Exclude result** keeps the real lap and only changes whether its result counts.
- **Select all** — Ctrl/Cmd+A selects every widget on the canvas, ready for group move/align/delete.
- **Drag/resize/rotate** every widget directly on the video preview; live preview matches the
  final export exactly.
- **Undo/redo** for every widget edit, saveable/re-applicable widget layout presets, and autosave
  with crash recovery.
- **Export just your fastest lap** as its own short clip, with configurable padding (seconds
  before/after) — doesn't touch your project's actual saved trim range.
- **Transparent HUD export** — choose Animation or ProRes 4444 MOV, containing all widgets or
  only the selected widgets, at source dimensions and frame rate without camera video or audio.
  Both retain alpha for compositing above separately graded footage in another editor.
  See [transparent HUD export](docs/transparent-hud-export.md) for timing, colour and alpha setup.
- **Delivery presets** — a dropdown next to Export Video bundles resolution + bitrate for YouTube
  (4K/1080p), Instagram/TikTok/Reels, and Twitter/X, alongside the default native-resolution
  "Source quality" export. A warning appears (with a one-click switch to the 4K preset) if your
  source's native resolution is above 4K and "Source quality" is selected, since very high
  resolutions have been reported to crash export on some systems.
- **Recent Projects** list on the start screen for one-click reopening of your last 10
  opened/saved projects.
- **Project files** (`.gpo`) save the full editing state (imported clips, widgets, trim, start/finish
  line) so you can come back and keep editing.
- **In-app "What's New" viewer** and an **in-app updater** — the changelog shows automatically once
  per new version (reopenable anytime from the toolbar), and a dismissible banner appears if a newer
  release is available on GitHub. On Windows and Linux, that banner can download and install the
  update for you (progress bar, then Restart & Install) instead of only linking to the Releases page.
  macOS keeps the link-out-only banner — Apple's Gatekeeper requires a paid Developer ID to
  auto-update at all, which this project doesn't have.
- **Keyboard shortcuts & getting-started panel** — press `?` (or click the toolbar's `?` button, or
  from the welcome screen before importing anything) for a reference list of every shortcut plus a
  short written walkthrough of the core workflow.
- **Export locks the editor, can be cancelled, and notifies you when done** — widgets and the
  property panel become read-only for the duration of an export (the export already renders from an
  independent snapshot taken the instant you click Export, so this is just about removing ambiguity,
  not a correctness fix); a Cancel button stops ffmpeg outright and cleans up the partial file; and a
  native OS notification fires if the window isn't focused when it finishes.
- **GPU-accelerated export** — automatically detects and smoke-tests a working hardware encoder
  (NVIDIA NVENC, Intel Quick Sync, AMD AMF) before trusting it, falling back to CPU (libx264) if
  none is available or the GPU encoder fails partway through. See [GPU acceleration](#gpu-acceleration)
  below for exactly what's accelerated on which vendor.
- **Bounded export rendering** — choose **1, 2, 3 or 4 workers** under **File → Export rendering**.
  The default remains **2**, and the choice is remembered locally for ordinary, best-lap and
  transparent exports. One worker uses the serial, lower-memory path; parallel exports keep one
  outstanding request per worker and submit frames to FFmpeg in order, with backpressure.
  Static layers and eligible speed graphs are cached, and the overlay is cropped when its bounds
  can be safely determined. Worker initialization failure falls back to one renderer. More workers
  use more memory and do not guarantee faster export; four-worker real-media throughput and peak
  memory have not been measured. Cancellation preserves an existing destination, and an export
  cannot replace an imported source. See [export performance and diagnostics](docs/export-performance.md)
  for the existing measurements and limits.

## Widgets

Every widget is drag/resize/rotate-able on the preview and shares a common set of options where it
makes sense: a text outline width/color, and (for panel-style widgets) a background color/opacity.
Lap/sector-dependent widgets all key off the single start/finish point you place on the GPS track.

- **GPS track map** — the full track outline with a moving position dot. Three coloring modes:
  `solid` (one color), `speed` (gradient between a slow/fast color, scaled to this session's own
  min/max speed), or `braking` (segments colored by braking/accelerating/neutral, with an adjustable
  G-force threshold for what counts as "braking"). Dot color, radius, and an optional glow are
  configurable separately from the line. An optional **ghost marker** shows your fastest completed
  lap's own position at the same elapsed time into its lap, once one exists to compare against —
  a real spatial ahead/behind gap, not just a number. A **zoomed window view mode** keeps the
  current position centered and zoomed in to an adjustable radius instead of always fitting the
  whole track to the widget, so a close gap to the ghost marker is actually visible. **Crop map to
  trimmed range** (on by default) draws only the GPS between your trim start/end points instead of
  the whole recording — trim off a bad-GPS stretch (e.g. parked under cover before heading out) and
  it disappears from the map too, without needing to cut it from the exported video separately.

- **Speedometer (analog & digital)** — current speed in km/h or mph, Gaussian-smoothed to damp GPS
  jitter (smoothing window is adjustable). The analog gauge has its own configurable min/max scale;
  color, accent color, and the unit label can all be toggled/recolored.

- **Timer** — two modes. `elapsed` is a plain running-time readout (color, centiseconds on/off,
  optional label). `laps` is a full F1-style timing tower: upload your own header logo (or use the
  bundled default) with an adjustable scale, set custom header text, choose `ranked` (fastest-to-slowest)
  or `chronological` row order (with newest-on-top or -bottom), and a fixed visible row count so the
  tower never resizes as laps come in.

- **Sector timer** — uses fixed automatic thirds of one reference circuit or manually placed S1/S2
  markers, shared with live Delta. A sector turns **purple** when it ties or beats an earlier best;
  an optional secondary row shows the last completed lap. Choose **STYLE → F1 broadcast card**
  for a driver/position/tyre header, optional uploaded team logo, sector bars and timestamp-driven
  result transitions. Sector and lap result durations accept 0–60 seconds. Classic remains the
  default; see [the card settings and design reference](docs/broadcast-sector-card.md).

- **Delta time** — your in-progress lap's time vs. your fastest *completed* lap, compared at the
  same distance into the lap (not the same elapsed time, which would be meaningless once pace
  diverges). Separate colors for ahead/behind/no-baseline-yet, optional label.

- **Predictive lap timer** — projects a finishing time for the current lap at your current pace
  (baseline lap time + live delta). Can show a small +/- sub-readout using the same color convention
  as the Delta Time widget.

- **Apex speed callout** — detects real corner apexes (a genuine speed dip, not GPS noise) and
  flashes the minimum speed reached. Tunable detection: minimum speed drop required on both sides of
  the dip, minimum gap between consecutive apexes, and how long each callout stays on screen.

- **Speed/distance graph** — two view modes. `fullLap` draws each of the last N laps across its
  entire distance, each in its own color. `window` instead scrolls to keep your current position
  centered, showing only a band of track behind/ahead of you (width adjustable in meters) — every
  prior lap is drawn in one shared neutral reference color so the only thing that stands out is
  whether your current line is running above or below the pack right at that exact spot on track.
  Number of laps shown, current-lap highlighting, and grid styling are all configurable.

- **G-Force friction circle** — plots lateral (cornering) vs. longitudinal (braking/accelerating) G
  on a ring-gridded scatter, with a fading trail behind the current smoothed reading (trail duration,
  smoothing window, grid radius in G, and all colors are adjustable), plus a numeric combined-G
  readout above the diagram and independently-toggleable ACCEL/BRAKE/LEFT/RIGHT axis labels. Axis
  mapping is auto-calibrated per import from the accelerometer + GPS; a manual override (pick the
  vertical and longitudinal axis index, invert any axis) is available if auto-calibration picks the
  wrong one.

- **Roll / lean angle** — a numeric readout plus a tilting horizon bar (degrees-per-full-swing is
  adjustable). Uses the camera's gravity-vector stream when present, falling back to an
  accelerometer-tilt estimate on older footage (with an optional on-screen accuracy note — see
  [Known limitations](#known-limitations)). Shares the same axis auto-calibration/manual-override
  pattern as the G-Force widget.

- **Session summary** — an end-of-session outro card with an eased opening animation, shown for a
  configurable number of seconds before the end of the trim range. Displays lap count, best
  lap/sector splits, top speed, distance covered, and elapsed time — the session's true final
  totals throughout the reveal, not a live-ticking readout.

- **Lap consistency** — a bar chart of your most recent completed laps; a taller bar means a
  relatively faster lap (scaled between the shown laps' own fastest/slowest), fastest lap
  highlighted in its own color.

- **Custom Text/Logo** — the one widget not derived from telemetry at all: freeform multi-line
  text (driver name, event title, sponsor watermark) and/or an uploaded image, stacked
  image-above-text when both are set.

- **Elevation** — current altitude readout and/or a distance-based elevation profile for the whole
  session (readout, graph, or both, independently toggleable), with a moving marker showing where
  you are on the profile right now. Most useful for hillclimbs/rally; on a flat closed circuit it'll
  understandably look close to a flat line.

- **Distance** — a live running total of GPS arc-length covered since the start of the recording,
  for keeping a distance counter on screen the whole session instead of only seeing a final total on
  the Session Summary card.

- **Compass/Heading** — a digital "047° NE" readout of your direction of travel, from GPS
  course-over-ground (GoPro cameras have no magnetometer, so this is which way you're moving, not
  which way the camera physically faces — and reads meaninglessly while stationary).

- **Acceleration Timer** — a Dragy-style launch timer: auto-detects a genuine stop followed by
  acceleration and times how long it takes to reach each of your own configured target speeds (not
  Dragy's fixed highway splits — karts don't reach highway speeds), keeping a session-best per target
  alongside the current run. Tunable stationary-speed threshold and minimum stop duration in case a
  slow corner on your track needs to be told apart from a real stop.

## Requirements

- For camera telemetry, use GoPro footage with embedded GPMF. For external telemetry,
  choose Video + VBO and pair playable MP4/MOV footage with one VBO log containing time,
  position and speed. Roll/lean needs camera inertial data. GPS-derived G is an estimate.
- Windows 10+, macOS 11+, or a recent Linux desktop.

## Installing

Download the installer for your platform from the
[Releases page](https://github.com/dekiller82/telemetry-studio/releases):

- **Windows** — `.exe` installer or the portable `.exe`
- **macOS** — `.dmg`
- **Linux** — `.AppImage` or `.deb`

### macOS install steps

This app isn't signed with a paid Apple Developer ID (see [GPU acceleration](#gpu-acceleration) and
the in-app update section above for why that also limits auto-update to Windows/Linux), so macOS
Gatekeeper will refuse to open it straight after downloading — normally with a message claiming
the file **"is damaged and can't be opened."** It isn't actually damaged; that's just Gatekeeper's
generic rejection for anything from an unidentified developer, and newer macOS versions removed the
old right-click-to-open bypass for this case. One extra Terminal step gets around it:

1. Open the `.dmg` and drag **Telemetry Studio** into **Applications**, as usual.
2. Open **Terminal** and run:
   ```bash
   xattr -cr "/Applications/Telemetry Studio.app"
   ```
   This clears the quarantine flag Gatekeeper attaches to anything downloaded from the internet.
3. Launch the app from **Applications** as normal. You only need to repeat step 2 after
   installing a new version the same way (in-app updates, once you're on a version that supports
   them, don't re-trigger this).

## Development

```bash
npm install
npm run dev        # launches the app with hot reload
npm run typecheck
npm test
```

### Building distributables locally

```bash
npm run dist:win     # Windows installer + portable exe
npm run dist:mac     # macOS .dmg + .zip (must be run on macOS)
npm run dist:linux   # Linux AppImage + .deb
```

Output lands in `release/`. Cross-compiling macOS builds from Windows/Linux isn't supported by
electron-builder for the parts that need Apple's own tooling (codesigning, DMG creation) — the
[release workflow](.github/workflows/release.yml) builds all three platforms natively in CI via a
GitHub Actions matrix, triggered by pushing a `v*.*.*` tag.

## Transparent HUD export

The export-content selector offers **Transparent HUD (MOV Animation)** and **Transparent HUD
(ProRes 4444)**. Choose all widgets or the selected widgets, then export to a `.mov` file.
Delivery downscaling and bitrate presets are ignored so the HUD matches the source dimensions,
frame rate and widget coordinates. The MOV begins at timestamp zero and contains no camera video
or audio. Place it above the source at the exported range's start, including any best-lap padding.

Both formats use straight alpha and sRGB transfer with BT.709 primaries. Animation preserves RGB;
ProRes 4444 is a high-quality YUV intermediate with alpha. Grade the camera footage separately and
interpret the HUD as sRGB graphics. Both codecs encode on the CPU; a transparent export failure
is reported without switching to opaque H.264. See [transparent HUD export](docs/transparent-hud-export.md)
for editor setup, cancellation behavior and validation limits.

## GPU acceleration

Combined video + HUD MP4 export runs everything through ffmpeg. On startup of each export, `selectVideoEncoder` (see
[`src/main/export/gpuEncoder.ts`](src/main/export/gpuEncoder.ts)) tries, in order:

1. **NVIDIA NVENC** (`h264_nvenc`) — GPU encode. CUDA decode is enabled after a separate probe
   produces a hardware frame from each source overlapping the trim range. If that probe fails,
   NVENC encoding is retained with software decode. Input decoder threads are capped at four to
   avoid exceeding NVDEC's decode-surface limit on hosts with many logical CPUs.
2. **Intel Quick Sync** (`h264_qsv`) — encode always attempted; GPU-accelerated decode
   (`-hwaccel qsv`) is additionally enabled only after its own real decode+encode roundtrip probe
   passes on your machine, since QSV decode support varies more by driver/platform than NVENC's.
3. **AMD AMF** (`h264_amf`) — GPU-accelerated encode. Decode stays on CPU: AMD's decode hwaccel
   pairing is platform-specific (`d3d11va` on Windows, `vaapi` on Linux) and untested on real AMD
   hardware, so rather than guess a flag that could break the export outright, only the encode step
   is GPU-accelerated for AMD today.
4. **Apple VideoToolbox** (`h264_videotoolbox`, macOS) — encode always attempted; GPU-accelerated
   decode (`-hwaccel videotoolbox`) is enabled only after its own real roundtrip probe passes, same
   treatment as Quick Sync above. **Newest and least-tested candidate here** — there's no Apple
   Silicon machine available to verify it directly, so it's only been checked by argument-shape
   review, not a real export on real Mac hardware. It's still fully covered by the "verify before
   trusting" smoke test below, so a machine where it doesn't actually work should just fall through
   to CPU rather than break the export outright — but if you hit an export failure on Mac after this
   change, that's the first thing to suspect.
5. **CPU** (`libx264`) — used if no GPU encoder is available, and as an automatic mid-export
   fallback if a GPU encoder that passed its startup smoke test still fails on the real export.

Every candidate is verified with a real, throwaway ffmpeg run before being trusted — nothing here
is guessed from the vendor name alone. The currently-selected encoder is shown in the export
progress bar.

HUD drawing and FFmpeg's ordinary `overlay` composition still run on the CPU. The encoder label
alone does not prove that decoding or composition ran on the GPU. Each attempt prints one bounded
`[export:profile]` record; [the diagnostics guide](docs/export-performance.md) explains how to
distinguish a requested hardware decoder, a passed startup probe, and a detected runtime fallback.

## Architecture

```
src/
  main/            Electron main process — video probing/import, ffmpeg export, IPC handlers
  preload/         contextBridge API exposed to the renderer
  renderer/         React UI — editor, timeline, property panel, widget canvas
  shared/          Code used by both processes: telemetry parsing/math, widget draw functions,
                   project schema (zod), types
```

Each widget follows the same pattern: a style interface + defaults in
`shared/render/draw<Widget>.ts`, wired into `shared/render/drawWidget.ts` (the dispatch used by
both the live preview and the export renderer, sharing the same drawing rules), `shared/widgets/defaults.ts`,
`shared/project/schema.ts`, and a section in `PropertyPanel.tsx`.

Telemetry (GPS/ACCL/GYRO/GRAV) is parsed once per import via `gopro-telemetry`, normalized into a
flat sample-array format, and sampled at arbitrary timestamps through `TelemetrySampler`
(`shared/telemetry/sampleAt.ts`), which both the live preview and the frame-by-frame export
renderer use identically.

In development only, an early bootstrap bounds React component/scheduler Performance entries by
omitting their rich details and clearing those entries. Other Performance measurements retain
their normal behavior; production does not install the guard. Detailed React component tracks in
the browser Performance panel are consequently unavailable during ordinary development sessions.

## Known limitations

- **Scrubbing holds the video frame and telemetry widgets until release.** The local timeline
  playhead/trim draft moves during the gesture. Preview starts with the original MP4; LRV, remux,
  and transcode fallbacks run only after a format/codec error. There is no timeout that forces
  another seek into a busy decoder or automatically replaces a merely slow source. Navigation to
  another chapter can replace a stalled old resource; this does not guarantee recovery of a stuck
  decoder when only one chapter is available.
- **GPS coverage is not accuracy.** The continuity and motion checks are conservative heuristics;
  plausible position/speed errors can remain. Gaps are left blank rather than reconstructed, and
  only timestamp-matched crossing corrections survive a changed detection list. Loading a legacy
  project does not rewrite it or its telemetry cache; saving is required to persist migration.

- **360° footage isn't supported yet.** The app assumes a flat rectilinear video frame; a raw 360
  file will import but won't be reprojected, so widgets will overlay on the unwrapped/fisheye
  source instead of a normal-looking view. I don't own a 360 camera to test against, so this hasn't
  been built. If you've got 360 GoPro footage (Max, or a Hero with a Max Lens Mod) and are willing
  to send me a sample clip, I'd like to take a shot at supporting it properly — open an issue on the
  repo and we can figure out how to get a file to me.
- **IMU axis calibration** (used by the G-Force and Roll/Lean widgets) is auto-detected per import
  by correlating accelerometer data against GPS-derived acceleration — it needs at least some
  braking/accelerating events in the clip to calibrate reliably. A manual axis override is
  available in each widget's property panel if auto-calibration picks the wrong axis.
- **Roll/lean angle accuracy** without a gravity-vector stream (older cameras) is estimated from
  raw accelerometer tilt, which reads exaggerated during hard cornering since lateral G adds to the
  tilt signal. The widget flags when it's using this fallback.
- **Start/finish crossing timing** depends on GPS accuracy and sample rate. New lines estimate
  the crossing time between nearby fixes when they bracket the line. GPS noise can make this
  estimate worse. Turn off **Interpolate crossing time** to use the nearest sample, the default
  for lines saved before 0.2.3. Either way, you can nudge individual crossings on the timeline.
  If the footage includes both directions, pause at a moving pass near the line and choose
  **Lock current direction**. Only edits matching an original crossing timestamp carry over.
- **Importing directly from an SD card (especially over a USB card reader) is noticeably slower
  than importing from a local drive, and is more likely to fall back to generating a preview proxy
  even for an otherwise-supported codec.** GoPro's in-camera MP4s store their index (the `moov` atom)
  at the *end* of the file rather than the front, so the very first thing playback needs is a large
  seek to near the end of a multi-gigabyte file, then back to the start. Random-access reads that far
  apart are much slower on SD cards than on an SSD, and if that seek is slow enough, Chromium's
  `<video>` element reports it the same way it would report a genuinely unsupported codec — the app
  can't currently tell the two apart. **Recommendation:** copy clips to a local drive before
  importing if you hit this.

## Design references

The optional broadcast sector card's layout and transition timing were inspired by
[wertewrt/F1_Lap_Timing](https://github.com/wertewrt/F1_Lap_Timing). The TypeScript/Canvas
implementation is independent; [feature notes](docs/broadcast-sector-card.md) identify the
referenced revision and distinguish this credit from source/asset redistribution permissions.

## License

[MITNC-1.0](LICENSE-MITNC) covers the original contributions Michael Han owns
from the preview-seeking changes in [245ad02](https://github.com/Michael-Han0608/telemetry-studio/commit/245ad0277952c5f55f6374581ac6c09c82c79bbc)
and [713fb11](https://github.com/Michael-Han0608/telemetry-studio/commit/713fb114a316967d225da98e8d26b0f92ea0ef2b).
The upstream code is distributed under [MIT](LICENSE).

The bundled `Formula1-*.otf` font files under `src/renderer/src/fonts/` belong to
their respective rights holder and are subject to separate terms. They're included so the
app's default timing-tower styling works out of the box, but if you fork this project for wider redistribution,
consider swapping them for a font you have clear rights to.

The broadcast card's `TitilliumWeb-Bold.ttf` is distributed under SIL OFL 1.1. Its copyright and
license are included in [TitilliumWeb-OFL.txt](src/renderer/src/fonts/TitilliumWeb-OFL.txt).
