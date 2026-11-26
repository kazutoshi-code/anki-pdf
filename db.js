// IndexedDB に PDF本体と帯（隠す範囲）を保存する。データは端末の外に出ない（バックアップを作ったときだけファイルに書き出す）。
const DB_NAME = 'anki-pdf';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // docs: { id, name, size, pageCount, addedAt, updatedAt, masks: [] }
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      // files: { id, data: ArrayBuffer }
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run(storeNames, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    result = fn(tx);
  }));
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listDocs() {
  const db = await openDb();
  const tx = db.transaction('docs', 'readonly');
  const docs = await reqToPromise(tx.objectStore('docs').getAll());
  return docs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getDoc(id) {
  const db = await openDb();
  return reqToPromise(db.transaction('docs', 'readonly').objectStore('docs').get(id));
}

export async function getFile(id) {
  const db = await openDb();
  const rec = await reqToPromise(db.transaction('files', 'readonly').objectStore('files').get(id));
  return rec ? rec.data : null;
}

export function addDoc(doc, data) {
  return run(['docs', 'files'], 'readwrite', tx => {
    tx.objectStore('docs').put(doc);
    tx.objectStore('files').put({ id: doc.id, data });
  });
}

export function saveDoc(doc) {
  return run(['docs'], 'readwrite', tx => { tx.objectStore('docs').put(doc); });
}

export function deleteDoc(id) {
  return run(['docs', 'files'], 'readwrite', tx => {
    tx.objectStore('docs').delete(id);
    tx.objectStore('files').delete(id);
  });
}
