// Ménestrel — application principale (interface, navigation, orchestration).
import * as auth from './auth.js';
import * as drive from './drive.js';
import { db } from './db.js';
import * as cache from './audiocache.js';
import { scanLibrary } from './library.js';
import { norm, albumKey, effectiveTrack, addAlias, albumArtistOf, bestSpelling, splitFeat, FIELDS, UNKNOWN_ARTIST, VARIOUS, NO_ALBUM } from './names.js';
import { findSuggestions, guessAlbumArtist, strongKey } from './tidy.js';
import { Player } from './player.js';
import { ic, hydrateIcons } from './icons.js';
import { buildDemo, demoCovers, demoAudio } from './demo.js';
import { ls } from './store.js';
import { APP_VERSION } from './config.js';
import { BANDS, BAND_LABELS, MAX_DB, PRESETS, PERSO, presetForGenre, isFlat, applyEQ } from './eq.js';

// ---------- utilitaires ----------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const collator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const cmp = (a, b) => collator.compare(a || '', b || '');
const MB = 1024 * 1024;
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
function fmtTime(s) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
function fmtTotal(s) {
  if (!s) return '';
  const m = Math.max(1, Math.round(s / 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}
function fmtSize(b) {
  if (!b) return '0 Mo';
  if (b >= 1024 * MB) return (b / 1024 / MB).toFixed(1).replace('.', ',') + ' Go';
  return Math.max(1, Math.round(b / MB)) + ' Mo';
}
function hue(s) { let h = 7; for (const c of String(s || '')) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function throttle(fn, ms) {
  let last = 0, timer = null;
  return () => {
    const run = () => { last = Date.now(); timer = null; fn(); };
    const wait = ms - (Date.now() - last);
    if (wait <= 0) run(); else if (!timer) timer = setTimeout(run, wait);
  };
}

// ---------- état ----------
const DEFAULTS = { theme: 'light', autoCache: true, cacheLimitMB: 1024, rootId: null, rootName: '', lastScan: 0, resume: true, tab: 'albums' };
const EQ_DEFAULTS = { enabled: false, mode: 'manual', preset: 'plat', custom: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], genreMap: {}, autoDefault: 'plat' };
function normalizeEq() {
  const e = S.settings.eq || {};
  S.settings.eq = { ...EQ_DEFAULTS, ...e, custom: Array.isArray(e.custom) && e.custom.length === 10 ? e.custom.slice() : EQ_DEFAULTS.custom.slice(), genreMap: { ...(e.genreMap || {}) } };
}
const S = {
  demo: false,
  settings: { ...DEFAULTS },
  raw: new Map(),       // morceaux tels que lus dans les fichiers
  tracks: new Map(),    // morceaux tels qu'affichés (corrections appliquées)
  edits: {},            // corrections à la main : id -> { champ: valeur, hidden: id du morceau gardé }
  aliases: {},          // artistes réunis : nom normalisé -> nom affiché
  ignored: new Set(),   // rapprochements écartés
  tidy: null,
  tidyKeep: {},
  undo: null,
  editing: null,
  folders: new Map(),
  coverUrls: new Map(),
  playlists: [],
  favorites: new Set(),
  plays: {},
  idx: { albums: new Map(), artists: new Map(), albumList: [], artistList: [], songList: [], folderTracks: new Map(), folderKids: new Map(), search: new Map() },
  nav: [{ v: 'albums' }],
  lists: {},
  labels: {},
  user: null,
  scan: null,
  online: navigator.onLine,
  needAuth: false,
  dl: null,
  dlQueue: [],
  dlRunning: false,
  sleep: null,
  sheet: null,
  page: null,
  picker: null,
  playerOpen: false,
  counted: false,
  seeking: false,
  bulkFor: null,
  pendingAdd: [],
};
let player = null;
const persist = fn => { if (!S.demo) Promise.resolve().then(fn).catch(e => console.warn(e)); };
const limitBytes = () => S.settings.cacheLimitMB * MB;
const rootFolderId = () => (S.demo ? 'demo-root' : S.settings.rootId);

// ---------- thème ----------
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const pref = S.settings.theme;
  const dark = pref === 'dark' || (pref === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('#meta-theme')?.setAttribute('content', dark ? '#201B18' : '#F7F3EC');
  ls.set('menestrel.theme', pref);
}
darkQuery.addEventListener?.('change', () => { if (S.settings.theme === 'system') applyTheme(); });

// ---------- bibliothèque ----------
function setCover(key, c) {
  const old = S.coverUrls.get(key);
  if (old) { URL.revokeObjectURL(old.thumb); URL.revokeObjectURL(old.full); }
  S.coverUrls.set(key, { thumb: URL.createObjectURL(c.thumb), full: URL.createObjectURL(c.full || c.thumb) });
}
const coverOf = t => (t?.coverKey && S.coverUrls.get(t.coverKey)) || null;
const trackOrder = (a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 999) - (b.track || 999) || cmp(a.title, b.title);

/** Recalcule les morceaux affichés à partir des tags d'origine et des corrections. */
function applyCorrections(ids) {
  if (!ids) S.tracks = new Map();
  for (const id of ids || S.raw.keys()) {
    const r = S.raw.get(id);
    if (r) S.tracks.set(id, effectiveTrack(r, S.edits[id], S.aliases));
  }
}
/** Copie masquée : seulement si le morceau gardé à sa place existe toujours. */
function isHidden(id) {
  const keep = S.edits[id]?.hidden;
  return !!keep && keep !== id && S.raw.has(keep) && !S.edits[keep]?.hidden;
}

function rebuildIndex() {
  const albums = new Map(), artists = new Map(), folderTracks = new Map(), folderKids = new Map(), search = new Map();
  const visible = [];
  for (const t of S.tracks.values()) {
    if (!folderTracks.has(t.folderId)) folderTracks.set(t.folderId, []);
    folderTracks.get(t.folderId).push(t.id);
    if (isHidden(t.id)) continue;
    visible.push(t);
    const key = albumKey(t);
    let A = albums.get(key);
    if (!A) { A = { key, name: t.album || NO_ALBUM, spell: new Map(), year: null, ids: [], coverKey: null, duration: 0 }; albums.set(key, A); }
    A.ids.push(t.id);
    A.duration += t.duration || 0;
    if (t.album) A.spell.set(t.album, (A.spell.get(t.album) || 0) + 1);
    if (!A.year && t.year) A.year = t.year;
    if (!A.coverKey && t.coverKey && S.coverUrls.has(t.coverKey)) A.coverKey = t.coverKey;
    search.set(t.id, norm(`${t.title} ${t.artist} ${t.album} ${t.albumArtist}`));
  }
  for (const A of albums.values()) {
    if (A.spell.size > 1) A.name = bestSpelling(A.spell);
    A.artist = albumArtistOf(A.ids.map(id => S.tracks.get(id)));
    A.ids.sort((x, y) => trackOrder(S.tracks.get(x), S.tracks.get(y)));
    const rk = norm(A.artist);
    let R = artists.get(rk);
    if (!R) { R = { key: rk, name: A.artist, spell: new Map(), albums: [], ids: [], coverKey: null }; artists.set(rk, R); }
    R.spell.set(A.artist, (R.spell.get(A.artist) || 0) + A.ids.length);
    R.albums.push(A.key);
    R.ids.push(...A.ids);
  }
  for (const R of artists.values()) {
    if (R.spell.size > 1) R.name = bestSpelling(R.spell);
    R.albums.sort((x, y) => (albums.get(x).year || 9999) - (albums.get(y).year || 9999) || cmp(albums.get(x).name, albums.get(y).name));
    R.coverKey = R.albums.map(k => albums.get(k).coverKey).find(Boolean) || null;
  }
  for (const f of S.folders.values()) {
    if (!f.parentId) continue;
    if (!folderKids.has(f.parentId)) folderKids.set(f.parentId, []);
    folderKids.get(f.parentId).push(f);
  }
  for (const list of folderKids.values()) list.sort((a, b) => cmp(a.name, b.name));
  for (const list of folderTracks.values()) list.sort((a, b) => cmp(S.tracks.get(a).name, S.tracks.get(b).name));
  S.idx = {
    albums, artists, folderTracks, folderKids, search,
    albumList: [...albums.values()].sort((a, b) => cmp(a.name, b.name) || cmp(a.artist, b.artist)),
    artistList: [...artists.values()].sort((a, b) => cmp(a.name, b.name)),
    songList: visible.sort((a, b) => cmp(a.title, b.title) || cmp(a.artist, b.artist)).map(t => t.id),
  };
  folderCountMemo.clear();
}

const folderCountMemo = new Map();
function folderCount(id) {
  if (folderCountMemo.has(id)) return folderCountMemo.get(id);
  let n = (S.idx.folderTracks.get(id) || []).length;
  for (const k of S.idx.folderKids.get(id) || []) n += folderCount(k.id);
  folderCountMemo.set(id, n);
  return n;
}
function folderIdsDeep(id) {
  const out = [...(S.idx.folderTracks.get(id) || [])];
  for (const k of S.idx.folderKids.get(id) || []) out.push(...folderIdsDeep(k.id));
  return out;
}

async function loadLibrary() {
  const [tracks, folders, covers, playlists, fav, plays, edits, aliases, ignored] = await Promise.all([
    db.getAll('tracks'), db.getAll('folders'), db.getAll('covers'), db.getAll('playlists'),
    db.kvGet('favorites', []), db.kvGet('plays', {}), db.kvGet('edits', {}), db.kvGet('aliases', {}), db.kvGet('ignored', []),
  ]);
  S.edits = edits || {};
  S.aliases = aliases || {};
  S.ignored = new Set(ignored || []);
  S.raw = new Map(tracks.map(t => [t.id, t]));
  applyCorrections();
  S.folders = new Map(folders.map(f => [f.id, f]));
  for (const c of covers) setCover(c.key, c);
  S.playlists = playlists.sort((a, b) => a.created - b.created);
  S.favorites = new Set(fav || []);
  S.plays = plays || {};
  rebuildIndex();
  checkNamesSoon();
}

async function loadDemo() {
  const d = buildDemo();
  S.raw = new Map(d.tracks.map(t => [t.id, t]));
  S.edits = {}; S.aliases = {}; S.ignored = new Set(); S.tidy = null;
  applyCorrections();
  S.folders = new Map(d.folders.map(f => [f.id, f]));
  S.playlists = [{ id: 'pl-demo', name: 'Pour la route', ids: d.tracks.filter((_, i) => i % 3 === 0).map(t => t.id), created: Date.now(), updated: Date.now() }];
  S.favorites = new Set(d.tracks.filter((_, i) => i % 7 === 2).map(t => t.id));
  S.plays = Object.fromEntries(d.tracks.filter((_, i) => i % 4 === 1).map((t, i) => [t.id, { n: 9 - (i % 9), last: Date.now() }]));
  rebuildIndex();
  demoCovers(d.albums).then(list => {
    for (const c of list) setCover(c.key, c);
    rebuildIndex();
    render({ keep: true });
    updatePlayerUI();
    player?.refreshMetadata();
  });
}

function playlistIds(id) {
  const ok = x => S.tracks.has(x);
  if (id === 'auto:fav') return S.idx.songList.filter(x => S.favorites.has(x));
  if (id === 'auto:recent') return [...S.tracks.values()].filter(t => !isHidden(t.id)).sort((a, b) => (b.added || 0) - (a.added || 0)).slice(0, 100).map(t => t.id);
  if (id === 'auto:top') return Object.entries(S.plays).filter(([k, v]) => ok(k) && v.n > 0).sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last).slice(0, 100).map(([k]) => k);
  if (id === 'auto:offline') return S.idx.songList.filter(x => cache.isPinned(x));
  const pl = S.playlists.find(p => p.id === id);
  return pl ? pl.ids.filter(ok) : [];
}
const AUTO_LISTS = [
  { id: 'auto:fav', name: 'Favoris', icon: 'heart' },
  { id: 'auto:recent', name: 'Ajoutés récemment', icon: 'add' },
  { id: 'auto:top', name: 'Les plus écoutés', icon: 'refresh' },
  { id: 'auto:offline', name: 'Téléchargés', icon: 'downloaded' },
];

// ---------- rendu : éléments communs ----------
function coverHTML(coverKey, label, cls = '', size = 'thumb') {
  const u = coverKey && S.coverUrls.get(coverKey);
  if (u) return `<div class="cv ${cls}"><img src="${u[size]}" alt="" loading="lazy" decoding="async"></div>`;
  return `<div class="cv ph ${cls}" style="--h:${hue(label)}">${ic('note')}</div>`;
}

function rows(ids, ctx, opts = {}) {
  S.lists[ctx] = ids;
  if (opts.label) S.labels[ctx] = opts.label;
  const cur = player?.current;
  const multiDisc = opts.numbered && new Set(ids.map(id => S.tracks.get(id)?.disc || 1)).size > 1;
  let out = '', lastDisc = null;
  ids.forEach((id, i) => {
    const t = S.tracks.get(id);
    if (!t) return;
    if (multiDisc && (t.disc || 1) !== lastDisc) { lastDisc = t.disc || 1; out += `<div class="disc">Disque ${lastDisc}</div>`; }
    const lead = opts.numbered ? `<div class="num">${t.track || '·'}</div>` : coverHTML(t.coverKey, t.album || t.title, 'th');
    const sub = opts.numbered ? (t.artist && t.artist !== opts.albumArtist ? t.artist : '') : [t.artist, t.album].filter(Boolean).join(' · ');
    const flags = (S.favorites.has(id) ? ic('heart', 'flag fav') : '') + (cache.isPinned(id) ? ic('downloaded', 'flag') : '');
    const off = !S.demo && !S.online && !cache.has(id);
    out += `<div class="row trk${id === cur ? ' cur' : ''}${off ? ' off' : ''}" data-act="play-row" data-ctx="${esc(ctx)}" data-i="${i}" data-id="${esc(id)}">${lead}` +
      `<div class="meta"><div class="t1">${esc(t.title || t.name)}</div><div class="t2">${flags}${esc(sub)}</div></div>` +
      `<div class="dur">${t.duration ? fmtTime(t.duration) : ''}</div>` +
      `<button class="icon-btn more" data-act="track-menu" data-id="${esc(id)}" data-ctx="${esc(ctx)}" aria-label="Options">${ic('more')}</button></div>`;
  });
  return out;
}

function actionBar(ctx, ids, label) {
  S.lists[ctx] = ids;
  S.labels[ctx] = label;
  if (!ids.length) {
    const own = ctx.startsWith('pl:') && S.playlists.some(p => p.id === ctx.slice(3));
    return own ? `<div class="actions"><span class="spacer"></span><button class="icon-btn round" data-act="ctx-menu" data-ctx="${esc(ctx)}" aria-label="Plus d'options">${ic('more')}</button></div>` : '';
  }
  const pinned = ids.every(id => cache.isPinned(id));
  return `<div class="actions">
    <button class="btn" data-act="play-ctx" data-ctx="${esc(ctx)}">${ic('play')}<span>Lire</span></button>
    <button class="btn ghost" data-act="play-ctx" data-ctx="${esc(ctx)}" data-shuffle="1">${ic('shuffle')}<span>Aléatoire</span></button>
    <span class="spacer"></span>
    ${S.demo ? '' : `<button class="icon-btn round${pinned ? ' on' : ''}" data-act="pin-ctx" data-ctx="${esc(ctx)}" aria-label="${pinned ? 'Retirer du hors-ligne' : 'Télécharger'}">${ic(pinned ? 'downloaded' : 'download')}</button>`}
    <button class="icon-btn round" data-act="ctx-menu" data-ctx="${esc(ctx)}" aria-label="Plus d'options">${ic('more')}</button>
  </div>`;
}

function emptyLibrary() {
  if (S.scan) return `<div class="empty">${ic('refresh', 'spin')}<h2>Analyse de ta musique…</h2><p>Les morceaux apparaissent au fur et à mesure.</p></div>`;
  if (!rootFolderId()) return `<div class="empty">${ic('folder')}<h2>Choisis ton dossier de musique</h2><p>Le dossier de Google Drive où sont rangés tes MP3.</p><button class="btn" data-act="pick-folder">Choisir le dossier</button></div>`;
  return `<div class="empty">${ic('note')}<h2>Aucun morceau trouvé</h2><p>Dans « ${esc(S.settings.rootName)} ». Vérifie le dossier choisi ou relance l'analyse.</p><button class="btn" data-act="rescan">Analyser</button> <button class="btn ghost" data-act="pick-folder">Changer de dossier</button></div>`;
}

const editLink = (act, key, label) => `<button class="edit-link" data-act="${act}" data-key="${esc(key)}">${ic('edit')}<span>${esc(label)}</span></button>`;
const tidyButton = () => (S.tidy?.total ? `<button class="btn sm" data-act="tidy-open">${ic('merge')}<span>${S.tidy.total} à vérifier</span></button>` : '');

// ---------- vues ----------
function viewAlbums() {
  const L = S.idx.albumList;
  if (!L.length) return emptyLibrary();
  return `<div class="sec-head"><span>${plural(L.length, 'album', 'albums')}</span><span class="spacer"></span>${tidyButton()}<button class="btn sm ghost" data-act="shuffle-all">${ic('shuffle')}<span>${S.tidy?.total ? 'Aléatoire' : 'Tout en aléatoire'}</span></button></div>
  <div class="grid">${L.map(A => `<button class="card" data-act="open-album" data-key="${esc(A.key)}">${coverHTML(A.coverKey, A.name, 'sq', 'full')}<div class="c1">${esc(A.name)}</div><div class="c2">${esc(A.artist)}</div></button>`).join('')}</div>`;
}

function viewArtists() {
  const L = S.idx.artistList;
  if (!L.length) return emptyLibrary();
  return `<div class="sec-head"><span>${plural(L.length, 'artiste', 'artistes')}</span><span class="spacer"></span>${tidyButton()}</div><div class="list">${L.map(R => `<div class="row" data-act="open-artist" data-key="${esc(R.key)}">${coverHTML(R.coverKey, R.name, 'th round')}<div class="meta"><div class="t1">${esc(R.name)}</div><div class="t2">${plural(R.albums.length, 'album', 'albums')} · ${plural(R.ids.length, 'morceau', 'morceaux')}</div></div>${ic('chevron', 'chev')}</div>`).join('')}</div>`;
}

function viewSongs() {
  const L = S.idx.songList;
  if (!L.length) return emptyLibrary();
  return `<div class="sec-head"><span>${plural(L.length, 'morceau', 'morceaux')}</span></div>${actionBar('songs', L, 'Tous les morceaux')}<div class="list">${rows(L, 'songs', { label: 'Tous les morceaux' })}</div>`;
}

function viewFolder(id) {
  if (!id || !S.folders.has(id)) return emptyLibrary();
  const f = S.folders.get(id);
  const kids = S.idx.folderKids.get(id) || [];
  const direct = S.idx.folderTracks.get(id) || [];
  const deep = kids.length ? folderIdsDeep(id) : direct;
  const path = f.path ? `<div class="path">${esc((S.folders.get(rootFolderId())?.name || '') + ' / ' + f.path)}</div>` : '';
  if (!kids.length && !direct.length) return path + `<div class="empty small"><p>Dossier vide.</p></div>`;
  const folderRows = kids.map(k => {
    const n = folderCount(k.id);
    return `<div class="row" data-act="open-folder" data-id="${esc(k.id)}"><div class="cv th fold">${ic('folder')}</div><div class="meta"><div class="t1">${esc(k.name)}</div><div class="t2">${n ? plural(n, 'morceau', 'morceaux') : 'vide'}</div></div>${ic('chevron', 'chev')}</div>`;
  }).join('');
  return path + actionBar('folder:' + id, deep, f.name) + `<div class="list">${folderRows}${rows(direct, 'folderd:' + id, { label: f.name })}</div>`;
}

function viewLists() {
  const auto = AUTO_LISTS.filter(l => S.demo ? l.id !== 'auto:offline' : true).map(l => {
    const n = playlistIds(l.id).length;
    return `<div class="row" data-act="open-playlist" data-id="${l.id}"><div class="cv th tile">${ic(l.icon)}</div><div class="meta"><div class="t1">${esc(l.name)}</div><div class="t2">${plural(n, 'morceau', 'morceaux')}</div></div>${ic('chevron', 'chev')}</div>`;
  }).join('');
  const mine = S.playlists.map(p => {
    const ids = playlistIds(p.id);
    const first = S.tracks.get(ids[0]);
    return `<div class="row" data-act="open-playlist" data-id="${esc(p.id)}">${coverHTML(first?.coverKey, p.name, 'th')}<div class="meta"><div class="t1">${esc(p.name)}</div><div class="t2">${plural(ids.length, 'morceau', 'morceaux')}</div></div>${ic('chevron', 'chev')}</div>`;
  }).join('');
  return `<div class="list">${auto}</div><div class="sec-head"><span>Mes listes</span><span class="spacer"></span><button class="btn sm" data-act="pl-new">${ic('add')}<span>Nouvelle liste</span></button></div><div class="list">${mine || '<div class="empty small"><p>Crée une liste, puis ajoute des morceaux avec le bouton ⋯.</p></div>'}</div>`;
}

function viewAlbum(key) {
  const A = S.idx.albums.get(key);
  if (!A) return `<div class="empty small"><p>Album introuvable.</p></div>`;
  const ctx = 'album:' + key;
  const meta = [A.year, plural(A.ids.length, 'morceau', 'morceaux'), fmtTotal(A.duration)].filter(Boolean).join(' · ');
  return `<div class="hero">${coverHTML(A.coverKey, A.name, 'hero-cv', 'full')}<div class="hero-meta"><h2>${esc(A.name)}</h2><button class="link" data-act="open-artist" data-key="${esc(norm(A.artist))}">${esc(A.artist)}</button><div class="t2">${esc(meta)}</div>${editLink('edit-album', A.key, A.artist === UNKNOWN_ARTIST ? "Renseigner l'artiste" : 'Modifier')}</div></div>
  ${actionBar(ctx, A.ids, A.name)}<div class="list">${rows(A.ids, ctx, { numbered: true, albumArtist: A.artist, label: A.name })}</div>`;
}

function viewArtist(key) {
  const R = S.idx.artists.get(key);
  if (!R) return `<div class="empty small"><p>Artiste introuvable.</p></div>`;
  const albums = R.albums.map(k => S.idx.albums.get(k));
  return `<div class="hero artist">${coverHTML(R.coverKey, R.name, 'hero-cv round', 'full')}<div class="hero-meta"><h2>${esc(R.name)}</h2><div class="t2">${plural(albums.length, 'album', 'albums')} · ${plural(R.ids.length, 'morceau', 'morceaux')}</div>${R.name === UNKNOWN_ARTIST ? `<button class="edit-link" data-act="tidy-open">${ic('edit')}<span>Renseigner les artistes</span></button>` : R.name === VARIOUS ? '' : editLink('edit-artist', R.key, 'Modifier le nom')}</div></div>
  ${actionBar('artist:' + key, R.ids, R.name)}
  <div class="grid">${albums.map(A => `<button class="card" data-act="open-album" data-key="${esc(A.key)}">${coverHTML(A.coverKey, A.name, 'sq', 'full')}<div class="c1">${esc(A.name)}</div><div class="c2">${A.year || ''}</div></button>`).join('')}</div>`;
}

function viewPlaylist(id) {
  const auto = AUTO_LISTS.find(l => l.id === id);
  const pl = auto || S.playlists.find(p => p.id === id);
  if (!pl) return `<div class="empty small"><p>Liste introuvable.</p></div>`;
  const ids = playlistIds(id);
  const dur = ids.reduce((s, x) => s + (S.tracks.get(x)?.duration || 0), 0);
  const ctx = 'pl:' + id;
  const first = S.tracks.get(ids[0]);
  const head = auto ? `<div class="cv hero-cv tile">${ic(auto.icon)}</div>` : coverHTML(first?.coverKey, pl.name, 'hero-cv', 'full');
  return `<div class="hero">${head}<div class="hero-meta"><h2>${esc(pl.name)}</h2><div class="t2">${[plural(ids.length, 'morceau', 'morceaux'), fmtTotal(dur)].filter(Boolean).join(' · ')}</div></div></div>
  ${actionBar(ctx, ids, pl.name)}<div class="list">${ids.length ? rows(ids, ctx, { label: pl.name }) : '<div class="empty small"><p>Cette liste est vide.</p></div>'}</div>`;
}

const TITLES = { albums: 'Albums', artists: 'Artistes', songs: 'Morceaux', folders: 'Dossiers', lists: 'Listes' };

function render({ keep = false } = {}) {
  const top = S.nav[S.nav.length - 1];
  const view = $('#view');
  const scroll = view.scrollTop;
  let html = '', title = '';
  switch (top.v) {
    case 'albums': html = viewAlbums(); title = TITLES.albums; break;
    case 'artists': html = viewArtists(); title = TITLES.artists; break;
    case 'songs': html = viewSongs(); title = TITLES.songs; break;
    case 'folders': html = viewFolder(rootFolderId()); title = S.folders.get(rootFolderId())?.name || TITLES.folders; break;
    case 'lists': html = viewLists(); title = TITLES.lists; break;
    case 'album': html = viewAlbum(top.key); title = S.idx.albums.get(top.key)?.name || 'Album'; break;
    case 'artist': html = viewArtist(top.key); title = S.idx.artists.get(top.key)?.name || 'Artiste'; break;
    case 'folder': html = viewFolder(top.id); title = S.folders.get(top.id)?.name || 'Dossier'; break;
    case 'playlist': html = viewPlaylist(top.id); title = (AUTO_LISTS.find(l => l.id === top.id) || S.playlists.find(p => p.id === top.id))?.name || 'Liste'; break;
  }
  if (S.demo && S.nav.length === 1) html = `<div class="demo-note">Mode démo : bibliothèque et musique fictives. <button class="link" data-act="demo-stop">Quitter</button></div>` + html;
  view.innerHTML = html;
  $('#hdr-title').textContent = title;
  $('#hdr-back').hidden = S.nav.length < 2;
  $('#hdr-logo').hidden = S.nav.length >= 2;
  for (const b of document.querySelectorAll('.tabs [data-tab]')) b.classList.toggle('on', b.dataset.tab === S.nav[0].v);
  view.scrollTop = keep ? scroll : (top.scroll || 0);
}
const renderSoon = throttle(() => render({ keep: true }), 2500);

function go(entry) {
  closeSheet();
  if (S.page) closePage();
  closePlayer();
  S.nav[S.nav.length - 1].scroll = $('#view').scrollTop;
  S.nav.push(entry);
  render();
}
function back() {
  if (S.nav.length < 2) return;
  S.nav.pop();
  render();
}
function switchTab(name) {
  if (S.nav.length === 1 && S.nav[0].v === name) { $('#view').scrollTo({ top: 0, behavior: 'smooth' }); return; }
  S.nav = [{ v: name }];
  S.settings.tab = name;
  saveSettings();
  render();
}

function highlightCurrent() {
  const cur = player?.current;
  for (const el of document.querySelectorAll('.row.trk.cur')) el.classList.remove('cur');
  if (!cur) return;
  for (const el of document.querySelectorAll(`.row.trk[data-id="${CSS.escape(cur)}"]`)) el.classList.add('cur');
}

// ---------- bandeau, toasts ----------
function renderBanner() {
  const parts = [];
  if (S.needAuth && !S.demo) parts.push(`<div class="bn warn">${ic('cloudOff')}<span>Session Google expirée. Les morceaux téléchargés restent lisibles.</span><button class="btn sm" data-act="reconnect">Reconnecter</button></div>`);
  if (!S.online && !S.demo) parts.push(`<div class="bn">${ic('cloudOff')}<span>Hors ligne : seuls les morceaux gardés sur l'iPhone sont lisibles.</span></div>`);
  if (S.scan) {
    const p = S.scan;
    const label = p.phase === 'list' ? `Exploration des dossiers… ${p.done ? plural(p.done, 'fichier', 'fichiers') : ''}`
      : p.phase === 'tags' ? `Lecture des tags… ${p.done} / ${p.total}` : `Pochettes de dossier… ${p.done} / ${p.total}`;
    const pct = p.total ? Math.round(100 * p.done / p.total) : 0;
    parts.push(`<div class="bn">${ic('refresh', 'spin')}<span>${esc(label)}</span>${p.total ? `<div class="bn-bar"><i style="width:${pct}%"></i></div>` : ''}</div>`);
  }
  if (S.dl) {
    const pct = S.dl.total ? Math.round(100 * S.dl.done / S.dl.total) : 0;
    parts.push(`<div class="bn">${ic('download')}<span>Téléchargement pour l'écoute hors ligne… ${S.dl.done} / ${S.dl.total}</span><div class="bn-bar"><i style="width:${pct}%"></i></div></div>`);
  }
  $('#banner').innerHTML = parts.join('');
}
const renderBannerSoon = throttle(renderBanner, 400);

function toast(msg, ms = 2800, action = null) {
  const el = $('#toast');
  el.textContent = msg;
  if (action) el.insertAdjacentHTML('beforeend', `<button data-act="${action.act}">${esc(action.label)}</button>`);
  el.classList.toggle('has-act', !!action);
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show', 'has-act'), ms);
}

// ---------- fenêtres du bas (menus) ----------
function sheet(html, cls = '') {
  closeSheet();
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.innerHTML = `<div class="sheet ${cls}"><div class="grip"></div>${html}</div>`;
  wrap.addEventListener('click', e => { if (e.target === wrap) closeSheet(); });
  document.body.appendChild(wrap);
  S.sheet = wrap;
  return wrap;
}
function closeSheet() {
  if (!S.sheet) return;
  const w = S.sheet;
  S.sheet = null;
  w.classList.add('closing');
  setTimeout(() => w.remove(), 180);
}
function askText(title, value = '', okLabel = 'Valider') {
  return new Promise(resolve => {
    const w = sheet(`<div class="sheet-title">${esc(title)}</div><form class="ask"><input id="ask-in" value="${esc(value)}" autocomplete="off" autocorrect="off" enterkeyhint="done"><div class="ask-btns"><button type="button" class="btn ghost" data-no>Annuler</button><button type="submit" class="btn">${esc(okLabel)}</button></div></form>`);
    const inp = w.querySelector('#ask-in');
    let done = false;
    const finish = v => { if (done) return; done = true; closeSheet(); resolve(v); };
    w.querySelector('form').addEventListener('submit', e => { e.preventDefault(); finish(inp.value.trim() || null); });
    w.querySelector('[data-no]').addEventListener('click', () => finish(null));
    w.addEventListener('click', e => { if (e.target === w) finish(null); });
    inp.focus();
    inp.select();
  });
}
function askConfirm(message, okLabel = 'Confirmer', danger = false) {
  return new Promise(resolve => {
    const w = sheet(`<div class="ask"><p>${esc(message)}</p><div class="ask-btns"><button type="button" class="btn ghost" data-no>Annuler</button><button type="button" class="btn${danger ? ' danger' : ''}" data-yes>${esc(okLabel)}</button></div></div>`);
    let done = false;
    const finish = v => { if (done) return; done = true; closeSheet(); resolve(v); };
    w.querySelector('[data-no]').addEventListener('click', () => finish(false));
    w.querySelector('[data-yes]').addEventListener('click', () => finish(true));
    w.addEventListener('click', e => { if (e.target === w) finish(false); });
  });
}
const item = (act, icon, label, data = '') => `<button class="sheet-item" data-act="${act}" ${data}>${ic(icon)}<span>${label}</span></button>`;

function trackHead(t) {
  return `<div class="sheet-head">${coverHTML(t.coverKey, t.album || t.title, 'th')}<div class="meta"><div class="t1">${esc(t.title)}</div><div class="t2">${esc([t.artist, t.album].filter(Boolean).join(' · '))}</div></div></div>`;
}

function openTrackMenu(id, ctx) {
  const t = S.tracks.get(id);
  if (!t) return;
  const d = `data-id="${esc(id)}"`;
  const plId = ctx?.startsWith('pl:') ? ctx.slice(3) : null;
  const userPl = plId && S.playlists.some(p => p.id === plId);
  let html = trackHead(t);
  html += item('track-next', 'playNext', 'Lire ensuite', d);
  html += item('track-queue', 'addQueue', "Ajouter à la file d'attente", d);
  html += item('track-pl', 'lists', 'Ajouter à une liste…', d);
  html += item('track-fav', S.favorites.has(id) ? 'heart' : 'heartO', S.favorites.has(id) ? 'Retirer des favoris' : 'Ajouter aux favoris', d);
  if (!S.demo) html += cache.isPinned(id) ? item('track-unpin', 'downloaded', 'Retirer du hors-ligne', d) : item('track-pin', 'download', 'Télécharger pour le hors-ligne', d);
  html += item('goto-album', 'album', "Aller à l'album", d);
  html += item('goto-artist', 'artist', "Aller à l'artiste", d);
  if (userPl) html += item('pl-remove-track', 'trash', 'Retirer de cette liste', `${d} data-pl="${esc(plId)}"`);
  html += item('edit-track', 'edit', 'Modifier les informations', d);
  html += item('track-info', 'info', 'Informations', d);
  sheet(html);
}

function openCtxMenu(ctx) {
  const ids = S.lists[ctx] || [];
  const label = S.labels[ctx] || '';
  const d = `data-ctx="${esc(ctx)}"`;
  let html = `<div class="sheet-title">${esc(label)}</div>`;
  if (ids.length) {
    html += item('ctx-next', 'playNext', 'Lire ensuite', d);
    html += item('ctx-queue', 'addQueue', "Ajouter à la file d'attente", d);
    html += item('ctx-pl', 'lists', 'Ajouter à une liste…', d);
  }
  if (!S.demo && ids.length) html += ids.every(id => cache.isPinned(id)) ? item('ctx-unpin', 'downloaded', 'Retirer du hors-ligne', d) : item('pin-ctx', 'download', `Télécharger (${plural(ids.length, 'morceau', 'morceaux')})`, d);
  if (ctx.startsWith('album:')) html += item('edit-album', 'edit', "Modifier l'album", `data-key="${esc(ctx.slice(6))}"`);
  if (ctx.startsWith('artist:')) {
    const R = S.idx.artists.get(ctx.slice(7));
    if (R && R.name !== UNKNOWN_ARTIST && R.name !== VARIOUS) html += item('edit-artist', 'edit', "Modifier le nom de l'artiste", `data-key="${esc(R.key)}"`);
  }
  const plId = ctx.startsWith('pl:') ? ctx.slice(3) : null;
  if (plId && S.playlists.some(p => p.id === plId)) {
    html += item('pl-rename', 'edit', 'Renommer la liste', `data-pl="${esc(plId)}"`);
    html += item('pl-delete', 'trash', 'Supprimer la liste', `data-pl="${esc(plId)}"`);
  }
  sheet(html);
}

function openPlaylistChooser(ids) {
  S.pendingAdd = ids;
  let html = `<div class="sheet-title">Ajouter ${plural(ids.length, 'morceau', 'morceaux')} à…</div>`;
  html += item('pl-new-add', 'add', 'Nouvelle liste…');
  for (const p of S.playlists) html += item('pl-add', 'lists', esc(p.name), `data-pl="${esc(p.id)}"`);
  sheet(html);
}

function openInfo(id) {
  const t = S.tracks.get(id);
  if (!t) return;
  const f = S.folders.get(t.folderId);
  const rows = [
    ['Titre', t.title], ['Artiste', t.artist], ["Artiste de l'album", t.albumArtist], ['Album', t.album],
    ['Piste', t.track ? (t.disc > 1 ? `${t.disc}-${t.track}` : t.track) : ''], ['Année', t.year], ['Genre', t.genre],
    ['Durée', t.duration ? fmtTime(t.duration) : ''], ['Débit', t.bitrate ? `${t.bitrate} kb/s` : ''],
    ['Taille', t.size ? fmtSize(t.size) : ''], ['Fichier', t.name], ['Dossier', f ? (f.path || f.name) : ''],
    ['Sur l\'iPhone', S.demo ? '' : cache.isPinned(id) ? 'Téléchargé' : cache.has(id) ? 'Gardé récemment' : 'Non'],
  ].filter(r => r[1] !== '' && r[1] != null);
  sheet(trackHead(t) + `<dl class="info">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`);
}

function openQueue() {
  const q = player.queue;
  const n = q.length;
  let from = 0, to = n;
  if (n > 600) { from = Math.max(0, player.index - 50); to = Math.min(n, from + 600); }
  let list = '';
  for (let i = from; i < to; i++) {
    const t = S.tracks.get(q[i]);
    if (!t) continue;
    list += `<div class="row trk q${i === player.index ? ' cur' : ''}" data-act="queue-jump" data-i="${i}">${coverHTML(t.coverKey, t.album || t.title, 'th')}<div class="meta"><div class="t1">${esc(t.title)}</div><div class="t2">${esc(t.artist || '')}</div></div><button class="icon-btn more" data-act="queue-remove" data-i="${i}" aria-label="Retirer">${ic('close')}</button></div>`;
  }
  const w = sheet(`<div class="sheet-title row-title"><span>File d'attente · ${n}</span><span class="spacer"></span><button class="btn sm ghost" data-act="queue-save">Enregistrer</button><button class="btn sm ghost" data-act="queue-clear">Vider</button></div><div class="list qlist">${list || '<div class="empty small"><p>File vide.</p></div>'}</div>`, 'tall');
  w.dataset.kind = 'queue';
  requestAnimationFrame(() => w.querySelector('.row.cur')?.scrollIntoView({ block: 'center' }));
}

function openSleep() {
  const opts = [[15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 heure'], [90, '1 h 30']];
  let html = `<div class="sheet-title">Minuterie de sommeil</div>`;
  for (const [m, l] of opts) html += item('sleep-set', 'timer', l, `data-min="${m}"`);
  html += item('sleep-set', 'note', 'À la fin du morceau', 'data-min="end"');
  if (S.sleep || player.stopAfterCurrent) html += item('sleep-set', 'close', 'Désactiver la minuterie', 'data-min="off"');
  sheet(html);
}

function openPlayerMenu() {
  const id = player.current;
  if (!id) return;
  openTrackMenu(id, 'player');
}

// ---------- pages plein écran (recherche, réglages, choix du dossier) ----------
function showPage(kind) {
  closeSheet();
  S.page = kind;
  const p = $('#page');
  p.hidden = false;
  requestAnimationFrame(() => p.classList.add('open'));
}
function closePage() {
  const p = $('#page');
  p.classList.remove('open');
  S.page = null;
  S.picker = null;
  setTimeout(() => { if (!S.page) { p.hidden = true; p.innerHTML = ''; } }, 220);
}

function openSearch(initial = '') {
  const p = $('#page');
  p.innerHTML = `<div class="page-head"><div class="search-box">${ic('search')}<input id="q" type="search" placeholder="Artiste, album, titre…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search"></div><button class="link" data-act="page-close">Annuler</button></div><div class="page-body" id="search-res"><div class="empty small"><p>Cherche parmi ${plural(S.tracks.size, 'morceau', 'morceaux')}.</p></div></div>`;
  showPage('search');
  const q = $('#q');
  if (typeof initial === 'string' && initial) { q.value = initial; renderSearch(initial); } else q.focus();
  let timer;
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => renderSearch(q.value), 120); });
}

