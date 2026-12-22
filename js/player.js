// Ménestrel — moteur de lecture : file d'attente, préchargement, enchaînement, écran verrouillé.
// Principe clé pour l'iPhone : le morceau suivant est déjà téléchargé en mémoire avant la fin du
// morceau en cours, pour que l'enchaînement se fasse sans attendre le réseau (écran verrouillé).

function silentWav() {
  const sr = 8000, n = 800;
  const b = new DataView(new ArrayBuffer(44 + n * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) b.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, sr, true); b.setUint32(28, sr * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true);
  w(36, 'data'); b.setUint32(40, n * 2, true);
  let s = '';
  const u = new Uint8Array(b.buffer);
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return 'data:audio/wav;base64,' + btoa(s);
}
const SILENT = silentWav();

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Player extends EventTarget {
  constructor(audio, { getBlob, getTrack, getArtwork }) {
    super();
    this.audio = audio;
    this.getBlob = getBlob;
    this.getTrack = getTrack;
    this.getArtwork = getArtwork;
    this.queue = [];
    this.original = null;
    this.index = -1;
    this.shuffle = false;
    this.repeat = 'off';
    this.context = '';
    this.urls = new Map();
    this.inflight = new Map();
    this.ctrls = new Map();
    this.loading = false;
    this.loadProgress = 0;
    this.loadSeq = 0;
    this.pendingSeek = null;
    this.resumeAt = 0;
    this.stopAfterCurrent = false;
    this.unlocked = false;
    this.prefetchDepth = 2;
    this._lastPos = 0;

    audio.addEventListener('ended', () => this._onEnded());
    audio.addEventListener('loadedmetadata', () => {
      if (this._isSilent()) return;
      if (this.pendingSeek != null) {
        try { audio.currentTime = this.pendingSeek; } catch { /* ignoré */ }
        this.pendingSeek = null;
      }
      this.emit('duration', { id: this.current, duration: audio.duration });
    });
    for (const ev of ['play', 'playing', 'pause', 'waiting']) {
      audio.addEventListener(ev, () => {
        if (this._isSilent()) return;
        if (ev === 'playing') { this._setupMediaSession(); this._positionState(); }
        if (navigator.mediaSession) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
        this.emit('state');
      });
    }
    audio.addEventListener('timeupdate', () => {
      if (this._isSilent()) return;
      this.emit('time');
      const now = Date.now();
      if (this.hasSource && now - this._lastPos > 4000) { this._lastPos = now; this._positionState(); }
    });
    audio.addEventListener('error', () => {
      if (this._isSilent() || !audio.src) return;
      this.emit('mediaerror', { id: this.current, code: audio.error?.code });
    });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _isSilent() { return this.audio.src === SILENT; }
  get current() { return this.index >= 0 ? this.queue[this.index] ?? null : null; }
  get playing() { return !this.audio.paused && !this.audio.ended && !this._isSilent(); }
  get hasSource() { return !!this.audio.src && !this._isSilent() && this.urls.get(this.current) === this.audio.src; }
  get position() { return this.hasSource ? this.audio.currentTime : this.resumeAt; }
  get duration() {
    if (this.hasSource && Number.isFinite(this.audio.duration)) return this.audio.duration;
    return this.getTrack(this.current)?.duration || 0;
  }

  /** À appeler pendant un geste (toucher) avant toute lecture qui attend le réseau. */
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    const a = this.audio;
    if (this.hasSource) return;
    a.src = SILENT;
    const p = a.play();
    if (p) p.then(() => { if (this._isSilent()) a.pause(); }).catch(() => { this.unlocked = false; });
  }

  setQueue(ids, start = 0, { shuffle = this.shuffle, autoplay = true, context = '' } = {}) {
    if (!ids.length) return;
    this.context = context;
    start = Math.max(0, Math.min(start, ids.length - 1));
    if (shuffle) {
      this.original = ids.slice();
      const first = ids[start];
      const rest = shuffled(ids.filter((_, i) => i !== start));
      this.queue = [first, ...rest];
      start = 0;
    } else {
      this.original = null;
      this.queue = ids.slice();
    }
    this.shuffle = !!shuffle;
    this.emit('queue');
    this._load(start, autoplay);
  }

  async _load(i, autoplay, startAt = 0) {
    if (i < 0 || i >= this.queue.length) return;
    const seq = ++this.loadSeq;
    this.index = i;
    const id = this.queue[i];
    this.resumeAt = startAt || 0;
    this.emit('track', { id });
    this._updateMediaSession();
    const a = this.audio;
    let url = this.urls.get(id);
    if (!url) {
      // Écran verrouillé : on laisse jouer le morceau en cours pendant le chargement du suivant.
      // Si on le mettait en pause, iOS endormirait l'appli avant la fin du téléchargement.
      if (!this._isSilent() && !(document.hidden && autoplay && !a.paused)) a.pause();
      this.loading = true;
      this.loadProgress = 0;
      this.emit('loading');
      try {
        const blob = await this._fetch(id, (got, total) => {
          if (seq !== this.loadSeq) return;
          this.loadProgress = total ? got / total : 0;
          this.emit('loading');
        });
        if (seq !== this.loadSeq) return;
        url = this.urls.get(id) || URL.createObjectURL(blob);
        this.urls.set(id, url);
      } catch (error) {
        if (seq !== this.loadSeq) return;
        this.loading = false;
        this.emit('loading');
        this.emit('loaderror', { id, error });
        if (!this.loading) a.pause(); // sauf si l'appli est déjà passée à un morceau disponible
        return;
      }
      this.loading = false;
      this.emit('loading');
    }
    this.pendingSeek = startAt > 0 ? startAt : null;
    a.src = url;
    if (autoplay) {
      const p = a.play();
      if (p) p.catch(error => { if (seq === this.loadSeq) this.emit('playblocked', { error }); });
    }
    this._gc();
    clearTimeout(this._pfTimer);
    this._pfTimer = setTimeout(() => this._prefetch(), 1200);
  }

  _fetch(id, onProgress) {
    if (this.inflight.has(id)) return this.inflight.get(id);
    const ctrl = new AbortController();
    this.ctrls.set(id, ctrl);
    const p = this.getBlob(id, { onProgress, signal: ctrl.signal })
      .finally(() => { this.inflight.delete(id); this.ctrls.delete(id); });
    this.inflight.set(id, p);
    return p;
  }

  upcoming(n = this.prefetchDepth) {
    const out = [];
    const len = this.queue.length;
    for (let k = 1; k <= n && k < len; k++) {
      let j = this.index + k;
      if (j >= len) { if (this.repeat === 'all') j -= len; else break; }
      out.push(this.queue[j]);
    }
    return out;
  }

  _keep() {
    const s = new Set(this.upcoming());
    if (this.current) s.add(this.current);
    if (this.index > 0) s.add(this.queue[this.index - 1]);
    return s;
  }

  _gc() {
    const keep = this._keep();
    for (const [id, u] of this.urls) {
      if (!keep.has(id) && u !== this.audio.src) { URL.revokeObjectURL(u); this.urls.delete(id); }
    }
    for (const [id, c] of this.ctrls) if (!keep.has(id)) c.abort();
  }

  async _prefetch() {
    if (this._prefetching) return;
    this._prefetching = true;
    try {
      for (const id of this.upcoming()) {
        if (this.urls.has(id)) continue;
        try {
          const blob = await this._fetch(id);
          if (!this.urls.has(id) && this._keep().has(id)) this.urls.set(id, URL.createObjectURL(blob));
        } catch (error) {
          if (error?.name !== 'AbortError') this.emit('prefetcherror', { id, error });
          break;
        }
      }
    } finally {
      this._prefetching = false;
    }
  }

  _onEnded() {
    if (this._isSilent() || this.loading) return;
    if (this.stopAfterCurrent) { this.stopAfterCurrent = false; this.emit('sleepdone'); return; }
    if (this.repeat === 'one') { this.audio.currentTime = 0; this.audio.play().catch(() => {}); return; }
    const n = this.index + 1;
    if (n < this.queue.length) this._load(n, true);
    else if (this.repeat === 'all' && this.queue.length) this._load(0, true);
    else this.emit('queueend');
  }

  play() {
    if (!this.current || this.loading) return;
    if (this.hasSource) { this.audio.play().catch(error => this.emit('playblocked', { error })); }
    else { this.unlock(); this._load(this.index, true, this.resumeAt); }
  }
  pause() { this.audio.pause(); }
  toggle() { if (this.playing) this.pause(); else this.play(); }

  next() {
    if (!this.queue.length) return;
    this.unlock();
    let n = this.index + 1;
    if (n >= this.queue.length) n = 0;
    this._load(n, true);
  }
  prev() {
    if (!this.queue.length) return;
    if (this.position > 3) { this.seek(0); return; }
    this.unlock();
    let n = this.index - 1;
    if (n < 0) n = this.repeat === 'all' ? this.queue.length - 1 : 0;
    this._load(n, true);
  }
  jumpTo(i) { this.unlock(); this._load(i, true); }

  seek(t) {
    t = Math.max(0, t);
    if (this.hasSource) { try { this.audio.currentTime = t; } catch { /* ignoré */ } this._positionState(); }
    else this.resumeAt = t;
    this.emit('time');
  }

  playNext(ids) {
    if (!this.queue.length) { this.setQueue(ids, 0, { shuffle: false }); return; }
    this.queue.splice(this.index + 1, 0, ...ids);
    if (this.original) this.original.push(...ids);
    this.emit('queue');
    this._prefetchSoon();
  }
  addToQueue(ids) {
    if (!this.queue.length) { this.setQueue(ids, 0, { shuffle: false }); return; }
    this.queue.push(...ids);
    if (this.original) this.original.push(...ids);
    this.emit('queue');
    this._prefetchSoon();
  }
  removeAt(i) {
    if (i < 0 || i >= this.queue.length) return;
    const [id] = this.queue.splice(i, 1);
    if (this.original) { const k = this.original.indexOf(id); if (k >= 0) this.original.splice(k, 1); }
    if (i < this.index) this.index--;
    else if (i === this.index) {
      if (!this.queue.length) { this.clear(); return; }
      const wasPlaying = this.playing;
      this._load(Math.min(i, this.queue.length - 1), wasPlaying);
    }
    this.emit('queue');
    this._prefetchSoon();
  }
  clear() {
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
    for (const c of this.ctrls.values()) c.abort();
    this.queue = []; this.original = null; this.index = -1; this.resumeAt = 0;
    if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    this.emit('queue'); this.emit('track', { id: null }); this.emit('state');
  }
  /** Réglages du son changés : on refait le morceau en cours (même position) et ceux préchargés. */
  async reprocess() {
    for (const [id, u] of this.urls) if (id !== this.current) { URL.revokeObjectURL(u); this.urls.delete(id); }
    for (const [id, c] of this.ctrls) if (id !== this.current) c.abort();
    if (!this.hasSource || this.loading) { this._prefetchSoon(); return; }
    const id = this.current, seq = this.loadSeq, a = this.audio;
    let blob;
    try { blob = await this.getBlob(id, {}); } catch { return; }
    if (seq !== this.loadSeq || this.current !== id) return;
    const wasPlaying = this.playing;
    const old = this.urls.get(id);
    const url = URL.createObjectURL(blob);
    this.urls.set(id, url);
    this.pendingSeek = a.currentTime;
    a.src = url;
    if (wasPlaying) a.play().catch(() => {});
    if (old) URL.revokeObjectURL(old);
    this._prefetchSoon();
  }
  _prefetchSoon() { this._gc(); clearTimeout(this._pfTimer); this._pfTimer = setTimeout(() => this._prefetch(), 600); }

  setShuffle(on) {
    on = !!on;
    if (on === this.shuffle) return;
    const cur = this.current;
    if (on) {
      this.original = this.queue.slice();
      const rest = shuffled(this.queue.filter((_, i) => i !== this.index));
      this.queue = cur ? [cur, ...rest] : rest;
      this.index = cur ? 0 : -1;
    } else if (this.original) {
      this.queue = this.original;
      this.original = null;
      this.index = Math.max(0, this.queue.indexOf(cur));
    }
    this.shuffle = on;
    this.emit('queue');
    this._prefetchSoon();
  }
  cycleRepeat() {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    this.emit('queue');
    return this.repeat;
  }

  getState() {
    return {
      queue: this.queue, original: this.original, index: this.index, shuffle: this.shuffle,
      repeat: this.repeat, position: this.position, context: this.context,
    };
  }
  restore(st, exists = () => true) {
    if (!st || !Array.isArray(st.queue) || !st.queue.length) return false;
    const cur = st.queue[st.index];
    this.queue = st.queue.filter(exists);
    if (!this.queue.length) { this.queue = []; return false; }
    this.original = Array.isArray(st.original) ? st.original.filter(exists) : null;
    this.index = Math.max(0, this.queue.indexOf(cur));
    this.resumeAt = this.queue[this.index] === cur ? (st.position || 0) : 0;
    this.shuffle = !!st.shuffle;
    this.repeat = ['off', 'all', 'one'].includes(st.repeat) ? st.repeat : 'off';
    this.context = st.context || '';
    this.emit('queue'); this.emit('track', { id: this.current });
    this._updateMediaSession();
    return true;
  }

  /**
   * Boutons de l'écran verrouillé et du centre de contrôle.
   * iOS ignore ces réglages tant qu'aucun son ne joue vraiment, et affiche alors ses boutons ±10 s.
   * On les déclare donc à chaque début de lecture (événement « playing »), jamais au lancement,
   * en retirant explicitement les sauts de 10 s pour laisser la place à précédent / suivant.
   */
  _setupMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const h = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* non pris en charge */ } };
    h('seekbackward', null);
    h('seekforward', null);
    h('previoustrack', () => this.prev());
    h('nexttrack', () => this.next());
    h('play', () => this.play());
    h('pause', () => this.pause());
    h('seekto', d => { if (d && d.seekTime != null) this.seek(d.seekTime); });
  }
  _updateMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata === 'undefined') return;
    const t = this.getTrack(this.current);
    if (!t) return;
    const art = this.getArtwork(t);
    try {
      ms.metadata = new MediaMetadata({
        title: t.title || t.name,
        artist: t.artist || '',
        album: t.album || '',
        artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
    } catch { /* ignoré */ }
  }
  refreshMetadata() { this._updateMediaSession(); }
  _positionState() {
    const ms = navigator.mediaSession;
    const a = this.audio;
    if (!ms?.setPositionState || !Number.isFinite(a.duration) || a.duration <= 0) return;
    try { ms.setPositionState({ duration: a.duration, playbackRate: a.playbackRate || 1, position: Math.min(a.currentTime, a.duration) }); } catch { /* ignoré */ }
  }
}
