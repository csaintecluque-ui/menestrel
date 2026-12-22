// Ménestrel — vérification de la bibliothèque : noms d'artistes proches, albums éclatés,
// artistes manquants, morceaux en double. Module pur : il propose, l'utilisateur décide.
import { norm, splitFeat, bestSpelling, UNKNOWN_ARTIST, VARIOUS, isUnknownArtist, isVarious } from './names.js';

const LIG = { œ: 'oe', æ: 'ae', ß: 'ss', ø: 'o', ł: 'l', đ: 'd' };
const prep = s => norm(s).replace(/[œæßøłđ]/g, c => LIG[c]).replace(/\$/g, 's').replace(/([\p{L}\p{N}])!(?=\p{L})/gu, '$1i')
  .replace(/['’‘`´]n['’‘`´]/g, ' n ').replace(/['’‘`´]/g, '').replace(/[&+]/g, ' and ');

function tokens(s) {
  const all = prep(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out = all.filter((w, i) => !((w === 'and' || w === 'et') && i > 0 && i < all.length - 1)
    && !(w === 'n' && i > 0 && i < all.length - 1 && all[i - 1].length > 1 && all[i + 1].length > 1));
  return out.length ? out : all;
}

/** Deux noms de même clé forte ne diffèrent que par la ponctuation, les accents, « & / et / and » ou « The ». */
export function strongKey(s) {
  let t = tokens(s);
  if (t.length > 1 && t[0] === 'the') t = t.slice(1);
  else if (t.length > 1 && t[t.length - 1] === 'the' && /,\s*the\s*$/i.test(s)) t = t.slice(0, -1);
  return t.join('') || norm(s);
}
function weakKey(s) {
  let t = tokens(s);
  while (t.length > 1 && /^(the|les?|la|l)$/.test(t[0])) t = t.slice(1);
  return t.sort().join('') || norm(s);
}
const digits = s => (norm(s).match(/\d+/g) || []).join(',');
const romans = s => (norm(s).match(/\b(?=[ivx])(?:x{0,3})(?:ix|iv|v?i{0,3})\b/g) || []).filter(Boolean).join(',');

/** Distance d'édition (échanges de lettres compris), arrêtée dès qu'elle dépasse max. */
export function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let p2 = [], p1 = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(p1[j] + 1, cur[j - 1] + 1, p1[j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
      cur[j] = v;
      if (v < low) low = v;
    }
    if (low > max) return max + 1;
    p2 = p1; p1 = cur;
  }
  return p1[b.length];
}
function letterMask(s) {
  let m = 0;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); m |= 1 << (c >= 97 && c <= 122 ? c - 97 : 26 + (c % 5)); }
  return m;
}
const bits = n => { let c = 0; while (n) { n &= n - 1; c++; } return c; };

/** Noms proches mais pas équivalents (faute de frappe, ordre des mots). Les chiffres doivent être identiques. */
function closeNames(A, B) {
  if (A.digits !== B.digits || A.romans !== B.romans) return false;
  if (A.weak === B.weak) return true;
  const len = Math.min(A.strong.length, B.strong.length);
  if (len < 5) return false;
  const max = len >= 12 ? 2 : 1;
  if (Math.abs(A.strong.length - B.strong.length) > max || bits(A.mask ^ B.mask) > 2 * max) return false;
  return distance(A.strong, B.strong, max) <= max;
}
const describe = name => { const strong = strongKey(name); return { strong, weak: weakKey(name), digits: digits(name), romans: romans(name), mask: letterMask(strong) }; };
const pairId = (kind, keys) => kind + ':' + keys.slice().sort().join('||');