function renderSearch(query) {
  const res = $('#search-res');
  if (!res) return;
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) { res.innerHTML = `<div class="empty small"><p>Cherche parmi ${plural(S.tracks.size, 'morceau', 'morceaux')}.</p></div>`; return; }
  const match = s => words.every(w => s.includes(w));
  const artists = S.idx.artistList.filter(R => match(norm(R.name))).slice(0, 8);
  const albums = S.idx.albumList.filter(A => match(norm(A.name + ' ' + A.artist))).slice(0, 12);
  const songs = S.idx.songList.filter(id => match(S.idx.search.get(id) || '')).slice(0, 100);
  let html = '';
  if (artists.length) html += `<div class="sec-head"><span>Artistes</span></div><div class="list">${artists.map(R => `<div class="row" data-act="open-artist" data-key="${esc(R.key)}">${coverHTML(R.coverKey, R.name, 'th round')}<div class="meta"><div class="t1">${esc(R.name)}</div><div class="t2">${plural(R.ids.length, 'morceau', 'morceaux')}</div></div>${ic('chevron', 'chev')}</div>`).join('')}</div>`;
  if (albums.length) html += `<div class="sec-head"><span>Albums</span></div><div class="list">${albums.map(A => `<div class="row" data-act="open-album" data-key="${esc(A.key)}">${coverHTML(A.coverKey, A.name, 'th')}<div class="meta"><div class="t1">${esc(A.name)}</div><div class="t2">${esc(A.artist)}</div></div>${ic('chevron', 'chev')}</div>`).join('')}</div>`;
  if (songs.length) html += `<div class="sec-head"><span>Morceaux</span></div><div class="list">${rows(songs, 'search', { label: 'Recherche' })}</div>`;
  res.innerHTML = html || `<div class="empty small"><p>Rien trouvé pour « ${esc(query)} ».</p></div>`;
}

