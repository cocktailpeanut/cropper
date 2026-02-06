const fileInput = document.getElementById("fileInput");
const videoPlayer = document.getElementById("videoPlayer");
const imagePreview = document.getElementById("imagePreview");
const audioStage = document.getElementById("audioStage");
const audioPlayer = document.getElementById("audioPlayer");
const audioTitle = document.getElementById("audioTitle");
const audioSub = document.getElementById("audioSub");
const dropzone = document.getElementById("dropzone");
const dropOverlay = document.getElementById("dropOverlay");
const outputPlayer = document.getElementById("outputPlayer");
const outputImage = document.getElementById("outputImage");
const outputAudio = document.getElementById("outputAudio");
const videoWrap = document.getElementById("videoWrap");
const cropOverlay = document.getElementById("cropOverlay");
const cropBox = document.getElementById("cropBox");
const statusLine = document.getElementById("statusLine");
const metaLine = document.getElementById("metaLine");

const cropX = document.getElementById("cropX");
const cropY = document.getElementById("cropY");
const cropW = document.getElementById("cropW");
const cropH = document.getElementById("cropH");

const fullFrameBtn = document.getElementById("fullFrameBtn");
const centerSquareBtn = document.getElementById("centerSquareBtn");

const trimStartInput = document.getElementById("trimStart");
const trimEndInput = document.getElementById("trimEnd");
const setStartNowBtn = document.getElementById("setStartNow");
const setEndNowBtn = document.getElementById("setEndNow");
const timelinePanel = document.getElementById("timelinePanel");
const timelineTitle = document.getElementById("timelineTitle");
const currentTimeLabel = document.getElementById("currentTimeLabel");
const durationLabel = document.getElementById("durationLabel");
const timelineEditor = document.getElementById("timelineEditor");
const thumbStrip = document.getElementById("thumbStrip");
const waveformStrip = document.getElementById("waveformStrip");
const trimWindow = document.getElementById("trimWindow");
const trimHandleStart = document.getElementById("trimHandleStart");
const trimHandleEnd = document.getElementById("trimHandleEnd");
const trimStartLabel = document.getElementById("trimStartLabel");
const trimEndLabel = document.getElementById("trimEndLabel");

const addSegmentBtn = document.getElementById("addSegmentBtn");
const clearSegmentsBtn = document.getElementById("clearSegmentsBtn");
const segmentList = document.getElementById("segmentList");

const autoMode = document.getElementById("autoMode");
const windowSecondsInput = document.getElementById("windowSeconds");
const runAutoBtn = document.getElementById("runAutoBtn");
const clearAdaptiveBtn = document.getElementById("clearAdaptiveBtn");
const autoSummary = document.getElementById("autoSummary");

const processBtn = document.getElementById("processBtn");
const downloadLink = document.getElementById("downloadLink");
const processProgress = document.getElementById("processProgress");
const processStage = document.getElementById("processStage");
const processPercent = document.getElementById("processPercent");
const processFill = document.getElementById("processFill");
const outputFormat = document.getElementById("outputFormat");

const aspectButtons = [...document.querySelectorAll(".aspect-btn")];

const OUTPUT_FORMATS = {
  video: [
    { value: "mp4", label: "MP4 (H.264)" },
    { value: "webm", label: "WebM (VP9)" },
  ],
  image: [
    { value: "png", label: "PNG" },
    { value: "jpg", label: "JPEG" },
    { value: "webp", label: "WebP" },
  ],
  audio: [
    { value: "mp3", label: "MP3" },
    { value: "wav", label: "WAV" },
    { value: "m4a", label: "M4A" },
    { value: "flac", label: "FLAC" },
  ],
};
const DEFAULT_OUTPUTS = { video: "mp4", image: "png", audio: "mp3" };

const state = {
  mediaId: null,
  mediaType: null,
  metadata: null,
  crop: null,
  aspect: "free",
  adaptivePlan: null,
  segments: [],
  filename: null,
};

let dragState = null;
let dragDepth = 0;
let timelineDrag = null;
let thumbnailRenderToken = 0;
const CROP_EDGE_HIT_SIZE = 12;
const MIN_CROP_DISPLAY_SIZE = 12;

