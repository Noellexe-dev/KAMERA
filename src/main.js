import { HdrFuser } from './fusion.js';
import { savePendingPhoto, finalizePhoto, listPhotos, getPhoto, deletePhoto } from './storage.js';

const $ = (selector) => document.querySelector(selector);

const ui = {
  viewfinder: $('#viewfinder'),
  flashBtn: $('#flashBtn'),
  installBar: $('#installBar'),
  installBtn: $('#installBtn'),
  status: $('#status'),
  queueBadge: $('#queueBadge'),
  modes: $('#modes'),
  shutterBtn: $('#shutterBtn'),
  galleryBtn: $('#galleryBtn'),
  galleryThumb: $('#galleryThumb'),
  switchBtn: $('#switchBtn'),
  tray: $('#tray'),
  trayGrid: $('#trayGrid'),
  trayCount: $('#trayCount'),
  closeTray: $('#closeTray'),
  viewer: $('#viewer'),
  viewerImg: $('#viewerImg'),
  closeViewer: $('#closeViewer'),
  downloadBtn: $('#downloadBtn'),
  shareBtn: $('#shareBtn'),
  discardBtn: $('#discardBtn')
};

// Cada modo define su rango de ganancias; se interpola según el número
// real de tomas para que el A14 (3 tomas) también cubra sombras y luces.
const MODES = {
  AUTO: { frames: 3, low: 0.90, high: 1.12, sigma: 0.20 },
  HDR: { frames: 5, low: 0.70, high: 1.45, sigma: 0.20 },
  NOCHE: { frames: 5, low: 0.60, high: 1.55, sigma: 0.18 },
  CINE: { frames: 5, low: 0.72, high: 1.40, sigma: 0.22 }
};

const MAX_PENDING = 3;

function detectProfile() {
  const memory = navigator.deviceMemory ?? 4;
  const cores = navigator.hardwareConcurrency ?? 4;
  const capable = memory >= 6 && cores >= 6;
  return {
    maxSide: capable ? 2560 : 1920,
    burst: capable ? 5 : 3
  };
}

const state = {
  stream: null,
  track: null,
  facing: 'environment',
  mode: 'HDR',
  capturing: false,
  torch: false,
  profile: detectProfile(),
  fuser: null,
  installPrompt: null,
  statusTimer: 0,
  galleryUrl: null,
  viewerUrl: null,
  viewerPhoto: null,
  trayUrls: [],
  queue: Promise.resolve(),
  pending: 0,
  canvasPool: []
};

function setStatus(message, isError = false) {
  clearTimeout(state.statusTimer);
  ui.status.textContent = message;
  ui.status.classList.toggle('is-error', isError);
  ui.status.classList.add('is-visible');
  state.statusTimer = setTimeout(() => ui.status.classList.remove('is-visible'), 3200);
}

function updateQueueBadge() {
  ui.queueBadge.hidden = state.pending === 0;
  ui.queueBadge.textContent = state.pending === 1
    ? 'Procesando 1 foto…'
    : `${state.pending} fotos en cola`;
}

function bitmapsForMode() {
  return Math.min(MODES[state.mode].frames, state.profile.burst);
}