function openSettings() {
  renderSettings();
  showPage('settings');
}

function renderSettings() {
  const st = cache.stats();
  const p = $('#page');
  const seg = (val, label) => `<button class="${S.settings.theme === val ? 'on' : ''}" data-act="set-theme" data-v="${val}">${label}</button>`;
  const limits = [256, 512, 1024, 2048, 4096, 8192];
  const account = S.demo
    ? `<div class="set-row"><span>Mode démo</span><button class="btn sm" data-act="demo-stop">Quitter le mode démo</button></div>`
    : `<div class="set-row"><span>${S.user ? esc(S.user.emailAddress || S.user.displayName) : (auth.getToken() ? 'Connecté' : 'Non connecté')}</span>${auth.getToken() ? '' : '<button class="btn sm" data-act="reconnect">Se connecter</button>'}</div>
       <div class="set-row"><button class="link" data-act="switch-account">Changer de compte</button><button class="link danger" data-act="logout">Se déconnecter</button></div>`;
  const lastScan = S.settings.lastScan ? new Date(S.settings.lastScan).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : 'jamais';
  p.innerHTML = `<div class="page-head"><button class="icon-btn" data-act="page-close" aria-label="Retour">${ic('back')}</button><h1>Réglages</h1></div>
  <div class="page-body settings">
    <section><h3>Compte Google</h3>${account}</section>
    ${S.demo ? '' : `<section><h3>Bibliothèque</h3>
      <div class="set-row"><span>Dossier : <b>${esc(S.settings.rootName || 'non choisi')}</b></span><button class="btn sm ghost" data-act="pick-folder">Changer</button></div>
      <div class="set-row"><span>${plural(S.tracks.size, 'morceau', 'morceaux')} · ${plural(S.idx.albumList.length, 'album', 'albums')} · ${plural(S.idx.artistList.length, 'artiste', 'artistes')}</span></div>
      <div class="set-row"><span class="t2">Dernière analyse : ${esc(lastScan)}</span><button class="btn sm" data-act="rescan" ${S.scan ? 'disabled' : ''}>${S.scan ? 'En cours…' : 'Analyser'}</button></div>
    </section>`}
    <section><h3>Noms et doublons</h3>
      <div class="set-row" data-act="tidy-open" role="button"><span>Vérifier les artistes, albums et doublons</span><span class="t2">${S.tidy ? S.tidy.total || 'tout est bon' : '…'} ›</span></div>
      ${correctionsSummary()}
    </section>
    <section><h3>Apparence</h3><div class="seg">${seg('light', 'Clair')}${seg('dark', 'Sombre')}${seg('system', 'Système')}</div></section>
    ${S.demo ? '' : `<section><h3>Hors ligne</h3>
      <label class="set-row"><span>Garder les morceaux écoutés sur l'iPhone</span><input type="checkbox" class="switch" data-change="autocache" ${S.settings.autoCache ? 'checked' : ''}></label>
      <label class="set-row"><span>Place maximale pour ces morceaux</span><select data-change="cachelimit">${limits.map(l => `<option value="${l}" ${S.settings.cacheLimitMB === l ? 'selected' : ''}>${fmtSize(l * MB)}</option>`).join('')}</select></label>
      <div class="set-row"><span class="t2">Écoutés récemment : ${st.autoCount} (${fmtSize(st.autoBytes)}) · Téléchargés : ${st.pinnedCount} (${fmtSize(st.pinnedBytes)})</span></div>
      <div class="set-row"><button class="link" data-act="cache-clear">Vider les morceaux récents</button><button class="link danger" data-act="cache-clear-all">Tout effacer</button></div>
    </section>`}
    <section><h3>Son</h3>
      <div class="set-row" data-act="eq-open" role="button"><span>Égaliseur</span><span class="t2">${S.settings.eq.enabled ? (S.settings.eq.mode === 'auto' ? 'Selon le genre' : eqPresetName(S.settings.eq.preset)) : 'Désactivé'} ›</span></div>
    </section>
    <section><h3>Lecture</h3>
      <label class="set-row"><span>Reprendre là où je m'étais arrêté</span><input type="checkbox" class="switch" data-change="resume" ${S.settings.resume ? 'checked' : ''}></label>
    </section>
    <section class="about"><img src="icons/seal.svg" alt="Anamnesis · CSC" width="88" height="88"><div><b>Ménestrel</b> v${APP_VERSION}<div class="t2">Tes MP3 sur Google Drive, lus directement par ton iPhone. Aucune donnée ne part ailleurs que vers ton Drive.</div></div></section>
  </div>`;
}