function setStatus(message, level = "info") {
  statusLine.textContent = message;
  const colors = {
    info: "#395e93",
    success: "#14734a",
    error: "#b64545",
  };
  statusLine.style.color = colors[level] || colors.info;
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function even(value) {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function aspectToRatio(aspect) {
  if (!aspect || aspect === "free") return null;
  if (aspect.includes(":")) {
    const [left, right] = aspect.split(":").map(Number);
    if (!left || !right) return null;
    return left / right;
  }
  const parsed = Number(aspect);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatSeconds(value) {
  const total = Math.max(0, Number(value) || 0);
  const minutes = Math.floor(total / 60);
  const seconds = (total % 60).toFixed(1).padStart(4, "0");
  return `${minutes}:${seconds}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeMetadata(meta, mediaType) {
  if (!meta) return "No media loaded";
  if (mediaType === "image") {
    return `${meta.width}x${meta.height} | image`;
  }
  if (mediaType === "audio") {
    const duration = meta.duration ? `${meta.duration.toFixed(2)}s` : "duration n/a";
    const rate = meta.sample_rate ? `${meta.sample_rate}Hz` : "rate n/a";
    const channels = meta.channels ? `${meta.channels}ch` : "channels n/a";
    return `${duration} | ${rate} | ${channels} | codec: ${meta.codec || "n/a"}`;
  }
  const fps = meta.frame_rate ? `${meta.frame_rate.toFixed(2)}fps` : "fps n/a";
  const duration = meta.duration ? `${meta.duration.toFixed(2)}s` : "duration n/a";
  return `${meta.width}x${meta.height} | ${duration} | ${fps} | audio: ${meta.has_audio ? "yes" : "no"}`;
}

function getActivePlayer() {
  if (state.mediaType === "audio") return audioPlayer;
  return videoPlayer;
}

function getActivePreviewElement() {
  if (state.mediaType === "image") return imagePreview;
  if (state.mediaType === "video") return videoPlayer;
  return null;
}

function hasMediaSource() {
  if (state.mediaType === "image") return Boolean(imagePreview.getAttribute("src"));
  if (state.mediaType === "audio") return Boolean(audioPlayer.currentSrc || audioPlayer.getAttribute("src"));
  return Boolean(videoPlayer.currentSrc || videoPlayer.getAttribute("src"));
}

function updateDropzoneState() {
  const active = hasMediaSource();
  videoWrap.classList.toggle("has-media", active);
}

function populateOutputFormats(mode) {
  outputFormat.innerHTML = "";
  const formats = OUTPUT_FORMATS[mode] || [];
  if (!formats.length) {
    outputFormat.disabled = true;
    return;
  }
  outputFormat.disabled = false;
  formats.forEach((format) => {
    const option = document.createElement("option");
    option.value = format.value;
    option.textContent = format.label;
    outputFormat.appendChild(option);
  });
  outputFormat.value = DEFAULT_OUTPUTS[mode] || formats[0].value;
}

function setMode(mode) {
  const nextMode = mode || "empty";
  document.body.dataset.mode = nextMode;
  timelineTitle.textContent = nextMode === "audio" ? "Trim Audio" : "Trim Timeline";
  if (nextMode === "image") {
    processBtn.textContent = "Process Image";
  } else if (nextMode === "audio") {
    processBtn.textContent = "Process Audio";
  } else if (nextMode === "video") {
    processBtn.textContent = "Process Video";
  } else {
    processBtn.textContent = "Process Media";
  }

  populateOutputFormats(nextMode);

  videoPlayer.classList.toggle("hidden", nextMode !== "video");
  imagePreview.classList.toggle("hidden", nextMode !== "image");
  audioStage.classList.toggle("hidden", nextMode !== "audio");
  waveformStrip.classList.toggle("hidden", nextMode !== "audio");
  thumbStrip.classList.toggle("hidden", nextMode === "audio");
  clearAdaptiveBtn.classList.toggle("hidden", nextMode !== "video");
}

function getDuration() {
  return Math.max(0, state.metadata?.duration || 0);
}

function getTrimStart() {
  return toNumber(trimStartInput.value, 0);
}

function getTrimEnd() {
  return toNumber(trimEndInput.value, getDuration());
}

function once(target, eventName) {
  return new Promise((resolve, reject) => {
    const onEvent = () => {
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener("error", onError);
      resolve(undefined);
    };
    const onError = () => {
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener("error", onError);
      reject(new Error(`Failed while waiting for ${eventName}`));
    };
    target.addEventListener(eventName, onEvent, { once: true });
    target.addEventListener("error", onError, { once: true });
  });
}

async function seekVideo(video, seconds) {
  return new Promise((resolve) => {
    const onSeeked = () => {
      video.removeEventListener("seeked", onSeeked);
      resolve(undefined);
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.currentTime = seconds;
  });
}

function renderFallbackThumbs() {
  thumbStrip.innerHTML = "";
  const count = 16;
  for (let i = 0; i < count; i += 1) {
    const cell = document.createElement("div");
    cell.className = "thumb";
    const alpha = 0.22 + ((i % 2) * 0.08);
    cell.style.background = `linear-gradient(135deg, rgba(73,96,130,${alpha}), rgba(23,30,44,${Math.min(0.9, alpha + 0.2)}))`;
    thumbStrip.appendChild(cell);
  }
}

async function buildTimelineThumbnails() {
  if (state.mediaType !== "video" || !hasMediaSource() || !state.metadata) {
    renderFallbackThumbs();
    return;
  }

  const myToken = thumbnailRenderToken + 1;
  thumbnailRenderToken = myToken;
  renderFallbackThumbs();

  const duration = getDuration();
  if (duration <= 0) {
    return;
  }

  const samples = Math.max(10, Math.min(24, Math.round(timelineEditor.clientWidth / 58)));
  const probe = document.createElement("video");
  probe.preload = "auto";
  probe.muted = true;
  probe.src = videoPlayer.currentSrc || videoPlayer.src;

  try {
    await once(probe, "loadedmetadata");
    if (myToken !== thumbnailRenderToken) return;

    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 54;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const thumbs = [];
    for (let i = 0; i < samples; i += 1) {
      if (myToken !== thumbnailRenderToken) return;
      const rawTime = (i / Math.max(1, samples - 1)) * duration;
      const seekTime = clamp(rawTime, 0, Math.max(0, duration - 0.05));
      await seekVideo(probe, seekTime);
      ctx.drawImage(probe, 0, 0, canvas.width, canvas.height);
      thumbs.push(canvas.toDataURL("image/jpeg", 0.55));
    }

    if (myToken !== thumbnailRenderToken) return;
    thumbStrip.innerHTML = "";
    for (const src of thumbs) {
      const cell = document.createElement("div");
      cell.className = "thumb";
      cell.style.backgroundImage = `url("${src}")`;
      thumbStrip.appendChild(cell);
    }
  } catch (_error) {
    renderFallbackThumbs();
  }
}

function normalizeCrop(crop) {
  if (!state.metadata) return crop;
  const evenize = state.mediaType === "video";
  const minSize = evenize ? 2 : 1;
  const widthLimit = evenize ? even(state.metadata.width) : state.metadata.width;
  const heightLimit = evenize ? even(state.metadata.height) : state.metadata.height;

  let width = clamp(crop.width, minSize, widthLimit);
  let height = clamp(crop.height, minSize, heightLimit);
  if (evenize) {
    width = even(width);
    height = even(height);
  } else {
    width = Math.round(width);
    height = Math.round(height);
  }
  const x = Math.round(clamp(crop.x, 0, Math.max(0, state.metadata.width - width)));
  const y = Math.round(clamp(crop.y, 0, Math.max(0, state.metadata.height - height)));

  return { x, y, width, height };
}

function fitCropToAspect(crop, ratio) {
  if (!state.metadata || !ratio) return normalizeCrop(crop);
  const evenize = state.mediaType === "video";
  const minSize = evenize ? 2 : 1;

  const centerX = crop.x + crop.width / 2;
  const centerY = crop.y + crop.height / 2;

  let width = crop.width;
  let height = crop.height;

  if (width / height > ratio) {
    width = Math.floor(height * ratio);
  } else {
    height = Math.floor(width / ratio);
  }

  width = clamp(width, minSize, state.metadata.width);
  height = clamp(height, minSize, state.metadata.height);
  if (evenize) {
    width = even(width);
    height = even(height);
  } else {
    width = Math.round(width);
    height = Math.round(height);
  }

  const x = Math.round(clamp(centerX - width / 2, 0, state.metadata.width - width));
  const y = Math.round(clamp(centerY - height / 2, 0, state.metadata.height - height));

  return normalizeCrop({ x, y, width, height });
}

function setCrop(nextCrop, options = {}) {
  const { fromAuto = false } = options;
  const ratio = aspectToRatio(state.aspect);
  const normalized = normalizeCrop(nextCrop);
  state.crop = ratio ? fitCropToAspect(normalized, ratio) : normalized;

  if (!fromAuto && state.adaptivePlan) {
    state.adaptivePlan = null;
    autoSummary.textContent = "Adaptive plan disabled by manual crop edit.";
  }

  cropX.value = state.crop.x;
  cropY.value = state.crop.y;
  cropW.value = state.crop.width;
  cropH.value = state.crop.height;
  renderCropBox();
}

function cropToDisplayRect(crop) {
  if (!state.metadata) return null;
  const rect = cropOverlay.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const scaleX = rect.width / state.metadata.width;
  const scaleY = rect.height / state.metadata.height;
  return {
    x: crop.x * scaleX,
    y: crop.y * scaleY,
    width: crop.width * scaleX,
    height: crop.height * scaleY,
  };
}

function displayRectToCrop(rect) {
  if (!state.metadata) return null;
  const overlayRect = cropOverlay.getBoundingClientRect();
  if (overlayRect.width <= 0 || overlayRect.height <= 0) return null;

  const scaleX = state.metadata.width / overlayRect.width;
  const scaleY = state.metadata.height / overlayRect.height;

  const evenize = state.mediaType === "video";
  return {
    x: Math.round(rect.x * scaleX),
    y: Math.round(rect.y * scaleY),
    width: evenize ? even(Math.round(rect.width * scaleX)) : Math.round(rect.width * scaleX),
    height: evenize ? even(Math.round(rect.height * scaleY)) : Math.round(rect.height * scaleY),
  };
}

function syncOverlayBounds() {
  const wrapRect = videoWrap.getBoundingClientRect();
  const mediaEl = getActivePreviewElement();
  if (!mediaEl) {
    cropOverlay.style.width = "0px";
    cropOverlay.style.height = "0px";
    updateDropzoneState();
    return;
  }
  const mediaRect = mediaEl.getBoundingClientRect();
  const width = Math.max(0, mediaRect.width);
  const height = Math.max(0, mediaRect.height);
  const left = Math.max(0, mediaRect.left - wrapRect.left);
  const top = Math.max(0, mediaRect.top - wrapRect.top);

  cropOverlay.style.left = `${left}px`;
  cropOverlay.style.top = `${top}px`;
  cropOverlay.style.width = `${width}px`;
  cropOverlay.style.height = `${height}px`;
  updateDropzoneState();
}

function renderCropBox() {
  syncOverlayBounds();

  if (!state.crop || !state.metadata) {
    cropBox.style.display = "none";
    return;
  }

  const rect = cropToDisplayRect(state.crop);
  if (!rect) {
    cropBox.style.display = "none";
    return;
  }

  cropBox.style.display = "block";
  cropBox.style.left = `${rect.x}px`;
  cropBox.style.top = `${rect.y}px`;
  cropBox.style.width = `${rect.width}px`;
  cropBox.style.height = `${rect.height}px`;
}

function pointerToOverlay(event) {
  const rect = cropOverlay.getBoundingClientRect();
  return {
    x: clamp(event.clientX - rect.left, 0, rect.width),
    y: clamp(event.clientY - rect.top, 0, rect.height),
  };
}

function pointInRect(point, rect) {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x <= rect.x + rect.width &&
    point.y <= rect.y + rect.height
  );
}

function getCropInteractionMode(point, rect) {
  const t = CROP_EDGE_HIT_SIZE;
  const left = Math.abs(point.x - rect.x) <= t;
  const right = Math.abs(point.x - (rect.x + rect.width)) <= t;
  const top = Math.abs(point.y - rect.y) <= t;
  const bottom = Math.abs(point.y - (rect.y + rect.height)) <= t;
  const withinX = point.x >= rect.x - t && point.x <= rect.x + rect.width + t;
  const withinY = point.y >= rect.y - t && point.y <= rect.y + rect.height + t;

  if (top && left) return { mode: "resize", edge: "nw" };
  if (top && right) return { mode: "resize", edge: "ne" };
  if (bottom && left) return { mode: "resize", edge: "sw" };
  if (bottom && right) return { mode: "resize", edge: "se" };
  if (left && withinY) return { mode: "resize", edge: "w" };
  if (right && withinY) return { mode: "resize", edge: "e" };
  if (top && withinX) return { mode: "resize", edge: "n" };
  if (bottom && withinX) return { mode: "resize", edge: "s" };

  if (pointInRect(point, rect)) return { mode: "move", edge: null };
  return { mode: "draw", edge: null };
}

function resizeDisplayRectFromEdge(startRect, edge, dx, dy, boundsWidth, boundsHeight) {
  let x = startRect.x;
  let y = startRect.y;
  let width = startRect.width;
  let height = startRect.height;

  if (edge.includes("e")) width = startRect.width + dx;
  if (edge.includes("s")) height = startRect.height + dy;
  if (edge.includes("w")) {
    x = startRect.x + dx;
    width = startRect.width - dx;
  }
  if (edge.includes("n")) {
    y = startRect.y + dy;
    height = startRect.height - dy;
  }

  if (edge.includes("w")) {
    const right = startRect.x + startRect.width;
    x = clamp(x, 0, right - MIN_CROP_DISPLAY_SIZE);
    width = right - x;
  } else {
    width = clamp(width, MIN_CROP_DISPLAY_SIZE, boundsWidth - x);
  }

  if (edge.includes("n")) {
    const bottom = startRect.y + startRect.height;
    y = clamp(y, 0, bottom - MIN_CROP_DISPLAY_SIZE);
    height = bottom - y;
  } else {
    height = clamp(height, MIN_CROP_DISPLAY_SIZE, boundsHeight - y);
  }

  x = clamp(x, 0, Math.max(0, boundsWidth - MIN_CROP_DISPLAY_SIZE));
  y = clamp(y, 0, Math.max(0, boundsHeight - MIN_CROP_DISPLAY_SIZE));
  width = clamp(width, MIN_CROP_DISPLAY_SIZE, Math.max(MIN_CROP_DISPLAY_SIZE, boundsWidth - x));
  height = clamp(height, MIN_CROP_DISPLAY_SIZE, Math.max(MIN_CROP_DISPLAY_SIZE, boundsHeight - y));

  return { x, y, width, height };
}

function setCropCursor(mode, edge = null) {
  let cursor = "crosshair";
  if (mode === "move") cursor = "grab";
  if (mode === "move-active") cursor = "grabbing";
  if (mode === "resize" && edge) {
    if (edge === "n" || edge === "s") cursor = "ns-resize";
    else if (edge === "e" || edge === "w") cursor = "ew-resize";
    else if (edge === "nw" || edge === "se") cursor = "nwse-resize";
    else if (edge === "ne" || edge === "sw") cursor = "nesw-resize";
  }
  cropOverlay.style.cursor = cursor;
}

function clampDisplayRect(rect, overlayWidth, overlayHeight) {
  const width = clamp(rect.width, 4, overlayWidth);
  const height = clamp(rect.height, 4, overlayHeight);
  const x = clamp(rect.x, 0, overlayWidth - width);
  const y = clamp(rect.y, 0, overlayHeight - height);
  return { x, y, width, height };
}

function rectFromDrag(start, current, ratio) {
  let dx = current.x - start.x;
  let dy = current.y - start.y;

  let width = Math.abs(dx);
  let height = Math.abs(dy);

  if (ratio) {
    if (height <= 0.0001) {
      height = width / ratio;
    }
    if (width / height > ratio) {
      height = width / ratio;
    } else {
      width = height * ratio;
    }
  }

  const x = dx >= 0 ? start.x : start.x - width;
  const y = dy >= 0 ? start.y : start.y - height;
  return { x, y, width, height };
}

function refreshTrimControls(duration) {
  const safeDuration = Math.max(0, duration || 0);
  trimStartInput.max = safeDuration;
  trimEndInput.max = safeDuration;

  setTrimRange(0, safeDuration);
  durationLabel.textContent = formatSeconds(safeDuration);
  currentTimeLabel.textContent = formatSeconds(0);
  updateTimelineVisual();
}

function setTrimRange(startRaw, endRaw, options = {}) {
  const { seekTo = null } = options;
  const duration = getDuration();
  let start = clamp(startRaw, 0, duration);
  let end = clamp(endRaw, 0, duration);

  if (duration > 0 && end - start < 0.05) {
    if (seekTo !== null && seekTo <= start) {
      start = clamp(end - 0.05, 0, duration);
    } else {
      end = clamp(start + 0.05, 0, duration);
    }
  }
  if (start > end) {
    [start, end] = [end, start];
  }

  trimStartInput.value = start.toFixed(2);
  trimEndInput.value = end.toFixed(2);
  updateTimelineVisual();

  if (seekTo !== null && state.metadata) {
    const player = getActivePlayer();
    if (player) {
      player.currentTime = clamp(seekTo, 0, duration);
    }
    syncCurrentTimeLabel();
  }
}

function syncTrimFromInputs(source) {
  let start = toNumber(trimStartInput.value, 0);
  let end = toNumber(trimEndInput.value, getDuration());
  if (source === "start") {
    setTrimRange(start, Math.max(start, end));
  } else if (source === "end") {
    setTrimRange(Math.min(start, end), end);
  } else {
    setTrimRange(start, end);
  }
}

function updateTimelineVisual() {
  const duration = Math.max(0.001, getDuration() || 0.001);
  const start = clamp(getTrimStart(), 0, duration);
  const end = clamp(getTrimEnd(), 0, duration);
  const startPct = (start / duration) * 100;
  const endPct = (end / duration) * 100;

  timelinePanel.style.setProperty("--trim-start", `${startPct}%`);
  timelinePanel.style.setProperty("--trim-end", `${endPct}%`);
  trimStartLabel.textContent = formatSeconds(start);
  trimEndLabel.textContent = formatSeconds(end);
  trimWindow.style.width = `calc(${endPct}% - ${startPct}%)`;
}

function timeFromPointer(event) {
  const rect = timelineEditor.getBoundingClientRect();
  const ratio = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
  return ratio * getDuration();
}

function getTimelineMetrics() {
  const rect = timelineEditor.getBoundingClientRect();
  const width = Math.max(1, rect.width);
  const duration = Math.max(0.001, getDuration() || 0.001);
  const startPx = (getTrimStart() / duration) * width;
  const endPx = (getTrimEnd() / duration) * width;
  return { rect, width, duration, startPx, endPx };
}

function getTimelineModeFromClientX(clientX) {
  if (!state.metadata) return "scrub";
  const { rect, width, startPx, endPx } = getTimelineMetrics();
  const x = clamp(clientX - rect.left, 0, width);
  const edgeSize = 28;

  if (Math.abs(x - startPx) <= edgeSize) return "start";
  if (Math.abs(x - endPx) <= edgeSize) return "end";
  if (x > startPx && x < endPx) return "move";
  return "scrub";
}

function getTimelineModeFromEvent(event) {
  if (event.target === trimHandleStart) return "start";
  if (event.target === trimHandleEnd) return "end";
  return getTimelineModeFromClientX(event.clientX);
}

function setTimelineCursor(mode) {
  if (mode === "start" || mode === "end") {
    timelineEditor.style.cursor = "ew-resize";
    trimWindow.style.cursor = "ew-resize";
    return;
  }
  if (mode === "move") {
    timelineEditor.style.cursor = "grab";
    trimWindow.style.cursor = "grab";
    return;
  }
  timelineEditor.style.cursor = "pointer";
  trimWindow.style.cursor = "grab";
}

function beginTimelineDrag(mode, event) {
  if (!state.metadata) return;
  event.preventDefault();
  const start = getTrimStart();
  const end = getTrimEnd();
  timelineDrag = {
    mode,
    pointerId: event.pointerId,
    anchorTime: timeFromPointer(event),
    initialStart: start,
    initialEnd: end,
  };
  if (timelineEditor.setPointerCapture) {
    timelineEditor.setPointerCapture(event.pointerId);
  }
  if (mode === "start" || mode === "end") {
    setTimelineCursor("start");
  } else if (mode === "move") {
    setTimelineCursor("move");
  } else {
    setTimelineCursor("scrub");
  }
  if (mode === "move") {
    trimWindow.classList.add("dragging");
  }
}

function onTimelinePointerMove(event) {
  if (!timelineDrag || timelineDrag.pointerId !== event.pointerId || !state.metadata) return;
  const pointerTime = timeFromPointer(event);
  const duration = getDuration();
  const minGap = 0.05;
  if (timelineDrag.mode === "start" || timelineDrag.mode === "end") {
    setTimelineCursor("start");
  } else if (timelineDrag.mode === "move") {
    timelineEditor.style.cursor = "grabbing";
  } else {
    setTimelineCursor("scrub");
  }

  if (timelineDrag.mode === "start") {
    const nextStart = clamp(pointerTime, 0, getTrimEnd() - minGap);
    setTrimRange(nextStart, getTrimEnd(), { seekTo: nextStart });
    return;
  }

  if (timelineDrag.mode === "end") {
    const nextEnd = clamp(pointerTime, getTrimStart() + minGap, duration);
    setTrimRange(getTrimStart(), nextEnd, { seekTo: nextEnd });
    return;
  }

  if (timelineDrag.mode === "move") {
    const span = timelineDrag.initialEnd - timelineDrag.initialStart;
    const delta = pointerTime - timelineDrag.anchorTime;
    const nextStart = clamp(timelineDrag.initialStart + delta, 0, duration - span);
    const nextEnd = nextStart + span;
    setTrimRange(nextStart, nextEnd, { seekTo: nextStart });
    return;
  }

  if (timelineDrag.mode === "scrub") {
    const player = getActivePlayer();
    if (player) {
      player.currentTime = pointerTime;
    }
    syncCurrentTimeLabel();
  }
}

function endTimelineDrag(event) {
  if (!timelineDrag || timelineDrag.pointerId !== event.pointerId) return;
  trimWindow.classList.remove("dragging");
  if (timelineEditor.releasePointerCapture && timelineEditor.hasPointerCapture && timelineEditor.hasPointerCapture(event.pointerId)) {
    timelineEditor.releasePointerCapture(event.pointerId);
  }
  const mode = getTimelineModeFromClientX(event.clientX);
  setTimelineCursor(mode);
  timelineDrag = null;
}

function syncCurrentTimeLabel() {
  const duration = getDuration();
  const player = getActivePlayer();
  const current = clamp(player?.currentTime || 0, 0, duration);
  currentTimeLabel.textContent = formatSeconds(current);
  durationLabel.textContent = formatSeconds(duration);
  const playPct = duration > 0 ? (current / duration) * 100 : 0;
  timelinePanel.style.setProperty("--playhead", `${playPct}%`);
}

function setProcessProgress(percent, stage) {
  const safePercent = clamp(percent, 0, 100);
  processPercent.textContent = `${Math.round(safePercent)}%`;
  processFill.style.width = `${safePercent}%`;
  if (stage) {
    processStage.textContent = stage;
  }
}

function toggleProcessProgress(show) {
  processProgress.classList.toggle("hidden", !show);
}

function renderSegments() {
  segmentList.innerHTML = "";
  if (!state.segments.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "No segments added.";
    segmentList.appendChild(empty);
    return;
  }

  state.segments.forEach((segment, index) => {
    const item = document.createElement("li");
    item.className = "segment-item";

    const label = document.createElement("span");
    label.textContent = `${index + 1}. ${formatSeconds(segment.start)} → ${formatSeconds(segment.end)}`;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      state.segments.splice(index, 1);
      renderSegments();
    });

    item.append(label, remove);
    segmentList.appendChild(item);
  });
}

async function uploadMedia(file) {
  if (!file) return;
  const looksLikeMedia =
    file.type.startsWith("video/") ||
    file.type.startsWith("image/") ||
    file.type.startsWith("audio/") ||
    /\.(mp4|mov|mkv|avi|webm|m4v|mpg|mpeg|png|jpe?g|webp|mp3|wav|m4a|flac)$/i.test(file.name);
  if (!looksLikeMedia) {
    throw new Error("Please upload a video, image, or audio file.");
  }

  const form = new FormData();
  form.append("file", file);

  setStatus("Uploading media...", "info");

  const response = await fetch("/api/upload", {
    method: "POST",
    body: form,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: "Upload failed" }));
    throw new Error(error.detail || "Upload failed");
  }

  const payload = await response.json();
  state.mediaId = payload.media_id;
  state.mediaType = payload.media_type;
  state.metadata = payload.metadata;
  state.filename = payload.filename;
  state.segments = [];
  state.adaptivePlan = null;
  state.crop = null;

  setMode(state.mediaType);
  renderCropBox();

  downloadLink.classList.add("hidden");
  outputPlayer.classList.add("hidden");
  outputImage.classList.add("hidden");
  outputAudio.classList.add("hidden");
  outputPlayer.removeAttribute("src");
  outputImage.removeAttribute("src");
  outputAudio.removeAttribute("src");
  toggleProcessProgress(false);

  const previewUrl = `${payload.preview_url}?t=${Date.now()}`;
  if (state.mediaType === "video") {
    videoPlayer.src = previewUrl;
    videoPlayer.load();
    imagePreview.removeAttribute("src");
    audioPlayer.removeAttribute("src");
    audioPlayer.load();
    audioTitle.textContent = state.filename || "Audio loaded";
    audioSub.textContent = "Ready to trim";

    const fullCrop = {
      x: 0,
      y: 0,
      width: state.metadata.width,
      height: state.metadata.height,
    };
    state.crop = normalizeCrop(fullCrop);
    refreshTrimControls(state.metadata.duration);
    renderSegments();
    autoSummary.textContent = "No auto-crop run yet.";
    buildTimelineThumbnails();
    setCrop(state.crop, { fromAuto: true });
  } else if (state.mediaType === "image") {
    imagePreview.src = previewUrl;
    videoPlayer.removeAttribute("src");
    videoPlayer.load();
    audioPlayer.removeAttribute("src");
    audioPlayer.load();
    audioTitle.textContent = state.filename || "Audio loaded";
    audioSub.textContent = "Ready to trim";

    const fullCrop = {
      x: 0,
      y: 0,
      width: state.metadata.width,
      height: state.metadata.height,
    };
    state.crop = normalizeCrop(fullCrop);
    autoSummary.textContent = "No auto-crop run yet.";
    setCrop(state.crop, { fromAuto: true });
  } else if (state.mediaType === "audio") {
    audioPlayer.src = previewUrl;
    audioPlayer.load();
    videoPlayer.removeAttribute("src");
    videoPlayer.load();
    imagePreview.removeAttribute("src");
    audioTitle.textContent = state.filename || "Audio loaded";
    audioSub.textContent = "Trim ranges or add segments";

    refreshTrimControls(state.metadata.duration || 0);
    renderSegments();
    waveformStrip.src = `/api/media/${state.mediaId}/waveform?t=${Date.now()}`;
    buildTimelineThumbnails();
  }

  metaLine.textContent = describeMetadata(state.metadata, state.mediaType);
  updateDropzoneState();

  if (state.mediaType === "audio") {
    setStatus("Audio uploaded. Trim ranges or add segments.", "success");
  } else if (state.mediaType === "image") {
    setStatus("Image uploaded. Drag on preview to choose crop.", "success");
  } else {
    setStatus("Video uploaded. Drag on preview to choose crop.", "success");
  }
}

async function runAutocrop() {
  if (!state.mediaId || !state.mediaType) {
    setStatus("Upload media first.", "error");
    return;
  }
  if (state.mediaType === "audio") {
    setStatus("Auto-crop is only available for video or image.", "error");
    return;
  }

  runAutoBtn.disabled = true;
  setStatus("Running auto-crop detection...", "info");

  try {
    const response = await fetch(`/api/media/${state.mediaId}/autocrop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: autoMode.value,
        window_seconds: toNumber(windowSecondsInput.value, 8),
        aspect_ratio: state.aspect,
      }),
    });

    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.detail || "Auto-crop failed");
    }

    if (payload.kind === "adaptive" && payload.adaptive_plan) {
      state.adaptivePlan = payload.adaptive_plan;
      autoSummary.textContent = `Adaptive plan active (${payload.sample_count} samples, ${payload.adaptive_plan.windows.length} windows).`;
      setCrop(payload.crop, { fromAuto: true });
      setStatus("Adaptive auto-crop applied.", "success");
      return;
    }

    state.adaptivePlan = null;
    autoSummary.textContent = `Static suggestion applied (${payload.sample_count} samples).`;
    setCrop(payload.crop, { fromAuto: true });
    setStatus("Static auto-crop applied.", "success");
  } catch (error) {
    setStatus(error.message || "Auto-crop failed.", "error");
  } finally {
    runAutoBtn.disabled = false;
  }
}

