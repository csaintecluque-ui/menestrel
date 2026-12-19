// Ménestrel — petite surcouche IndexedDB (bibliothèque, pochettes, listes, réglages).
const DB_NAME = 'menestrel';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const [name, opts] of [['tracks', { keyPath: 'id' }], ['folders', { keyPath: 'id' }], ['covers', { keyPath: 'key' }], ['playlists', { keyPath: 'id' }]]) {
        if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, opts);
      }
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const wrap = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    let result;
    Promise.resolve(fn(t.objectStore(store))).then(r => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
  });
}

export const db = {
  getAll: store => run(store, 'readonly', s => wrap(s.getAll())),
  get: (store, key) => run(store, 'readonly', s => wrap(s.get(key))),
  put: (store, value, key) => run(store, 'readwrite', s => { key === undefined ? s.put(value) : s.put(value, key); }),
  putMany: (store, values) => run(store, 'readwrite', s => { for (const v of values) s.put(v); }),
  del: (store, key) => run(store, 'readwrite', s => { s.delete(key); }),
  delMany: (store, keys) => run(store, 'readwrite', s => { for (const k of keys) s.delete(k); }),
  clear: store => run(store, 'readwrite', s => { s.clear(); }),
  async kvGet(key, fallback) {
    const v = await this.get('kv', key);
    return v === undefined ? fallback : v;
  },
  kvSet(key, value) { return this.put('kv', value, key); },
  async wipe() {
    for (const s of ['tracks', 'folders', 'covers', 'playlists', 'kv']) await this.clear(s);
  },
};
