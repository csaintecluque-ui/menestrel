// Ménestrel — égaliseur 10 bandes.
// Sur iPhone, brancher le son sur le moteur audio du navigateur en direct coupe la lecture
// écran verrouillé. On égalise donc le morceau AVANT de le jouer (rendu hors ligne), et le
// lecteur lit un fichier audio ordinaire : la lecture en arrière-plan reste intacte.

export const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const BAND_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
export const MAX_DB = 12;

export const PRESETS = {
  plat:       { name: 'Plat',          gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  rock:       { name: 'Rock',          gains: [5, 4, 3, 1, -1, -1, 1, 3, 4, 5] },
  metal:      { name: 'Métal',         gains: [6, 5, 2, 0, -2, -1, 2, 4, 5, 5] },
  pop:        { name: 'Pop',           gains: [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2] },
  jazz:       { name: 'Jazz & blues',  gains: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3] },
  classique:  { name: 'Classique',     gains: [4, 3, 2, 1, -1, -1, 0, 2, 3, 4] },
  electro:    { name: 'Électro',       gains: [6, 5, 2, 0, -2, 1, 0, 2, 4, 5] },
  hiphop:     { name: 'Hip-hop & R&B', gains: [6, 5, 3, 1, -1, -1, 1, 0, 2, 3] },
  acoustique: { name: 'Acoustique',    gains: [3, 2, 1, 1, 2, 2, 3, 3, 2, 1] },
  voix:       { name: 'Voix',          gains: [-3, -2, -1, 1, 3, 4, 4, 3, 1, 0] },
  basses:     { name: 'Basses +',      gains: [7, 6, 4, 2, 0, 0, 0, 0, 0, 0] },
  aigus:      { name: 'Aigus +',       gains: [0, 0, 0, 0, 0, 1, 3, 5, 6, 7] },
};
export const PERSO = 'perso';

// Genre (tag ID3) -> préréglage. L'ordre compte : la première règle qui correspond gagne.
const RULES = [
  [/classic rock|rock classique|southern rock|rock'?n'?roll|rock & roll/, 'rock'],
  [/metal|hard ?rock|heavy|thrash|grindcore/, 'metal'],
  [/hip.?hop|\brap\b|\btrap\b|r&b|\brnb\b|r'n'b|\bsoul\b|\bfunk|reggaeton|\bdrill\b|\bgrime\b|urban/, 'hiphop'],
  [/electro|techno|\bhouse\b|trance|\bdance|\bedm\b|dubstep|drum.?(and|&|n).?bass|\bdnb\b|synth|disco|\bclub\b|ambient|chill|lo.?fi|downtempo|trip.?hop/, 'electro'],
  [/classique|classical|\bclassic\b|opera|baroque|orchest|symphon|musique de chambre|chamber|soundtrack|bande originale|\bost\b|\bfilm\b|\bscore\b|piano solo|contemporain/, 'classique'],
  [/jazz|blues|swing|bossa|lounge|big band/, 'jazz'],
  [/folk|acoust|country|bluegrass|celti|\bworld\b|musique du monde|unplugged|guitare/, 'acoustique'],
  [/podcast|audiobook|livre audio|spoken|speech|\bparole|\bcontes?\b|humou?r|comedy|sketch/, 'voix'],
  [/rock|punk|grunge|alternati|indie|garage|new wave|\bemo\b|\bska\b|reggae/, 'rock'],
  [/\bpop|britpop|variete|chanson|francaise|french|top 40|latin|schlager/, 'pop'],
];
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

export function presetForGenre(genre) {
  const g = norm(genre);
  if (!g) return null;
  for (const [re, id] of RULES) if (re.test(g)) return id;
  return null;
}

export const isFlat = gains => !gains || gains.every(g => Math.abs(g) < 0.05);

function encodeWav(buf) {
  const ch = buf.numberOfChannels, n = buf.length, sr = buf.sampleRate;
  const data = new Int16Array(n * ch);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
  // Anti-saturation : on ne baisse le volume que si le morceau égalisé dépasse le maximum.
  let peak = 0;
  for (const d of chans) for (let i = 0; i < n; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > peak) peak = a; }
  const scale = peak > 0.98 ? 0.98 / peak : 1;
  for (let i = 0, k = 0; i < n; i++) {
    for (let c = 0; c < ch; c++, k++) {
      let x = chans[c][i] * scale;
      x = x < -1 ? -1 : x > 1 ? 1 : x;
      data[k] = x < 0 ? x * 32768 : x * 32767;
    }
  }
  const head = new DataView(new ArrayBuffer(44));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) head.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); head.setUint32(4, 36 + data.byteLength, true); w(8, 'WAVE'); w(12, 'fmt ');
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, ch, true);
  head.setUint32(24, sr, true); head.setUint32(28, sr * ch * 2, true); head.setUint16(32, ch * 2, true); head.setUint16(34, 16, true);
  w(36, 'data'); head.setUint32(40, data.byteLength, true);
  return new Blob([head.buffer, data.buffer], { type: 'audio/wav' });
}

/**
 * Applique l'égalisation à un fichier audio et renvoie un WAV prêt à lire.
 * Les morceaux de plus de 20 minutes sont laissés tels quels (mémoire du téléphone).
 */
export async function applyEQ(blob, gains, { maxSeconds = 1200 } = {}) {
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC || isFlat(gains)) return blob;
  const probe = new AC(2, 1, 44100);
  const src = await probe.decodeAudioData(await blob.arrayBuffer());
  if (src.duration > maxSeconds) return blob;
  const ctx = new AC(src.numberOfChannels, src.length, src.sampleRate);
  const node = ctx.createBufferSource();
  node.buffer = src;
  let last = node;
  BANDS.forEach((f, i) => {
    const b = ctx.createBiquadFilter();
    b.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
    b.frequency.value = f;
    b.Q.value = 1.41;
    b.gain.value = Math.max(-MAX_DB, Math.min(MAX_DB, gains[i] || 0));
    last.connect(b);
    last = b;
  });
  last.connect(ctx.destination);
  node.start();
  const out = await ctx.startRendering();
  return encodeWav(out);
}