async function processMedia() {
  if (!state.mediaId || !state.mediaType) {
    setStatus("Upload media first.", "error");
    return;
  }

  if ((state.mediaType === "video" || state.mediaType === "image") && !state.crop) {
    setStatus("Set a crop box first.", "error");
    return;
  }

  processBtn.disabled = true;
  toggleProcessProgress(true);
  setProcessProgress(0, "Queued");
  setStatus("Queued processing job...", "info");

  const payload = {
    media_id: state.mediaId,
    output_format: outputFormat.value,
  };

  if (state.mediaType === "video" || state.mediaType === "audio") {
    payload.trim_start = toNumber(trimStartInput.value, 0);
    payload.trim_end = toNumber(trimEndInput.value, 0);
    payload.segments = state.segments;
  }

  if (state.mediaType === "video") {
    payload.crop = state.adaptivePlan ? null : state.crop;
    payload.adaptive_plan = state.adaptivePlan;
  }

  if (state.mediaType === "image") {
    payload.crop = state.crop;
  }

  try {
    const startResponse = await fetch("/api/process/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const startData = await startResponse.json();
    if (!startResponse.ok) {
      throw new Error(startData.detail || "Process failed");
    }

    const jobId = startData.job_id;
    if (!jobId) {
      throw new Error("Missing processing job id.");
    }

    let result = null;
    while (!result) {
      const pollResponse = await fetch(`/api/process/jobs/${jobId}`);
      const pollData = await pollResponse.json();
      if (!pollResponse.ok) {
        throw new Error(pollData.detail || "Failed to read process status");
      }

      setProcessProgress(toNumber(pollData.progress, 0), pollData.stage || "Processing");

      if (pollData.status === "completed" && pollData.result) {
        result = pollData.result;
        break;
      }

      if (pollData.status === "error") {
        throw new Error(pollData.error || "Process failed");
      }

      await sleep(450);
    }

    setProcessProgress(100, "Completed");
    downloadLink.href = `${result.download_url}?t=${Date.now()}`;
    downloadLink.textContent = `Download ${result.filename}`;
    downloadLink.classList.remove("hidden");

    outputPlayer.classList.add("hidden");
    outputImage.classList.add("hidden");
    outputAudio.classList.add("hidden");

    if (result.media_type === "image") {
      outputImage.src = `${result.preview_url}?t=${Date.now()}`;
      outputImage.classList.remove("hidden");
    } else if (result.media_type === "audio") {
      outputAudio.src = `${result.preview_url}?t=${Date.now()}`;
      outputAudio.classList.remove("hidden");
    } else {
      outputPlayer.src = `${result.preview_url}?t=${Date.now()}`;
      outputPlayer.classList.remove("hidden");
    }

    setStatus("Processing complete.", "success");
  } catch (error) {
    setStatus(error.message || "Processing failed.", "error");
  } finally {
    processBtn.disabled = false;
  }
}

async function handleSelectedFile(file) {
  if (!file) return;
  try {
    await uploadMedia(file);
  } catch (error) {
    setStatus(error.message || "Upload failed.", "error");
  } finally {
    fileInput.value = "";
  }
}

fileInput.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  await handleSelectedFile(file);
});

