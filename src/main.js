import { HdrFuser } from './fusion.js';
import { savePhoto, listPhotos } from './storage.js';

const $ = (selector) => document.querySelector(selector);

const ui = {
  viewfinder: $('#viewfinder'),
  flashBtn: $('#flashBtn'),
  installBar: $('#installBar'),
  installBtn: $('#installBtn'),
  status: $('#status'),
  modes: $('#modes'),
  shutterBtn: $('#shutterBtn'),
  galleryBtn: $('#galleryBtn'),
  galleryThumb: $('#galleryThumb'),
  switchBtn: $('#switchBtn'),
  processing: $('#processing'),
  processText: $('#processText'),
  viewer: $('#viewer'),
  viewerImg: $('#viewerImg'),
  closeViewer: $('#closeViewer'),
  downloadBtn: $('#downloadBtn'),
  shareBtn: $('#shareBtn')
};

const MODES = {
  AUTO: { frames: 3, gains: [0.9, 1.0, 1.12], sigma: 0.20 },
  HDR: { frames: 5, gains: [0.7, 0.85, 1.0, 1.2, 1.45], sigma: 0.20 },
  NOCHE: { frames: 5, gains: [0.55, 0.75, 1.0, 1.3, 1.7], sigma: 0.18 }
};

function detectProfile() {
  const memory = navigator.deviceMemory ?? 4;
  const cores = navigator.hardwareConcurrency ?? 4;
  const capable = memory >= 6 && cores >= 6;
  return {
    maxSide: capable ? 2560 : 1920,
    bufferSide: 640,
    burst: capable ? 5 : 3,
    useImageCapture: typeof window.ImageCapture === 'function'
  };
}

const state = {
  stream: null,
  track: null,
  imageCapture: null,
  facing: 'environment',
  mode: 'HDR',
  busy: false,
  torch: false,
  buffer: [],
  bufferRaf: 0,
  bufferTimer: 0,
  bufferW: 0,
  bufferH: 0,
  profile: detectProfile(),
  fuser: null,
  installPrompt: null,
  statusTimer: 0,
  galleryUrl: null,
  viewerUrl: null,
  lastBlob: null
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setStatus(message, isError = false) {
  clearTimeout(state.statusTimer);
  ui.status.textContent = message;
  ui.status.classList.toggle('is-error', isError);
  ui.status.classList.add('is-visible');
  state.statusTimer = setTimeout(() => ui.status.classList.remove('is-visible'), 3200);
}

function showProcessing(text) {
  ui.processText.textContent = text;
  ui.processing.hidden = false;
}

function hideProcessing() {
  ui.processing.hidden = true;
}

function disposeFrame(frame) {
  if (frame && typeof frame.close === 'function') frame.close();
}

function applyExifTransform(context, orientation, width, height) {
  switch (orientation) {
    case 2: context.translate(width, 0); context.scale(-1, 1); break;
    case 3: context.translate(width, height); context.rotate(Math.PI); break;
    case 4: context.translate(0, height); context.scale(1, -1); break;
    case 5: context.rotate(Math.PI / 2); context.scale(1, -1); break;
    case 6: context.translate(height, 0); context.rotate(Math.PI / 2); break;
    case 7: context.translate(height, width); context.rotate(Math.PI / 2); context.scale(1, -1); break;
    case 8: context.translate(0, width); context.rotate(-Math.PI / 2); break;
    default: break;
  }
}

async function readExifOrientation(blob) {
  if (!blob || blob.size < 4) return 1;
  const view = new DataView(await blob.arrayBuffer());
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return 1;
  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
    const size = view.getUint16(offset + 2, false);
    if (marker === 0xe1) {
      const start = offset + 4;
      if (start + 8 <= view.byteLength &&
          view.getUint32(start, false) === 0x45786966 &&
          view.getUint16(start + 4, false) === 0x0000) {
        const tiff = start + 6;
        const little = view.getUint16(tiff, false) === 0x4949;
        if (view.getUint16(tiff + 2, little) !== 42) return 1;
        const ifd = tiff + view.getUint32(tiff + 4, little);
        if (ifd + 2 > view.byteLength) return 1;
        const entries = view.getUint16(ifd, little);
        for (let index = 0; index < entries; index++) {
          const entry = ifd + 2 + index * 12;
          if (entry + 12 > view.byteLength) break;
          if (view.getUint16(entry, little) === 0x0112) {
            const value = view.getUint16(entry + 8, little);
            return value >= 1 && value <= 8 ? value : 1;
          }
        }
      }
    }
    offset += 2 + size;
  }
  return 1;
}

