// Ménestrel — mode démo : une fausse bibliothèque (artistes inventés), des pochettes dessinées
// et de courtes mélodies synthétisées, pour essayer l'appli sans compte Google.

const CATALOG = [
  { artist: 'Les Veilleurs de Brume', albums: [
    { name: 'Lanternes', year: 2019, hue: 28, titles: ['Ouverture des lanternes', 'Le vent du nord', 'Chemin de ronde', 'Feu de veille', 'Aube grise'] },
    { name: 'Marée basse', year: 2022, hue: 198, titles: ['Estran', 'Les phares', 'Sel et cendres', 'Retour au port'] },
  ] },
  { artist: 'Orchestre du Lac Gelé', albums: [
    { name: 'Hiver lent', year: 2017, hue: 205, titles: ['Prélude de givre', 'Valse des glaces', 'Nocturne blanc', 'Le dégel'] },
  ] },
  { artist: 'Marin Sauvage', albums: [
    { name: 'Cap au sud', year: 2021, hue: 12, titles: ['Larguer les amarres', 'Alizés', 'Cap au sud', 'Escale à Mindelo', 'Nuit de quart'] },
    { name: 'Escales', year: 2023, hue: 340, titles: ['Valparaíso', 'Les quais', 'Cargo de nuit', 'Dernière escale'] },
  ] },
  { artist: 'Duo Cuivre & Encre', albums: [
    { name: 'Sceaux', year: 2024, hue: 32, titles: ['Cire chaude', 'Le monogramme', 'Encre de seiche', 'Sceau final'] },
  ] },
  { artist: 'Ensemble Parchemin', albums: [
    { name: 'Chroniques', year: 2020, hue: 45, titles: ['Première chronique', 'Le copiste', 'Marges enluminées', 'Palimpseste', 'Colophon'] },
    { name: 'Le Scriptorium', year: 2025, hue: 262, titles: ['Lumière de cloître', 'Plume d\'oie', 'Le grand livre', 'Vêpres'] },
  ] },
];

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildDemo() {
  const tracks = [];
  const folders = [{ id: 'demo-root', name: 'Musique', parentId: null, path: '' }];
  const albums = [];
  const t0 = Date.now();
  CATALOG.forEach((a, ai) => {
    const artistDir = { id: `demo-dir-${ai}`, name: a.artist, parentId: 'demo-root', path: a.artist };
    folders.push(artistDir);
    a.albums.forEach((al, li) => {
      const dir = { id: `demo-dir-${ai}-${li}`, name: al.name, parentId: artistDir.id, path: a.artist + '/' + al.name };
      folders.push(dir);
      const key = `demo:${ai}-${li}`;
      albums.push({ key, ...al, artist: a.artist });
      al.titles.forEach((title, ti) => {
        const id = `demo-${ai}-${li}-${ti}`;
        const r = rng(hash(id))();
        tracks.push({
          id, name: `${String(ti + 1).padStart(2, '0')} - ${title}.mp3`, folderId: dir.id,
          size: 0, modified: '', mime: 'audio/wav', title, artist: a.artist, albumArtist: a.artist,
          album: al.name, track: ti + 1, disc: 1, year: al.year, genre: 'Démo',
          duration: Math.round(18 + r * 16), bitrate: 352, coverKey: key, tagged: true,
          added: t0 - (ai * 7 + li * 3 + ti) * 86400000,
        });
      });
    });
  });
  return { tracks, folders, albums };
}

/** Pochettes dessinées au canevas : { key, full, thumb } */
export async function demoCovers(albums) {
  const out = [];
  for (const al of albums) {
    const make = size => new Promise(resolve => {
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const g = c.getContext('2d');
      const s = size / 512;
      const grd = g.createLinearGradient(0, 0, size, size);
      grd.addColorStop(0, `hsl(${al.hue} 55% 58%)`);
      grd.addColorStop(1, `hsl(${(al.hue + 40) % 360} 50% 24%)`);
      g.fillStyle = grd;
      g.fillRect(0, 0, size, size);
      const r = rng(hash(al.key));
      g.globalAlpha = 0.18;
      for (let i = 0; i < 7; i++) {
        g.beginPath();
        g.arc(r() * size, r() * size, (40 + r() * 170) * s, 0, Math.PI * 2);
        g.fillStyle = i % 2 ? '#fff' : '#000';
        g.fill();
      }
      g.globalAlpha = 0.9;
      g.strokeStyle = 'rgba(255,255,255,.55)';
      g.lineWidth = 3 * s;
      g.beginPath(); g.arc(size / 2, size / 2, 150 * s, 0, Math.PI * 2); g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.font = `600 ${46 * s}px "Iowan Old Style", Palatino, Georgia, serif`;
      g.fillText(al.name, size / 2, size / 2 + 14 * s, 280 * s);
      g.font = `500 ${22 * s}px -apple-system, system-ui, sans-serif`;
      g.globalAlpha = 0.85;
      g.fillText(al.artist.toUpperCase(), size / 2, size - 46 * s, 440 * s);
      c.toBlob(resolve, 'image/jpeg', 0.88);
    });
    out.push({ key: al.key, full: await make(512), thumb: await make(160) });
  }
  return out;
}

/** Courte mélodie (WAV mono 22 kHz) propre à chaque morceau. */
export function demoAudio(track) {
  const sr = 22050;
  const dur = Math.max(6, track.duration || 20);
  const n = Math.floor(sr * dur);
  const mix = new Float32Array(n);
  const rand = rng(hash(track.id));
  const scale = [0, 2, 4, 7, 9, 12, 14];
  const root = 196 * Math.pow(2, Math.floor(rand() * 7) / 12);
  const bpm = 80 + Math.floor(rand() * 40);
  const step = 60 / bpm / 2;
  const pluck = (t0, freq, amp, len, decay) => {
    const s0 = Math.floor(t0 * sr), s1 = Math.min(n, s0 + Math.floor(len * sr));
    const w = 2 * Math.PI * freq / sr;
    for (let i = s0; i < s1; i++) {
      const k = i - s0;
      const env = Math.exp(-decay * k / sr) * Math.min(1, k / 80);
      mix[i] += amp * env * (Math.sin(w * k) + 0.35 * Math.sin(2 * w * k) + 0.12 * Math.sin(3 * w * k));
    }
  };
  const steps = Math.floor(dur / step) - 2;
  let deg = 0;
  for (let s = 0; s < steps; s++) {
    const t = s * step;
    if (rand() < 0.82) {
      deg = Math.max(0, Math.min(scale.length - 1, deg + Math.floor(rand() * 5) - 2));
      pluck(t, root * 2 * Math.pow(2, scale[deg] / 12), 0.28, step * 3, 4.5);
    }
    if (s % 4 === 0) {
      const bass = [0, 7, 5, 9][Math.floor(s / 8) % 4];
      pluck(t, root / 2 * Math.pow(2, bass / 12), 0.42, step * 4, 2.2);
    }
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(mix[i]));
  const gain = peak ? 0.7 / peak : 1;
  const fade = sr * 0.6;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let x = mix[i] * gain;
    if (i < fade) x *= i / fade;
    if (i > n - fade) x *= (n - i) / fade;
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}