dropzone.addEventListener("click", () => {
  fileInput.click();
});

dropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    fileInput.click();
  }
});

videoWrap.addEventListener("dragenter", (event) => {
  event.preventDefault();
  dragDepth += 1;
  videoWrap.classList.add("drag-active");
  dropOverlay.classList.remove("hidden");
});

videoWrap.addEventListener("dragover", (event) => {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = "copy";
  }
});

videoWrap.addEventListener("dragleave", (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    videoWrap.classList.remove("drag-active");
    dropOverlay.classList.add("hidden");
  }
});

videoWrap.addEventListener("drop", async (event) => {
  event.preventDefault();
  dragDepth = 0;
  videoWrap.classList.remove("drag-active");
  dropOverlay.classList.add("hidden");

  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  await handleSelectedFile(file);
});

cropOverlay.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  if (!state.metadata || !state.crop) return;
  syncOverlayBounds();

  const point = pointerToOverlay(event);
  const rect = cropToDisplayRect(state.crop);
  if (!rect) return;

  event.preventDefault();
  cropOverlay.setPointerCapture(event.pointerId);
  const interaction = getCropInteractionMode(point, rect);

  if (interaction.mode === "resize") {
    dragState = {
      mode: "resize",
      edge: interaction.edge,
      pointerId: event.pointerId,
      anchor: point,
      startRect: rect,
    };
    setCropCursor("resize", interaction.edge);
  } else if (interaction.mode === "move") {
    dragState = {
      mode: "move",
      pointerId: event.pointerId,
      offsetX: point.x - rect.x,
      offsetY: point.y - rect.y,
      width: rect.width,
      height: rect.height,
    };
    setCropCursor("move-active");
  } else {
    dragState = {
      mode: "draw",
      pointerId: event.pointerId,
      start: point,
    };
    setCropCursor("crosshair");
  }
});

