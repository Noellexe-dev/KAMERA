import { HdrFuser } from './fusion.js';
import { savePhoto, listPhotos } from './storage.js';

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
  viewer: $('#viewer'),
  viewerImg: $('#viewerImg'),
  closeViewer: $('#closeViewer'),
  downloadBtn: $('#downloadBtn'),
  shareBtn: $('#shareBtn')
};

const MODES = {
  AUTO: { frames: 3, gains: [0.9, 1.0, 1.12], sigma: 0.20 },
  HDR: { frames: 5, gains: [0.7, 0.85, 1.0, 1.2, 1.45], sigma: 0.20 },
  NOCHE: { frames: 5, gains: [0.6, 0.8, 1.0, 1.25, 1.55], sigma: 0.18 }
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
  lastBlob: null,
  lastId: 0,
  queue: Promise.resolve(),
  pending: 0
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

function disposeFrame(frame) {
  if (frame && typeof frame.close === 'function') frame.close();
}

// Geometría basada en lo que el usuario VE, no en los metadatos del sensor.
// Reproduce el recorte `object-fit: cover` de la vista previa para que la
// foto final tenga exactamente la misma orientación y el mismo encuadre.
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

// drawImage(video) dibuja el fotograma ya rotado tal como se muestra en
// pantalla: elimina el problema de fotos giradas/de cabeza y del EXIF doble.
async function grabFrame(geometry) {
  const { fullW, fullH, sx, sy, cropW, cropH, w, h } = geometry;
  const full = document.createElement('canvas');
  full.width = fullW;
  full.height = fullH;
  full.getContext('2d').drawImage(ui.viewfinder, 0, 0, fullW, fullH);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(full, sx, sy, cropW, cropH, 0, 0, w, h);
  if (typeof createImageBitmap === 'function') return createImageBitmap(canvas);
  return canvas;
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
  setStatus(`Adaptado · ${state.profile.maxSide}px · ${Math.min(MODES[state.mode].frames, state.profile.burst)} tomas`);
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

async function grayThumbnail(frame, size = 64) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(frame, 0, 0, size, size);
  const pixels = context.getImageData(0, 0, size, size).data;
  const gray = new Uint8Array(size * size);
  for (let index = 0; index < gray.length; index++) {
    gray[index] = (pixels[index * 4] * 77 + pixels[index * 4 + 1] * 150 + pixels[index * 4 + 2] * 29) >> 8;
  }
  return gray;
}

function bestOffset(reference, candidate, size = 64) {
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

async function alignFrames(frames, retained) {
  if (frames.length < 2) return frames;
  const reference = await grayThumbnail(frames[0]);
  const aligned = [frames[0]];

  for (let index = 1; index < frames.length; index++) {
    const thumbnail = await grayThumbnail(frames[index]);
    const { dx, dy } = bestOffset(reference, thumbnail);
    if (dx === 0 && dy === 0) {
      aligned.push(frames[index]);
      continue;
    }
    const canvas = document.createElement('canvas');
    canvas.width = frames[index].width;
    canvas.height = frames[index].height;
    const context = canvas.getContext('2d');
    const bleed = Math.max(2, Math.round(canvas.width * 0.012));
    context.drawImage(
      frames[index],
      -dx - bleed,
      -dy - bleed,
      canvas.width + bleed * 2,
      canvas.height + bleed * 2
    );
    const shifted = typeof createImageBitmap === 'function'
      ? await createImageBitmap(canvas)
      : canvas;
    retained.push(shifted);
    aligned.push(shifted);
  }
  return aligned;
}

async function processJob(job) {
  const { frames, gains, sigma, mirror, mode, width, height } = job;
  const alignedExtra = [];

  try {
    const aligned = await alignFrames(frames, alignedExtra);
    const fusedFrames = [...new Set(aligned)];
    const mergedGains = gains.slice(0, fusedFrames.length);
    while (mergedGains.length < fusedFrames.length) mergedGains.push(1);

    const merged = getFuser(width, height).fuse(fusedFrames, mergedGains, { sigma, mirror });
    const blob = await canvasToBlob(merged, 'image/jpeg', 0.94);
    const id = await savePhoto(blob, { mode, width, height });
    state.lastBlob = blob;
    state.lastId = id;
    await renderGallery();
    setStatus(`Foto lista · ${mode}`);
  } catch (error) {
    setStatus(`Error al procesar: ${error.message}`, true);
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

// Solo adquiere los fotogramas: en cuanto los tiene, libera la cámara y
// devuelve el control. El alineado, la fusión y el guardado van en cola.
async function capture() {
  if (state.capturing || !state.stream) return;
  if (state.pending >= MAX_PENDING) {
    setStatus(`Hay ${MAX_PENDING} fotos en cola; espera un instante`, true);
    return;
  }

  state.capturing = true;
  const config = MODES[state.mode];
  const frameCount = Math.min(config.frames, state.profile.burst);
  const geometry = frameGeometry();
  const frames = [];

  try {
    for (let index = 0; index < frameCount; index++) {
      if (index > 0) await waitForNextFrame();
      frames.push(await grabFrame(geometry));
    }

    enqueue({
      frames: frames.slice(),
      gains: config.gains.slice(0, frameCount),
      sigma: config.sigma,
      mirror: ui.viewfinder.classList.contains('mirror'),
      mode: state.mode,
      width: geometry.w,
      height: geometry.h
    });
    frames.length = 0; // La cola toma posesión de estos fotogramas.
    setStatus(`Capturada · procesando en segundo plano (${state.pending} en cola)`);
  } catch (error) {
    setStatus(`Error al capturar: ${error.message}`, true);
  } finally {
    frames.forEach(disposeFrame);
    state.capturing = false;
  }
}

async function renderGallery() {
  if (state.galleryUrl) URL.revokeObjectURL(state.galleryUrl);
  state.galleryUrl = null;
  const photos = await listPhotos(6);
  if (photos.length) {
    state.galleryUrl = URL.createObjectURL(photos[0].blob);
    ui.galleryThumb.style.backgroundImage = `url(${state.galleryUrl})`;
  } else {
    ui.galleryThumb.style.backgroundImage = 'none';
  }
}

function showResult(blob) {
  if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
  state.viewerUrl = URL.createObjectURL(blob);
  ui.viewerImg.src = state.viewerUrl;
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
  setStatus(`Modo ${state.mode} · ${Math.min(MODES[state.mode].frames, state.profile.burst)} tomas`);
});

ui.shutterBtn.addEventListener('click', capture);
ui.flashBtn.addEventListener('click', toggleTorch);
ui.galleryBtn.addEventListener('click', () => {
  if (state.lastBlob) showResult(state.lastBlob);
  else setStatus('Todavía no hay fotos en KAMERA');
});
ui.switchBtn.addEventListener('click', async () => {
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  await startCamera();
});

ui.closeViewer.addEventListener('click', () => { ui.viewer.hidden = true; });
ui.downloadBtn.addEventListener('click', () => state.lastBlob && downloadBlob(state.lastBlob));
ui.shareBtn.addEventListener('click', () => state.lastBlob && shareBlob(state.lastBlob));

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