// ---------- artistes ----------
function artistSuggestions(idx, tracks) {
  const list = new Map();
  for (const R of idx.artistList) {
    if (R.name === UNKNOWN_ARTIST || R.name === VARIOUS) continue;
    list.set(R.key, { key: R.key, name: R.name, tracks: R.ids.length, albums: R.albums.length, coverKey: R.coverKey, spell: new Map([[R.name, R.ids.length]]) });
  }
  for (const t of tracks) { // artistes présents seulement sur des morceaux (compilations)
    if (!t.artist || isVarious(t.artist)) continue;
    const { main } = splitFeat(t.artist);
    const k = norm(main);
    const e = list.get(k);
    if (e) { if (!e.albums) { e.tracks++; e.spell.set(main, (e.spell.get(main) || 0) + 1); } } else list.set(k, { key: k, name: main, tracks: 1, albums: 0, coverKey: t.coverKey, spell: new Map([[main, 1]]) });
  }
  const V = [...list.values()].map(v => ({ ...v, name: bestSpelling(v.spell) || v.name, ...describe(v.name) }));

  const groups = new Map();
  for (const v of V) { if (!groups.has(v.strong)) groups.set(v.strong, []); groups.get(v.strong).push(v); }
  for (const v of V) { // « Brel, Jacques » = « Jacques Brel »
    const m = v.name.match(/^([^,]+),\s*([^,]+)$/);
    if (!m) continue;
    const swapped = strongKey(m[2] + ' ' + m[1]);
    const g = groups.get(swapped);
    if (g && swapped !== v.strong) { const own = groups.get(v.strong); g.push(...own); groups.delete(v.strong); }
  }
  const out = [];
  const make = (variants, sure) => {
    variants = variants.slice().sort((a, b) => b.tracks - a.tracks);
    const best = bestSpelling(variants.map(v => [v.name, v.tracks]));
    out.push({
      id: pairId('art', variants.map(v => v.key)), kind: 'artist', sure, keep: Math.max(0, variants.findIndex(v => v.name === best)),
      items: variants.map(v => ({ key: v.key, name: v.name, tracks: v.tracks, albums: v.albums, coverKey: v.coverKey })),
    });
  };
  const reps = [];
  for (const g of groups.values()) {
    if (g.length > 1) make(g, true);
    reps.push(g.reduce((a, b) => (b.tracks > a.tracks ? b : a)));
  }
  for (let i = 0; i < reps.length; i++) for (let j = i + 1; j < reps.length; j++) if (closeNames(reps[i], reps[j])) make([reps[i], reps[j]], false);
  return out;
}

// ---------- albums ----------
const DISC_RE = /[\s\-–—:,.([]*\b(?:cd|dis[ck]|disque)\s*[-#n°.]*\s*(\d{1,2})\s*[)\]]?\s*$/i;
const EDITION_RE = /\s*(?:[([][^)\]]*\b(?:deluxe|remaster\w*|edition|édition|version|expanded|bonus|anniversa\w*|anniversaire|explicit|reissue|réédition|special|limited|collector|import)\b[^)\]]*[)\]]|[-–—]\s*(?:\d{4}\s+)?remaster\w*(?:\s+\d{4})?)\s*$/i;
const GENERIC_ALBUM = /^(the )?(very )?(best of|greatest hits|live|unplugged|singles?|anthology|collection|essential|gold|compilation|divers|b ?o|soundtrack|hits|best)$/;