cropOverlay.addEventListener("pointermove", (event) => {
  if (!state.metadata || !state.crop) return;

  const point = pointerToOverlay(event);
  const rect = cropToDisplayRect(state.crop);
  if (!rect) return;

  if (!dragState) {
    const hover = getCropInteractionMode(point, rect);
    if (hover.mode === "resize") {
      setCropCursor("resize", hover.edge);
    } else if (hover.mode === "move") {
      setCropCursor("move");
    } else {
      setCropCursor("crosshair");
    }
    return;
  }

  if (dragState.pointerId !== event.pointerId) return;

  const overlayRect = cropOverlay.getBoundingClientRect();
  const ratio = aspectToRatio(state.aspect);

  if (dragState.mode === "resize") {
    const resized = resizeDisplayRectFromEdge(
      dragState.startRect,
      dragState.edge,
      point.x - dragState.anchor.x,
      point.y - dragState.anchor.y,
      overlayRect.width,
      overlayRect.height
    );
    const crop = displayRectToCrop(resized);
    if (crop) setCrop(crop);
    return;
  }

  if (dragState.mode === "move") {
    const rect = clampDisplayRect(
      {
        x: point.x - dragState.offsetX,
        y: point.y - dragState.offsetY,
        width: dragState.width,
        height: dragState.height,
      },
      overlayRect.width,
      overlayRect.height
    );
    const crop = displayRectToCrop(rect);
    if (crop) setCrop(crop);
    return;
  }

  if (dragState.mode === "draw") {
    const rect = rectFromDrag(dragState.start, point, ratio);
    const clamped = clampDisplayRect(rect, overlayRect.width, overlayRect.height);
    const crop = displayRectToCrop(clamped);
    if (crop) setCrop(crop);
  }
});