async function toFrame(source, width, height, orientation = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const sourceWidth = source.width;
  const sourceHeight = source.height;
  const uprightWidth = orientation >= 5 ? sourceHeight : sourceWidth;
  const uprightHeight = orientation >= 5 ? sourceWidth : sourceHeight;
  context.save();
  context.scale(width / uprightWidth, height / uprightHeight);
  applyExifTransform(context, orientation, sourceWidth, sourceHeight);
  context.drawImage(source, 0, 0, sourceWidth, sourceHeight);
  context.restore();
  if (typeof createImageBitmap === 'function') return createImageBitmap(canvas);
  return canvas;
}

async function bitmapFromBlob(blob) {
  const orientation = await readExifOrientation(blob);
  if (typeof createImageBitmap === 'function') {
    try {
      return { bitmap: await createImageBitmap(blob, { imageOrientation: 'none' }), orientation };
    } catch (_) {
      // Fallback below.
    }
  }
  const url = URL.createObjectURL(blob);
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = reject;
    image.src = url;
  });
  URL.revokeObjectURL(url);
  return { bitmap: image, orientation: 1 };
}

function processingSize() {
  const vw = ui.viewfinder.videoWidth || 1280;
  const vh = ui.viewfinder.videoHeight || 720;
  const scale = Math.min(1, state.profile.maxSide / Math.max(vw, vh));
  return {
    w: Math.max(2, Math.round(vw * scale)),
    h: Math.max(2, Math.round(vh * scale))
  };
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

function stopBuffer() {
  if (state.bufferRaf && typeof ui.viewfinder.cancelVideoFrameCallback === 'function') {
    ui.viewfinder.cancelVideoFrameCallback(state.bufferRaf);
  }
  state.bufferRaf = 0;
  clearInterval(state.bufferTimer);
  state.bufferTimer = 0;
  state.buffer.forEach(disposeFrame);
  state.buffer = [];
}

function startBuffer() {
  stopBuffer();
  const vw = ui.viewfinder.videoWidth || 1280;
  const vh = ui.viewfinder.videoHeight || 720;
  const scale = Math.min(1, state.profile.bufferSide / Math.max(vw, vh));
  state.bufferW = Math.max(2, Math.round(vw * scale));
  state.bufferH = Math.max(2, Math.round(vh * scale));
  let lastPush = 0;

  const push = async (now) => {
    if (state.busy || now - lastPush < 140 || !ui.viewfinder.videoWidth) return;
    lastPush = now;
    const frame = await toFrame(ui.viewfinder, state.bufferW, state.bufferH);
    state.buffer.push(frame);
    while (state.buffer.length > 6) disposeFrame(state.buffer.shift());
  };

  if (typeof ui.viewfinder.requestVideoFrameCallback === 'function') {
    const callback = (now) => {
      push(now).catch(() => {});
      state.bufferRaf = ui.viewfinder.requestVideoFrameCallback(callback);
    };
    state.bufferRaf = ui.viewfinder.requestVideoFrameCallback(callback);
  } else {
    state.bufferTimer = setInterval(() => push(performance.now()).catch(() => {}), 160);
  }
}

function updateCapabilities() {
  const capabilities = state.track?.getCapabilities?.() ?? {};
  ui.flashBtn.hidden = !capabilities.torch;
  if (!capabilities.torch) state.torch = false;
  ui.flashBtn.classList.toggle('is-on', state.torch);
}

function stopCamera() {
  stopBuffer();
  state.stream?.getTracks().forEach((track) => track.stop());
  state.stream = null;
  state.track = null;
  state.imageCapture = null;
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
  if (state.profile.useImageCapture) {
    try { state.imageCapture = new window.ImageCapture(state.track); } catch (_) { /* fallback */ }
  }
  ui.viewfinder.classList.toggle('mirror', state.facing === 'user');
  updateCapabilities();
  startBuffer();
  setStatus(`Adaptado · ${state.profile.maxSide}px · ${Math.min(MODES[state.mode].frames, state.profile.burst)} tomas`);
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

async function grabFreshFrame(width, height) {
  if (state.imageCapture) {
    try {
      const blob = await state.imageCapture.takePhoto();
      const { bitmap, orientation } = await bitmapFromBlob(blob);
      const frame = await toFrame(bitmap, width, height, orientation);
      disposeFrame(bitmap);
      return frame;
    } catch (error) {
      console.warn('takePhoto no disponible; se usa el preview', error);
    }
  }
  await delay(110);
  return toFrame(ui.viewfinder, width, height);
}

async function grabFirstFrame() {
  if (state.imageCapture) {
    try {
      const blob = await state.imageCapture.takePhoto();
      const { bitmap, orientation } = await bitmapFromBlob(blob);
      const uprightWidth = orientation >= 5 ? bitmap.height : bitmap.width;
      const uprightHeight = orientation >= 5 ? bitmap.width : bitmap.height;
      const scale = Math.min(1, state.profile.maxSide / Math.max(uprightWidth, uprightHeight));
      const width = Math.max(2, Math.round(uprightWidth * scale));
      const height = Math.max(2, Math.round(uprightHeight * scale));
      const frame = await toFrame(bitmap, width, height, orientation);
      disposeFrame(bitmap);
      return { frame, width, height };
    } catch (error) {
      console.warn('Primera foto completa no disponible; se usa el preview', error);
    }
  }
  const { w, h } = processingSize();
  return { frame: await toFrame(ui.viewfinder, w, h), width: w, height: h };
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

async function capture() {
  if (state.busy || !state.stream) return;
  state.busy = true;
  ui.shutterBtn.disabled = true;

  const config = MODES[state.mode];
  const frameCount = Math.min(config.frames, state.profile.burst);
  const frames = [];
  const alignedExtra = [];
  let w = 0;
  let h = 0;

  try {
    showProcessing(`Capturando 1/${frameCount}…`);
    const first = await grabFirstFrame();
    w = first.width;
    h = first.height;
    frames.push(first.frame);

    while (frames.length < frameCount) {
      const frame = await grabFreshFrame(w, h);
      if (frame) frames.push(frame);
      showProcessing(`Capturando ${frames.length}/${frameCount}…`);
      if (frames.length >= 10) break;
    }

    if (frames.length < 2) throw new Error('No se capturaron suficientes fotogramas');

    showProcessing('Alineando…');
    const aligned = await alignFrames(frames, alignedExtra);
    const fusedFrames = [...new Set(aligned)];

    showProcessing('Fusionando…');
    await delay(30);
    const gains = config.gains.slice(0, fusedFrames.length);
    while (gains.length < fusedFrames.length) gains.push(1);
    const merged = getFuser(w, h).fuse(fusedFrames, gains, {
      sigma: config.sigma,
      mirror: state.facing === 'user'
    });

    showProcessing('Guardando…');
    const blob = await canvasToBlob(merged, 'image/jpeg', 0.94);
    const id = await savePhoto(blob, { mode: state.mode, width: w, height: h });
    state.lastBlob = blob;
    state.lastId = id;
    await renderGallery();
    showResult(blob);
    setStatus(`Foto KAMERA guardada · ${state.mode}`);
  } catch (error) {
    setStatus(`Error: ${error.message}`, true);
  } finally {
    [...new Set([...frames, ...alignedExtra])].forEach(disposeFrame);
    state.busy = false;
    ui.shutterBtn.disabled = false;
    hideProcessing();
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

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopBuffer();
  else if (state.stream) startBuffer();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

renderGallery().catch(() => {});
startCamera();