// Reutilización de lienzos: evita crear y liberar buffers cada foto.
function acquireCanvas(width, height) {
  const index = state.canvasPool.findIndex((canvas) => canvas.width === width && canvas.height === height);
  if (index >= 0) return state.canvasPool.splice(index, 1)[0];
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function releaseCanvas(canvas) {
  if (canvas && state.canvasPool.length < 12) state.canvasPool.push(canvas);
}

function disposeFrame(frame) {
  if (!frame) return;
  if (frame instanceof HTMLCanvasElement) releaseCanvas(frame);
  else if (typeof frame.close === 'function') frame.close();
}

// Geometría basada en lo que el usuario VE. Reproduce el recorte
// `object-fit: cover` del visor para que la foto tenga el mismo encuadre.
function frameGeometry() {
  const vw = ui.viewfinder.videoWidth || 1280;
  const vh = ui.viewfinder.videoHeight || 720;
  const rect = ui.viewfinder.getBoundingClientRect();
  const rectW = Math.max(1, rect.width || window.innerWidth);
  const rectH = Math.max(1, rect.height || window.innerHeight);
  const previewPortrait = rectH >= rectW;
  const videoPortrait = vh > vw;
  const fullW = previewPortrait === videoPortrait ? vw : vh;
  const fullH = previewPortrait === videoPortrait ? vh : vw;

  const displayAspect = rectW / rectH;
  const sourceAspect = fullW / fullH;
  const cropW = Math.min(fullW, Math.max(2, Math.round(
    displayAspect > sourceAspect ? fullW : fullH * displayAspect
  )));
  const cropH = Math.min(fullH, Math.max(2, Math.round(
    displayAspect > sourceAspect ? fullW / displayAspect : fullH
  )));

  const scale = Math.min(1, state.profile.maxSide / Math.max(cropW, cropH));
  return {
    fullW,
    fullH,
    sx: Math.round((fullW - cropW) / 2),
    sy: Math.round((fullH - cropH) / 2),
    cropW,
    cropH,
    w: Math.max(2, Math.round(cropW * scale)),
    h: Math.max(2, Math.round(cropH * scale))
  };
}

function waitForNextFrame() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    if (typeof ui.viewfinder.requestVideoFrameCallback === 'function') {
      ui.viewfinder.requestVideoFrameCallback(finish);
    } else {
      requestAnimationFrame(finish);
    }
    setTimeout(finish, 120);
  });
}

// Sin ImageBitmap: el lienzo se sube directamente a WebGL. Menos copias.
function grabFrame(geometry) {
  const { fullW, fullH, sx, sy, cropW, cropH, w, h } = geometry;
  const full = acquireCanvas(fullW, fullH);
  full.getContext('2d').drawImage(ui.viewfinder, 0, 0, fullW, fullH);
  const out = acquireCanvas(w, h);
  out.getContext('2d').drawImage(full, sx, sy, cropW, cropH, 0, 0, w, h);
  releaseCanvas(full);
  return out;
}

// Miniatura en escala de grises + balance de blancos en una sola lectura.
function frameStats(frame, size = 56) {
  const canvas = acquireCanvas(size, size);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(frame, 0, 0, size, size);
  const pixels = context.getImageData(0, 0, size, size).data;
  const gray = new Uint8Array(size * size);
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let weightSum = 0;

  for (let index = 0; index < gray.length; index++) {
    const r = pixels[index * 4];
    const g = pixels[index * 4 + 1];
    const b = pixels[index * 4 + 2];
    const y = (r * 77 + g * 150 + b * 29) >> 8;
    gray[index] = y;
    const weight = 1 - Math.abs(y - 128) / 128;
    if (weight <= 0) continue;
    sr += r * weight;
    sg += g * weight;
    sb += b * weight;
    weightSum += weight;
  }
  releaseCanvas(canvas);

  const means = [sr / weightSum, sg / weightSum, sb / weightSum];
  const average = (means[0] + means[1] + means[2]) / 3;
  const wb = means.map((value) => {
    const capped = Math.min(1.06, Math.max(0.94, average / Math.max(value, 1)));
    return 1 + (capped - 1) * 0.55;
  });
  return { gray, size, wb };
}

function bestOffset(reference, candidate, size) {
  let best = { dx: 0, dy: 0, score: Infinity };
  const border = 5;
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      let total = 0;
      let count = 0;
      for (let y = border; y < size - border; y += 2) {
        for (let x = border; x < size - border; x += 2) {
          const cx = x + dx;
          const cy = y + dy;
          if (cx < 0 || cy < 0 || cx >= size || cy >= size) continue;
          total += Math.abs(reference[y * size + x] - candidate[cy * size + cx]);
          count++;
        }
      }
      const score = total / Math.max(count, 1);
      if (score < best.score) best = { dx, dy, score };
    }
  }
  return best;
}

