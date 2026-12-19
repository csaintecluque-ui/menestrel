// Ménestrel — cache audio sur l'iPhone (hors ligne).
// Deux sortes de morceaux : « récents » (gardés automatiquement, effacés quand la limite est atteinte)
// et « téléchargés » (épinglés par toi, jamais effacés automatiquement).
import { db } from './db.js';

const CACHE = 'menestrel-audio-v1';
const hasCaches = typeof caches !== 'undefined';
let index = {};               // id -> { size, last, pinned }
let saveTimer = null;
const listeners = new Set();
export const protectedIds = new Set(); // morceaux à venir dans la file : jamais évincés

const keyFor = id => new URL('__audio__/' + encodeURIComponent(id), location.href).href;
const emit = () => { for (const fn of listeners) { try { fn(); } catch { /* ignoré */ } } };
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => db.kvSet('cacheIndex', index).catch(() => {}), 300);
}

export async function init() {
  index = (await db.kvGet('cacheIndex', {})) || {};
  return index;
}
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function has(id) { return !!index[id]; }
export function isPinned(id) { return !!index[id]?.pinned; }

export async function get(id) {
  if (!hasCaches || !index[id]) return null;
  const c = await caches.open(CACHE);
  const r = await c.match(keyFor(id));
  if (!r) { delete index[id]; save(); emit(); return null; }
  index[id].last = Date.now();
  save();
  return r.blob();
}

export async function put(id, blob, { pinned = false, limitBytes = null } = {}) {
  if (!hasCaches) return;
  const c = await caches.open(CACHE);
  await c.put(keyFor(id), new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/mpeg' } }));
  index[id] = { size: blob.size, last: Date.now(), pinned: pinned || !!index[id]?.pinned };
  save();
  if (limitBytes != null) await evict(limitBytes);
  emit();
}

export function setPinned(id, pinned) {
  if (!index[id]) return;
  index[id].pinned = !!pinned;
  save();
  emit();
}

export async function evict(limitBytes) {
  if (!hasCaches) return;
  const autos = Object.entries(index).filter(([, v]) => !v.pinned).sort((a, b) => a[1].last - b[1].last);
  let total = autos.reduce((s, [, v]) => s + v.size, 0);
  if (total <= limitBytes) return;
  const c = await caches.open(CACHE);
  for (const [id, v] of autos) {
    if (total <= limitBytes) break;
    if (protectedIds.has(id)) continue;
    await c.delete(keyFor(id));
    total -= v.size;
    delete index[id];
  }
  save();
  emit();
}

export async function remove(id) {
  if (!index[id]) return;
  if (hasCaches) await (await caches.open(CACHE)).delete(keyFor(id));
  delete index[id];
  save();
  emit();
}

export async function clear({ keepPinned = true } = {}) {
  if (!hasCaches) return;
  const c = await caches.open(CACHE);
  for (const [id, v] of Object.entries(index)) {
    if (keepPinned && v.pinned) continue;
    await c.delete(keyFor(id));
    delete index[id];
  }
  if (!keepPinned) { await caches.delete(CACHE); index = {}; }
  save();
  emit();
}

export function stats() {
  let autoBytes = 0, pinnedBytes = 0, autoCount = 0, pinnedCount = 0;
  for (const v of Object.values(index)) {
    if (v.pinned) { pinnedBytes += v.size; pinnedCount++; } else { autoBytes += v.size; autoCount++; }
  }
  return { autoBytes, pinnedBytes, autoCount, pinnedCount };
}
export function pinnedIds() { return Object.keys(index).filter(id => index[id].pinned); }
