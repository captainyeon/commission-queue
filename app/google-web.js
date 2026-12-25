// Built by build-web.py from google.js and google-web-part.js. Change those, not this.
(() => {
const disk = (() => {
  const mem = {}; let db, last = Promise.resolve();
  const tx = (mode, f) => new Promise((res, rej) => { const t = db.transaction('files', mode), q = f(t.objectStore('files')); t.oncomplete = () => res(q.result); t.onerror = t.onabort = () => rej(t.error); });
  return {
    async load() {
      try {
        db = await new Promise((res, rej) => { const q = indexedDB.open('commer.google', 1); q.onupgradeneeded = () => q.result.createObjectStore('files'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
        const k = await tx('readonly', s => s.getAllKeys()), v = await tx('readonly', s => s.getAll()); k.forEach((x, i) => mem[x] = v[i]);
      } catch (e) { db = null; }
    },
    readFileSync: f => { if (!(f in mem)) throw new Error('missing'); return mem[f]; },
    writeFileSync: (f, v) => { mem[f] = v; },
    renameSync: (a, b) => { mem[b] = mem[a]; delete mem[a]; const v = mem[b]; if (db) last = last.then(() => tx('readwrite', s => s.put(v, b))).catch(() => {}); },
    settled: () => last,
  };
})();
const module = {}, require = n => ({ fs: disk, path: { join: (...a) => a.filter(Boolean).join('/') }, crypto: window.crypto, http: {} })[n];
// Google sign-in and sync for the standalone app. No Electron in here, so it can be tested with plain Node.
// Everything is kept in the hidden "app data" folder of the user's own Google Drive (scope drive.appdata):
//   state-<device>.json  every entry this copy knows, as { id: { t: time changed, v: entry, or null once deleted } }.
//                        Each copy writes only its own file and reads the others, so two copies never overwrite each other.
//   img-<id>             one image
const fs = require('fs'), path = require('path');

const SCOPE = 'openid email https://www.googleapis.com/auth/drive.appdata';
const URLS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', revoke: 'https://oauth2.googleapis.com/revoke',
  files: 'https://www.googleapis.com/drive/v3/files', upload: 'https://www.googleapis.com/upload/drive/v3/files',
};
const b64u = b => Buffer.from(b).toString('base64url');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const page = (title, text) => `<!doctype html><meta charset="utf-8"><title>Commission Queue</title><body style="font:18px system-ui;display:grid;place-items:center;height:90vh;background:#f5f3fb;color:#3b3552;text-align:center"><div><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`;

class Google {
  // d.client: { client_id, client_secret } built into the app, so people only have to click Sign in.
  // d: { client?, dir, fetch, openExternal, encrypt, decrypt, onDocs, onStatus, urls?, pushDelay? }
  constructor(d) {
    this.d = d; this.urls = { ...URLS, ...d.urls };
    this.cfgFile = path.join(d.dir, 'google.json'); this.mapFile = path.join(d.dir, 'google-sync.json');
    this.cfg = this.read(this.cfgFile) || {};
    if (!this.cfg.device) { this.cfg.device = crypto.randomUUID(); this.saveCfg(); }
    const m = this.read(this.mapFile);
    this.map = m?.docs || {}; this.mapAccount = m?.account || ''; // stays after signing out, to see later what changed in between
    if (d.client) this.useClient(d.client.client_id);
    this.seen = {}; this.ids = {}; this.dirty = !!(m && m.dirty); this.error = ''; this.last = 0; this.busy = null; this.epoch = 0;
  }
  read(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } }
  write(f, v) { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); }
  saveCfg() { this.write(this.cfgFile, this.cfg); }
  saveMap() { this.write(this.mapFile, { account: this.mapAccount, dirty: this.dirty, docs: this.map }); }

  status() {
    return { configured: !!(this.d.client || this.cfg.clientId && this.cfg.secret), builtIn: !!this.d.client, account: this.cfg.account || '', email: this.cfg.email || '',
      needsSignIn: !!this.cfg.account && !this.cfg.refresh, joined: !!this.cfg.joined, signingIn: !!this.pending, syncing: !!this.busy, waiting: this.dirty, error: this.error, last: this.last };
  }
  tell() { this.d.onStatus?.(this.status()); }

  // Tokens and the hidden Drive folder belong to the client, so with another client everything goes up afresh after signing in.
  useClient(id) {
    if (id === this.cfg.clientId) return;
    delete this.cfg.refresh; this.access = null; this.map = {}; this.mapAccount = ''; this.cfg.clientId = id; this.saveCfg();
  }

  // Takes the text of the JSON file that Google offers when the client is created.
  setClient(text) {
    let j; try { j = JSON.parse(text); } catch (e) { throw new Error('That file isn’t the JSON file from Google.'); }
    const c = j.installed;
    if (!c && j.web) throw new Error('That is a “Web application” client. Create one with the type “Desktop app” instead.');
    if (!c || !/\.apps\.googleusercontent\.com$/.test(c.client_id || '') || !c.client_secret) throw new Error('That file isn’t the JSON file from Google.');
    this.useClient(c.client_id); this.cfg.secret = this.d.encrypt(c.client_secret);
    this.error = ''; this.saveCfg(); this.tell();
  }

  /* ---------- sign in ---------- */
  signIn() {
    if (this.pending) { this.d.openExternal(this.pending.url); return this.pending.done; }
    if (!this.cfg.clientId) return Promise.reject(new Error('Set up Google first.'));
    const verifier = b64u(crypto.randomBytes(48)), state = b64u(crypto.randomBytes(24));
    const p = this.pending = {};
    p.done = new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const reply = (code, a, b) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }); res.end(page(a, b)); };
        if (u.pathname !== '/' || u.searchParams.get('state') !== state || p.used) return reply(404, 'Nothing here', 'You can close this tab.');
        p.used = true;
        try {
          if (u.searchParams.get('error')) throw new Error(u.searchParams.get('error') === 'access_denied' ? 'Sign-in was cancelled.' : 'Google said: ' + u.searchParams.get('error'));
          await this.exchange(u.searchParams.get('code'), verifier, redirect, () => this.pending === p);
          reply(200, 'You’re signed in', 'Close this tab and go back to Commission Queue.'); finish();
        } catch (e) { reply(400, 'That didn’t work', e.message); finish(e); }
      });
      let redirect;
      const timer = setTimeout(() => finish(new Error('Sign-in took too long. Try again.')), 10 * 60e3);
      const finish = p.finish = err => {
        clearTimeout(timer); server.close(); if (this.pending === p) this.pending = null;
        this.error = err ? err.message : ''; this.tell(); err ? reject(err) : resolve(this.status());
      };
      server.on('error', finish);
      server.listen(0, '127.0.0.1', () => {
        redirect = 'http://127.0.0.1:' + server.address().port;
        p.url = this.urls.auth + '?' + new URLSearchParams({ client_id: this.cfg.clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE, state,
          code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent select_account' });
        this.tell(); this.d.openExternal(p.url);
      });
    });
    return p.done;
  }
  cancel() { this.pending?.finish(new Error('Sign-in was cancelled.')); }
  async tokenCall(params) {
    const r = await this.d.fetch(this.urls.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.d.client ? this.d.client.client_secret : this.d.decrypt(this.cfg.secret), ...params }).toString() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error('Google refused the sign-in (' + (j.error_description || j.error || r.status) + ').'), { code: j.error });
    return j;
  }
  async exchange(code, verifier, redirect, current) {
    const j = await this.tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect });
    if (!current()) throw new Error('Sign-in was cancelled.');
    if (!String(j.scope).split(' ').includes('https://www.googleapis.com/auth/drive.appdata')) throw new Error('The Google Drive box wasn’t ticked. Sign in again and allow it, so your data can be saved.');
    if (!j.refresh_token) throw new Error('Google didn’t return a lasting sign-in. Try again.');
    const who = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64url')); // came straight from Google over https
    if (who.sub !== this.mapAccount) { this.map = {}; this.dirty = false; this.mapAccount = who.sub; } // another account: don't mix its data with this one's
    this.epoch++; this.seen = {}; this.ids = {};
    Object.assign(this.cfg, { account: who.sub, email: who.email || '', refresh: this.d.encrypt(j.refresh_token), joined: false });
    this.access = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
    this.saveCfg(); this.saveMap();
  }
  async signOut() {
    this.cancel(); clearTimeout(this.timer);
    if (this.dirty && this.cfg.refresh) await this.sync().catch(() => {}); // last changes go up first
    const t = this.cfg.refresh; this.epoch++;
    delete this.cfg.refresh; delete this.cfg.account; delete this.cfg.email;
    this.access = null; this.error = ''; this.saveCfg(); this.tell();
    if (t) await this.d.fetch(this.urls.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: this.d.decrypt(t) }).toString() }).catch(() => {});
  }

  /* ---------- talking to Drive ---------- */
  async token(force) {
    if (!this.cfg.refresh) throw new Error('Sign in to Google again.');
    if (!force && this.access && this.access.until > Date.now()) return this.access.token;
    const epoch = this.epoch;
    try {
      const j = await this.tokenCall({ grant_type: 'refresh_token', refresh_token: this.d.decrypt(this.cfg.refresh) });
      if (epoch !== this.epoch) throw stale();
      this.access = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
      return j.access_token;
    } catch (e) {
      if (e.code === 'invalid_grant' && epoch === this.epoch) { delete this.cfg.refresh; this.access = null; this.saveCfg(); throw new Error('Google signed you out. Sign in again to keep syncing.'); }
      throw e;
    }
  }
  async api(url, opt = {}) {
    const epoch = this.epoch;
    for (let again = false; ; again = true) {
      const token = await this.token(again);
      const r = await this.d.fetch(url, { ...opt, headers: { ...opt.headers, Authorization: 'Bearer ' + token } });
      if (epoch !== this.epoch) throw stale();
      if (r.ok) return r;
      if (r.status === 401 && !again) continue;
      const body = await r.text().catch(() => '');
      if (r.status === 403 && /accessNotConfigured|SERVICE_DISABLED/.test(body)) throw Object.assign(new Error('The Google Drive API is still off. Turn it on in Google Cloud, wait a minute, then press Sync now.'), { code: 'api_off' });
      if (r.status === 403 && /storageQuotaExceeded/.test(body)) throw new Error('Your Google Drive is full.');
      throw Object.assign(new Error('Google Drive answered with an error (' + r.status + ').'), { status: r.status });
    }
  }
  async put(name, data, type) {
    const id = this.ids[name];
    const r = await this.api(this.urls.upload + (id ? '/' + id : '') + '?uploadType=resumable&fields=id,md5Checksum', { method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }, body: JSON.stringify(id ? {} : { name, parents: ['appDataFolder'] }) });
    const f = await (await this.api(r.headers.get('location'), { method: 'PUT', headers: { 'Content-Type': type }, body: data })).json();
    this.ids[name] = f.id; return f;
  }
  async pull() {
    const files = []; let next = '';
    do {
      const j = await (await this.api(this.urls.files + '?' + new URLSearchParams({ spaces: 'appDataFolder', pageSize: '1000', fields: 'nextPageToken,files(id,name,md5Checksum)', ...(next && { pageToken: next }) }))).json();
      files.push(...j.files); next = j.nextPageToken;
    } while (next);
    this.ids = Object.fromEntries(files.map(f => [f.name, f.id]));
    let changed = false;
    for (const f of files) {
      if (!f.name.startsWith('state-') || this.seen[f.id] === f.md5Checksum) continue;
      const docs = (await (await this.api(this.urls.files + '/' + f.id + '?alt=media')).json()).docs;
      for (const [id, e] of Object.entries(docs || {})) if (!this.map[id] || e.t > this.map[id].t) { this.map[id] = e; changed = true; }
      this.seen[f.id] = f.md5Checksum;
    }
    if (changed) this.saveMap();
    return changed;
  }
  // One sync at a time. A call during a sync waits for that one.
  sync() {
    if (this.busy) return this.busy;
    if (!this.cfg.refresh) return Promise.resolve(false);
    clearTimeout(this.timer);
    const epoch = this.epoch;
    const run = async () => {
      try {
        const changed = await this.pull();
        if (changed && this.cfg.joined) this.d.onDocs?.(this.docs());
        while (this.dirty) {
          this.dirty = false;
          const name = 'state-' + this.cfg.device + '.json';
          try { const f = await this.put(name, JSON.stringify({ docs: this.map }), 'application/json'); this.seen[f.id] = f.md5Checksum; }
          catch (e) { this.dirty = true; if (e.status === 404) delete this.ids[name]; throw e; }
          this.saveMap();
        }
        for (const [name, f] of Object.entries(this.ids)) if (name.startsWith('img-') && this.map['img:' + name.slice(4)]?.v === null) { // deleted while offline
          delete this.ids[name]; await this.api(this.urls.files + '/' + f, { method: 'DELETE' }).catch(() => {});
        }
        this.error = ''; this.last = Date.now(); return changed;
      } catch (e) {
        if (epoch === this.epoch) this.error = e.message === 'fetch failed' || /ERR_|ENOTFOUND|ECONN/.test(e.message) ? 'Offline. Changes are kept here and go up when you’re back online.' : e.message;
        throw e;
      }
    };
    this.busy = run().finally(() => { this.busy = null; this.tell(); });
    this.tell(); return this.busy;
  }

  /* ---------- entries ---------- */
  docs() { return Object.entries(this.map).filter(([id, e]) => e.v && !id.startsWith('img:')).map(([, e]) => e.v); }
  mark(id, v) {
    this.map[id] = { t: Math.max(Date.now(), (this.map[id]?.t || 0) + 1), v }; // also right when this computer's clock runs behind
    this.dirty = true;
  }
  set(id, v) {
    if (!this.cfg.account) return;
    this.mark(id, v); this.saveMap(); this.tell();
    clearTimeout(this.timer); this.timer = setTimeout(() => this.sync().catch(() => {}), this.d.pushDelay ?? 2500);
  }
  // First sync after signing in: combine what this copy has with what is in Drive. Nothing that exists on only one side is lost.
  // If an entry differs on both sides Drive wins, and the local version is reported back so it can be put in a backup file.
  async join(local) {
    if (this.busy) await this.busy.catch(() => {});
    const base = { ...this.map };
    try { await this.pull(); } catch (e) { this.error = e.message; this.tell(); throw e; }
    const lost = [];
    for (const v of local) {
      const m = this.map[v.id], b = base[v.id];
      if (m && same(m.v, v)) continue;
      if (!m) this.mark(v.id, v);
      else if (b && same(b.v, v)) continue;              // only Drive changed
      else if (b && b.t === m.t) this.mark(v.id, v);     // only this copy changed, while signed out
      else lost.push(v);
    }
    this.cfg.joined = true; this.saveCfg(); this.saveMap();
    if (this.dirty) this.sync().catch(() => {}); else { this.last = Date.now(); this.error = ''; this.tell(); }
    return { docs: this.docs(), lost };
  }

  /* ---------- images ---------- */
  images() { return Object.fromEntries(Object.entries(this.map).filter(([id]) => id.startsWith('img:')).map(([id, e]) => [id.slice(4), e.v && { ...e.v, up: !!this.ids['img-' + id.slice(4)] }])); }
  async putImage(id, data, info) { await this.put('img-' + id, data, info.type || 'application/octet-stream'); if (!this.map['img:' + id]?.v) this.set('img:' + id, info); }
  async getImage(id) {
    if (!this.ids['img-' + id]) await this.pull();
    const f = this.ids['img-' + id]; if (!f) return null;
    return Buffer.from(await (await this.api(this.urls.files + '/' + f + '?alt=media')).arrayBuffer());
  }
  async dropImage(id) {
    this.set('img:' + id, null);
    const f = this.ids['img-' + id];
    if (f) { delete this.ids['img-' + id]; await this.api(this.urls.files + '/' + f, { method: 'DELETE' }).catch(() => {}); }
  }
}
const stale = () => new Error('Signed out.');
const stable = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
const same = (a, b) => stable(a) === stable(b);
module.exports = { Google, SCOPE };

