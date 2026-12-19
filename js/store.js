// Ménestrel — accès sûr au localStorage (certains contextes l'interdisent : on retombe sur la mémoire).
const mem = new Map();
export const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return mem.has(k) ? mem.get(k) : null; } },
  set(k, v) { try { localStorage.setItem(k, String(v)); } catch { mem.set(k, String(v)); } },
  remove(k) { try { localStorage.removeItem(k); } catch { mem.delete(k); } },
};