cropOverlay.addEventListener("pointerup", (event) => {
  if (dragState && dragState.pointerId === event.pointerId) {
    if (cropOverlay.releasePointerCapture && cropOverlay.hasPointerCapture && cropOverlay.hasPointerCapture(event.pointerId)) {
      cropOverlay.releasePointerCapture(event.pointerId);
    }
    dragState = null;
    if (state.crop) {
      const point = pointerToOverlay(event);
      const rect = cropToDisplayRect(state.crop);
      if (rect) {
        const hover = getCropInteractionMode(point, rect);
        if (hover.mode === "resize") setCropCursor("resize", hover.edge);
        else if (hover.mode === "move") setCropCursor("move");
        else setCropCursor("crosshair");
      }
    }
  }
});

cropOverlay.addEventListener("pointercancel", (event) => {
  if (dragState && dragState.pointerId === event.pointerId) {
    dragState = null;
    setCropCursor("crosshair");
  }
});

cropOverlay.addEventListener("pointerleave", () => {
  if (!dragState) {
    setCropCursor("crosshair");
  }
});

[cropX, cropY, cropW, cropH].forEach((input) => {
  input.addEventListener("change", () => {
    if (!state.metadata) return;
    setCrop({
      x: toNumber(cropX.value),
      y: toNumber(cropY.value),
      width: toNumber(cropW.value),
      height: toNumber(cropH.value),
    });
  });
});