// The web version of what main.js and preload.js do in the desktop app. build-web.py puts google.js in front of this.
// A browser gets no lasting sign-in from Google, only a key that works for about an hour. After that the page asks Google
// for a new one: by itself when it loads, or when the person taps the sign-in button. Edits made in between are kept and go up then.
const CLIENT_ID = '486794506142-ne3e4opnavqbqkr6n9gmce8fpb3ijadl.apps.googleusercontent.com', DRIVE = 'https://www.googleapis.com/auth/drive.appdata';
const back = location.origin + location.pathname;
const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
const session = { get: k => { try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch (e) {} } };

// what Google sent back, taken out of the address before anything else reads it
const reply = (() => {
  if (!/(^#|&)state=/.test(location.hash)) return null;
  const p = new URLSearchParams(location.hash.slice(1)), want = JSON.parse(session.get('google.state') || 'null');
  session.set('google.state', null); history.replaceState(null, '', location.pathname + (want?.tab || ''));
  return want && p.get('state') === want.state ? { p, quiet: want.quiet } : null;
})();

class WebGoogle extends Google {
  go(quiet) {
    const state = crypto.randomUUID(), known = this.cfg.email;
    session.set('google.state', JSON.stringify({ state, quiet, tab: location.hash }));
    location[quiet ? 'replace' : 'assign'](this.urls.auth + '?' + new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: back, response_type: 'token', scope: SCOPE, state,
      ...(known ? { login_hint: known } : {}), ...(quiet ? { prompt: 'none' } : known ? {} : { prompt: 'select_account' }) }));
    return new Promise(() => {}); // the page is going away
  }
  signIn() { return this.go(false); }
  cancel() {}
  async accept(p) {
    if (!(p.get('scope') || '').split(' ').includes(DRIVE)) throw new Error('The Google Drive box wasn’t ticked. Sign in again and allow it, so your data can be saved.');
    const token = p.get('access_token'), r = await this.d.fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('Google didn’t finish the sign-in. Try again.');
    const who = await r.json(), same = who.sub === this.cfg.account;
    if (who.sub !== this.mapAccount) { this.map = {}; this.dirty = false; this.mapAccount = who.sub; this.cfg.joined = false; }
    Object.assign(this.cfg, { account: who.sub, email: who.email || '', refresh: token, until: Date.now() + (+p.get('expires_in') - 60) * 1000, joined: same && !!this.cfg.joined });
    this.saveCfg(); this.saveMap();
  }
  expire() { if (this.cfg.refresh && this.cfg.until <= Date.now()) { delete this.cfg.refresh; this.saveCfg(); this.tell(); } }
  async token(force) {
    if (force) this.cfg.until = 0;
    this.expire();
    if (!this.cfg.refresh) throw new Error('Google’s sign-in ran out. Tap the button at the top to keep syncing.');
    return this.cfg.refresh;
  }
  status() { return { ...super.status(), signingIn: false }; }
  async put(name, data, type) {
    const id = this.ids[name], blob = new Blob([data], { type });
    let r;
    if (id) r = await this.api(this.urls.upload + '/' + id + '?uploadType=media&fields=id,md5Checksum', { method: 'PATCH', headers: { 'Content-Type': type }, body: blob });
    else {
      const b = 'b' + crypto.randomUUID();
      r = await this.api(this.urls.upload + '?uploadType=multipart&fields=id,md5Checksum', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b },
        body: new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: ['appDataFolder'] })}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`, blob, `\r\n--${b}--`]) });
    }
    const f = await r.json(); this.ids[name] = f.id; return f;
  }
  async getImage(id) {
    if (!this.ids['img-' + id]) await this.pull();
    const f = this.ids['img-' + id]; if (!f) return null;
    return (await this.api(this.urls.files + '/' + f + '?alt=media')).arrayBuffer();
  }
  // The key is only forgotten, not revoked: revoking would sign the desktop app out too.
  async signOut() {
    clearTimeout(this.timer);
    if (this.dirty && this.cfg.refresh) await this.sync().catch(() => {});
    this.epoch++; for (const k of ['refresh', 'until', 'account', 'email']) delete this.cfg[k];
    this.error = ''; this.saveCfg(); await disk.settled(); this.tell();
  }
}

const listen = { status: [], docs: [] };
const ready = (async () => {
  await disk.load();
  const g = new WebGoogle({ client: { client_id: CLIENT_ID }, dir: '', fetch: (u, o) => fetch(u, { ...o, cache: 'no-store', signal: AbortSignal.timeout(300000) }).catch(e => { throw new Error('fetch failed'); }),
    openExternal() {}, encrypt: s => s, decrypt: s => s, onStatus: s => listen.status.forEach(f => f(clone(s))), onDocs: () => listen.docs.forEach(f => f()) });
  if (reply) {
    const err = reply.p.get('error');
    if (!err) { try { await g.accept(reply.p); } catch (e) { g.error = e.message === 'fetch failed' ? 'Couldn’t reach Google. Try again.' : e.message; } }
    else if (!reply.quiet) g.error = err === 'access_denied' ? 'Sign-in was cancelled.' : 'Google said: ' + err;
  }
  g.expire();
  if (!reply && g.cfg.account && !g.cfg.refresh && navigator.onLine) await g.go(true); // tried once per load, never twice in a row
  const quiet = () => { g.expire(); return g.sync().catch(() => {}); };
  quiet(); setInterval(() => { if (!document.hidden) quiet(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.hidden ? g.dirty : Date.now() - g.last > 15000) quiet(); });
  return g;
})();

const calls = {
  status: g => g.status(), pickClient: () => false, signIn: g => g.signIn(), cancel() {}, signOut: g => g.signOut(), sync: g => g.sync(),
  docs: g => g.docs(), set: (g, id, v) => g.set(id, clone(v)), images: g => g.images(), markImage: (g, id, info) => g.set('img:' + id, info),
  putImage: (g, ...a) => g.putImage(...a), getImage: (g, id) => g.getImage(id), dropImage: (g, id) => g.dropImage(id), open() {},
  async join(g, local) {
    const { lost } = await g.join(clone(local)), records = lost.filter(x => x.id !== '_settings'); if (!records.length) return null;
    const made = new Date().toISOString(), name = 'commission-queue-backup-before-google-' + made.slice(0, 19).replace(/:/g, '-') + '.json', a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ app: 'commission-queue', backup: 1, made, images: 0, settings: {}, records })], { type: 'application/json' })); a.download = name; a.click();
    return { file: 'your downloads as ' + name, n: records.length };
  },
};
window.commerGoogle = {
  web: true, onStatus: f => { listen.status.push(f); }, onDocs: f => { listen.docs.push(f); },
  ...Object.fromEntries(Object.entries(calls).map(([k, f]) => [k, async (...a) => { const v = await f(await ready, ...a); return v instanceof ArrayBuffer ? v : clone(v); }])),
};
})();
