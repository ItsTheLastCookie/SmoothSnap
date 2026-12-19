/* SmoothSnap: watches a region of the camera feed for the printhead to move
 * then hold still (the Bambu "Smooth Timelapse" parked-photo moment) and
 * captures a frame automatically. Pure client-side, no server round trip
 * needed for the detection itself. */

const video = document.getElementById("cam");
const roiCanvas = document.getElementById("roi-canvas");
const roiCtx = roiCanvas.getContext("2d");
const workCanvas = document.getElementById("work-canvas");
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
const statusBadge = document.getElementById("status-badge");
const flashEl = document.getElementById("flash");
const motionReadout = document.getElementById("motion-readout");
const countReadout = document.getElementById("count-readout");
const gallery = document.getElementById("gallery");

const btnStart = document.getElementById("btn-start");
const btnStop = document.getElementById("btn-stop");
const btnRoi = document.getElementById("btn-roi");
const btnExport = document.getElementById("btn-export");
const btnClear = document.getElementById("btn-clear");
const slThreshold = document.getElementById("sl-threshold");
const slStill = document.getElementById("sl-still");

const ANALYSIS_W = 160, ANALYSIS_H = 120;
const SAMPLE_INTERVAL_MS = 100;
const COOLDOWN_MS = 2000;

let roi = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }; // fraction of frame, default most of frame
let settingRoi = false;
let roiDragStart = null;

let watching = false;
let prevGray = null;
let state = "WAITING"; // WAITING -> MOVING -> STILL(hold) -> captured -> cooldown -> WAITING
let stillSince = null;
let hasMoved = false;
let cooldownUntil = 0;
let sampleTimer = null;
let captureCount = 0;

// ---------- IndexedDB (photo persistence across reloads) ----------
let db;
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("smoothsnap", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("shots", { keyPath: "id", autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function saveShot(blob) {
  return new Promise((resolve) => {
    const tx = db.transaction("shots", "readwrite");
    tx.objectStore("shots").add({ blob, ts: Date.now() });
    tx.oncomplete = resolve;
  });
}
function loadShots() {
  return new Promise((resolve) => {
    const tx = db.transaction("shots", "readonly");
    const req = tx.objectStore("shots").getAll();
    req.onsuccess = () => resolve(req.result);
  });
}
function clearShots() {
  return new Promise((resolve) => {
    const tx = db.transaction("shots", "readwrite");
    tx.objectStore("shots").clear();
    tx.oncomplete = resolve;
  });
}

function addToGallery(blob) {
  const img = document.createElement("img");
  img.src = URL.createObjectURL(blob);
  gallery.prepend(img);
}

// ---------- camera ----------
async function startCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 960 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  resizeRoiCanvas();
}

function resizeRoiCanvas() {
  const rect = video.getBoundingClientRect();
  roiCanvas.width = rect.width;
  roiCanvas.height = rect.height;
  drawRoiOverlay();
}
window.addEventListener("resize", resizeRoiCanvas);

function drawRoiOverlay() {
  roiCtx.clearRect(0, 0, roiCanvas.width, roiCanvas.height);
  roiCtx.strokeStyle = settingRoi ? "#f59e0b" : "rgba(59,130,246,0.9)";
  roiCtx.lineWidth = 2;
  roiCtx.setLineDash(settingRoi ? [] : [6, 4]);
  const x = roi.x * roiCanvas.width, y = roi.y * roiCanvas.height;
  const w = roi.w * roiCanvas.width, h = roi.h * roiCanvas.height;
  roiCtx.strokeRect(x, y, w, h);
}

// ---------- ROI drag-to-set ----------
function roiPointFromEvent(e) {
  const rect = roiCanvas.getBoundingClientRect();
  const cx = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
  const cy = (e.touches ? e.touches[0].clientY : e.clientY) - rect.top;
  return { x: cx / rect.width, y: cy / rect.height };
}
function onRoiDown(e) {
  if (!settingRoi) return;
  e.preventDefault();
  roiDragStart = roiPointFromEvent(e);
}
function onRoiMove(e) {
  if (!settingRoi || !roiDragStart) return;
  e.preventDefault();
  const p = roiPointFromEvent(e);
  roi = {
    x: Math.min(roiDragStart.x, p.x),
    y: Math.min(roiDragStart.y, p.y),
    w: Math.abs(p.x - roiDragStart.x),
    h: Math.abs(p.y - roiDragStart.y),
  };
  drawRoiOverlay();
}
function onRoiUp() {
  if (!settingRoi) return;
  roiDragStart = null;
  if (roi.w < 0.05 || roi.h < 0.05) roi = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
}
roiCanvas.addEventListener("mousedown", onRoiDown);
roiCanvas.addEventListener("mousemove", onRoiMove);
window.addEventListener("mouseup", onRoiUp);
roiCanvas.addEventListener("touchstart", onRoiDown, { passive: false });
roiCanvas.addEventListener("touchmove", onRoiMove, { passive: false });
roiCanvas.addEventListener("touchend", onRoiUp);

btnRoi.addEventListener("click", () => {
  settingRoi = !settingRoi;
  btnRoi.textContent = settingRoi ? "Done setting zone" : "Set capture zone";
  drawRoiOverlay();
});

// ---------- motion analysis ----------
function sampleFrame() {
  workCanvas.width = ANALYSIS_W;
  workCanvas.height = ANALYSIS_H;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const sx = roi.x * vw, sy = roi.y * vh, sw = roi.w * vw, sh = roi.h * vh;
  workCtx.drawImage(video, sx, sy, sw, sh, 0, 0, ANALYSIS_W, ANALYSIS_H);
  const data = workCtx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H).data;
  const gray = new Uint8ClampedArray(ANALYSIS_W * ANALYSIS_H);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
  }
  return gray;
}

