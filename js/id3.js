// Ménestrel — lecture des tags ID3 (v1, v2.2, v2.3, v2.4) et de la durée MPEG.
// Module pur : aucun accès réseau, testable sous Node.

const GENRES = ('Blues|Classic Rock|Country|Dance|Disco|Funk|Grunge|Hip-Hop|Jazz|Metal|New Age|Oldies|Other|Pop|R&B|Rap|Reggae|Rock|Techno|Industrial|' +
  'Alternative|Ska|Death Metal|Pranks|Soundtrack|Euro-Techno|Ambient|Trip-Hop|Vocal|Jazz+Funk|Fusion|Trance|Classical|Instrumental|Acid|House|Game|' +
  'Sound Clip|Gospel|Noise|AlternRock|Bass|Soul|Punk|Space|Meditative|Instrumental Pop|Instrumental Rock|Ethnic|Gothic|Darkwave|Techno-Industrial|' +
  'Electronic|Pop-Folk|Eurodance|Dream|Southern Rock|Comedy|Cult|Gangsta|Top 40|Christian Rap|Pop/Funk|Jungle|Native American|Cabaret|New Wave|' +
  'Psychedelic|Rave|Showtunes|Trailer|Lo-Fi|Tribal|Acid Punk|Acid Jazz|Polka|Retro|Musical|Rock & Roll|Hard Rock').split('|');

const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const ascii = (b, o, n) => { let s = ''; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; };

