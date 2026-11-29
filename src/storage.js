const DB_NAME = 'kamera-db';
const STORE_NAME = 'photos';
const DB_VERSION = 1;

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

let lastId = 0;

export async function savePhoto(blob, meta = {}) {
  // ID monotónico: varias fotos en el mismo milisegundo no se sobrescriben.
  const id = Math.max(Date.now(), lastId + 1);
  lastId = id;
  await runTransaction('readwrite', (store) => store.put({
    id,
    blob,
    createdAt: id,
    mode: meta.mode ?? 'AUTO',
    width: meta.width ?? 0,
    height: meta.height ?? 0
  }));
  return id;
}

export async function listPhotos(limit = 8) {
  const all = await runTransaction('readonly', (store) => store.getAll());
  return (all ?? []).sort((a, b) => b.id - a.id).slice(0, limit);
}

export async function getPhoto(id) {
  return runTransaction('readonly', (store) => store.get(id));
}