async function openPicker(first = false) {
  if (S.demo) return;
  if (!auth.getToken()) { needAuth(); toast('Connecte-toi d\'abord à Google Drive'); return; }
  S.picker = { stack: [{ id: 'root', name: 'Mon Drive' }], first, seq: 0 };
  showPage('picker');
  renderPicker();
}

async function renderPicker() {
  const P = S.picker;
  if (!P) return;
  const cur = P.stack[P.stack.length - 1];
  const seq = ++P.seq;
  const crumbs = P.stack.map(s => esc(s.name)).join(' / ');
  const p = $('#page');
  const backBtn = P.stack.length > 1 ? `<button class="icon-btn" data-act="fp-up" aria-label="Dossier parent">${ic('back')}</button>` : (P.first ? '' : `<button class="icon-btn" data-act="page-close" aria-label="Fermer">${ic('close')}</button>`);
  p.innerHTML = `<div class="page-head">${backBtn}<h1>Dossier de musique</h1></div>
  <div class="page-body"><div class="path">${crumbs}</div><div class="list" id="fp-list"><div class="empty small">${ic('refresh', 'spin')}<p>Chargement…</p></div></div></div>
  <div class="page-foot"><button class="btn wide" data-act="fp-choose">${ic('check')}<span>Choisir « ${esc(cur.name)} »</span></button></div>`;
  try {
    const items = await drive.listChildren(cur.id, { foldersOnly: true });
    if (seq !== P.seq || S.picker !== P) return;
    $('#fp-list').innerHTML = items.length
      ? items.map(f => `<div class="row" data-act="fp-open" data-id="${esc(f.id)}" data-name="${esc(f.name)}"><div class="cv th fold">${ic('folder')}</div><div class="meta"><div class="t1">${esc(f.name)}</div></div>${ic('chevron', 'chev')}</div>`).join('')
      : `<div class="empty small"><p>Aucun sous-dossier ici.</p></div>`;
  } catch (e) {
    if (seq !== P.seq) return;
    if (e instanceof drive.AuthError) { needAuth(); closePage(); return; }
    $('#fp-list').innerHTML = `<div class="empty small"><p>Impossible de lire Drive : ${esc(e.message)}</p></div>`;
  }
}

// ---------- égaliseur ----------
const eqPresetName = id => (id === PERSO ? 'Personnalisé' : PRESETS[id]?.name || 'Plat');
let eqApplyTimer = null;
// Avec l'égaliseur, chaque morceau préparé prend beaucoup de mémoire : on en garde moins d'avance.
function setPrefetchDepth() { if (player) player.prefetchDepth = S.settings.eq?.enabled ? 2 : 3; }
function eqChanged() {
  saveSettings();
  setPrefetchDepth();
  updateEqChip();
  clearTimeout(eqApplyTimer);
  eqApplyTimer = setTimeout(() => player.reprocess(), 700);
}
function updateEqChip() {
  const b = $('#b-eq');
  if (b) b.classList.toggle('on', !!S.settings.eq?.enabled);
}
function openEq() {
  renderEq();
  showPage('eq');
}
function libraryGenres() {
  const g = new Map();
  for (const t of S.tracks.values()) {
    const k = norm(t.genre);
    if (!k) continue;
    const e = g.get(k) || { key: k, name: t.genre, n: 0 };
    e.n++;
    g.set(k, e);
  }
  return [...g.values()].sort((a, b) => b.n - a.n || cmp(a.name, b.name));
}
function renderEq() {
  const e = S.settings.eq;
  const p = $('#page');
  const t = S.tracks.get(player?.current);
  const auto = e.mode === 'auto';
  const shown = auto ? (t ? eqPresetForTrack(t) : e.autoDefault) : e.preset;
  const gains = shown === PERSO ? e.custom : PRESETS[shown].gains;
  const bands = BANDS.map((_, i) => {
    const g = gains[i] || 0;
    const pct = ((g + MAX_DB) / (2 * MAX_DB) * 100).toFixed(1);
    return `<div class="band" data-band="${i}" style="--v:${pct}%"><span class="bv">${g > 0 ? '+' : ''}${Math.round(g * 10) / 10}</span><div class="bt"><div class="bz"></div><div class="bf"></div><div class="bk"></div></div><span class="bl">${BAND_LABELS[i]}</span></div>`;
  }).join('');
  const presetChips = [...Object.keys(PRESETS), PERSO].map(id => `<button class="pchip${!auto && e.preset === id ? ' on' : ''}" data-act="eq-preset" data-p="${id}">${esc(eqPresetName(id))}</button>`).join('');
  const opts = (sel, withAuto, autoLabel) => (withAuto ? `<option value="auto" ${!sel || sel === 'auto' ? 'selected' : ''}>${esc(autoLabel)}</option>` : '')
    + Object.keys(PRESETS).map(id => `<option value="${id}" ${sel === id ? 'selected' : ''}>${esc(PRESETS[id].name)}</option>`).join('')
    + `<option value="${PERSO}" ${sel === PERSO ? 'selected' : ''}>Personnalisé</option>`;
  const genres = libraryGenres();
  const genreRows = genres.map(g => {
    const guess = presetForGenre(g.name);
    return `<label class="set-row"><span>${esc(g.name)} <span class="t2">· ${g.n}</span></span><select data-change="eq-genre" data-genre="${esc(g.key)}">${opts(e.genreMap[g.key], true, 'Auto (' + eqPresetName(guess || e.autoDefault) + ')')}</select></label>`;
  }).join('');
  const nowLine = t ? `<div class="eq-now">En cours : <b>${esc(t.title)}</b> · ${esc(t.genre || 'genre non renseigné')} → <b>${esc(eqPresetName(shown))}</b></div>` : '';
  p.innerHTML = `<div class="page-head"><button class="icon-btn" data-act="page-close" aria-label="Retour">${ic('back')}</button><h1>Égaliseur</h1><input type="checkbox" class="switch" data-change="eq-enabled" aria-label="Activer l'égaliseur" ${e.enabled ? 'checked' : ''}></div>
  <div class="page-body eq${e.enabled ? '' : ' off'}">
    <div class="eq-wrap">
      <div class="seg"><button class="${auto ? '' : 'on'}" data-act="eq-mode" data-v="manual">Manuel</button><button class="${auto ? 'on' : ''}" data-act="eq-mode" data-v="auto">Selon le genre</button></div>
      <div class="eq-card">
        <div class="eq-head"><b>${esc(eqPresetName(shown))}</b>${!auto && shown === PERSO ? `<button class="link" data-act="eq-reset">Remettre à plat</button>` : ''}</div>
        <svg class="eq-curve" viewBox="0 0 300 90" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="45" x2="300" y2="45" class="zero"/><path class="area"/><path class="line"/></svg>
        <div class="eq-bands${auto ? ' ro' : ''}">${bands}</div>
      </div>
      ${auto ? nowLine + `<div class="settings"><section><h3>Genres de ta bibliothèque</h3>${genreRows || '<div class="set-row"><span class="t2">Aucun genre trouvé dans les tags de tes MP3.</span></div>'}
        <label class="set-row"><span>Genre absent ou non reconnu</span><select data-change="eq-default">${opts(e.autoDefault, false)}</select></label></section></div>`
        : `<div class="pchips">${presetChips}</div>${auto ? '' : nowLine}`}
      <p class="eq-note">L'égaliseur prépare chaque morceau juste avant sa lecture, ce qui ajoute une à deux secondes au démarrage. Un réglage modifié s'applique au morceau en cours en quelques secondes. Si la lecture s'arrête écran verrouillé avec l'égaliseur, désactive-le et dis-le-moi.</p>
    </div>
  </div>`;
  drawEqCurve(gains);
  if (!auto) setupEqSliders();
}
function drawEqCurve(gains) {
  const svg = $('#page .eq-curve');
  if (!svg) return;
  const pts = gains.map((g, i) => [i * 300 / 9, 45 - (g / MAX_DB) * 40]);
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  svg.querySelector('.line').setAttribute('d', d);
  svg.querySelector('.area').setAttribute('d', d + ' L300,45 L0,45 Z');
}
function setupEqSliders() {
  const e = S.settings.eq;
  for (const band of document.querySelectorAll('#page .band')) {
    const i = +band.dataset.band;
    const track = band.querySelector('.bt');
    let active = false;
    const set = ev => {
      const r = track.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, 1 - (ev.clientY - r.top) / r.height));
      const g = Math.round((f * 2 * MAX_DB - MAX_DB) * 2) / 2;
      if (e.preset !== PERSO) { e.custom = (PRESETS[e.preset]?.gains || e.custom).slice(); e.preset = PERSO; }
      e.custom[i] = g;
      band.style.setProperty('--v', ((g + MAX_DB) / (2 * MAX_DB) * 100).toFixed(1) + '%');
      band.querySelector('.bv').textContent = (g > 0 ? '+' : '') + g;
      drawEqCurve(e.custom);
    };
    track.addEventListener('pointerdown', ev => { active = true; track.setPointerCapture(ev.pointerId); band.classList.add('drag'); set(ev); });
    track.addEventListener('pointermove', ev => { if (active) set(ev); });
    const end = () => {
      if (!active) return;
      active = false;
      band.classList.remove('drag');
      const body = $('#page .page-body');
      const top = body ? body.scrollTop : 0;
      renderEq();
      const nb = $('#page .page-body');
      if (nb) nb.scrollTop = top;
      eqChanged();
    };
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
  }
}

// ---------- accueil (première utilisation) ----------
function showOnboard(kind) {
  const ob = $('#onboard');
  $('#app').hidden = true;
  ob.hidden = false;
  const demo = `<button class="btn ghost wide" data-act="demo-start">${ic('play')}<span>Essayer en mode démo</span></button>`;
  let body;
  if (kind === 'config') {
    body = `<p>Pour lire ta musique, Ménestrel a besoin d'un <b>ID client Google</b> (gratuit, à créer une fois : voir le mode d'emploi).</p>
      <label class="field"><span>ID client Google</span><input id="cid" placeholder="…apps.googleusercontent.com" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <div class="hint">À déclarer dans Google Cloud :<br>Origine JavaScript : <code>${esc(location.origin)}</code><br>URI de redirection : <code>${esc(auth.redirectUri())}</code></div>
      <button class="btn wide" data-act="save-clientid">${ic('check')}<span>Enregistrer</span></button>${demo}`;
  } else {
    body = `<p>Ta musique sur Google Drive, comme sur un vrai baladeur. Ton iPhone parle directement à ton Drive : rien ne passe ailleurs.</p>
      <button class="btn wide" data-act="login">${ic('library')}<span>Se connecter à Google Drive</span></button>${demo}
      ${auth.clientIdFromConfig() ? '' : '<button class="link" data-act="reset-clientid">Changer l\'ID client</button>'}`;
  }
  ob.innerHTML = `<div class="ob-inner"><img src="icons/seal-menestrel.svg" class="ob-seal" alt="Ménestrel · Anamnesis" width="132" height="132"><h1>Ménestrel</h1><div class="ob-tag">Lecteur MP3 · Google Drive</div>${body}<div class="ob-foot">Anamnesis · CSC — v${APP_VERSION}</div></div>`;
}
function showApp() {
  $('#onboard').hidden = true;
  $('#app').hidden = false;
}

// ---------- lecteur : interface ----------
function updatePlayerUI() {
  const id = player?.current;
  const t = id && S.tracks.get(id);
  $('#mini').hidden = !t;
  document.body.classList.toggle('has-mini', !!t);
  if (!t) { if (S.playerOpen) closePlayer(); return; }
  const cov = coverOf(t);
  const setCv = (el, url) => {
    el.classList.toggle('ph', !url);
    el.style.backgroundImage = url ? `url("${url}")` : '';
    el.style.setProperty('--h', hue(t.album || t.title));
    el.innerHTML = url ? '' : ic('note');
  };
  setCv($('#mini-cover'), cov?.thumb);
  setCv($('#pl-cover'), cov?.full);
  $('#pl-bg').style.backgroundImage = cov ? `url("${cov.full}")` : '';
  $('#pl-bg').style.setProperty('--h', hue(t.album || t.title));
  $('#mini-title').textContent = t.title || t.name;
  $('#pl-title').textContent = t.title || t.name;
  $('#pl-sub').textContent = [t.artist, t.album].filter(Boolean).join(' — ');
  $('#pl-ctx').textContent = player.context || (t.album || '');
  updateFav();
  updateModes();
  updateEqChip();
  updatePlayState();
  updateTime();
}
function updateFav() {
  const id = player?.current;
  const on = id && S.favorites.has(id);
  const b = $('#pl-fav');
  b.classList.toggle('on', !!on);
  b.innerHTML = ic(on ? 'heart' : 'heartO');
}
function updateModes() {
  $('#b-shuffle').classList.toggle('on', player.shuffle);
  const r = $('#b-repeat');
  r.classList.toggle('on', player.repeat !== 'off');
  r.innerHTML = ic(player.repeat === 'one' ? 'repeatOne' : 'repeat');
}
function updatePlayState() {
  const playing = player.playing;
  document.body.classList.toggle('is-playing', playing);
  const icon = ic(playing ? 'pause' : 'play');
  $('#mini-toggle').innerHTML = icon;
  const big = $('#b-play');
  big.innerHTML = icon;
  big.classList.toggle('loading', player.loading);
  big.style.setProperty('--load', Math.round((player.loadProgress || 0) * 100) + '%');
  const t = S.tracks.get(player.current);
  if (player.loading) {
    const pct = player.loadProgress ? ` ${Math.round(player.loadProgress * 100)} %` : '…';
    $('#mini-sub').textContent = 'Chargement' + pct;
    $('#t-load').textContent = 'Chargement' + pct;
  } else {
    $('#mini-sub').textContent = t ? (t.artist || t.album || '') : '';
    $('#t-load').textContent = '';
  }
}
function updateTime() {
  if (!player) return;
  const d = player.duration, pos = player.position;
  const frac = d ? Math.min(1, pos / d) : 0;
  $('#mini-bar').style.width = (frac * 100).toFixed(2) + '%';
  if (S.seeking) return;
  setSeekVisual(frac);
  $('#t-cur').textContent = fmtTime(pos);
  $('#t-dur').textContent = d ? fmtTime(d) : '0:00';
}
function setSeekVisual(frac) {
  $('#seekbar').style.setProperty('--p', (frac * 100).toFixed(2) + '%');
}
function openPlayer() {
  if (!player.current) return;
  closeSheet();
  S.playerOpen = true;
  document.body.classList.add('player-open');
  const el = $('#player');
  el.classList.add('open');
  el.setAttribute('aria-hidden', 'false');
  updatePlayerUI();
}
function closePlayer() {
  if (!S.playerOpen) return;
  S.playerOpen = false;
  document.body.classList.remove('player-open');
  const el = $('#player');
  el.classList.remove('open');
  el.setAttribute('aria-hidden', 'true');
}

