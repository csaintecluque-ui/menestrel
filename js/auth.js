// Ménestrel — connexion Google par redirection (flux « implicite »).
// Pourquoi la redirection plutôt qu'une fenêtre surgissante : sur iPhone, une appli installée
// sur l'écran d'accueil gère mal les fenêtres surgissantes. Le jeton reste uniquement sur l'appareil.
import { GOOGLE_CLIENT_ID } from './config.js';
import { ls } from './store.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const K = {
  token: 'menestrel.token',
  state: 'menestrel.oauthState',
  hint: 'menestrel.loginHint',
  clientId: 'menestrel.clientId',
  silent: 'menestrel.silentAttempt',
  everLogged: 'menestrel.everLogged',
};

export function clientId() {
  return (GOOGLE_CLIENT_ID || ls.get(K.clientId) || '').trim();
}
export function clientIdFromConfig() { return !!GOOGLE_CLIENT_ID; }
export function setClientId(id) { ls.set(K.clientId, String(id || '').trim()); }

export function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

/** À appeler au démarrage : récupère le jeton renvoyé par Google dans l'adresse. */
export function handleRedirect() {
  if (!location.hash || location.hash.length < 2) return null;
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('access_token') && !p.has('error')) return null;
  const expected = ls.get(K.state);
  const silent = ls.get(K.silent) === 'pending';
  history.replaceState(null, '', location.pathname + location.search);
  ls.remove(K.state);
  if (silent) ls.set(K.silent, String(Date.now()));
  if (p.has('error')) return { error: p.get('error'), silent };
  if (!expected || p.get('state') !== expected) return { error: 'state_mismatch', silent };
  const seconds = parseInt(p.get('expires_in') || '3600', 10);
  const token = { access: p.get('access_token'), exp: Date.now() + Math.max(60, seconds - 60) * 1000, id: Math.random().toString(36).slice(2) };
  ls.set(K.token, JSON.stringify(token));
  ls.set(K.everLogged, '1');
  return { ok: true, silent };
}

function readToken() {
  try { return JSON.parse(ls.get(K.token) || 'null'); } catch { return null; }
}
export function getToken() {
  const t = readToken();
  return t && t.exp > Date.now() ? t.access : null;
}
export function tokenId() { return readToken()?.id || null; }
export function tokenExpiresIn() {
  const t = readToken();
  return t ? Math.max(0, t.exp - Date.now()) : 0;
}
export function hasEverLoggedIn() { return ls.get(K.everLogged) === '1'; }
export function setLoginHint(email) { if (email) ls.set(K.hint, email); }
export function markExpired() { ls.remove(K.token); }

/** Une tentative silencieuse a-t-elle échoué il y a peu ? (évite les boucles de redirection) */
export function silentRecentlyTried(ms = 10 * 60 * 1000) {
  const v = ls.get(K.silent);
  if (!v || v === 'pending') return false;
  return Date.now() - Number(v) < ms;
}

export function login({ silent = false, chooseAccount = false } = {}) {
  const cid = clientId();
  if (!cid) throw new Error('Identifiant client Google manquant');
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  ls.set(K.state, state);
  const params = new URLSearchParams({
    client_id: cid,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'true',
    state,
  });
  const hint = ls.get(K.hint);
  if (hint && !chooseAccount) params.set('login_hint', hint);
  if (silent) { params.set('prompt', 'none'); ls.set(K.silent, 'pending'); }
  else if (chooseAccount) params.set('prompt', 'select_account');
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
}

export function logout() {
  const t = getToken();
  if (t) {
    fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST', mode: 'no-cors',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=' + encodeURIComponent(t),
    }).catch(() => {});
  }
  for (const k of [K.token, K.hint, K.everLogged, K.silent, K.state]) ls.remove(k);
}
