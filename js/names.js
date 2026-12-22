// Ménestrel — noms d'artistes et d'albums, et corrections faites à la main.
// Module pur (testable sous Node). Les tags lus dans les MP3 ne sont jamais modifiés :
// les corrections sont gardées à part et appliquées par-dessus, donc une nouvelle analyse
// du Drive ne les efface pas.

export const UNKNOWN_ARTIST = 'Artiste inconnu';
export const VARIOUS = 'Artistes divers';
export const NO_ALBUM = 'Sans album';
/** Champs modifiables à la main. */
export const FIELDS = ['title', 'artist', 'albumArtist', 'album', 'track', 'disc', 'year', 'genre'];

export const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const UNKNOWN_RE = /^<?\s*(unknown( artists?)?|artistes? inconnus?|interpretes? inconnus?|inconnue?|sans artiste|no artist)\s*>?$/;
const UNKNOWN_ALBUM_RE = /^<?\s*(unknown album|album inconnu)\b.*$|^(unknown|inconnu|sans album|no album)$/;
const VARIOUS_RE = /^(various( artists?)?|artistes? divers|divers artistes)$/;
const VARIOUS_ALBUM_RE = /^(divers|v\.?\s?a\.?|multi[- ]?interpretes|compilations?)$/;

export const isUnknownArtist = s => { const n = norm(s); return !n || UNKNOWN_RE.test(n); };
export const isVarious = s => VARIOUS_RE.test(norm(s));

/** « Daft Punk feat. Pharrell » -> { main: 'Daft Punk', rest: ' feat. Pharrell' } */
export function splitFeat(s) {
  s = String(s || '');
  const m = s.match(/^(.*?\S)(\s*[([]?\s*\b(?:feat|ft|featuring)\b\.?\s+.+)$/i);
  return m ? { main: m[1], rest: m[2] } : { main: s, rest: '' };
}

/** Nom d'artiste après application des regroupements choisis (aliases : nom normalisé -> nom à afficher). */
export function canonArtist(name, aliases = {}, forAlbum = false) {
  name = String(name || '').trim();
  const n = norm(name);
  if (!n || UNKNOWN_RE.test(n)) return '';
  if (VARIOUS_RE.test(n) || (forAlbum && VARIOUS_ALBUM_RE.test(n))) return VARIOUS;
  if (Object.hasOwn(aliases, n)) return aliases[n];
  const { main, rest } = splitFeat(name);
  if (rest && Object.hasOwn(aliases, norm(main))) return aliases[norm(main)] + rest;
  return name;
}

/** Morceau tel qu'affiché : tags du fichier + corrections à la main + artistes réunis. */
export function effectiveTrack(raw, edit, aliases) {
  const t = { ...raw };
  if (edit) for (const k of FIELDS) if (Object.hasOwn(edit, k)) t[k] = edit[k];
  t.artist = canonArtist(t.artist, aliases);
  t.albumArtist = canonArtist(t.albumArtist, aliases, true);
  if (UNKNOWN_ALBUM_RE.test(norm(t.album))) t.album = '';
  return t;
}

/** Réunit un artiste (nom normalisé) sous un autre nom, sans jamais créer de chaîne ni de boucle. */
export function addAlias(aliases, fromKey, to) {
  const toKey = norm(to);
  if (!fromKey || !toKey) return;
  for (const k of Object.keys(aliases)) if (norm(aliases[k]) === fromKey) aliases[k] = to;
  if (Object.hasOwn(aliases, toKey) && norm(aliases[toKey]) !== toKey) delete aliases[toKey];
  aliases[fromKey] = to;
}

/** Clé d'album : même album + même artiste d'album, ou à défaut même dossier (compilations sans tag). */
export function albumKey(t) {
  const alb = norm(t.album) || '~';
  return 'alb:' + alb + '|' + (t.albumArtist ? norm(t.albumArtist) : 'dir:' + t.folderId);
}

/** Artiste d'un album : tag « artiste de l'album », sinon l'artiste commun aux morceaux (sans les invités). */
export function albumArtistOf(tracks) {
  const aa = tracks.find(t => t.albumArtist);
  if (aa) return aa.albumArtist;
  const seen = new Map();
  for (const t of tracks) {
    if (!t.artist) continue;
    const main = splitFeat(t.artist).main;
    const k = norm(main);
    if (!seen.has(k)) seen.set(k, main);
  }
  if (!seen.size) return UNKNOWN_ARTIST;
  return seen.size === 1 ? [...seen.values()][0] : VARIOUS;
}

/** Entre plusieurs orthographes, préfère la plus fréquente, sauf TOUT EN MAJUSCULES ou tout en minuscules. */
export function bestSpelling(variants) {
  let best = null, top = -1;
  for (const [name, count] of variants) {
    const letters = name.replace(/[^\p{L}]/gu, '');
    const dull = letters.length > 4 && (letters === letters.toUpperCase() || letters === letters.toLowerCase());
    const accents = name.normalize('NFD').length - name.length;
    const score = count * (dull ? 0.1 : 1) + Math.min(accents, 3) * 0.01 + (/^the\s/i.test(name) ? 0.005 : 0);
    if (score > top) { top = score; best = name; }
  }
  return best;
}