function setupSeekbar() {
  const bar = $('#seekbar');
  let active = false;
  const frac = e => {
    const r = bar.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  bar.addEventListener('pointerdown', e => {
    if (!player.current) return;
    active = true; S.seeking = true;
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('drag');
    const f = frac(e);
    setSeekVisual(f);
    $('#t-cur').textContent = fmtTime(f * player.duration);
  });
  bar.addEventListener('pointermove', e => {
    if (!active) return;
    const f = frac(e);
    setSeekVisual(f);
    $('#t-cur').textContent = fmtTime(f * player.duration);
  });
  const end = e => {
    if (!active) return;
    active = false;
    bar.classList.remove('drag');
    const f = frac(e);
    player.seek(f * player.duration);
    S.seeking = false;
    updateTime();
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', () => { active = false; S.seeking = false; bar.classList.remove('drag'); updateTime(); });
}

function setupGestures() {
  // Pochette : glisser à gauche/droite = morceau suivant/précédent, vers le bas = fermer.
  const zone = $('.pl-cover-wrap');
  let sx = 0, sy = 0, tracking = false;
  zone.addEventListener('touchstart', e => { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; tracking = true; }, { passive: true });
  zone.addEventListener('touchend', e => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.3) { if (dx < 0) player.next(); else player.prev(); }
    else if (dy > 90 && dy > Math.abs(dx) * 1.3) closePlayer();
  }, { passive: true });
  const top = $('.pl-top');
  let ty = 0;
  top.addEventListener('touchstart', e => { ty = e.touches[0].clientY; }, { passive: true });
  top.addEventListener('touchend', e => { if (e.changedTouches[0].clientY - ty > 70) closePlayer(); }, { passive: true });
  // Bord gauche de l'écran : glisser vers la droite = retour.
  const view = $('#view');
  let ex = null, ey = 0;
  view.addEventListener('touchstart', e => { const t = e.touches[0]; ex = t.clientX < 28 ? t.clientX : null; ey = t.clientY; }, { passive: true });
  view.addEventListener('touchend', e => {
    if (ex == null) return;
    const t = e.changedTouches[0];
    if (t.clientX - ex > 80 && Math.abs(t.clientY - ey) < 60) back();
    ex = null;
  }, { passive: true });
}

