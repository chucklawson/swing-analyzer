# Oily Swing — Swing Analyzer

A PWA for recording and analyzing golf swings on iPhone and iPad. Add it to your Home Screen from Safari for a full-screen, no-browser-chrome experience.

---

## Home screen

When you open the app you land on the **Oily Swing** home screen. Two large buttons take you to the two main areas:

| Button | Where it goes |
|---|---|
| **Analyze My Swing →** | The dual-video analyzer (compare two clips side by side) |
| **Create Videos →** | The camera recording screen |

---

## Quick start

1. From the home screen tap **Create Videos →**.
2. Tap **Start Camera** and point the phone at your swing area.
3. Draw a box around the **ball and club head region** by dragging on the video.
4. Tap **Calibrate** (optional but recommended) and hold still for 3 seconds.
5. Take your swing — the app saves a clip automatically.
6. Return home and tap **Analyze My Swing →** to load and review clips side by side.

---

## Create Videos — full reference

### Starting the camera

Tap **Start Camera**. The app will request camera and microphone permission. Grant both — the microphone is required for impact detection.

If permission is denied the screen shows step-by-step instructions for your browser (Safari, Chrome, Firefox, Edge on iOS, and desktop browsers).

While the camera is running you will see one of these status badges in the top-left corner of the video:

| Badge | Meaning |
|---|---|
| **Listening** (green) | Ready — waiting for a swing |
| **Recording** (red, pulsing) | Swing detected, capturing post-roll |
| **Review** (blue) | Playing back the just-saved clip |
| **Calibrating** (yellow, pulsing) | Measuring idle noise — hold still |

Tap the **camera-flip icon** (top-right of video, visible when Listening) to switch between front and rear cameras.

Tap the **↕ Portrait / ↔ Landscape** button (next to Start Camera) to choose the capture orientation before or while the camera is running. If the camera is already on it restarts automatically with the new framing. The choice is remembered across sessions.

Tap **Stop Camera** to turn the camera off.

### Camera zoom

While the camera is **Listening** or **Recording**, zoom preset buttons appear centred at the bottom of the video:

| Button | Effect |
|---|---|
| **0.5×** | Ultra-wide (front camera and iPhone Pro rear — where supported) |
| **0.75×** | Moderate wide (front camera and iPhone Pro rear — where supported) |
| **1×** | Standard / native field of view |
| **1.5×** | Slight zoom in |
| **2×** | Zoomed in |

Only the levels the active camera actually supports are shown — rear cameras on non-Pro iPhones typically show **1× 1.5× 2×** only. The active level is highlighted in yellow. The zoom choice is remembered across sessions.

---

### Replay last clip

After a clip is saved, a **↺** (replay) button appears in the header row. Tap it at any time (even after the auto-review finishes) to watch the last clip again. The button disappears once the camera is recording a new clip.

---

### The ROI box (Region of Interest)

The white rectangle drawn over the video is the **Region of Interest**. Motion inside this box is what the app watches. Keeping it tight around the ball and club head gives the best results and avoids false triggers from background movement.

**Drawing a new box** — drag anywhere on the video to draw a new rectangle from scratch.

**Moving the box** — tap and drag inside the box to reposition it.

**Resizing the box** — drag any of the 8 white circular handles on the corners and edges.

**Reset box** — returns the box to the default centred position (60 % of the frame).

The box **flashes green** for a fraction of a second when a motion spike is detected inside it. This lets you see exactly what the detector is responding to before a clip is saved.

> **Tip:** Set up in portrait mode or landscape — the box stores its position in normalised coordinates so it always covers the same scene area regardless of orientation or screen size.

---

### How a clip is triggered

A clip saves when **both** of the following happen within the fusion window:

1. A **motion spike** is detected inside the ROI (the club/ball moves faster than the baseline).
2. An **audio impact** is detected by the microphone (a sharp transient much louder than background noise).

Motion must come at or just before the audio impact. This prevents false saves from:
- Clapping, loud music, or background noise (audio alone → rejected)
- Slow pans, shadows, someone walking past (motion alone → rejected)
- Follow-through after a shot (cooldown prevents a second save)

