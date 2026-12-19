SmoothSnap
==========
Open-source, software-only smartphone timelapse trigger for Bambu Lab printers
(starting with the A1), built per the "Decision Summary" spec:
  - Printer runs built-in Smooth Timelapse mode (pauses + parks the printhead
    at a fixed spot for each layer, then resumes).
  - Phone camera watches that spot.
  - This app detects "moved, then went still" and snaps a photo at the exact
    moment the printhead is parked and steady -- no cables, no printer
    firmware changes, nothing but a phone propped up and pointed at the bed.

HOW IT WORKS (v1, client-side only, no CV library needed)
-----------------------------------------------------------
- You drag a rectangle ("capture zone") over the region of the camera view
  where the printhead parks for its timelapse photo.
- Every 100ms the app downsamples just that region to a tiny 160x120 grayscale
  frame and computes the average pixel brightness change vs the previous
  sample ("motion score").
- State machine: WAITING -> MOVING (score above threshold) -> HOLDING once
  score drops back down -> after it's held still for your chosen duration,
  CAPTURE (full-resolution photo saved) -> short cooldown -> back to WAITING.
- This mirrors exactly what Smooth Timelapse does: big motion burst while the
  head travels to the park spot, then a deliberate pause before it resumes --
  that pause is the signal, no object/feature detection needed for v1.
- Photos are stored in the browser's IndexedDB (survive reloads/backgrounding)
  and shown in a live gallery. "Export all photos" bundles everything into a
  single .zip you can AirDrop/save to Photos and stitch into a video later
  (ffmpeg -framerate 30 -i frame_%04d.jpg timelapse.mp4).

RUNNING IT
----------
1. Run "Start SmoothSnap.vbs" (already added to your Windows Startup folder,
   so it's running automatically after a reboot -- or double-click it now).
2. On your iPhone (same WiFi as this PC), open the ADDRESS.txt setup link:
   http://<this-PC's-IP>:8071
   -> download + trust the certificate (one-time, Settings steps are on that
      page), then tap "Open SmoothSnap".
3. Allow camera access when Safari asks.
4. Prop the phone up facing the printer, tap "Set capture zone" and drag a
   box around where the printhead parks for timelapse shots, tap "Start
   watching", then start your print with Smooth Timelapse enabled in the
   Bambu Studio print settings.
5. Tune "Motion sensitivity" and "Stillness hold" if it's triggering too
   early/late or not at all -- the live "motion: N" readout under the
   controls helps you see what threshold actually separates travel-motion
   from a true parked-and-still moment for your setup/lighting.

ROADMAP (open to contributors)
-------------------------------
- A2L / A1 Mini: same approach, should work out of the box since they're
  also open-frame and the printhead is visible to a phone camera.
- P1/P1S/X1/X1C/H2 series: enclosed + tinted glass -- visual tracking through
  the panel is harder/noisier. Likely needs either a different CV approach
  (IR-reflective marker + filtered camera, or a higher-contrast fiducial like
  an AprilTag taped near the park position) or the hardware-trigger fallback
  discussed in the original decision doc (USB/GPIO signal from the printer's
  own timelapse-pause event, driving the phone shutter indirectically via a
  companion app). Not attempted yet.
- Auto-stitch to .mp4 in-browser (ffmpeg.wasm) instead of exporting a zip.
- AprilTag-based alignment so every captured frame is pixel-registered even
  if the phone shifts slightly during a multi-hour print.

FILES
-----
server.py          - HTTPS static file server (LAN) + HTTP setup/cert page
certs.py           - one-time private CA + server cert generator
static/            - the actual app (index.html, app.js, style.css, PWA files)
Start SmoothSnap.vbs - launcher (also copied to Windows Startup folder)
ADDRESS.txt         - current LAN URLs (regenerated each server start, since
                      your PC's IP can change)

LICENSE: MIT (see LICENSE) -- contributions welcome once this is on a public
git repo; not pushed anywhere yet, this is the local working copy.