function motionScore(a, b) {
  // Raw per-pixel brightness delta is very sensitive to whole-frame flicker
  // (PWM-dimmed printer LEDs, camera auto-exposure/white-balance hunting) --
  // that shows up as a uniform shift across every pixel and would otherwise
  // look identical to "something moved". Subtract the frame-wide mean shift
  // first, so only *localized* (spatial) change survives -- real motion from
  // a toolhead/nozzle only lights up part of the frame, flicker lights up all
  // of it equally.
  let sumDiff = 0;
  const n = a.length;
  const diffs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    diffs[i] = d;
    sumDiff += d;
  }
  const meanDiff = sumDiff / n;
  let sumAbsDev = 0;
  for (let i = 0; i < n; i++) sumAbsDev += Math.abs(diffs[i] - meanDiff);
  return sumAbsDev / n;
}

const MOVE_CONFIRM_MS = 350; // ignore motion spikes shorter than this (camera noise/auto-exposure flicker)

let movingStreakStart = null;

async function tick() {
  const gray = sampleFrame();
  if (!gray) return;
  if (!prevGray) {
    prevGray = gray;
    return;
  }
  const score = motionScore(gray, prevGray);
  prevGray = gray;
  motionReadout.textContent = `motion: ${score.toFixed(1)}`;

  const threshold = 41 - Number(slThreshold.value); // higher sensitivity = lower threshold
  const stillHoldMs = Number(slStill.value);
  const now = performance.now();

  if (now < cooldownUntil) {
    setBadge("captured", "SAVED");
    return;
  }

  if (score > threshold) {
    // require motion to stay above threshold for MOVE_CONFIRM_MS before it
    // counts as "real" movement -- a single noisy frame should not qualify
    if (movingStreakStart === null) movingStreakStart = now;
    stillSince = null;
    if (now - movingStreakStart >= MOVE_CONFIRM_MS) {
      state = "MOVING";
      hasMoved = true;
      setBadge("moving", "MOVING");
    } else {
      setBadge(hasMoved ? "still" : "waiting", hasMoved ? "HOLDING" : "WAITING");
    }
  } else {
    movingStreakStart = null;
    if (state === "MOVING" || state === "STILL") {
      if (stillSince === null) stillSince = now;
      state = "STILL";
      setBadge("still", "HOLDING");
      if (hasMoved && now - stillSince >= stillHoldMs) {
        await captureNow();
        hasMoved = false;
        state = "WAITING";
        stillSince = null;
        cooldownUntil = now + COOLDOWN_MS;
      }
    } else {
      setBadge("waiting", "WAITING");
    }
  }
}