After a clip saves there is a **cooldown** (default 3 seconds) during which no new clips are saved.

---

### Controls

#### Audio sensitivity
Sets how much louder than background noise a sound must be to count as an impact.
- **Higher value** → only very sharp, loud impacts trigger (fewer false saves from noise)
- **Lower value** → lighter impacts also trigger (better for indoor putting)

Default: **2.5×** background.

#### Window (ms)
The maximum gap allowed between motion spike and audio impact. If the two signals arrive more than this far apart, the clip is not saved.
- **Wider window** → more forgiving of timing variation (helpful at slow swing speeds)
- **Narrower window** → stricter synchronisation required

Default: **400 ms**.

#### Record practice swings (motion only)
When checked, a clip also saves on motion alone — no impact sound required. Use this for putting practice or slow-motion drill work where there is no audible impact. Off by default.

#### Cap clips at 10
When checked, once you have 10 clips stored the oldest is automatically deleted before each new one is saved. Useful for keeping storage tidy during a long practice session. Off by default.

#### Reset box
Returns the ROI to the default centre position.

---

### Calibration

Tap **Calibrate**, then hold the camera completely still for 3 seconds. The app measures:
- The idle motion level inside the ROI (camera shake, lighting flicker)
- The background audio level (room noise, wind)

After 3 seconds a result panel appears showing the measured values. Tap **Apply** to update the detection thresholds automatically, or dismiss to keep the current settings.

> **When to calibrate:** whenever you move to a new location, change lighting conditions, or find that the app is either missing swings or saving too many false clips. You do not need to calibrate every session — thresholds are saved and restored.

---

### Debug panel

Tap **Debug** to toggle the debug overlay on the video. It shows:

- **Motion bar** — current motion score inside the ROI (blue). The yellow line is where the detector's baseline × ratio threshold sits.
- **Audio bar** — current microphone level (green). The yellow line is the background × ratio threshold.
- **Last decisions** — a rolling log of recent fusion outcomes:
  - `FIRED swing` (green) — clip saved
  - `rejected: audio only` (red) — loud sound but no preceding motion
  - `rejected: motion only` (red) — movement but no impact sound
  - `rejected: cooldown` (orange) — too soon after the last clip
  - `rejected: ordering` (red) — audio arrived before motion
- **Calibration summary** — if calibration has been run, shows the idle motion and audio background values.

---

### Feedback buttons (during review)

While the just-saved clip plays back, two small buttons appear at the bottom of the video:

- **False trigger** — tap if the clip was saved when you did not swing. Records the event with surrounding trace data to local storage for later analysis.
- **Missed swing** — tap if a real swing was not captured. Helps track how often the detector misses.

These are stored locally (never sent anywhere) and can be exported with the trace.

---

### Save folder (desktop only)

On desktop Chrome/Edge, tap **Set save folder** to pick a folder on disk. Clips save silently there without a download dialog. On mobile, clips are always saved to the browser's private storage (OPFS) and can be exported from the Analyzer.

---

### Export trace

When **Trace** mode is enabled in the config (advanced), an **Export trace** button appears. Tapping it downloads a JSON file of timestamped motion scores and audio levels for the entire session. This can be replayed offline to tune thresholds without needing to swing again.

---

## Analyzer — full reference

Open from the home screen. Load one or two clips side by side to compare swings.

### Loading clips

Tap the video area or the load button to pick a clip from your device. Two video panels allow simultaneous comparison — useful for before/after or two different camera angles.

### Playback controls

| Control | Description |
|---|---|
| **Speed presets** | Slow the video down for frame-by-frame review. For clips recorded at high frame rates (e.g. 120 fps on iPhone 15 Pro and later) the native frame rate appears as an extra preset at the top of the row so you can play the clip at true speed. |
| **On Impact** | Jump to 2 frames before the detected ball impact. Only appears on clips recorded by this app — the impact time is embedded in the filename. |
| **⏮** | Jump to the start of the clip. |
| **◀ Frame / Frame ▶** | Step one frame at a time. Uses the clip's actual recorded frame rate, so on a 120 fps clip each step is 1/120 s. |
| **Sync** | Lock both videos to the same playback position and speed |
| **Play / Pause** | Space bar on desktop; tap the video on mobile |