function alignFrames(frames, retained, reference) {
  if (frames.length < 2) return frames;
  const aligned = [frames[0]];

  for (let index = 1; index < frames.length; index++) {
    const stats = frameStats(frames[index], reference.size);
    const { dx, dy } = bestOffset(reference.gray, stats.gray, reference.size);
    if (dx === 0 && dy === 0) {
      aligned.push(frames[index]);
      continue;
    }
    const shifted = acquireCanvas(frames[index].width, frames[index].height);
    const context = shifted.getContext('2d');
    const bleed = Math.max(2, Math.round(shifted.width * 0.012));
    context.drawImage(
      frames[index],
      -dx - bleed,
      -dy - bleed,
      shifted.width + bleed * 2,
      shifted.height + bleed * 2
    );
    retained.push(shifted);
    aligned.push(shifted);
  }
  return aligned;
}

function gainsFor(count, low, high) {
  if (count <= 1) return [1];
  const base = Math.log(low);
  const span = Math.log(high) - base;
  return Array.from({ length: count }, (_, index) => Math.exp(base + span * index / (count - 1)));
}

function getFuser(width, height) {
  if (!state.fuser || state.fuser.canvas?.width !== width || state.fuser.canvas?.height !== height) {
    state.fuser?.destroy();
    state.fuser = new HdrFuser();
    state.fuser.init(width, height);
  }
  return state.fuser;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No se pudo codificar la foto'))), type, quality);
  });
}

function stopCamera() {
  state.stream?.getTracks().forEach((track) => track.stop());
  state.stream = null;
  state.track = null;
  ui.viewfinder.srcObject = null;
}

async function startCamera() {
  stopCamera();
  setStatus('Abriendo KAMERA…');
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('KAMERA necesita HTTPS o localhost para usar la cámara', true);
    return;
  }

  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: state.facing,
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 60 }
      }
    });
  } catch (error) {
    setStatus(`No se pudo abrir la cámara: ${error.message}`, true);
    return;
  }

  ui.viewfinder.srcObject = state.stream;
  try { await ui.viewfinder.play(); } catch (_) { /* autoplay muted */ }
  state.track = state.stream.getVideoTracks()[0];
  ui.viewfinder.classList.toggle('mirror', state.facing === 'user');
  updateCapabilities();
  setStatus(`Adaptado · ${state.profile.maxSide}px · ${bitmapsForMode()} tomas`);
}

function updateCapabilities() {
  const capabilities = state.track?.getCapabilities?.() ?? {};
  ui.flashBtn.hidden = !capabilities.torch;
  if (!capabilities.torch) state.torch = false;
  ui.flashBtn.classList.toggle('is-on', state.torch);
}

async function toggleTorch() {
  if (!state.track?.getCapabilities?.()?.torch) return;
  try {
    await state.track.applyConstraints({ advanced: [{ torch: !state.torch }] });
    state.torch = !state.torch;
    ui.flashBtn.classList.toggle('is-on', state.torch);
  } catch (error) {
    setStatus(`No se pudo activar la linterna: ${error.message}`, true);
  }
}

function makeThumb(frame, size = 180) {
  const canvas = acquireCanvas(size, size);
  const context = canvas.getContext('2d');
  context.fillStyle = '#111';
  context.fillRect(0, 0, size, size);
  const scale = Math.min(size / frame.width, size / frame.height);
  const width = Math.max(1, Math.round(frame.width * scale));
  const height = Math.max(1, Math.round(frame.height * scale));
  context.drawImage(frame, (size - width) / 2, (size - height) / 2, width, height);
  return canvas;
}