/** « The Wall (Remastered) CD2 » -> { base: 'The Wall', disc: 2, edition: '(Remastered)' } */
export function parseAlbum(name) {
  let base = String(name || '').trim(), disc = null, edition = '';
  for (let i = 0; i < 4; i++) {
    let m;
    if (disc == null && (m = base.match(DISC_RE)) && m.index > 0) { disc = +m[1]; base = base.slice(0, m.index).trim(); continue; }
    if ((m = base.match(EDITION_RE)) && m.index > 0) { edition = (m[0].trim() + ' ' + edition).trim(); base = base.slice(0, m.index).trim(); continue; }
    break;
  }
  return { base, disc, edition };
}
const folderDisc = name => { const m = String(name || '').match(/\b(?:cd|dis[ck]|disque)\s*[-#n°.]*\s*(\d{1,2})\b/i); return m ? +m[1] : null; };

function albumSuggestions(idx, trackMap, folders) {
  const L = [];
  for (const A of idx.albumList) {
    const t = trackMap.get(A.ids[0]);
    if (!t?.album) continue;
    const p = parseAlbum(A.name);
    const discs = new Set(A.ids.map(id => trackMap.get(id).disc).filter(Boolean));
    L.push({ A, ...p, ...describe(p.base), folderDisc: folderDisc(folders.get(t.folderId)?.name), tagDisc: discs.size === 1 ? [...discs][0] : null });
  }
  const out = [];
  const make = (els, sure, reason) => {
    const items = els.map(e => ({ key: e.A.key, name: e.A.name, artist: e.A.artist, tracks: e.A.ids.length, coverKey: e.A.coverKey, base: e.base, disc: e.disc ?? e.folderDisc ?? e.tagDisc }));
    if (reason === 'discs') items.sort((a, b) => (a.disc || 99) - (b.disc || 99));
    else items.sort((a, b) => b.tracks - a.tracks);
    let keep = 0;
    if (reason === 'edition') keep = Math.max(0, items.findIndex(i => i.name === i.base));
    if (reason === 'artist') keep = Math.max(0, items.findIndex(i => i.artist !== UNKNOWN_ARTIST && i.artist !== VARIOUS));
    out.push({ id: pairId('alb', items.map(i => i.key)), kind: 'album', sure, reason, items, keep });
  };

  const byArtist = new Map();
  for (const e of L) {
    if (e.A.artist === UNKNOWN_ARTIST) continue;
    const k = norm(e.A.artist);
    if (!byArtist.has(k)) byArtist.set(k, []);
    byArtist.get(k).push(e);
  }
  for (const list of byArtist.values()) {
    const groups = new Map();
    for (const e of list) { if (!groups.has(e.strong)) groups.set(e.strong, []); groups.get(e.strong).push(e); }
    const reps = [];
    for (const g of groups.values()) {
      reps.push(g[0]);
      if (g.length < 2) continue;
      const various = g[0].A.artist === VARIOUS;
      const dset = g.map(e => e.disc).filter(d => d != null);
      if (dset.length) make(g, dset.length === g.length && new Set(dset).size === g.length, 'discs');
      else if (new Set(g.map(e => strongKey(e.edition))).size === 1) make(g, !various && !GENERIC_ALBUM.test(norm(g[0].base)), 'same');
      else make(g, false, 'edition');
    }
    for (let i = 0; i < reps.length; i++) for (let j = i + 1; j < reps.length; j++) if (closeNames(reps[i], reps[j])) make([reps[i], reps[j]], false, 'close');
  }
  // Même titre d'album, mais un côté classé en « Artistes divers ».
  // (Un album sans artiste est traité à part : voir guessAlbumArtist.)
  const byName = new Map();
  for (const e of L) { if (!byName.has(e.strong)) byName.set(e.strong, []); byName.get(e.strong).push(e); }
  for (const g of byName.values()) {
    if (g.length < 2 || g[0].strong.length < 4 || GENERIC_ALBUM.test(norm(g[0].base))) continue;
    const real = g.filter(e => e.A.artist !== UNKNOWN_ARTIST && e.A.artist !== VARIOUS);
    const vague = g.filter(e => e.A.artist === VARIOUS);
    if (vague.length && real.length && new Set(real.map(e => norm(e.A.artist))).size === 1) make([...real, ...vague], false, 'artist');
  }
  return out;
}

// ---------- artistes manquants ----------
const DULL_FOLDER = /^(ma |mes |my )?(musiques?|music|mp3s?|audio|sons?|albums?|artistes?|artists?|divers|autres?|compils?|compilations?|telechargements?|downloads?|itunes|itunes media|a trier|nouveau(x|tes)?|new|cd\s*\d*|dis[ck]\s*\d*|[a-z]|\d+|rock|pop|rap|jazz|blues|metal|classique|electro|techno|reggae|variete.*|chansons?.*|films?|b\.?o\.?|soundtracks?)$/;
const DULL_NAME = /^(\d|annees?\b|the \d|tous?\b|toutes?\b|all\b|hits?\b|rock$|pop$|disco$|funk$|soul$|jazz$|blues$|rap$|reggae$|metal$|electro$|techno$|house$|dance$|zouk$|noel$|christmas|love|ete$|summer)/;
const HEAD_RE = /^(?:the\s+)?(?:very\s+)?(?:best of|greatest hits(?: of)?|essentials?|l['’]essentiel de|le meilleur de|les? meilleurs? de|int[ée]grale(?: de)?|hommage [àa]|tribute to)\s+(.+)$/i;
const TAIL_RE = /^(.+?)[\s:,\-–—]+(?:the\s+)?(?:very\s+)?(?:best of|greatest hits|live (?:at|in|au|aux|[àa]|en)\b.*|unplugged|anthology|anthologie|discograph\w*|l['’]int[ée]grale|int[ée]grale|collection)\b.*$/i;
const clean = s => String(s || '').replace(/_/g, ' ').replace(/[([][^)\]]*[)\]]/g, ' ').replace(/^\s*(?:19|20)\d{2}\s*[-–—.]?\s*/, '').replace(/\s+/g, ' ').replace(/^[\s\-–—]+|[\s\-–—]+$/g, '').trim();

/** Pistes pour un album sans artiste : titre de l'album, dossiers, noms de fichiers, artistes déjà connus. */
export function guessAlbumArtist(A, trackMap, folders, known, rootId, albumsByName = new Map()) {
  const out = new Map();
  const add = (artist, album, score) => {
    artist = clean(artist);
    if (!artist || isUnknownArtist(artist) || isVarious(artist) || DULL_NAME.test(norm(artist)) || DULL_FOLDER.test(norm(artist))) return;
    const k = strongKey(artist);
    const ref = known.get(k);
    if (ref) { artist = ref; score += 10; }
    if (!out.has(k) || out.get(k).score < score) out.set(k, { artist, album: album || out.get(k)?.album || null, score });
  };
  const ts = A.ids.map(id => trackMap.get(id));
  // 1. « Artiste - Titre.mp3 » répété sur presque tous les fichiers
  const left = new Map();
  for (const t of ts) {
    const m = String(t.name || '').replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\s*\d{1,3}(?:\s*[-.)]\s*|\s+)/, '').match(/^(.+?)\s+[-–]\s+.+$/);
    if (m) left.set(m[1], (left.get(m[1]) || 0) + 1);
  }
  for (const [name, n] of left) if (ts.length > 1 && n >= ts.length * 0.8) add(name, null, 5);
  // 2. titre de l'album et nom du dossier
  const folder = folders.get(ts[0].folderId);
  const texts = [ts[0].album, folder && folder.id !== rootId ? folder.name : ''].filter(Boolean);
  for (const raw of new Set(texts)) {
    const isTitle = raw === ts[0].album;
    const s = clean(parseAlbum(raw).base);
    const parts = s.split(/\s+[-–—]\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const l = parts[0], r = parts.slice(1).join(' - ');
      if (known.has(strongKey(r)) && !known.has(strongKey(l))) add(r, isTitle ? l : null, 6);
      else add(l, isTitle ? r : null, 6);
    }
    if (known.has(strongKey(s))) add(s, null, 4);
    if (albumsByName.has(strongKey(s))) add(albumsByName.get(strongKey(s)), null, 7); // album déjà présent ailleurs, avec son artiste
    let m;
    if ((m = s.match(HEAD_RE))) add(m[1], null, 5);
    else if ((m = s.match(TAIL_RE))) add(m[1], null, 4);
    // un artiste déjà présent dans la bibliothèque, cité dans le titre
    const w = tokens(s);
    for (let i = 0; i < w.length; i++) for (let j = i + 1; j <= Math.min(w.length, i + 6); j++) {
      const k = w.slice(i, j).join('');
      if (k.length >= (j - i > 1 ? 4 : 5) && known.has(k)) add(known.get(k), null, 2 + (j - i));
    }
  }
  // 3. dossier parent
  const parent = folder?.parentId && folder.parentId !== rootId ? folders.get(folder.parentId) : null;
  if (parent && ts[0].album) add(parent.name, null, 1);
  return [...out.values()].sort((a, b) => b.score - a.score).slice(0, 3).map(({ artist, album }) => ({ artist, album }));
}

function unknownSuggestions(idx, trackMap, folders, rootId) {
  const known = new Map();
  for (const R of idx.artistList) if (R.name !== UNKNOWN_ARTIST && R.name !== VARIOUS) known.set(strongKey(R.name), R.name);
  const albumsByName = new Map();
  for (const A of idx.albumList) {
    const base = parseAlbum(A.name).base;
    if (A.artist !== UNKNOWN_ARTIST && A.artist !== VARIOUS && trackMap.get(A.ids[0]).album && !GENERIC_ALBUM.test(norm(base))) albumsByName.set(strongKey(base), A.artist);
  }
  const out = [];
  for (const A of idx.albumList) {
    if (A.artist !== UNKNOWN_ARTIST) continue;
    out.push({
      id: 'unk:' + A.key, kind: 'unknown', key: A.key, name: A.name, tracks: A.ids.length, coverKey: A.coverKey,
      folder: folders.get(trackMap.get(A.ids[0]).folderId)?.name || '', guesses: guessAlbumArtist(A, trackMap, folders, known, rootId, albumsByName),
    });
  }
  return out.sort((a, b) => (b.guesses.length > 0) - (a.guesses.length > 0));
}

// ---------- morceaux en double ----------
function duplicateSuggestions(idx, trackMap) {
  const groups = new Map();
  for (const id of idx.songList) {
    const t = trackMap.get(id);
    const { main } = splitFeat(t.artist);
    if (!main || !t.title) continue;
    const k = strongKey(main) + '|' + strongKey(splitFeat(t.title).main) + '|' + strongKey(parseAlbum(t.album).base);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const quality = t => (t.bitrate || 0) * 1e6 + (t.size || 0) / 1e3;
  const byAlbum = new Map();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const rest = g.slice().sort((a, b) => quality(b) - quality(a));
    while (rest.length > 1) {
      const best = rest.shift();
      const same = rest.filter(t => (best.duration && t.duration ? Math.abs(best.duration - t.duration) <= 3
        : (best.track || 0) === (t.track || 0) && (best.disc || 1) === (t.disc || 1)));
      for (const d of same) {
        rest.splice(rest.indexOf(d), 1);
        const k = strongKey(splitFeat(best.artist).main) + '|' + strongKey(parseAlbum(best.album).base);
        if (!byAlbum.has(k)) byAlbum.set(k, { kind: 'dup', album: best.album || '', artist: splitFeat(best.artist).main, coverKey: best.coverKey, pairs: [] });
        byAlbum.get(k).pairs.push({ keep: best.id, hide: d.id });
      }
    }
  }
  return [...byAlbum.values()].map(s => ({ ...s, id: pairId('dup', s.pairs.map(p => p.hide)) }));
}

/** Toutes les propositions, sans celles que l'utilisateur a écartées. */
export function findSuggestions({ idx, tracks, folders, ignored = new Set(), rootId = null }) {
  const keep = l => l.filter(s => !ignored.has(s.id));
  const sureFirst = l => l.sort((a, b) => b.sure - a.sure);
  const unknown = keep(unknownSuggestions(idx, tracks, folders, rootId));
  const artists = sureFirst(keep(artistSuggestions(idx, tracks.values())));
  const albums = sureFirst(keep(albumSuggestions(idx, tracks, folders)));
  const dups = keep(duplicateSuggestions(idx, tracks));
  return { unknown, artists, albums, dups, total: unknown.length + artists.length + albums.length + dups.length };
}