aspectButtons.forEach((button) => {
  button.addEventListener("click", () => {
    state.aspect = button.dataset.aspect;
    aspectButtons.forEach((node) => node.classList.toggle("active", node === button));

    if (state.crop) {
      const ratio = aspectToRatio(state.aspect);
      const nextCrop = ratio ? fitCropToAspect(state.crop, ratio) : normalizeCrop(state.crop);
      setCrop(nextCrop);
    }
  });
});

fullFrameBtn.addEventListener("click", () => {
  if (!state.metadata) return;
  const evenize = state.mediaType === "video";
  const width = evenize ? even(state.metadata.width) : state.metadata.width;
  const height = evenize ? even(state.metadata.height) : state.metadata.height;
  setCrop({ x: 0, y: 0, width, height });
});

centerSquareBtn.addEventListener("click", () => {
  if (!state.metadata) return;
  const rawSize = Math.min(state.metadata.width, state.metadata.height);
  const size = state.mediaType === "video" ? even(rawSize) : Math.round(rawSize);
  const x = Math.round((state.metadata.width - size) / 2);
  const y = Math.round((state.metadata.height - size) / 2);
  setCrop({ x, y, width: size, height: size });
});

trimStartInput.addEventListener("change", () => syncTrimFromInputs("start"));
trimEndInput.addEventListener("change", () => syncTrimFromInputs("end"));

