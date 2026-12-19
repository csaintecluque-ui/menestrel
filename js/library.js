// Ménestrel — analyse du dossier musique sur Google Drive.
// 1) parcours des dossiers, 2) lecture des tags (quelques Ko par fichier, pas le fichier entier),
// 3) pochettes intégrées ou cover.jpg / folder.jpg du dossier. L'analyse est incrémentale :
// seuls les fichiers nouveaux ou modifiés sont relus.
import * as drive from './drive.js';
import { db } from './db.js';
import { id3v2Size, parseID3v2, parseID3v1, mpegInfo, guessFromPath } from './id3.js';

const AUDIO_EXT = /\.(mp3|m4a|aac|flac|wav|aiff?|ogg|opus)$/i;
const IMG_EXT = /\.(jpe?g|png|webp)$/i;
const COVER_NAMES = ['cover', 'folder', 'front', 'pochette', 'jaquette', 'album'];
const MAX_TAG = 4 * 1024 * 1024;

export const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
export const isAudio = f => f.mimeType !== drive.FOLDER && ((f.mimeType || '').startsWith('audio/') || AUDIO_EXT.test(f.name || ''));

export function mimeFor(name, fallback) {
  const ext = (String(name).match(/\.([^.]+)$/) || [])[1]?.toLowerCase();
  return ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', ogg: 'audio/ogg', opus: 'audio/ogg' })[ext]
    || (fallback && fallback.startsWith('audio/') ? fallback : 'audio/mpeg');
}

/** Clé d'album : même album + même artiste d'album, ou à défaut même dossier (compilations sans tag). */
export function albumKey(t) {
  const alb = norm(t.album) || '~';
  return 'alb:' + alb + '|' + (t.albumArtist ? norm(t.albumArtist) : 'dir:' + t.folderId);
}

function coverScore(name) {
  const base = name.replace(IMG_EXT, '').toLowerCase();
  const i = COVER_NAMES.indexOf(base);
  return i >= 0 ? 10 - i : 1;
}

export async function makeCover(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const render = (max, quality) => {
      const sc = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * sc)), h = Math.max(1, Math.round(bmp.height * sc));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(bmp, 0, 0, w, h);
      return new Promise(r => c.toBlob(r, 'image/jpeg', quality));
    };
    const full = await render(640, 0.86);
    const thumb = await render(160, 0.8);
    bmp.close?.();
    return full && thumb ? { full, thumb } : null;
  } catch {
    return null;
  }
}