function unsync(b) {
  const out = new Uint8Array(b.length);
  let j = 0;
  for (let i = 0; i < b.length; i++) {
    out[j++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return out.subarray(0, j);
}

let utf8Fatal = null, cp1252 = null;
try { utf8Fatal = new TextDecoder('utf-8', { fatal: true }); } catch { /* ignoré */ }
try { cp1252 = new TextDecoder('windows-1252'); } catch { /* ignoré */ }
const utf8 = new TextDecoder('utf-8');

function latin1(b) {
  let high = false;
  for (let i = 0; i < b.length; i++) if (b[i] >= 0x80) { high = true; break; }
  if (high) {
    // Beaucoup de MP3 annoncent du Latin-1 mais contiennent de l'UTF-8 : on tente d'abord l'UTF-8 strict.
    if (utf8Fatal) { try { return utf8Fatal.decode(b); } catch { /* pas de l'UTF-8 */ } }
    if (cp1252) return cp1252.decode(b);
  }
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

function utf16(b, littleEndian) {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) {
    s += String.fromCharCode(littleEndian ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
  }
  return s;
}

function decode(enc, b) {
  if (!b.length) return '';
  switch (enc) {
    case 1: {
      if (b[0] === 0xff && b[1] === 0xfe) return utf16(b.subarray(2), true);
      if (b[0] === 0xfe && b[1] === 0xff) return utf16(b.subarray(2), false);
      return utf16(b, true);
    }
    case 2: return utf16(b, false);
    case 3: return utf8.decode(b);
    default: return latin1(b);
  }
}

// Position de fin d'une chaîne terminée par zéro (1 ou 2 octets selon l'encodage).
function findTerminator(b, start, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = start; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i;
    return b.length;
  }
  for (let i = start; i < b.length; i++) if (b[i] === 0) return i;
  return b.length;
}

function textFrame(fd) {
  const enc = fd[0];
  const s = decode(enc, fd.subarray(1));
  // ID3v2.4 : plusieurs valeurs séparées par des zéros.
  return s.split('\u0000').map(x => x.trim()).filter(Boolean).join(' / ');
}

function cleanGenre(g) {
  if (!g) return '';
  g = g.trim();
  const m = g.match(/^\((\d+)\)(.*)$/);
  if (m) return m[2].trim() || GENRES[+m[1]] || '';
  if (/^\d+$/.test(g)) return GENRES[+g] || '';
  if (g === 'RX') return 'Remix';
  if (g === 'CR') return 'Cover';
  return g;
}

const num = s => { const n = parseInt(String(s || '').split('/')[0], 10); return Number.isFinite(n) && n > 0 ? n : null; };

const TEXT_MAP = {
  TIT2: 'title', TT2: 'title',
  TPE1: 'artist', TP1: 'artist',
  TPE2: 'albumArtist', TP2: 'albumArtist',
  TALB: 'album', TAL: 'album',
  TRCK: 'track', TRK: 'track',
  TPOS: 'disc', TPA: 'disc',
  TYER: 'year', TYE: 'year', TDRC: 'year', TDOR: 'origYear',
  TCON: 'genre', TCO: 'genre',
  TCMP: 'compilation', TCP: 'compilation',
};

/** Taille totale de l'étiquette ID3v2 en tête de fichier (en-tête et pied compris), 0 s'il n'y en a pas. */
export function id3v2Size(b) {
  if (!b || b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  if (b[3] < 2 || b[3] > 4) return 0;
  return 10 + syncsafe(b, 6) + ((b[5] & 0x10) ? 10 : 0);
}

/** Analyse une étiquette ID3v2 (les octets peuvent être tronqués : on lit ce qui est disponible). */
export function parseID3v2(b) {
  const out = {};
  if (!id3v2Size(b)) return out;
  const ver = b[3];
  const flags = b[5];
  const size = syncsafe(b, 6);
  let data = b.subarray(10, Math.min(b.length, 10 + size));
  if ((flags & 0x80) && ver < 4) data = unsync(data);
  let pos = 0;
  if (flags & 0x40) {
    if (ver === 3 && data.length >= 4) pos = u32(data, 0) + 4;
    else if (ver === 4 && data.length >= 4) pos = syncsafe(data, 0);
  }
  let pictures = [];
  while (pos < data.length) {
    let id, fsize, fflags = 0, hlen;
    if (ver === 2) {
      if (pos + 6 > data.length) break;
      id = ascii(data, pos, 3);
      fsize = (data[pos + 3] << 16) | (data[pos + 4] << 8) | data[pos + 5];
      hlen = 6;
    } else {
      if (pos + 10 > data.length) break;
      id = ascii(data, pos, 4);
      fsize = ver === 4 ? syncsafe(data, pos + 4) : u32(data, pos + 4);
      fflags = (data[pos + 8] << 8) | data[pos + 9];
      hlen = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break; // remplissage
    const start = pos + hlen;
    const end = start + fsize;
    if (fsize <= 0) { pos = start; continue; }
    if (end > data.length) break; // étiquette tronquée
    let fd = data.subarray(start, end);
    let skip = false;
    if (ver === 4) {
      if (fflags & 0x0040) fd = fd.subarray(1);          // groupe
      if (fflags & 0x000c) skip = true;                  // compressé / chiffré
      if (fflags & 0x0001) fd = fd.subarray(4);          // longueur des données
      if (fflags & 0x0002) fd = unsync(fd);              // désynchronisation par cadre
    } else if (ver === 3) {
      if (fflags & 0x00c0) skip = true;
      if (fflags & 0x0020) fd = fd.subarray(1);
    }
    if (!skip && fd.length) {
      const key = TEXT_MAP[id];
      if (key) {
        const v = textFrame(fd);
        if (v && !out[key]) out[key] = v;
      } else if (id === 'APIC' || id === 'PIC') {
        const pic = parsePicture(fd, id === 'PIC');
        if (pic) pictures.push(pic);
      }
    }
    pos = end;
  }
  if (out.year) { const m = String(out.year).match(/\d{4}/); out.year = m ? +m[0] : null; }
  if (!out.year && out.origYear) { const m = String(out.origYear).match(/\d{4}/); out.year = m ? +m[0] : null; }
  delete out.origYear;
  if (out.track) out.track = num(out.track);
  if (out.disc) out.disc = num(out.disc);
  if (out.genre) out.genre = cleanGenre(out.genre);
  if (out.compilation) out.compilation = out.compilation === '1';
  if (pictures.length) {
    out.picture = pictures.find(p => p.type === 3) || pictures[0];
  }
  return out;
}

function parsePicture(fd, v22) {
  const enc = fd[0];
  let p = 1, mime;
  if (v22) {
    const fmt = ascii(fd, 1, 3).toUpperCase();
    mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
    p = 4;
  } else {
    const z = findTerminator(fd, 1, 0);
    mime = ascii(fd, 1, z - 1).toLowerCase() || 'image/jpeg';
    if (!mime.includes('/')) mime = mime === 'png' ? 'image/png' : 'image/jpeg';
    p = z + 1;
  }
  const type = fd[p];
  p++;
  const z = findTerminator(fd, p, enc);
  p = z + ((enc === 1 || enc === 2) ? 2 : 1);
  if (p >= fd.length) return null;
  const data = fd.subarray(p);
  // Détection par signature, plus fiable que le type annoncé.
  if (data[0] === 0x89 && data[1] === 0x50) mime = 'image/png';
  else if (data[0] === 0xff && data[1] === 0xd8) mime = 'image/jpeg';
  return { mime, type, data };
}

/** Analyse les 128 derniers octets d'un fichier (étiquette ID3v1). */
export function parseID3v1(b) {
  if (!b || b.length < 128) return null;
  const o = b.length - 128;
  if (b[o] !== 0x54 || b[o + 1] !== 0x41 || b[o + 2] !== 0x47) return null;
  const field = (s, n) => latin1(b.subarray(o + s, o + s + n)).replace(/\u0000[\s\S]*$/, '').trim();
  const out = {
    title: field(3, 30),
    artist: field(33, 30),
    album: field(63, 30),
    year: parseInt(field(93, 4), 10) || null,
  };
  if (b[o + 125] === 0 && b[o + 126] !== 0) out.track = b[o + 126];
  const g = b[o + 127];
  if (g < GENRES.length) out.genre = GENRES[g];
  for (const k of Object.keys(out)) if (out[k] === '' || out[k] == null) delete out[k];
  return out;
}

const BITRATES = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function frameHeader(b, i) {
  const b1 = b[i + 1], b2 = b[i + 2], b3 = b[i + 3];
  const ver = (b1 >> 3) & 3;           // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layerBits = (b1 >> 1) & 3;     // 1 = Layer III, 2 = II, 3 = I
  if (ver === 1 || layerBits === 0) return null;
  const layer = 4 - layerBits;
  const bi = b2 >> 4, si = (b2 >> 2) & 3;
  if (bi === 0 || bi === 15 || si === 3) return null;
  const table = ver === 3 ? BITRATES['1-' + layer] : BITRATES[layer === 1 ? '2-1' : '2-2'];
  const bitrate = table[bi];
  const sampleRate = SAMPLE_RATES[ver][si];
  const padding = (b2 >> 1) & 1;
  const mono = (b3 >> 6) === 3;
  const spf = layer === 1 ? 384 : (layer === 2 ? 1152 : (ver === 3 ? 1152 : 576));
  const frameLen = layer === 1
    ? Math.floor((12 * bitrate * 1000) / sampleRate + padding) * 4
    : Math.floor((spf / 8) * bitrate * 1000 / sampleRate) + padding;
  return { ver, layer, bitrate, sampleRate, mono, spf, frameLen };
}

/**
 * Durée et débit d'un MP3 à partir des premiers octets (b commence au début du fichier).
 * from : position où commence l'audio (après l'étiquette ID3v2).
 */
export function mpegInfo(b, from, fileSize, hasV1 = false) {
  const limit = Math.min(b.length - 4, from + 65536);
  for (let i = from; i < limit; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const h = frameHeader(b, i);
    if (!h || h.frameLen < 24) continue;
    const nxt = i + h.frameLen;
    if (nxt + 1 < b.length && !(b[nxt] === 0xff && (b[nxt + 1] & 0xe0) === 0xe0)) continue;
    const side = h.ver === 3 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17);
    const xo = i + 4 + side;
    if (xo + 12 <= b.length) {
      const tag = ascii(b, xo, 4);
      if ((tag === 'Xing' || tag === 'Info') && (u32(b, xo + 4) & 1)) {
        const frames = u32(b, xo + 8);
        const duration = frames * h.spf / h.sampleRate;
        const audioBytes = fileSize ? fileSize - i - (hasV1 ? 128 : 0) : 0;
        return { duration, bitrate: duration && audioBytes ? Math.round(audioBytes * 8 / duration / 1000) : h.bitrate, sampleRate: h.sampleRate, vbr: tag === 'Xing' };
      }
    }
    const vo = i + 4 + 32;
    if (vo + 18 <= b.length && ascii(b, vo, 4) === 'VBRI') {
      const frames = u32(b, vo + 14);
      const duration = frames * h.spf / h.sampleRate;
      return { duration, bitrate: h.bitrate, sampleRate: h.sampleRate, vbr: true };
    }
    if (!fileSize) return { duration: null, bitrate: h.bitrate, sampleRate: h.sampleRate, vbr: false };
    const audioBytes = fileSize - i - (hasV1 ? 128 : 0);
    return { duration: audioBytes * 8 / (h.bitrate * 1000), bitrate: h.bitrate, sampleRate: h.sampleRate, vbr: false };
  }
  return null;
}

/** Devine titre / artiste / album / numéro à partir du nom de fichier et du chemin des dossiers. */
export function guessFromPath(name, folderPath) {
  let base = String(name || '').replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  let track = null;
  const m = base.match(/^(\d{1,3})(?:\s*[-.)]\s*|\s+)(.+)$/);
  if (m) { track = +m[1]; base = m[2]; }
  let artist = '', title = base;
  const parts = base.split(/\s+[-–]\s+/);
  if (parts.length >= 2) { artist = parts[0].trim(); title = parts.slice(1).join(' - ').trim(); }
  const segs = folderPath ? folderPath.split('/').filter(Boolean) : [];
  const album = segs.length ? segs[segs.length - 1] : '';
  if (!artist && segs.length >= 2) artist = segs[segs.length - 2];
  return { title: title || base, artist, album, track };
}