function setBadge(cls, text) {
  statusBadge.className = `status ${cls}`;
  statusBadge.textContent = text;
}

async function captureNow() {
  const full = document.createElement("canvas");
  full.width = video.videoWidth;
  full.height = video.videoHeight;
  full.getContext("2d").drawImage(video, 0, 0);
  const blob = await new Promise((res) => full.toBlob(res, "image/jpeg", 0.92));
  await saveShot(blob);
  addToGallery(blob);
  captureCount++;
  countReadout.textContent = `captures: ${captureCount}`;
  flashEl.classList.add("on");
  setTimeout(() => flashEl.classList.remove("on"), 120);
  if (navigator.vibrate) navigator.vibrate(40);
}

// ---------- start/stop ----------
btnStart.addEventListener("click", async () => {
  if (!video.srcObject) await startCamera();
  watching = true;
  prevGray = null;
  state = "WAITING";
  hasMoved = false;
  movingStreakStart = null;
  stillSince = null;
  btnStart.disabled = true;
  btnStop.disabled = false;
  sampleTimer = setInterval(tick, SAMPLE_INTERVAL_MS);
});
btnStop.addEventListener("click", () => {
  watching = false;
  clearInterval(sampleTimer);
  btnStart.disabled = false;
  btnStop.disabled = true;
  setBadge("waiting", "STOPPED");
});

// ---------- export as a single zip (store-only, no compression, no deps) ----------
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function u16(n) { return new Uint8Array([n & 0xff, (n >> 8) & 0xff]); }
function u32(n) { return new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]); }
function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
async function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const dosTime = u16(0), dosDate = u16(0x21); // fixed placeholder date/time
  for (const { name, data } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(data);
    const localHeader = concatBytes([
      u32(0x04034b50), u16(20), u16(0), u16(0), dosTime, dosDate,
      u32(crc), u32(data.length), u32(data.length),
      u16(nameBytes.length), u16(0), nameBytes,
    ]);
    localParts.push(localHeader, data);
    const centralHeader = concatBytes([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), dosTime, dosDate,
      u32(crc), u32(data.length), u32(data.length),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0),
      u32(offset), nameBytes,
    ]);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }
  const centralStart = offset;
  const central = concatBytes(centralParts);
  const end = concatBytes([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(central.length), u32(centralStart), u16(0),
  ]);
  return concatBytes([...localParts, central, end]);
}

btnExport.addEventListener("click", async () => {
  const shots = await loadShots();
  if (!shots.length) return alert("No captures yet.");
  const entries = [];
  for (let i = 0; i < shots.length; i++) {
    const buf = new Uint8Array(await shots[i].blob.arrayBuffer());
    entries.push({ name: `frame_${String(i + 1).padStart(4, "0")}.jpg`, data: buf });
  }
  const zipBytes = await buildZip(entries);
  const blob = new Blob([zipBytes], { type: "application/zip" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `smoothsnap_${Date.now()}.zip`;
  a.click();
});

btnClear.addEventListener("click", async () => {
  if (!confirm("Delete all captured photos?")) return;
  await clearShots();
  gallery.innerHTML = "";
  captureCount = 0;
  countReadout.textContent = "captures: 0";
});

// ---------- init ----------
(async function init() {
  db = await openDb();
  const shots = await loadShots();
  for (const s of shots) addToGallery(s.blob);
  captureCount = shots.length;
  countReadout.textContent = `captures: ${captureCount}`;
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