async function pool(items, n, fn) {
  let i = 0, error = null;
  const worker = async () => {
    while (i < items.length && !error) {
      const it = items[i++];
      try { await fn(it); } catch (e) { error = e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  if (error) throw error;
}

async function crawl(root, onFolder, isStopped) {
  const queue = [root];
  let active = 0, error = null;
  await new Promise(resolve => {
    const next = () => {
      if (error || isStopped()) { if (!active) resolve(); return; }
      while (active < 4 && queue.length) {
        const f = queue.shift();
        active++;
        drive.listChildren(f.id)
          .then(items => onFolder(f, items, queue))
          .catch(e => { error = e; })
          .finally(() => { active--; if (!queue.length && !active) resolve(); else next(); });
      }
      if (!queue.length && !active) resolve();
    };
    next();
  });
  if (error) throw error;
}

async function readTags(rec, ctx) {
  const isMp3 = /\.mp3$/i.test(rec.name) || rec.mime === 'audio/mpeg';
  if (!isMp3) { rec.tagged = true; return; }
  const size = rec.size || 0;
  let b = await drive.fetchRange(rec.id, 0, (size ? Math.min(size, 65536) : 65536) - 1);
  const tagLen = id3v2Size(b);
  if (tagLen && tagLen + 4096 > b.length && (!size || b.length < size)) {
    const end = Math.min(size ? size - 1 : Infinity, Math.min(tagLen, MAX_TAG) + 8191);
    if (end > b.length - 1) b = await drive.fetchRange(rec.id, 0, end);
  }
  const tags = tagLen ? parseID3v2(b.subarray(0, Math.min(tagLen, b.length))) : {};
  let v1 = null;
  if ((!tags.title || !tags.artist) && size > 256) {
    v1 = parseID3v1(await drive.fetchRange(rec.id, size - 128, size - 1));
  }
  for (const k of ['title', 'artist', 'albumArtist', 'album', 'track', 'disc', 'year', 'genre']) {
    const v = tags[k] ?? v1?.[k];
    if (v !== undefined && v !== null && v !== '') rec[k] = v;
  }
  if (tags.compilation && !rec.albumArtist) rec.albumArtist = 'Artistes divers';
  const info = mpegInfo(b, Math.min(tagLen, b.length), size, !!v1);
  if (info?.duration) rec.duration = Math.round(info.duration * 10) / 10;
  if (info?.bitrate) rec.bitrate = info.bitrate;
  rec.tagged = true;

  const key = albumKey(rec);
  if (tags.picture && tags.picture.data.length > 200) {
    if (!ctx.hasCover(key) && !ctx.making.has(key)) {
      ctx.making.add(key);
      const c = await makeCover(new Blob([tags.picture.data], { type: tags.picture.mime }));
      if (c) { await db.put('covers', { key, ...c }); ctx.onCover(key, c); }
      else ctx.making.delete(key);
    }
    rec.coverKey = key;
  } else if (ctx.hasCover(key) || ctx.making.has(key)) {
    rec.coverKey = key;
  }
}

/**
 * Analyse complète (incrémentale) du dossier racine.
 * existing : Map id -> morceau déjà connu ; hasCover(key) : la pochette existe-t-elle déjà ?
 */
export async function scanLibrary({ rootId, rootName, existing, hasCover, onProgress = () => {}, onUpdate = () => {}, onCover = () => {}, isStopped = () => false }) {
  const root = { id: rootId, name: rootName || 'Musique', parentId: null, path: '' };
  const folders = [root];
  const files = [];
  const folderImages = new Map();

  onProgress({ phase: 'list', done: 0, total: 0, folders: 1 });
  await crawl(root, (f, items, queue) => {
    for (const it of items) {
      if (it.mimeType === drive.FOLDER) {
        const sub = { id: it.id, name: it.name, parentId: f.id, path: f.path ? f.path + '/' + it.name : it.name };
        folders.push(sub);
        queue.push(sub);
      } else if (isAudio(it)) {
        files.push({ ...it, folderId: f.id });
      } else if (IMG_EXT.test(it.name || '')) {
        const s = coverScore(it.name);
        const prev = folderImages.get(f.id);
        if (!prev || s > prev.score) folderImages.set(f.id, { id: it.id, score: s, size: Number(it.size) || 0 });
      }
    }
    onProgress({ phase: 'list', done: files.length, total: 0, folders: folders.length });
  }, isStopped);
  if (isStopped()) throw new Error('Analyse arrêtée');

  await db.clear('folders');
  await db.putMany('folders', folders);

  const folderById = new Map(folders.map(f => [f.id, f]));
  const byId = new Map();
  const toTag = [];
  const now = Date.now();
  for (const f of files) {
    const prev = existing.get(f.id);
    const size = Number(f.size) || 0;
    if (prev && prev.modified === f.modifiedTime && prev.size === size) {
      const rec = { ...prev, name: f.name, folderId: f.folderId };
      byId.set(f.id, rec);
      if (!rec.tagged) toTag.push(rec);
    } else {
      const g = guessFromPath(f.name, folderById.get(f.folderId)?.path || '');
      const rec = {
        id: f.id, name: f.name, folderId: f.folderId, size, modified: f.modifiedTime, mime: mimeFor(f.name, f.mimeType),
        title: g.title, artist: g.artist, albumArtist: '', album: g.album, track: g.track, disc: null, year: null, genre: '',
        duration: 0, bitrate: 0, coverKey: null, tagged: false, added: prev?.added || now,
      };
      byId.set(f.id, rec);
      toTag.push(rec);
    }
  }
  const removed = [...existing.keys()].filter(id => !byId.has(id));
  if (removed.length) await db.delMany('tracks', removed);
  await db.putMany('tracks', [...byId.values()]);
  onUpdate({ tracks: [...byId.values()], removed, folders, full: true });

  const ctx = { hasCover, onCover: (k, c) => onCover(k, c), making: new Set() };
  let done = 0;
  const pending = [];
  const flush = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0);
    await db.putMany('tracks', batch);
    onUpdate({ tracks: batch });
  };
  onProgress({ phase: 'tags', done: 0, total: toTag.length });
  await pool(toTag, 4, async rec => {
    if (isStopped()) return;
    try {
      await readTags(rec, ctx);
    } catch (e) {
      if (e instanceof drive.AuthError) throw e;
      rec.tagged = true;
      rec.tagError = String(e?.message || e);
    }
    done++;
    pending.push(rec);
    if (pending.length >= 25) await flush();
    onProgress({ phase: 'tags', done, total: toTag.length });
  });
  await flush();

  // Pochettes : celles des autres morceaux du même album, puis cover.jpg / folder.jpg du dossier.
  const missing = [...byId.values()].filter(r => !r.coverKey || !hasCover(r.coverKey));
  const byFolder = new Map();
  for (const r of missing) {
    const k = albumKey(r);
    if (hasCover(k)) { r.coverKey = k; pending.push(r); continue; }
    if (folderImages.has(r.folderId)) {
      if (!byFolder.has(r.folderId)) byFolder.set(r.folderId, []);
      byFolder.get(r.folderId).push(r);
    }
  }
  let fdone = 0;
  for (const [folderId, recs] of byFolder) {
    if (isStopped()) break;
    const key = 'dir:' + folderId;
    if (!hasCover(key)) {
      const img = folderImages.get(folderId);
      if (img.size && img.size > 15 * 1024 * 1024) continue;
      try {
        const blob = await drive.fetchFile(img.id);
        const c = await makeCover(blob);
        if (c) { await db.put('covers', { key, ...c }); onCover(key, c); }
      } catch (e) {
        if (e instanceof drive.AuthError) throw e;
      }
    }
    if (hasCover(key)) for (const r of recs) { r.coverKey = key; pending.push(r); }
    onProgress({ phase: 'covers', done: ++fdone, total: byFolder.size });
  }
  await flush();
  return { total: byId.size, analysed: toTag.length, removed: removed.length };
}
