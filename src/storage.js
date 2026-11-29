const DB_NAME = 'kamera-db';
const STORE_NAME = 'photos';
const DB_VERSION = 2;

let lastId = 0;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function runTransaction(mode, work) {
  return openDatabase().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = work(transaction.objectStore(STORE_NAME));
    transaction.oncomplete = () => {
      resolve(request ? request.result : undefined);
      db.close();
    };
    transaction.onerror = () => {
      reject(transaction.error);
      db.close();
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('Transacción cancelada'));
      db.close();
    };
  }));
}

function nextId() {
  // ID monotónico: varias fotos en el mismo milisegundo no se sobrescriben.
  const id = Math.max(Date.now(), lastId + 1);
  lastId = id;
  return id;
}

// Se guarda nada más disparar: la foto queda registrada aunque se cierre
// la app mientras se procesa. Luego se reemplaza por la imagen final.
export async function savePendingPhoto(preview, meta = {}) {
  const id = nextId();
  await runTransaction('readwrite', (store) => store.put({
    id,
    createdAt: id,
    status: 'pending',
    preview,
    blob: null,
    mode: meta.mode ?? 'AUTO',
    width: meta.width ?? 0,
    height: meta.height ?? 0
  }));
  return id;
}

export async function finalizePhoto(id, blob, meta = {}) {
  const existing = await getPhoto(id);
  // La descartaron mientras se procesaba: no la resurrecimos.
  if (!existing) return null;
  await runTransaction('readwrite', (store) => store.put({
    ...existing,
    status: 'done',
    blob,
    mode: meta.mode ?? existing.mode,
    width: meta.width ?? existing.width,
    height: meta.height ?? existing.height
  }));
  return id;
}

export async function savePhoto(blob, meta = {}) {
  const id = nextId();
  await runTransaction('readwrite', (store) => store.put({
    id,
    createdAt: id,
    status: 'done',
    preview: null,
    blob,
    mode: meta.mode ?? 'AUTO',
    width: meta.width ?? 0,
    height: meta.height ?? 0
  }));
  return id;
}

export async function listPhotos(limit = 50) {
  const all = await runTransaction('readonly', (store) => store.getAll());
  return (all ?? []).sort((a, b) => b.id - a.id).slice(0, limit);
}

export async function getPhoto(id) {
  return runTransaction('readonly', (store) => store.get(id));
}

export async function deletePhoto(id) {
  return runTransaction('readwrite', (store) => store.delete(id));
}