setStartNowBtn.addEventListener("click", () => {
  const player = getActivePlayer();
  const now = clamp(player?.currentTime || 0, 0, state.metadata?.duration || 0);
  setTrimRange(now, getTrimEnd(), { seekTo: now });
});

setEndNowBtn.addEventListener("click", () => {
  const player = getActivePlayer();
  const now = clamp(player?.currentTime || 0, 0, state.metadata?.duration || 0);
  setTrimRange(getTrimStart(), now, { seekTo: now });
});

timelineEditor.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const mode = getTimelineModeFromEvent(event);
  beginTimelineDrag(mode, event);
  if (mode === "scrub" || mode === "start" || mode === "end" || mode === "move") {
    const pointerTime = timeFromPointer(event);
    const player = getActivePlayer();
    if (player) {
      player.currentTime = pointerTime;
    }
    syncCurrentTimeLabel();
  }
});

timelineEditor.addEventListener("pointerup", endTimelineDrag);
timelineEditor.addEventListener("pointercancel", endTimelineDrag);

timelineEditor.addEventListener("pointermove", (event) => {
  if (timelineDrag) return;
  const mode = getTimelineModeFromEvent(event);
  setTimelineCursor(mode);
});

timelineEditor.addEventListener("pointerleave", () => {
  if (timelineDrag) return;
  setTimelineCursor("scrub");
});

window.addEventListener("pointermove", onTimelinePointerMove);
window.addEventListener("pointerup", endTimelineDrag);
window.addEventListener("pointercancel", endTimelineDrag);

addSegmentBtn.addEventListener("click", () => {
  const start = toNumber(trimStartInput.value);
  const end = toNumber(trimEndInput.value);
  if (end <= start) {
    setStatus("Segment end must be greater than start.", "error");
    return;
  }

  state.segments.push({ start, end });
  state.segments.sort((a, b) => a.start - b.start);
  renderSegments();
  setStatus(`Added segment ${formatSeconds(start)} → ${formatSeconds(end)}.`, "success");
});

clearSegmentsBtn.addEventListener("click", () => {
  state.segments = [];
  renderSegments();
  setStatus("All segments cleared.", "info");
});

runAutoBtn.addEventListener("click", runAutocrop);

clearAdaptiveBtn.addEventListener("click", () => {
  state.adaptivePlan = null;
  autoSummary.textContent = "Adaptive plan disabled.";
  setStatus("Adaptive plan disabled.", "info");
});

processBtn.addEventListener("click", processMedia);

let resizeTimer = null;
window.addEventListener("resize", () => {
  renderCropBox();
  if (resizeTimer) {
    clearTimeout(resizeTimer);
  }
  resizeTimer = setTimeout(() => {
    buildTimelineThumbnails();
  }, 160);
});
videoPlayer.addEventListener("loadedmetadata", () => {
  renderCropBox();
  syncCurrentTimeLabel();
  buildTimelineThumbnails();
});
videoPlayer.addEventListener("emptied", renderCropBox);
videoPlayer.addEventListener("timeupdate", syncCurrentTimeLabel);
audioPlayer.addEventListener("loadedmetadata", () => {
  if (state.mediaType !== "audio") return;
  const duration = Number.isFinite(audioPlayer.duration) ? audioPlayer.duration : state.metadata?.duration || 0;
  refreshTrimControls(duration);
  syncCurrentTimeLabel();
});
audioPlayer.addEventListener("timeupdate", syncCurrentTimeLabel);
imagePreview.addEventListener("load", renderCropBox);
window.addEventListener("pointerup", () => {
  trimWindow.classList.remove("dragging");
});

renderSegments();
downloadLink.classList.add("hidden");
outputPlayer.classList.add("hidden");
outputImage.classList.add("hidden");
outputAudio.classList.add("hidden");
toggleProcessProgress(false);
dropOverlay.classList.add("hidden");
setMode("empty");
updateDropzoneState();
renderFallbackThumbs();
updateTimelineVisual();
setTimelineCursor("scrub");