// ---------- lecture ----------
// Originaux gardés en mémoire (quelques morceaux) pour pouvoir ré-égaliser sans re-télécharger.
const originals = new Map();
function rememberOriginal(id, blob) {
  originals.delete(id);
  originals.set(id, blob);
  while (originals.size > 4) originals.delete(originals.keys().next().value);
}
function eqPresetForTrack(t) {
  const e = S.settings.eq;
  const key = norm(t?.genre);
  if (key && e.genreMap[key] && e.genreMap[key] !== 'auto') return e.genreMap[key];
  return presetForGenre(t?.genre) || e.autoDefault;
}
function eqGainsFor(t) {
  const e = S.settings.eq;
  if (!e?.enabled) return null;
  const pid = e.mode === 'auto' ? eqPresetForTrack(t) : e.preset;
  const gains = pid === PERSO ? e.custom : PRESETS[pid]?.gains;
  return gains && !isFlat(gains) ? gains : null;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé')), ms))]);

async function getBlob(id, opts = {}) {
  const t = S.tracks.get(id);
  let blob = originals.get(id);
  if (!blob) { blob = await getOriginal(id, opts); rememberOriginal(id, blob); }
  const gains = eqGainsFor(t);
  if (!gains) return blob;
  try { return await withTimeout(applyEQ(blob, gains), 30000); }
  catch (e) { console.warn('Égaliseur ignoré pour ce morceau :', e); return blob; }
}

async function getOriginal(id, { onProgress, signal } = {}) {
  const t = S.tracks.get(id);
  if (!t) throw new Error('Morceau introuvable');
  if (S.demo) { await new Promise(r => setTimeout(r, 120)); return demoAudio(t); }
  const cached = await cache.get(id).catch(() => null);
  if (cached) return cached.type ? cached : new Blob([cached], { type: t.mime });
  if (!navigator.onLine) throw new Error('Hors ligne');
  const blob = await drive.fetchFile(id, { onProgress, signal, size: t.size, type: t.mime });
  if (S.settings.autoCache) {
    cache.put(id, blob, { limitBytes: limitBytes() }).catch(e => {
      if (e?.name === 'QuotaExceededError') toast("Stockage de l'iPhone plein : morceau non gardé");
    });
  }
  return blob;
}

function playIds(ids, start, { shuffle, context } = {}) {
  if (!ids?.length) return;
  if (!S.demo && !S.online && !cache.has(ids[start])) {
    const k = ids.findIndex(id => cache.has(id));
    if (k < 0) { toast("Hors ligne : aucun de ces morceaux n'est sur l'iPhone"); return; }
    start = k;
  }
  player.unlock();
  player.setQueue(ids, start, { shuffle: shuffle ?? player.shuffle, context });
}

function nextCachedIndex() {
  const q = player.queue;
  for (let k = 1; k < q.length; k++) {
    const j = (player.index + k) % q.length;
    if (cache.has(q[j])) return j;
  }
  return -1;
}

function savePlayerState() {
  if (!player) return;
  try { ls.set(S.demo ? 'menestrel.state.demo' : 'menestrel.state', JSON.stringify({ ...player.getState(), t: Date.now() })); } catch { /* ignoré */ }
}
const saveStateSoon = throttle(savePlayerState, 8000);

function protectUpcoming() {
  cache.protectedIds.clear();
  if (player.current) cache.protectedIds.add(player.current);
  for (const id of player.upcoming(40)) cache.protectedIds.add(id);
}

// Avant l'expiration du jeton Google (1 h), on télécharge d'avance la suite de la file :
// la musique continue même si la session expire pendant l'écoute.
async function maybeBulkPrefetch() {
  if (S.demo || !player.playing || !S.online) return;
  const left = auth.tokenExpiresIn();
  const tid = auth.tokenId();
  if (!left || left > 10 * 60 * 1000 || S.bulkFor === tid) return;
  S.bulkFor = tid;
  const list = [];
  let secs = 0;
  for (const id of player.upcoming(40)) {
    list.push(id);
    secs += S.tracks.get(id)?.duration || 240;
    if (secs > 90 * 60) break;
  }
  for (const id of list) {
    if (cache.has(id)) continue;
    if (!auth.getToken()) break;
    try {
      const t = S.tracks.get(id);
      const blob = await drive.fetchFile(id, { size: t.size, type: t.mime });
      await cache.put(id, blob, { limitBytes: Math.max(limitBytes(), 600 * MB) });
    } catch { break; }
  }
}

function checkSleep() {
  if (S.sleep && Date.now() >= S.sleep.until) {
    S.sleep = null;
    player.pause();
    toast('Minuterie : lecture arrêtée');
    updateSleepLabel();
  }
}
function updateSleepLabel() {
  const l = $('#sleep-label');
  const b = $('#b-sleep');
  if (S.sleep) { l.textContent = Math.max(1, Math.ceil((S.sleep.until - Date.now()) / 60000)) + ' min'; b.classList.add('on'); }
  else if (player.stopAfterCurrent) { l.textContent = 'Fin du morceau'; b.classList.add('on'); }
  else { l.textContent = 'Minuterie'; b.classList.remove('on'); }
}

function setupPlayer() {
  player = new Player($('#audio'), {
    getBlob,
    getTrack: id => S.tracks.get(id),
    getArtwork: t => coverOf(t)?.full || new URL('icons/icon-512.png', location.href).href,
  });
  let lastBulkCheck = 0;
  player.addEventListener('track', () => {
    S.counted = false;
    if (S.page === 'eq' && S.settings.eq.mode === 'auto') renderEq();
    updatePlayerUI();
    highlightCurrent();
    protectUpcoming();
    saveStateSoon();
  });
  player.addEventListener('queue', () => {
    updateModes();
    protectUpcoming();
    saveStateSoon();
    if (S.sheet?.dataset.kind === 'queue') openQueue();
  });
  player.addEventListener('state', () => {
    updatePlayState();
    if (!player.playing) savePlayerState();
  });
  player.addEventListener('loading', updatePlayState);
  player.addEventListener('time', () => {
    updateTime();
    checkSleep();
    const id = player.current;
    if (id && !S.counted && player.position > 30) {
      S.counted = true;
      const p = S.plays[id] || { n: 0, last: 0 };
      p.n++; p.last = Date.now();
      S.plays[id] = p;
      persist(() => db.kvSet('plays', S.plays));
    }
    const now = Date.now();
    if (now - lastBulkCheck > 30000) { lastBulkCheck = now; maybeBulkPrefetch(); updateSleepLabel(); }
    if (player.playing) saveStateSoon();
  });
  player.addEventListener('duration', e => {
    const t = S.tracks.get(e.detail.id);
    const d = e.detail.duration;
    if (t && Number.isFinite(d) && d > 0 && Math.abs((t.duration || 0) - d) > 1.5) {
      t.duration = Math.round(d * 10) / 10;
      const r = S.raw.get(t.id);
      if (r) { r.duration = t.duration; persist(() => db.put('tracks', r)); }
    }
    updateTime();
  });
  player.addEventListener('loaderror', e => {
    const err = e.detail.error;
    if (err instanceof drive.AuthError) { needAuth(); toast('Session Google expirée : touche « Reconnecter »'); return; }
    if (!navigator.onLine) {
      const j = nextCachedIndex();
      if (j >= 0) { toast('Hors ligne : morceau suivant disponible'); player.jumpTo(j); }
      else toast("Hors ligne : ce morceau n'est pas sur l'iPhone");
      return;
    }
    toast('Lecture impossible : ' + (err?.message || err));
  });
  player.addEventListener('prefetcherror', e => { if (e.detail.error instanceof drive.AuthError) needAuth(); });
  player.addEventListener('playblocked', () => toast('Touche ▶ pour lancer la lecture'));
  player.addEventListener('mediaerror', () => {
    toast('Ce fichier ne peut pas être lu');
    setTimeout(() => { if (player.queue.length > 1) player.next(); }, 1200);
  });
  player.addEventListener('sleepdone', () => { toast('Minuterie : lecture arrêtée'); updateSleepLabel(); });
  player.addEventListener('queueend', updatePlayState);
}

// ---------- téléchargements (hors ligne) ----------
function pinIds(ids) {
  if (S.demo || !ids.length) return;
  for (const id of ids) if (cache.has(id)) cache.setPinned(id, true);
  const need = ids.filter(id => !cache.has(id) && !S.dlQueue.includes(id));
  if (!need.length) { toast('Disponible hors ligne'); render({ keep: true }); return; }
  if (!auth.getToken()) { needAuth(); return; }
  S.dlQueue.push(...need);
  navigator.storage?.persist?.().catch(() => {});
  if (!S.dlRunning) runDownloads();
  else { S.dl.total = S.dl.done + S.dlQueue.length; renderBanner(); }
}
async function runDownloads() {
  S.dlRunning = true;
  S.dl = { done: 0, total: S.dlQueue.length };
  renderBanner();
  let failed = 0;
  while (S.dlQueue.length) {
    const id = S.dlQueue.shift();
    try {
      if (cache.has(id)) cache.setPinned(id, true);
      else {
        const t = S.tracks.get(id);
        if (!t) continue;
        const blob = await drive.fetchFile(id, { size: t.size, type: t.mime });
        await cache.put(id, blob, { pinned: true });
      }
    } catch (e) {
      if (e instanceof drive.AuthError) { needAuth(); S.dlQueue = []; break; }
      if (e?.name === 'QuotaExceededError') { toast("Stockage de l'iPhone plein"); S.dlQueue = []; break; }
      failed++;
    }
    S.dl.done++;
    S.dl.total = S.dl.done + S.dlQueue.length;
    renderBannerSoon();
  }
  S.dlRunning = false;
  S.dl = null;
  renderBanner();
  render({ keep: true });
  toast(failed ? `Téléchargement terminé (${failed} échec${failed > 1 ? 's' : ''})` : 'Téléchargement terminé');
}
function unpinIds(ids) {
  for (const id of ids) cache.setPinned(id, false);
  cache.evict(limitBytes()).catch(() => {});
  render({ keep: true });
  toast('Retiré du hors-ligne');
}

// ---------- listes ----------
async function newPlaylist(ids = []) {
  const name = await askText('Nom de la nouvelle liste', 'Ma liste', 'Créer');
  if (!name) return null;
  const pl = { id: 'pl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: name.trim(), ids: [...new Set(ids)], created: Date.now(), updated: Date.now() };
  S.playlists.push(pl);
  persist(() => db.put('playlists', pl));
  return pl;
}
function addToPlaylist(plId, ids) {
  const pl = S.playlists.find(p => p.id === plId);
  if (!pl) return;
  const set = new Set(pl.ids);
  let n = 0;
  for (const id of ids) if (!set.has(id)) { pl.ids.push(id); set.add(id); n++; }
  pl.updated = Date.now();
  persist(() => db.put('playlists', pl));
  toast(n ? `${plural(n, 'morceau ajouté', 'morceaux ajoutés')} à « ${pl.name} »` : 'Déjà dans la liste');
}
function toggleFav(id) {
  if (!id) return;
  if (S.favorites.has(id)) S.favorites.delete(id); else S.favorites.add(id);
  persist(() => db.kvSet('favorites', [...S.favorites]));
  updateFav();
  toast(S.favorites.has(id) ? 'Ajouté aux favoris' : 'Retiré des favoris', 1600);
}

// ---------- compte et analyse ----------
function needAuth() {
  if (S.demo) return;
  S.needAuth = true;
  renderBanner();
}

async function saveSettings() { persist(() => db.kvSet('settings', S.settings)); }

async function startScan() {
  if (S.scan || S.demo || !S.settings.rootId) return;
  if (!auth.getToken()) { needAuth(); return; }
  S.scan = { phase: 'list', done: 0, total: 0 };
  renderBanner();
  if (!S.tracks.size) render({ keep: true });
  if (S.page === 'settings') renderSettings();
  try {
    const res = await scanLibrary({
      rootId: S.settings.rootId,
      rootName: S.settings.rootName,
      existing: S.raw,
      hasCover: k => S.coverUrls.has(k),
      onProgress: p => { S.scan = p; renderBannerSoon(); },
      onUpdate: ({ tracks, folders, full }) => {
        if (full) {
          S.raw = new Map(tracks.map(t => [t.id, t]));
          applyCorrections();
          S.folders = new Map(folders.map(f => [f.id, f]));
          rebuildIndex();
          render({ keep: true });
        } else {
          for (const t of tracks) S.raw.set(t.id, t);
          applyCorrections(tracks.map(t => t.id));
          rebuildIndexSoon();
        }
      },
      onCover: (key, c) => { setCover(key, c); rebuildIndexSoon(); },
    });
    S.settings.lastScan = Date.now();
    saveSettings();
    applyCorrections();
    rebuildIndex();
    checkNames();
    const n = S.tidy.total;
    if (n) toast(`${plural(res.total, 'morceau', 'morceaux')} · ${plural(n, 'nom ou doublon', 'noms ou doublons')} à vérifier`, 6000, { act: 'tidy-open', label: 'Voir' });
    else toast(`Bibliothèque à jour : ${plural(res.total, 'morceau', 'morceaux')}`);
  } catch (e) {
    if (e instanceof drive.AuthError) needAuth();
    else toast('Analyse interrompue : ' + (e?.message || e));
  } finally {
    S.scan = null;
    rebuildIndex();
    render({ keep: true });
    renderBanner();
    updatePlayerUI();
    if (S.page === 'settings') renderSettings();
  }
}
const rebuildIndexSoon = throttle(() => { rebuildIndex(); render({ keep: true }); updatePlayerUI(); }, 2500);

async function loadUser() {
  try {
    const u = await drive.about();
    S.user = u;
    auth.setLoginHint(u.emailAddress);
    persist(() => db.kvSet('user', u));
  } catch (e) {
    if (e instanceof drive.AuthError) needAuth();
  }
}

// ---------- corrections : application et annulation ----------
function checkNames() {
  S.tidy = findSuggestions({ idx: S.idx, tracks: S.tracks, folders: S.folders, ignored: S.ignored, rootId: rootFolderId() });
}
function checkNamesSoon() {
  setTimeout(() => {
    if (S.scan || S.tidy) return;
    checkNames();
    if (S.tidy.total) render({ keep: true });
    if (S.page === 'settings') renderSettings();
  }, 900);
}
async function saveCorrections() {
  await db.kvSet('edits', S.edits);
  await db.kvSet('aliases', S.aliases);
  await db.kvSet('ignored', [...S.ignored]);
}
const correctionsSnapshot = () => JSON.stringify({ edits: S.edits, aliases: S.aliases, ignored: [...S.ignored] });

/** Un morceau repère par page ouverte, pour rester sur le bon album ou artiste s'il change de nom. */
function navAnchors(touched = new Set()) {
  return S.nav.map(e => {
    const ids = e.v === 'album' ? S.idx.albums.get(e.key)?.ids : e.v === 'artist' ? S.idx.artists.get(e.key)?.ids : null;
    return ids ? ids.find(id => !touched.has(id)) ?? ids[0] : null;
  });
}
/** Une copie masquée renvoie vers le morceau gardé à sa place. */
const shownTrack = id => S.tracks.get(isHidden(id) ? S.edits[id].hidden : id);
function refreshLibrary(anchors) {
  applyCorrections();
  rebuildIndex();
  S.nav.forEach((e, i) => {
    const t = anchors[i] && shownTrack(anchors[i]);
    if (!t) return;
    const key = albumKey(t);
    if (e.v === 'album') e.key = key;
    if (e.v === 'artist') e.key = norm(S.idx.albums.get(key)?.artist);
  });
  persist(saveCorrections);
  checkNames();
  render({ keep: true });
  if (S.page === 'tidy') renderTidy();
  updatePlayerUI();
  player.refreshMetadata();
  highlightCurrent();
}
function changeLibrary(fn, { touched, message = 'Enregistré' } = {}) {
  const before = correctionsSnapshot();
  const anchors = navAnchors(touched);
  fn();
  if (correctionsSnapshot() === before) return false;
  S.undo = before;
  refreshLibrary(anchors);
  toast(message, 6000, { act: 'undo', label: 'Annuler' });
  return true;
}
function restoreCorrections(json) {
  const c = JSON.parse(json);
  S.edits = c.edits; S.aliases = c.aliases; S.ignored = new Set(c.ignored);
}
function undoLast() {
  if (!S.undo) return;
  const anchors = navAnchors();
  restoreCorrections(S.undo);
  S.undo = null;
  refreshLibrary(anchors);
  toast('Annulé', 1600);
}
/** Enregistre une correction ; une valeur identique au tag d'origine efface la correction. */
function setEdit(id, patch) {
  const raw = S.raw.get(id);
  if (!raw) return;
  const e = { ...S.edits[id], ...patch };
  for (const k of Object.keys(e)) if (e[k] === undefined || (FIELDS.includes(k) && (e[k] ?? '') === (raw[k] ?? ''))) delete e[k];
  if (Object.keys(e).length) S.edits[id] = e; else delete S.edits[id];
}

// ---------- page « Modifier » ----------
const common = (ids, k) => { const s = new Set(ids.map(id => S.tracks.get(id)[k] ?? '')); return s.size === 1 ? [...s][0] : null; };
const hasEdits = ids => ids.some(id => S.edits[id] && FIELDS.some(k => Object.hasOwn(S.edits[id], k)));

function openEdit(type, key) {
  let ids, title, fields, head, note = '', guesses = [], canReset;
  const field = (name, label, value, o = {}) => `<label class="field"><span>${label}</span><input name="${name}" value="${esc(value ?? '')}" placeholder="${esc(o.ph || '')}" ${o.num ? 'inputmode="numeric" pattern="[0-9]*" maxlength="4"' : 'autocapitalize="words"'} ${o.sug ? `data-sug="${o.sug}"` : ''} autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="done"></label>${o.sug ? `<div class="pchips sug" data-for="${name}"></div>` : ''}`;
  if (type === 'album') {
    const A = S.idx.albums.get(key);
    if (!A) return;
    ids = A.ids;
    title = "Modifier l'album";
    head = coverHTML(A.coverKey, A.name, 'th') + `<div class="meta"><div class="t1">${esc(A.name)}</div><div class="t2">${plural(ids.length, 'morceau', 'morceaux')} · dossier « ${esc(S.folders.get(S.tracks.get(ids[0]).folderId)?.name || '')} »</div></div>`;
    const artist = A.artist === UNKNOWN_ARTIST ? '' : A.artist;
    const year = common(ids, 'year'), genre = common(ids, 'genre');
    if (!artist) guesses = S.tidy?.unknown.find(u => u.key === key)?.guesses || guessAlbumArtist(A, S.tracks, S.folders, new Map(S.idx.artistList.map(R => [strongKey(R.name), R.name])), rootFolderId());
    const others = ids.filter(id => { const a = splitFeat(S.tracks.get(id).artist).main; return a && norm(a) !== norm(artist); }).length;
    fields = field('album', "Titre de l'album", A.name === NO_ALBUM ? '' : A.name, { sug: 'album' }) + field('artist', 'Artiste', artist, { sug: 'artist', ph: UNKNOWN_ARTIST })
      + `<div class="field-2">${field('year', 'Année', year, { num: true, ph: year === null ? 'Plusieurs' : '' })}${field('genre', 'Genre', genre, { ph: genre === null ? 'Plusieurs' : '' })}</div>`
      + (others ? `<label class="set-row plain"><span>Mettre aussi cet artiste sur ${others > 1 ? `les ${others} morceaux d'autres artistes` : "le morceau d'un autre artiste"}</span><input type="checkbox" class="switch" name="all"></label>` : '');
  } else if (type === 'artist') {
    const R = S.idx.artists.get(key);
    if (!R || R.name === UNKNOWN_ARTIST || R.name === VARIOUS) return;
    ids = R.ids;
    title = "Modifier l'artiste";
    head = coverHTML(R.coverKey, R.name, 'th round') + `<div class="meta"><div class="t1">${esc(R.name)}</div><div class="t2">${plural(R.albums.length, 'album', 'albums')} · ${plural(ids.length, 'morceau', 'morceaux')}</div></div>`;
    fields = field('artist', "Nom de l'artiste", R.name, { sug: 'artist' });
    note = "Si tu choisis un artiste qui existe déjà, les deux sont réunis. Les prochains morceaux ajoutés sous l'ancien nom suivront tout seuls.";
    canReset = Object.values(S.aliases).some(v => norm(v) === key);
  } else {
    const t = S.tracks.get(key);
    if (!t) return;
    ids = [key];
    title = 'Modifier le morceau';
    head = coverHTML(t.coverKey, t.album || t.title, 'th') + `<div class="meta"><div class="t1">${esc(t.title)}</div><div class="t2">${esc(t.name)}</div></div>`;
    fields = field('title', 'Titre', t.title) + field('artist', 'Artiste', t.artist, { sug: 'artist', ph: UNKNOWN_ARTIST }) + field('album', 'Album', t.album, { sug: 'album' })
      + field('albumArtist', "Artiste de l'album", t.albumArtist, { sug: 'artist', ph: "Seulement s'il est différent" })
      + `<div class="field-2">${field('track', 'Piste', t.track, { num: true })}${field('disc', 'Disque', t.disc, { num: true })}${field('year', 'Année', t.year, { num: true })}</div>` + field('genre', 'Genre', t.genre);
  }
  canReset ??= hasEdits(ids);
  let back = S.page === 'tidy' ? { page: 'tidy' } : S.page === 'search' ? { page: 'search', q: $('#q')?.value || '' } : null;
  if (S.page === 'edit') back = S.editing?.back || null;
  S.editing = { type, key, ids: ids.slice(), back };
  $('#page').innerHTML = `<div class="page-head"><button class="icon-btn" data-act="page-close" aria-label="Annuler">${ic('close')}</button><h1>${title}</h1><button class="btn sm" data-act="edit-save">Enregistrer</button></div>
  <div class="page-body"><form id="edit-form" class="edit" novalidate><div class="edit-head">${head}</div>
    ${guesses.length ? `<div class="sug-title">Suggestions</div><div class="pchips">${guesses.map(g => `<button type="button" class="pchip" data-act="edit-pick" data-for="artist" data-value="${esc(g.artist)}" ${g.album ? `data-album="${esc(g.album)}"` : ''}>${esc(guessLabel(g))}</button>`).join('')}</div>` : ''}
    ${fields}
    ${note ? `<p class="eq-note">${esc(note)}</p>` : ''}
    <p class="eq-note">Tes fichiers sur Google Drive ne sont pas modifiés. La correction est gardée dans Ménestrel, même après une nouvelle analyse.</p>
    ${canReset ? `<button type="button" class="link danger" data-act="edit-reset">${type === 'artist' ? "Annuler les changements de nom de cet artiste" : 'Revenir aux informations du fichier'}</button>` : ''}
  </form></div>`;
  $('#toast').classList.remove('show', 'has-act');
  showPage('edit');
  const form = $('#edit-form');
  form.addEventListener('submit', e => { e.preventDefault(); saveEdit(form); });
  form.addEventListener('input', e => { if (e.target.dataset.sug) suggestNames(e.target); });
  form.addEventListener('focusin', e => { for (const b of form.querySelectorAll('.sug')) if (b.dataset.for !== e.target.name) b.innerHTML = ''; });
}
const guessLabel = g => (g.album ? `${g.artist} · ${g.album}` : g.artist);

/** Pendant la frappe : propose les noms déjà présents, pour éviter de créer un presque-doublon. */
function suggestNames(input) {
  const box = input.closest('form').querySelector(`.sug[data-for="${input.name}"]`);
  const q = norm(input.value);
  const names = !q ? [] : input.dataset.sug === 'artist'
    ? S.idx.artistList.map(R => R.name).filter(n => n !== UNKNOWN_ARTIST)
    : [...new Set(S.idx.albumList.map(A => A.name))].filter(n => n !== NO_ALBUM);
  const key = strongKey(input.value);
  const hits = names.filter(n => n !== input.value && (norm(n).includes(q) || strongKey(n) === key))
    .sort((a, b) => norm(b).startsWith(q) - norm(a).startsWith(q) || a.length - b.length).slice(0, 5);
  box.innerHTML = hits.map(n => `<button type="button" class="pchip" data-act="edit-pick" data-for="${input.name}" data-value="${esc(n)}">${esc(n)}</button>`).join('');
}
function pickEditValue(el) {
  const form = $('#edit-form');
  form.elements[el.dataset.for].value = el.dataset.value;
  if (el.dataset.album && form.elements.album) form.elements.album.value = el.dataset.album;
  const box = form.querySelector(`.sug[data-for="${el.dataset.for}"]`);
  if (box) box.innerHTML = '';
}

/** Nom saisi -> orthographe déjà utilisée dans la bibliothèque, s'il y en a une. */
const knownSpelling = name => S.idx.artists.get(norm(name))?.name || name;
function saveEdit(form) {
  const { type, key, ids } = S.editing;
  const val = k => (form.elements[k]?.value || '').replace(/\s+/g, ' ').trim();
  const changed = k => form.elements[k] && form.elements[k].value !== form.elements[k].defaultValue;
  const int = (k, min, max) => { const n = parseInt(val(k), 10); return n >= min && n <= max ? n : null; };
  let artist = val('artist'), message = 'Enregistré';
  // Même nom écrit autrement (accents, majuscules) : on corrige l'orthographe partout.
  const respell = old => artist && norm(artist) === norm(old) && artist !== old;
  const merged = name => { const a = S.aliases[norm(name)]; if (a && norm(a) !== norm(name)) message = `« ${name} » est réuni avec « ${a} »`; };

  const edit = () => {
    if (type === 'artist') {
      const R = S.idx.artists.get(key);
      if (!artist || artist === R.name) return;
      const target = norm(artist) === key ? artist : knownSpelling(artist);
      const existed = norm(target) !== key && S.idx.artists.has(norm(target));
      addAlias(S.aliases, key, target);
      message = existed ? `Réuni avec « ${target} »` : `Renommé « ${target} »`;
    } else if (type === 'album') {
      const A = S.idx.albums.get(key);
      const old = A.artist;
      const all = !!form.elements.all?.checked;
      const newArtist = changed('artist') || all;
      const spelling = respell(old);
      if (spelling) addAlias(S.aliases, norm(old), artist);
      else if (newArtist && artist) { artist = knownSpelling(artist); merged(artist); }
      for (const id of ids) {
        const t = S.tracks.get(id), patch = {};
        if (changed('album')) patch.album = val('album');
        if (changed('year')) patch.year = int('year', 1000, 2999);
        if (changed('genre')) patch.genre = val('genre');
        if (newArtist && !spelling) patch.albumArtist = artist;
        if (newArtist && artist) {
          const { main, rest } = splitFeat(t.artist);
          if (all || !t.artist) patch.artist = artist;
          else if (!spelling && norm(main) === norm(old)) patch.artist = artist + rest;
        }
        setEdit(id, patch);
      }
    } else {
      const t = S.tracks.get(key), patch = {};
      if (changed('title') && val('title')) patch.title = val('title');
      if (changed('artist')) {
        if (respell(t.artist) && !splitFeat(artist).rest) addAlias(S.aliases, norm(artist), artist);
        else { patch.artist = splitFeat(artist).rest ? artist : knownSpelling(artist); merged(artist); }
      }
      if (changed('albumArtist')) { patch.albumArtist = val('albumArtist') && knownSpelling(val('albumArtist')); merged(val('albumArtist')); }
      if (changed('album')) {
        patch.album = val('album');
        // Rejoint l'album du même nom et du même artiste s'il existe déjà.
        const main = norm(splitFeat(patch.artist ?? t.artist).main);
        const host = S.idx.albumList.find(A => norm(A.name) === norm(patch.album) && norm(A.artist) === main && !A.ids.includes(key));
        const aa = host && S.tracks.get(host.ids[0]).albumArtist;
        if (aa && patch.albumArtist === undefined) patch.albumArtist = aa;
      }
      if (changed('track')) patch.track = int('track', 1, 9999);
      if (changed('disc')) patch.disc = int('disc', 1, 99);
      if (changed('year')) patch.year = int('year', 1000, 2999);
      if (changed('genre')) patch.genre = val('genre');
      setEdit(key, patch);
    }
  };
  document.activeElement?.blur?.();
  const opts = { touched: type === 'track' ? new Set(ids) : undefined, get message() { return message; } };
  commitEdit(edit, opts);
}
function commitEdit(fn, opts) {
  const back = S.editing.back;
  // Le message dépend du résultat : on applique d'abord, l'annonce vient ensuite.
  let done = false;
  const before = correctionsSnapshot();
  const anchors = navAnchors(opts.touched);
  fn();
  if (correctionsSnapshot() !== before) { S.undo = before; done = true; }
  S.editing = { ...S.editing, back };
  leavePage();
  if (done) { refreshLibrary(anchors); toast(opts.message, 6000, { act: 'undo', label: 'Annuler' }); }
}
function resetEdit() {
  const { type, key, ids } = S.editing;
  commitEdit(() => {
    if (type === 'artist') { for (const k of Object.keys(S.aliases)) if (norm(S.aliases[k]) === key) delete S.aliases[k]; }
    else for (const id of ids) setEdit(id, Object.fromEntries(FIELDS.map(k => [k, undefined])));
  }, { message: "Informations d'origine rétablies" });
}
function leavePage() {
  const page = S.page, back = S.editing?.back;
  S.editing = null;
  if (page === 'edit' && back?.page === 'tidy') openTidy();
  else if (page === 'edit' && back?.page === 'search') openSearch(back.q);
  else closePage();
}

// ---------- page « Noms et doublons » ----------
function openTidy() {
  if (!S.tidy) checkNames();
  renderTidy();
  showPage('tidy');
}
const allSuggestions = () => [...S.tidy.unknown, ...S.tidy.artists, ...S.tidy.albums, ...S.tidy.dups];
const keepOf = s => S.tidyKeep[s.id] ?? s.keep;
const ALBUM_REASON = {
  same: 'Album présent en plusieurs parties', discs: 'Album en plusieurs disques', edition: 'Deux éditions du même album ?',
  close: 'Titres presque identiques', artist: 'Même titre, une partie classée en artistes divers',
};
const discsTitle = s => bestSpelling(s.items.map(i => [i.base, i.tracks]));

function tidyCard(s) {
  const d = `data-s="${esc(s.id)}"`;
  const foot = (yes, no, label) => `<div class="tc-foot"><button class="btn sm" data-act="${yes}" ${d}>${label}</button><button class="btn sm ghost" data-act="tidy-ignore" ${d}>${no}</button></div>`;
  if (s.kind === 'unknown') {
    const g = s.guesses.map((x, i) => `<button class="pchip" data-act="tidy-guess" ${d} data-i="${i}">${esc(guessLabel(x))}</button>`).join('');
    const where = s.folder && s.folder !== s.name ? ` · dossier « ${esc(s.folder)} »` : '';
    return `<div class="tc"><div class="tc-head">${coverHTML(s.coverKey, s.name, 'th')}<div class="meta"><div class="t1">${esc(s.name)}</div><div class="t2">${plural(s.tracks, 'morceau', 'morceaux')}${where}</div></div></div>
      ${g ? `<div class="tc-ask">C'est de…</div><div class="pchips">${g}</div>` : '<div class="tc-ask">Aucune piste dans les titres et les dossiers.</div>'}
      <div class="tc-foot"><button class="btn sm ghost" data-act="edit-album" data-key="${esc(s.key)}">${ic('edit')}<span>Saisir</span></button><button class="btn sm ghost" data-act="tidy-ignore" ${d}>Laisser ainsi</button></div></div>`;
  }
  if (s.kind === 'dup') {
    const n = s.pairs.length;
    const info = t => [t.bitrate ? `${t.bitrate} kb/s` : '', t.size ? fmtSize(t.size) : '', S.folders.get(t.folderId)?.name].filter(Boolean).join(' · ');
    return `<div class="tc"><div class="tc-head">${coverHTML(s.coverKey, s.album, 'th')}<div class="meta"><div class="t1">${esc(s.album || NO_ALBUM)}</div><div class="t2">${esc(s.artist)}</div></div></div>
      <details><summary>${plural(n, 'morceau en double', 'morceaux en double')}</summary>${s.pairs.slice(0, 40).map(p => { const k = S.tracks.get(p.keep), h = S.tracks.get(p.hide); return `<div class="dup"><b>${esc(k.title)}</b><span>Gardé : ${esc(info(k))}</span><span>Masqué : ${esc(info(h))}</span></div>`; }).join('')}</details>
      ${foot('tidy-hide', 'Garder les deux', n > 1 ? 'Masquer les copies' : 'Masquer la copie')}</div>`;
  }
  const twins = s.kind === 'album' && s.items.every(i => i.name === s.items[0].name && i.artist === s.items[0].artist);
  const keep = keepOf(s), fixed = s.reason === 'discs' || twins; // rien à choisir
  const opts = s.items.map((it, i) => {
    const sub = s.kind === 'artist' ? [it.albums ? plural(it.albums, 'album', 'albums') : '', plural(it.tracks, 'morceau', 'morceaux')] : [twins ? '' : it.artist, fixed && it.disc ? `disque ${it.disc}` : '', plural(it.tracks, 'morceau', 'morceaux'), twins ? `dossier « ${S.folders.get(S.tracks.get(S.idx.albums.get(it.key)?.ids[0])?.folderId)?.name || ''} »` : ''];
    const inner = `${coverHTML(it.coverKey, it.name, s.kind === 'artist' ? 'th round' : 'th')}<div class="meta"><div class="t1">${esc(it.name)}</div><div class="t2">${esc(sub.filter(Boolean).join(' · '))}</div></div>`;
    return fixed ? `<div class="opt">${inner}</div>` : `<button class="opt${i === keep ? ' on' : ''}" data-act="tidy-keep" ${d} data-i="${i}" role="radio" aria-checked="${i === keep}"><i class="dot"></i>${inner}</button>`;
  }).join('');
  const ask = s.kind === 'artist' ? (s.sure ? 'Même artiste. Nom à garder :' : 'Peut-être le même artiste. Nom à garder :') : ALBUM_REASON[s.reason] + (s.reason === 'discs' ? ` : réunis sous « ${esc(discsTitle(s))} »` : twins ? '' : s.reason === 'edition' ? ' À garder :' : '. À garder :');
  return `<div class="tc"><div class="tc-ask">${ask}</div><div class="opts">${opts}</div>${foot('tidy-merge', s.kind === 'artist' ? 'Artistes différents' : 'Albums différents', 'Réunir')}</div>`;
}

function correctionCounts() {
  const all = Object.entries(S.edits);
  return {
    artists: Object.keys(S.aliases).length,
    tracks: all.filter(([id, e]) => S.raw.has(id) && FIELDS.some(k => Object.hasOwn(e, k))).length,
    hidden: all.filter(([id]) => S.raw.has(id) && isHidden(id)).length,
    ignored: S.ignored.size,
  };
}
function correctionsSummary() {
  const c = correctionCounts();
  const parts = [c.artists && plural(c.artists, 'nom d\'artiste corrigé', 'noms d\'artistes corrigés'), c.tracks && plural(c.tracks, 'morceau corrigé', 'morceaux corrigés'), c.hidden && plural(c.hidden, 'copie masquée', 'copies masquées')].filter(Boolean);
  return parts.length ? `<div class="set-row"><span class="t2">${parts.join(' · ')}</span></div>` : '';
}

function renderTidy() {
  const p = $('#page');
  const T = S.tidy;
  const top = S.page === 'tidy' ? $('#page .page-body')?.scrollTop || 0 : 0;
  const MAX = 40;
  const section = (title, list) => (list.length ? `<div class="sec-head"><span>${title} · ${list.length}</span></div>${list.slice(0, MAX).map(tidyCard).join('')}${list.length > MAX ? `<p class="tc-more">Les ${list.length - MAX} suivants s'afficheront au fur et à mesure.</p>` : ''}` : '');
  const sure = [...T.artists, ...T.albums].filter(s => s.sure).length;
  const c = correctionCounts();
  let names = '';
  if (c.artists) {
    const spell = new Map(); // nom tel qu'écrit dans les fichiers
    for (const r of [...Object.values(S.edits), ...S.raw.values()]) for (const v of [r.artist, r.albumArtist]) for (const n of [v, splitFeat(v).main]) if (n && Object.hasOwn(S.aliases, norm(n))) spell.set(norm(n), n);
    names = Object.entries(S.aliases).sort((a, b) => cmp(a[1], b[1])).map(([k, v]) => `<div class="set-row"><span><span class="t2">${esc(spell.get(k) || k)}</span> → <b>${esc(v)}</b></span><button class="link" data-act="tidy-split" data-key="${esc(k)}">Annuler</button></div>`).join('');
  }
  const any = c.artists || c.tracks || c.hidden || c.ignored;
  p.innerHTML = `<div class="page-head"><button class="icon-btn" data-act="page-close" aria-label="Retour">${ic('back')}</button><h1>Noms et doublons</h1></div>
  <div class="page-body tidy">
    ${S.scan ? '<p class="tc-more">Analyse en cours : la liste sera complète à la fin.</p>' : ''}
    ${T.total ? '' : `<div class="empty">${ic('check')}<h2>Tout est en ordre</h2><p>Aucun nom proche, album éclaté ou morceau en double.</p></div>`}
    ${sure > 1 ? `<div class="tidy-all"><button class="btn wide" data-act="tidy-all">${ic('merge')}<span>Réunir les ${sure} cas évidents</span></button><p class="eq-note">Même nom à la ponctuation, aux majuscules ou à un « The » près, et albums coupés en plusieurs parties.</p></div>` : ''}
    ${section('Artiste à renseigner', T.unknown)}${section('Artistes au nom proche', T.artists)}${section('Albums à réunir', T.albums)}${section('Morceaux en double', T.dups)}
    <div class="settings"><section><h3>Mes corrections</h3>
      ${any ? '' : '<div class="set-row"><span class="t2">Aucune pour le moment.</span></div>'}
      ${names}
      ${c.tracks ? `<div class="set-row"><span>${plural(c.tracks, 'morceau corrigé', 'morceaux corrigés')}</span></div>` : ''}
      ${c.hidden ? `<div class="set-row"><span>${plural(c.hidden, 'copie masquée', 'copies masquées')}<span class="t2"> (toujours visible${c.hidden > 1 ? 's' : ''} dans Dossiers)</span></span><button class="link" data-act="tidy-unhide">Réafficher</button></div>` : ''}
      ${c.ignored ? `<div class="set-row"><span>${plural(c.ignored, 'proposition écartée', 'propositions écartées')}</span><button class="link" data-act="tidy-unignore">Revoir</button></div>` : ''}
      <div class="set-row"><button class="btn sm ghost" data-act="corr-export" ${any ? '' : 'disabled'}>Sauvegarder</button><label class="btn sm ghost">Restaurer<input type="file" accept=".json,application/json" data-change="corr-import" hidden></label></div>
      <p class="eq-note">Si tu supprimes l'appli de l'écran d'accueil, l'iPhone efface aussi tes corrections. Une sauvegarde permet de les retrouver.</p>
      ${any ? `<div class="set-row"><button class="link danger" data-act="corr-clear">Annuler toutes mes corrections</button></div>` : ''}
    </section></div>
  </div>`;
  const body = $('#page .page-body');
  body.scrollTop = top;
}

function mergeSuggestion(s) {
  const target = s.items[keepOf(s)];
  if (s.kind === 'artist') {
    for (const it of s.items) if (it !== target) addAlias(S.aliases, it.key, target.name);
    return;
  }
  const name = s.reason === 'discs' ? discsTitle(s) : target.name;
  for (const it of s.items) {
    for (const id of S.idx.albums.get(it.key)?.ids || []) {
      const t = S.tracks.get(id);
      const patch = { album: name, albumArtist: target.artist };
      if (it.disc && (s.reason === 'discs' || !t.disc)) patch.disc = it.disc;
      setEdit(id, patch);
    }
  }
}
const suggestion = el => allSuggestions().find(s => s.id === el.dataset.s);
const TIDY_ACTIONS = {
  'tidy-open': () => openTidy(),
  'tidy-keep': el => { S.tidyKeep[el.dataset.s] = +el.dataset.i; renderTidy(); },
  'tidy-merge': el => { const s = suggestion(el); if (s) changeLibrary(() => mergeSuggestion(s), { message: `Réuni sous « ${s.reason === 'discs' ? discsTitle(s) : s.items[keepOf(s)].name} »` }); },
  'tidy-ignore': el => changeLibrary(() => S.ignored.add(el.dataset.s), { message: 'Proposition écartée' }),
  'tidy-guess': el => {
    const s = suggestion(el), g = s?.guesses[+el.dataset.i];
    const A = s && S.idx.albums.get(s.key);
    if (!A || !g) return;
    changeLibrary(() => {
      for (const id of A.ids) setEdit(id, { artist: g.artist, albumArtist: g.artist, ...(g.album ? { album: g.album } : {}) });
    }, { message: `« ${g.album || A.name} » classé chez ${g.artist}` });
  },
  'tidy-hide': el => {
    const s = suggestion(el);
    if (s) changeLibrary(() => { for (const p of s.pairs) setEdit(p.hide, { hidden: p.keep }); }, { message: plural(s.pairs.length, 'copie masquée', 'copies masquées') });
  },
  'tidy-all': () => {
    const list = [...S.tidy.artists, ...S.tidy.albums].filter(s => s.sure);
    changeLibrary(() => list.forEach(mergeSuggestion), { message: plural(list.length, 'cas réuni', 'cas réunis') });
  },
  'tidy-split': el => changeLibrary(() => { delete S.aliases[el.dataset.key]; }, { message: "Nom d'origine rétabli" }),
  'tidy-unhide': () => changeLibrary(() => { for (const id of Object.keys(S.edits)) if (S.edits[id].hidden) setEdit(id, { hidden: undefined }); }, { message: 'Copies réaffichées' }),
  'tidy-unignore': () => changeLibrary(() => S.ignored.clear(), { message: 'Propositions à revoir' }),
  'corr-export': () => exportCorrections(),
  'corr-clear': async () => {
    if (!await askConfirm('Annuler toutes tes corrections et revenir aux informations des fichiers ?', 'Tout annuler', true)) return;
    changeLibrary(() => { S.edits = {}; S.aliases = {}; S.ignored = new Set(); }, { message: 'Corrections annulées' });
  },
};

async function exportCorrections() {
  const d = new Date();
  const name = `menestrel-corrections-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  const json = JSON.stringify({ app: 'menestrel', version: 1, edits: S.edits, aliases: S.aliases, ignored: [...S.ignored] });
  const file = new File([json], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e?.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
async function importCorrections(file) {
  if (!file) return;
  let data = null;
  try { data = JSON.parse(await file.text()); } catch { /* traité juste après */ }
  const obj = v => v && typeof v === 'object' && !Array.isArray(v);
  if (data?.app !== 'menestrel' || !obj(data.edits) || !obj(data.aliases)) { toast("Ce fichier n'est pas une sauvegarde de corrections Ménestrel"); return; }
  const done = changeLibrary(() => {
    for (const [id, e] of Object.entries(data.edits)) {
      if (!obj(e)) continue;
      const clean = {};
      for (const k of [...FIELDS, 'hidden']) if (Object.hasOwn(e, k) && (e[k] === null || ['string', 'number'].includes(typeof e[k]))) clean[k] = e[k];
      if (Object.keys(clean).length) S.edits[id] = { ...S.edits[id], ...clean };
    }
    for (const [k, v] of Object.entries(data.aliases)) if (typeof v === 'string' && norm(v)) S.aliases[k] = v;
    for (const i of Array.isArray(data.ignored) ? data.ignored : []) if (typeof i === 'string') S.ignored.add(i);
  }, { message: 'Corrections restaurées' });
  if (!done) toast('Ces corrections sont déjà en place');
}

// ---------- actions (délégation des clics) ----------
const ACTIONS = {
  'edit-album': el => openEdit('album', el.dataset.key),
  'edit-artist': el => openEdit('artist', el.dataset.key),
  'edit-track': el => openEdit('track', el.dataset.id),
  'edit-save': () => $('#edit-form')?.requestSubmit(),
  'edit-pick': el => pickEditValue(el),
  'edit-reset': () => resetEdit(),
  undo: () => undoLast(),
  ...TIDY_ACTIONS,
  tab: el => switchTab(el.dataset.tab),
  back,
  'open-album': el => go({ v: 'album', key: el.dataset.key }),
  'open-artist': el => go({ v: 'artist', key: el.dataset.key }),
  'open-folder': el => go({ v: 'folder', id: el.dataset.id }),
  'open-playlist': el => go({ v: 'playlist', id: el.dataset.id }),
  'play-row': el => {
    const ctx = el.dataset.ctx;
    const ids = S.lists[ctx];
    const i = +el.dataset.i;
    if (!ids) return;
    if (ids[i] === player.current && player.queue.length) { openPlayer(); if (!player.playing) player.play(); return; }
    if (S.page === 'search') closePage();
    playIds(ids, i, { context: S.labels[ctx] || '' });
  },
  'play-ctx': el => {
    const ids = S.lists[el.dataset.ctx] || [];
    const shuffle = el.dataset.shuffle === '1';
    playIds(ids, shuffle ? Math.floor(Math.random() * ids.length) : 0, { shuffle, context: S.labels[el.dataset.ctx] || '' });
  },
  'shuffle-all': () => {
    const ids = S.idx.songList;
    playIds(ids, Math.floor(Math.random() * ids.length), { shuffle: true, context: 'Toute la musique' });
  },
  'track-menu': el => openTrackMenu(el.dataset.id, el.dataset.ctx),
  'ctx-menu': el => openCtxMenu(el.dataset.ctx),
  'track-next': el => { player.playNext([el.dataset.id]); toast('Sera lu ensuite', 1600); },
  'track-queue': el => { player.addToQueue([el.dataset.id]); toast("Ajouté à la file d'attente", 1600); },
  'track-pl': el => { openPlaylistChooser([el.dataset.id]); return 'keep'; },
  'track-fav': el => { toggleFav(el.dataset.id); render({ keep: true }); },
  'track-pin': el => pinIds([el.dataset.id]),
  'track-unpin': el => unpinIds([el.dataset.id]),
  'track-info': el => { openInfo(el.dataset.id); return 'keep'; },
  'goto-album': el => { const t = shownTrack(el.dataset.id); if (t) go({ v: 'album', key: albumKey(t) }); },
  'goto-artist': el => {
    const t = shownTrack(el.dataset.id);
    if (!t) return;
    const A = S.idx.albums.get(albumKey(t));
    go({ v: 'artist', key: norm(A?.artist || t.albumArtist || t.artist) });
  },
  'ctx-next': el => { player.playNext(S.lists[el.dataset.ctx] || []); toast('Sera lu ensuite', 1600); },
  'ctx-queue': el => { player.addToQueue(S.lists[el.dataset.ctx] || []); toast("Ajouté à la file d'attente", 1600); },
  'ctx-pl': el => { openPlaylistChooser(S.lists[el.dataset.ctx] || []); return 'keep'; },
  'pin-ctx': el => {
    const ids = S.lists[el.dataset.ctx] || [];
    if (ids.length && ids.every(id => cache.isPinned(id))) unpinIds(ids); else pinIds(ids);
  },
  'ctx-unpin': el => unpinIds(S.lists[el.dataset.ctx] || []),
  'pl-new': () => { newPlaylist().then(pl => { if (pl) go({ v: 'playlist', id: pl.id }); }); return 'keep'; },
  'pl-new-add': () => { newPlaylist(S.pendingAdd).then(pl => { if (pl) { toast(`Liste « ${pl.name} » créée`); render({ keep: true }); } }); return 'keep'; },
  'pl-add': el => { addToPlaylist(el.dataset.pl, S.pendingAdd); render({ keep: true }); },
  'pl-remove-track': el => {
    const pl = S.playlists.find(p => p.id === el.dataset.pl);
    if (!pl) return;
    const k = pl.ids.indexOf(el.dataset.id);
    if (k >= 0) pl.ids.splice(k, 1);
    persist(() => db.put('playlists', pl));
    render({ keep: true });
  },
  'pl-rename': el => {
    const pl = S.playlists.find(p => p.id === el.dataset.pl);
    if (!pl) return;
    askText('Renommer la liste', pl.name, 'Renommer').then(name => {
      if (!name) return;
      pl.name = name;
      persist(() => db.put('playlists', pl));
      render();
    });
    return 'keep';
  },
  'pl-delete': el => {
    const pl = S.playlists.find(p => p.id === el.dataset.pl);
    if (!pl) return;
    askConfirm(`Supprimer la liste « ${pl.name} » ? Les morceaux restent dans ta bibliothèque.`, 'Supprimer', true).then(ok => {
      if (!ok) return;
      S.playlists = S.playlists.filter(p => p !== pl);
      persist(() => db.del('playlists', pl.id));
      back();
    });
    return 'keep';
  },
  'player-open': () => openPlayer(),
  'player-close': () => closePlayer(),
  'player-menu': () => { openPlayerMenu(); return 'keep'; },
  toggle: () => player.toggle(),
  next: () => player.next(),
  prev: () => player.prev(),
  shuffle: () => { player.setShuffle(!player.shuffle); toast(player.shuffle ? 'Lecture aléatoire' : 'Lecture dans l\'ordre', 1400); },
  repeat: () => { const r = player.cycleRepeat(); toast({ off: 'Répétition désactivée', all: 'Répéter la file', one: 'Répéter le morceau' }[r], 1400); },
  'fav-current': () => { toggleFav(player.current); render({ keep: true }); },
  'queue-open': () => { openQueue(); return 'keep'; },
  'eq-open': () => openEq(),
  'eq-mode': el => { S.settings.eq.mode = el.dataset.v; renderEq(); eqChanged(); },
  'eq-preset': el => {
    const e = S.settings.eq;
    if (el.dataset.p === PERSO && e.preset !== PERSO) e.custom = (PRESETS[e.preset]?.gains || e.custom).slice();
    e.preset = el.dataset.p;
    if (!e.enabled) { e.enabled = true; toast('Égaliseur activé'); }
    renderEq();
    eqChanged();
  },
  'eq-reset': () => { S.settings.eq.custom = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; renderEq(); eqChanged(); },
  'queue-jump': el => { player.jumpTo(+el.dataset.i); },
  'queue-remove': el => { player.removeAt(+el.dataset.i); return 'keep'; },
  'queue-clear': () => {
    askConfirm("Vider la file d'attente ?", 'Vider').then(ok => { if (ok) { player.clear(); savePlayerState(); } });
    return 'keep';
  },
  'queue-save': () => {
    newPlaylist(player.queue.slice()).then(pl => { if (pl) toast(`File enregistrée dans « ${pl.name} »`); });
    return 'keep';
  },
  'sleep-open': () => { openSleep(); return 'keep'; },
  'sleep-set': el => {
    const m = el.dataset.min;
    S.sleep = null;
    player.stopAfterCurrent = false;
    if (m === 'end') { player.stopAfterCurrent = true; toast('Arrêt à la fin du morceau'); }
    else if (m !== 'off') { S.sleep = { until: Date.now() + Number(m) * 60000 }; toast(`Arrêt dans ${m} min`); }
    else toast('Minuterie désactivée');
    updateSleepLabel();
  },
  'search-open': () => openSearch(),
  'settings-open': () => openSettings(),
  'page-close': () => leavePage(),
  'set-theme': el => { S.settings.theme = el.dataset.v; applyTheme(); saveSettings(); renderSettings(); },
  rescan: () => { if (S.page === 'settings') closePage(); startScan(); },
  'pick-folder': () => openPicker(false),
  'fp-open': el => { S.picker.stack.push({ id: el.dataset.id, name: el.dataset.name }); renderPicker(); },
  'fp-up': () => { if (S.picker.stack.length > 1) { S.picker.stack.pop(); renderPicker(); } },
  'fp-choose': () => {
    const cur = S.picker.stack[S.picker.stack.length - 1];
    const changed = cur.id !== S.settings.rootId;
    S.settings.rootId = cur.id;
    S.settings.rootName = cur.name;
    saveSettings();
    closePage();
    S.nav = [{ v: S.settings.tab || 'albums' }];
    render();
    if (changed || !S.tracks.size) startScan();
  },
  'cache-clear': async () => { await cache.clear({ keepPinned: true }); toast('Morceaux récents effacés'); renderSettings(); render({ keep: true }); },
  'cache-clear-all': async () => {
    if (!await askConfirm("Effacer toute la musique gardée sur l'iPhone, téléchargements compris ?", 'Tout effacer', true)) return;
    await cache.clear({ keepPinned: false });
    toast('Musique hors ligne effacée');
    renderSettings();
    render({ keep: true });
  },
  login: () => { try { auth.login(); } catch (e) { toast(e.message); } },
  reconnect: () => { savePlayerState(); try { auth.login(); } catch (e) { toast(e.message); } },
  'switch-account': () => { savePlayerState(); try { auth.login({ chooseAccount: true }); } catch (e) { toast(e.message); } },
  logout: async () => {
    if (!await askConfirm("Se déconnecter et effacer la bibliothèque de cet iPhone ? Ta musique sur Drive n'est pas touchée et tes corrections de noms sont conservées.", 'Se déconnecter', true)) return;
    player.clear();
    auth.logout();
    await cache.clear({ keepPinned: false }).catch(() => {});
    await db.wipe().catch(() => {});
    await saveCorrections().catch(() => {});
    ls.remove('menestrel.state');
    location.reload();
  },
  'save-clientid': () => {
    const v = ($('#cid')?.value || '').trim();
    if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('Cet ID ne ressemble pas à un ID client Google'); return; }
    auth.setClientId(v);
    showOnboard('login');
  },
  'reset-clientid': () => { auth.setClientId(''); showOnboard('config'); },
  'demo-start': () => startDemo(),
  'demo-stop': () => { ls.remove('menestrel.demo'); ls.remove('menestrel.state.demo'); location.href = location.pathname; },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  const inSheet = !!el.closest('.sheet');
  const r = fn(el, e);
  if (inSheet && r !== 'keep') closeSheet();
});

document.addEventListener('change', e => {
  const el = e.target.closest('[data-change]');
  if (!el) return;
  const k = el.dataset.change;
  if (k === 'corr-import') { importCorrections(el.files[0]); el.value = ''; return; }
  if (k === 'autocache') S.settings.autoCache = el.checked;
  if (k === 'resume') S.settings.resume = el.checked;
  if (k === 'eq-enabled') {
    S.settings.eq.enabled = el.checked;
    $('#page .page-body.eq')?.classList.toggle('off', !el.checked);
    toast(el.checked ? 'Égaliseur activé' : 'Égaliseur désactivé', 1400);
    eqChanged();
    return;
  }
  if (k === 'eq-genre') { S.settings.eq.genreMap[el.dataset.genre] = el.value; renderEq(); eqChanged(); return; }
  if (k === 'eq-default') { S.settings.eq.autoDefault = el.value; renderEq(); eqChanged(); return; }
  if (k === 'cachelimit') { S.settings.cacheLimitMB = Number(el.value); cache.evict(limitBytes()).then(() => { if (S.page === 'settings') renderSettings(); }).catch(() => {}); }
  saveSettings();
});

// ---------- démarrage ----------
async function startDemo() {
  S.demo = true;
  ls.set('menestrel.demo', '1');
  closePage();
  await loadDemo();
  showApp();
  S.nav = [{ v: 'albums' }];
  render();
  renderBanner();
  if (!player.current) player.restore(safeJSON(ls.get('menestrel.state.demo')), id => S.tracks.has(id));
  updatePlayerUI();
}
const safeJSON = s => { try { return JSON.parse(s || 'null'); } catch { return null; } };

function registerSW() {
  if (!('serviceWorker' in navigator) || window.top !== window || location.protocol !== 'https:') return;
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

async function init() {
  S.settings.theme = ls.get('menestrel.theme') || DEFAULTS.theme;
  hydrateIcons();
  setupPlayer();
  setupSeekbar();
  setupGestures();
  applyTheme();
  registerSW();

  window.addEventListener('online', () => { S.online = true; renderBanner(); render({ keep: true }); });
  window.addEventListener('offline', () => { S.online = false; renderBanner(); render({ keep: true }); });
  window.addEventListener('pagehide', savePlayerState);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { savePlayerState(); return; }
    // De retour dans l'appli : on renouvelle la session Google en douceur si elle expire bientôt.
    if (!S.demo && !player.playing && !player.loading && !S.page && !S.sheet && !S.dlRunning && !S.scan && navigator.onLine
      && auth.clientId() && auth.hasEverLoggedIn() && auth.tokenExpiresIn() < 5 * 60 * 1000 && !auth.silentRecentlyTried()) {
      savePlayerState();
      auth.login({ silent: true });
    }
  });

  const params = new URLSearchParams(location.search);
  let framed = false;
  try { framed = window.top !== window; } catch { framed = true; }
  // Dans un aperçu intégré (iframe), la connexion Google est impossible : on montre la démo.
  if (params.has('demo') || framed || ls.get('menestrel.demo') === '1') {
    S.settings.theme = ls.get('menestrel.theme') || 'light';
    normalizeEq();
    setPrefetchDepth();
    applyTheme();
    await cache.init().catch(() => {});
    await startDemo();
    return;
  }

  const redirect = auth.handleRedirect();
  try {
    S.settings = { ...DEFAULTS, ...(await db.kvGet('settings', {})) };
    normalizeEq();
    setPrefetchDepth();
    S.user = await db.kvGet('user', null);
  } catch (e) { console.warn(e); }
  applyTheme();
  S.nav = [{ v: S.settings.tab || 'albums' }];

  // Session expirée depuis la dernière visite : renouvellement silencieux (aller-retour éclair chez Google).
  if (!redirect && auth.clientId() && auth.hasEverLoggedIn() && !auth.getToken() && navigator.onLine && !auth.silentRecentlyTried()) {
    try { auth.login({ silent: true }); return; } catch { /* on continue sans */ }
  }

  if (redirect?.error) {
    if (redirect.silent) S.needAuth = auth.hasEverLoggedIn();
    else if (redirect.error === 'access_denied') toast('Connexion annulée');
    else toast('Connexion impossible : ' + redirect.error);
  }

  try { await cache.init(); } catch (e) { console.warn(e); }
  try { await loadLibrary(); } catch (e) { console.warn(e); toast('Bibliothèque locale illisible'); }

  if (!auth.clientId()) { showOnboard('config'); return; }
  if (!auth.getToken() && !auth.hasEverLoggedIn()) { showOnboard('login'); return; }

  showApp();
  if (!auth.getToken()) S.needAuth = true;
  render();
  renderBanner();
  if (S.settings.resume) player.restore(safeJSON(ls.get('menestrel.state')), id => S.tracks.has(id));
  updatePlayerUI();

  if (auth.getToken()) {
    if (redirect?.ok || !S.user) loadUser();
    if (!S.settings.rootId) openPicker(true);
    else if (!S.tracks.size || Date.now() - (S.settings.lastScan || 0) > 12 * 3600 * 1000) startScan();
  }
}

init().catch(e => {
  console.error(e);
  document.body.insertAdjacentHTML('beforeend', `<pre class="fatal">Erreur au démarrage : ${esc(e?.message || e)}</pre>`);
});