async function processJob(job) {
  const { frames, reference, gains, sigma, mirror, cine, mode, width, height } = job;
  const alignedExtra = [];
  let photoId = 0;

  try {
    // Registro inmediato: aunque se cierre la app, la foto ya está en la bandeja.
    const thumb = makeThumb(frames[0]);
    const preview = await canvasToBlob(thumb, 'image/jpeg', 0.65);
    releaseCanvas(thumb);
    photoId = await savePendingPhoto(preview, { mode, width, height });
    await refreshTray();

    const aligned = alignFrames(frames, alignedExtra, reference);
    const fusedFrames = [...new Set(aligned)];
    const merged = getFuser(width, height).fuse(fusedFrames, gains.slice(0, fusedFrames.length), {
      sigma,
      mirror,
      cine,
      wb: reference.wb
    });
    const blob = await canvasToBlob(merged, 'image/jpeg', 0.90);
    const savedId = await finalizePhoto(photoId, blob, { mode, width, height });
    if (!savedId) {
      setStatus('Foto descartada mientras se procesaba');
      return;
    }
    setGalleryThumb(blob);
    await refreshTray();
    if (!ui.viewer.hidden && state.viewerPhoto?.id === photoId) {
      openViewer(await getPhoto(photoId));
    }
    setStatus(`Foto lista · ${mode}`);
  } catch (error) {
    setStatus(`Error al procesar: ${error.message}`, true);
    if (photoId) await refreshTray().catch(() => {});
  } finally {
    [...new Set([...frames, ...alignedExtra])].forEach(disposeFrame);
  }
}

function enqueue(job) {
  state.pending++;
  updateQueueBadge();
  state.queue = state.queue
    .catch(() => {})
    .then(() => processJob(job))
    .finally(() => {
      state.pending--;
      updateQueueBadge();
    });
}

// El obturador solo captura los fotogramas; el resto va en cola.
async function capture() {
  if (state.capturing || !state.stream) return;
  if (state.pending >= MAX_PENDING) {
    setStatus(`Hay ${MAX_PENDING} fotos en cola; espera un instante`, true);
    return;
  }

  state.capturing = true;
  const config = MODES[state.mode];
  const frameCount = bitmapsForMode();
  const geometry = frameGeometry();
  const frames = [];

  try {
    for (let index = 0; index < frameCount; index++) {
      if (index > 0) await waitForNextFrame();
      frames.push(grabFrame(geometry));
    }

    const reference = frameStats(frames[0]);
    enqueue({
      frames: frames.slice(),
      reference,
      gains: gainsFor(frameCount, config.low, config.high),
      sigma: config.sigma,
      mirror: ui.viewfinder.classList.contains('mirror'),
      cine: state.mode === 'CINE',
      mode: state.mode,
      width: geometry.w,
      height: geometry.h
    });
    frames.length = 0; // La cola toma posesión de los lienzos.
    setStatus(`Capturada · procesando en segundo plano (${state.pending} en cola)`);
  } catch (error) {
    setStatus(`Error al capturar: ${error.message}`, true);
  } finally {
    frames.forEach(disposeFrame);
    state.capturing = false;
  }
}

function setGalleryThumb(blob) {
  if (state.galleryUrl) URL.revokeObjectURL(state.galleryUrl);
  state.galleryUrl = URL.createObjectURL(blob);
  ui.galleryThumb.style.backgroundImage = `url(${state.galleryUrl})`;
}

async function renderGallery() {
  if (state.galleryUrl) URL.revokeObjectURL(state.galleryUrl);
  state.galleryUrl = null;
  const photos = await listPhotos(6);
  const latest = photos.find((photo) => photo.blob) ?? photos[0];
  if (latest?.blob ?? latest?.preview) {
    setGalleryThumb(latest.blob ?? latest.preview);
  } else {
    ui.galleryThumb.style.backgroundImage = 'none';
  }
}

function clearTrayUrls() {
  state.trayUrls.forEach((url) => URL.revokeObjectURL(url));
  state.trayUrls = [];
}

