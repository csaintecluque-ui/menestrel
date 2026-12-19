// Ménestrel — accès à l'API Google Drive (lecture seule).
import { getToken, markExpired } from './auth.js';

const API = 'https://www.googleapis.com/drive/v3';
export const FOLDER = 'application/vnd.google-apps.folder';

export class AuthError extends Error {
  constructor() { super('Session Google expirée'); this.name = 'AuthError'; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function request(url, opts = {}) {
  let res;
  for (let attempt = 0; attempt < 5; attempt++) {
    const token = getToken();
    if (!token) throw new AuthError();
    const headers = Object.assign({ Authorization: 'Bearer ' + token }, opts.headers || {});
    res = await fetch(url, { ...opts, headers });
    if (res.status === 401) { markExpired(); throw new AuthError(); }
    let retry = res.status === 429 || res.status >= 500;
    if (res.status === 403) {
      const txt = await res.clone().text().catch(() => '');
      retry = /rate|quota|userRateLimit/i.test(txt);
    }
    if (!retry) break;
    await sleep(400 * 2 ** attempt + Math.random() * 300);
  }
  if (!res.ok) {
    let msg = 'Drive ' + res.status;
    try { msg += ' : ' + (await res.json()).error.message; } catch { /* ignoré */ }
    throw new Error(msg);
  }
  return res;
}

export async function about() {
  const r = await request(`${API}/about?fields=user(displayName,emailAddress,photoLink)`);
  return (await r.json()).user;
}

export async function getMeta(id) {
  const r = await request(`${API}/files/${encodeURIComponent(id)}?fields=id,name,mimeType&supportsAllDrives=true`);
  return r.json();
}

/** Contenu direct d'un dossier (toutes les pages). */
export async function listChildren(folderId, { foldersOnly = false } = {}) {
  const out = [];
  let pageToken = null;
  let q = `'${folderId}' in parents and trashed = false`;
  if (foldersOnly) q += ` and mimeType = '${FOLDER}'`;
  do {
    const params = new URLSearchParams({
      q,
      pageSize: '1000',
      fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime)',
      orderBy: 'folder,name_natural',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const r = await request(`${API}/files?${params}`);
    const j = await r.json();
    out.push(...(j.files || []));
    pageToken = j.nextPageToken || null;
  } while (pageToken);
  return out;
}

/** Une plage d'octets d'un fichier (pour lire les tags sans tout télécharger). */
export async function fetchRange(id, start, end) {
  const r = await request(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, {
    headers: { Range: `bytes=${start}-${end}` },
  });
  return new Uint8Array(await r.arrayBuffer());
}

/** Fichier complet, avec suivi de progression. */
export async function fetchFile(id, { onProgress, signal, size = 0, type } = {}) {
  const r = await request(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { signal });
  const total = Number(r.headers.get('content-length')) || size || 0;
  const mime = type || r.headers.get('content-type') || 'audio/mpeg';
  if (!r.body || !onProgress) return new Blob([await r.arrayBuffer()], { type: mime });
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got, total);
  }
  return new Blob(chunks, { type: mime });
}