### Drawing tools

Tap the **pencil icon** to enter drawing mode. Tap the video once to set a start point, then tap again to place a line between the two points. The mode exits automatically after each line so you don't accidentally start a second one immediately. Lines stay on screen as the video plays and are useful for checking alignment angles, shaft plane, and follow-through path.

The colour palette changes the line colour. The **H** button places a horizontal reference line through the tapped point; the **V** button places a vertical one. Each H/V press is single-fire — the mode exits after the line is placed.

**Extend to edge** — when this checkbox is on, all lines (free-draw, H, and V) are extended all the way to the edges of the canvas instead of being drawn at half-frame length. Useful for full-width alignment guides.

Lines **scale proportionally** when the video container changes size (rotating the device or resizing the browser window), so they stay over the same part of the swing.

### Zoom

Pinch to zoom into the video (two fingers on mobile, scroll wheel on desktop). The video zooms into the pinch point. Tap the **zoom icon** or scroll out fully to reset.

### Pose detection (skeleton overlay)

Tap the **person icon** to run MediaPipe pose detection on the current frame. The skeleton with joint angles overlaid updates as the video plays. Joint angles (elbow, knee) are displayed numerically. The spine, shoulder, and hip lines are extended as reference guides.

### 3D skeleton

Tap the **cube icon** to open the 3D skeleton view. The detected pose is shown as a 3D figure that you can rotate (drag) to inspect from any angle.

---

## Settings that persist across sessions

| Setting | Where stored |
|---|---|
| ROI box position | localStorage (per device) |
| Audio sensitivity | localStorage |
| Fusion window | localStorage |
| Motion thresholds (from calibration) | localStorage |
| Motion-only mode | localStorage |
| Clip count per day | localStorage |
| Camera orientation (portrait / landscape) | localStorage |
| Camera zoom level | localStorage |
| Cap clips at 10 | localStorage |

Clearing browser site data will reset all settings to defaults.

---

## Manual test checklist (iPad / iPhone)

Use this after an update to verify nothing regressed:

- [ ] Draw ROI in portrait, then rotate to landscape — box stays on same scene area
- [ ] Move box via body drag; resize via corner handles; Reset box returns to default
- [ ] Start camera in portrait, flip to front camera, flip back — clip saving still works
- [ ] Normal swing (club motion + impact sound) → clip saves, review plays
- [ ] ↺ replay button appears after first clip; replays correctly
- [ ] Clap loudly without moving camera → no clip (audio-only rejection in debug log)
- [ ] Walk through ROI slowly without making noise → no clip (motion-only rejection)
- [ ] Swing twice rapidly → only one clip (second blocked by cooldown)
- [ ] Enable motion-only mode, move club without sound → clip saves
- [ ] Calibrate: hold still 3 s → result appears; Apply → thresholds update
- [ ] Debug panel: motion and audio bars animate in real time
- [ ] False-trigger and Missed-swing buttons appear during review and log to localStorage
- [ ] Portrait/Landscape toggle: container changes aspect ratio; camera restarts if already on
- [ ] Zoom buttons appear when camera is on; active level highlights; zoom persists after restart
- [ ] Rear camera shows 1× 1.5× 2× only; front camera shows all supported levels
- [ ] Cap clips at 10: enable, record 11 clips, verify only 10 remain
- [ ] Clips load in Analyzer, speed presets include clip's native FPS for high-speed clips
- [ ] On Impact button seeks to 2 frames before impact; correct frame shown
- [ ] Frame-step on a 120 fps clip advances by 1/120 s per press
- [ ] H and V line buttons each place one line then exit automatically
- [ ] Extend to edge: draw a free line and an H line — both reach canvas edges
- [ ] Rotate device with lines drawn — lines scale to stay over the same swing area
- [ ] Pose overlay activates and tracks joints during playback
- [ ] Zoom in and out; full-screen mode