async function refreshTray() {
  if (ui.tray.hidden) return;
  const photos = await listPhotos(60);
  clearTrayUrls();
  ui.trayGrid.replaceChildren();
  ui.trayCount.textContent = `${photos.length} foto${photos.length === 1 ? '' : 's'} en la bandeja`;

  if (!photos.length) {
    const empty = document.createElement('p');
    empty.className = 'tray-empty';
    empty.textContent = 'Todavía no hay fotos. Toca el obturador para empezar.';
    ui.trayGrid.appendChild(empty);
    return;
  }

  for (const photo of photos) {
    const source = photo.blob ?? photo.preview;
    if (!source) continue;
    const url = URL.createObjectURL(source);
    state.trayUrls.push(url);

    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'tray-item';
    const pending = photo.status === 'pending';
    if (pending) tile.classList.add('is-pending');

    const image = document.createElement('img');
    image.src = url;
    image.alt = `Foto ${photo.mode}`;
    image.loading = 'lazy';

    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = pending ? 'PROCESANDO' : photo.mode;

    tile.append(image, tag);
    tile.addEventListener('click', () => openViewer(photo));
    ui.trayGrid.appendChild(tile);
  }
}

async function openTray() {
  ui.tray.hidden = false;
  await refreshTray();
}

function openViewer(photo) {
  const source = photo?.blob ?? photo?.preview;
  if (!source) return;
  state.viewerPhoto = photo;
  if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
  state.viewerUrl = URL.createObjectURL(source);
  ui.viewerImg.src = state.viewerUrl;
  const pending = photo.status === 'pending';
  ui.downloadBtn.disabled = pending;
  ui.shareBtn.disabled = pending;
  ui.discardBtn.disabled = false;
  ui.viewer.hidden = false;
}

function downloadBlob(blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `KAMERA-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function shareBlob(blob) {
  const file = new File([blob], 'KAMERA.jpg', { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'KAMERA' });
    } catch (_) {
      // Compartir cancelado.
    }
  } else {
    downloadBlob(blob);
  }
}

ui.modes.addEventListener('click', (event) => {
  const button = event.target.closest('.mode');
  if (!button) return;
  state.mode = button.dataset.mode;
  ui.modes.querySelectorAll('.mode').forEach((item) => {
    const active = item === button;
    item.classList.toggle('is-active', active);
    item.setAttribute('aria-selected', String(active));
  });
  setStatus(`Modo ${state.mode} · ${bitmapsForMode()} tomas`);
});

ui.shutterBtn.addEventListener('click', capture);
ui.flashBtn.addEventListener('click', toggleTorch);
ui.galleryBtn.addEventListener('click', () => {
  openTray().catch((error) => setStatus(`No se pudo abrir la bandeja: ${error.message}`, true));
});
ui.closeTray.addEventListener('click', () => { ui.tray.hidden = true; });
ui.switchBtn.addEventListener('click', async () => {
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  await startCamera();
});

ui.closeViewer.addEventListener('click', () => { ui.viewer.hidden = true; });
ui.downloadBtn.addEventListener('click', () => state.viewerPhoto?.blob && downloadBlob(state.viewerPhoto.blob));
ui.shareBtn.addEventListener('click', () => state.viewerPhoto?.blob && shareBlob(state.viewerPhoto.blob));
ui.discardBtn.addEventListener('click', async () => {
  const photo = state.viewerPhoto;
  if (!photo) return;
  try {
    await deletePhoto(photo.id);
    ui.viewer.hidden = true;
    state.viewerPhoto = null;
    await refreshTray();
    await renderGallery();
    setStatus('Foto descartada');
  } catch (error) {
    setStatus(`No se pudo descartar: ${error.message}`, true);
  }
});

ui.installBtn.addEventListener('click', async () => {
  if (!state.installPrompt) {
    setStatus('En Chrome: menú ⋮ → Instalar app / Añadir a pantalla de inicio');
    return;
  }
  await state.installPrompt.prompt();
  state.installPrompt = null;
  ui.installBar.hidden = true;
});

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  state.installPrompt = event;
  ui.installBar.hidden = false;
});
window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  ui.installBar.hidden = true;
  setStatus('KAMERA instalada en la pantalla de inicio');
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

renderGallery().catch(() => {});
startCamera();
