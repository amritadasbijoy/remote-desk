// Remote Desk hub: one login, a list of your computers, and a relay between viewers and hosts.
// Runs on a server behind an HTTPS reverse proxy. It listens on 127.0.0.1 only.
//   node hub.js init                 create the login (password + authenticator code)
//   node hub.js reset-login          new password + authenticator key, computers stay registered
//   node hub.js set-password         type your own password, authenticator stays the same
//   node hub.js add-device "Name"    register a computer, prints its device key once
//   node hub.js                      run the hub
const http = require('http');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const DIR = __dirname;
const CONFIG = process.env.HUB_CONFIG || path.join(DIR, 'hub-config.json');
const DATA_DIR = path.dirname(CONFIG);
const SESSIONS = path.join(DATA_DIR, 'hub-sessions.json');
const FIRST_LOGIN = path.join(DATA_DIR, 'first-login.txt');
const PAGE = path.join(DIR, 'hub.html');
const VIEWER = [path.join(DIR, 'public', 'index.html'), path.join(DIR, '..', 'public', 'index.html')].find((p) => fs.existsSync(p));

function readConfig() { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); }
function writeConfig(c) { fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }); }
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

// ---------- authenticator codes (TOTP, RFC 6238) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function b32decode(s) {
  let bits = '';
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totpAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
let lastCounter = 0; // a code cannot be used twice
function totpOk(secret, code) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return false;
  const now = Math.floor(Date.now() / 30000);
  for (const counter of [now - 1, now, now + 1]) {
    if (counter <= lastCounter) continue;
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, counter)), Buffer.from(c))) { lastCounter = counter; return true; }
  }
  return false;
}

// ---------- command line ----------
const cmd = process.argv[2];
if (cmd === 'init' || cmd === 'reset-login') {
  const reset = cmd === 'reset-login';
  if (!reset && fs.existsSync(CONFIG)) { console.log('Already set up. Use reset-login for a new password.'); process.exit(0); }
  const old = reset ? readConfig() : { port: 8795, devices: [] };
  const password = crypto.randomBytes(15).toString('base64url');
  const salt = crypto.randomBytes(16).toString('hex');
  const totpSecret = b32encode(crypto.randomBytes(20));
  writeConfig({ port: old.port || 8795, salt, passwordHash: crypto.scryptSync(password, salt, 32).toString('hex'), totpSecret, devices: old.devices || [] });
  if (reset) fs.rmSync(SESSIONS, { force: true }); // everyone has to log in again
  fs.writeFileSync(FIRST_LOGIN, [
    'Remote Desk hub login. Keep this private. Delete this file after you saved both.',
    '',
    'Password: ' + password,
    'Authenticator setup key: ' + totpSecret,
    'Authenticator link: otpauth://totp/Remote%20Desk?secret=' + totpSecret + '&issuer=Remote%20Desk',
    '',
  ].join('\n'), { mode: 0o600 });
  console.log('Login created. Open first-login.txt to see it.' + (reset ? ' Old logins stop working within half a minute.' : ''));
  process.exit(0);
}
if (cmd === 'set-password') {
  // Asks for the new password on the keyboard, hidden. The authenticator and computers stay as they are.
  const { execSync } = require('child_process');
  const ask = (label) => {
    process.stdout.write(label);
    try { execSync('stty -echo', { stdio: 'inherit' }); } catch {}
    let s = '';
    const b = Buffer.alloc(1);
    try { while (fs.readSync(0, b, 0, 1, null) === 1 && b[0] !== 10) if (b[0] !== 13) s += String.fromCharCode(b[0]); }
    finally { try { execSync('stty echo', { stdio: 'inherit' }); } catch {} process.stdout.write('\n'); }
    return Buffer.from(s, 'latin1').toString('utf8');
  };
  const c = readConfig();
  const p1 = ask('New password (at least 10 characters): ');
  if (p1.length < 10) { console.error('Too short. Nothing changed.'); process.exit(1); }
  if (ask('Type it again: ') !== p1) { console.error('The two did not match. Nothing changed.'); process.exit(1); }
  c.salt = crypto.randomBytes(16).toString('hex');
  c.passwordHash = crypto.scryptSync(p1, c.salt, 32).toString('hex');
  writeConfig(c);
  fs.rmSync(SESSIONS, { force: true }); // everyone has to log in again
  console.log('Password changed. Old logins stop working within half a minute.');
  process.exit(0);
}
if (cmd === 'add-device') {
  const name = String(process.argv[3] || '').trim().slice(0, 60);
  if (!name) { console.error('Usage: node hub.js add-device "Name"'); process.exit(1); }
  const c = readConfig();
  const id = crypto.randomBytes(6).toString('hex');
  const key = crypto.randomBytes(32).toString('base64url');
  c.devices.push({ id, name, keyHash: sha(key).toString('hex') });
  writeConfig(c);
  console.log(JSON.stringify({ id, name, key }));
  process.exit(0);
}
if (cmd === 'remove-device') {
  const c = readConfig();
  c.devices = c.devices.filter((d) => d.id !== process.argv[3]);
  writeConfig(c);
  console.log('Removed.');
  process.exit(0);
}

// ---------- sessions ----------
const MONTH = 30 * 24 * 3600 * 1000;
let sessions = {}; // sha256(token) -> expiry time
try { sessions = JSON.parse(fs.readFileSync(SESSIONS, 'utf8')); } catch { /* none yet */ }
function saveSessions() {
  for (const k of Object.keys(sessions)) if (sessions[k] < Date.now()) delete sessions[k];
  fs.writeFileSync(SESSIONS, JSON.stringify(sessions), { mode: 0o600 });
}
function cookieToken(req) {
  const m = /(?:^|;\s*)rdh=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
// A new password or authenticator key (set-password, reset-login) ends every login at once, without a restart:
// the saved logins are dropped, open viewers are closed, and the computers are told to end their own logins.
const credsTag = (c) => sha('login:' + c.passwordHash + c.totpSecret).toString('hex').slice(0, 16);
let creds = null;
function checkCreds() {
  let tag;
  try { tag = credsTag(readConfig()); } catch { return; } // being written right now: the next check sees it
  if (creds === null || creds === tag) { creds = tag; return; }
  creds = tag;
  sessions = {};
  saveSessions();
  console.log('The login was changed: everyone has to log in again.');
  for (const ws of wssView.clients) ws.close();
  for (const id of hosts.keys()) tellHost(id);
}
function authed(req) {
  checkCreds();
  const t = cookieToken(req);
  if (!t) return false;
  const exp = sessions[sha(t).toString('hex')];
  return !!exp && exp > Date.now();
}

// ---------- login attempts: 5 wrong tries block that address for 15 minutes ----------
const fails = new Map();
// The hub listens on 127.0.0.1 only, so every request comes from the web server in front of it, which must put the
// visitor's address in X-Real-IP itself (see README). One IPv6 connection has endless addresses: its first half counts.
function clientIp(req) {
  const given = String(req.headers['x-real-ip'] || '').trim();
  const ip = net.isIP(given) ? given : String(req.socket.remoteAddress || '');
  if (!net.isIPv6(ip) || ip.toLowerCase().startsWith('::ffff:')) return ip.replace(/^::ffff:/i, '');
  const [head, tail] = ip.split('%')[0].toLowerCase().split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const all = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':') + '::/64';
}
function blocked(ip) { const f = fails.get(ip); return !!f && f.until > Date.now(); }
function failed(ip) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) { f.n = 0; f.until = Date.now() + 15 * 60 * 1000; console.log('Login blocked for 15 minutes: ' + ip); }
  fails.set(ip, f);
  // Keep the list small, but never forget an address that is blocked now: then a flood could lift its own block.
  if (fails.size > 5000) for (const [k, v] of fails) if (v.until < Date.now() && k !== ip) fails.delete(k);
}

// ---------- http ----------
const SECURITY = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  // connect-src allows *.ts.net so the device list can check whether a computer's direct (Tailscale) address is reachable.
  // script-src allows blob: for the microphone's sound thread code, which the page makes itself.
  'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' blob:; img-src 'self' blob: data:; connect-src 'self' wss: ws: https://*.ts.net; frame-ancestors 'none'",
};
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...SECURITY, ...headers });
  res.end(JSON.stringify(obj));
}
function page(res, file) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY });
  fs.createReadStream(file).pipe(res);
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}
const COOKIE = 'HttpOnly; Secure; SameSite=Strict; Path=/';

const hosts = new Map();   // device id -> { ws, status, since }
const viewers = new Map(); // device id -> Set of viewer sockets

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') return page(res, PAGE);
  if (req.method === 'GET' && /^\/view\/[a-f0-9]{12}$/.test(url)) return page(res, VIEWER);
  if (req.method === 'GET' && url === '/session') return json(res, authed(req) ? 200 : 401, { ok: authed(req) });
  if (req.method === 'GET' && url === '/api/devices') {
    if (!authed(req)) return json(res, 401, { error: 'Log in first' });
    return json(res, 200, readConfig().devices.map((d) => {
      const h = hosts.get(d.id);
      return { id: d.id, name: d.name, online: !!h, since: h ? h.since : null, direct: h ? h.direct : null };
    }));
  }
  // A sign-in ticket for a computer's direct address: valid for one minute, usable once, signed with the
  // secret this hub shares with that computer. The device list posts it to the computer's /sso.
  const dm = /^\/api\/direct\/([a-f0-9]{12})$/.exec(url);
  if (req.method === 'POST' && dm) {
    if (!sameOrigin(req) || !authed(req)) return json(res, 401, { error: 'Log in first' });
    const dev = readConfig().devices.find((d) => d.id === dm[1]);
    const h = hosts.get(dm[1]);
    if (!dev || !h || !h.direct) return json(res, 404, { error: 'No direct address' });
    const body = (Date.now() + 60000) + '.' + crypto.randomBytes(18).toString('base64url');
    const sig = crypto.createHmac('sha256', dev.keyHash).update(body).digest('hex');
    return json(res, 200, { url: h.direct + '/sso', ticket: body + '.' + sig });
  }
  if (req.method === 'POST' && url === '/login') {
    const ip = clientIp(req);
    if (!sameOrigin(req)) return json(res, 403, { error: 'Bad request' });
    if (blocked(ip)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    if (blocked(ip)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' }); // again: tries sent together all passed the first check
    checkCreds();
    const c = readConfig();
    const given = crypto.scryptSync(String((body && body.password) || ''), c.salt, 32);
    const passOk = crypto.timingSafeEqual(given, Buffer.from(c.passwordHash, 'hex'));
    if (!passOk || !totpOk(c.totpSecret, body && body.code)) {
      failed(ip);
      return json(res, 401, { error: 'Wrong password or code' });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    sessions[sha(token).toString('hex')] = Date.now() + MONTH;
    saveSessions();
    return json(res, 200, { ok: true }, { 'Set-Cookie': `rdh=${token}; ${COOKIE}; Max-Age=${MONTH / 1000}` });
  }
  if (req.method === 'POST' && url === '/logout') {
    if (!sameOrigin(req)) return json(res, 403, { error: 'Bad request' });
    const t = cookieToken(req);
    if (t) { delete sessions[sha(t).toString('hex')]; saveSessions(); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': `rdh=; ${COOKIE}; Max-Age=0` });
  }
  res.writeHead(404, SECURITY); res.end('Not found');
});

// ---------- relay ----------
const wssHost = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const wssView = new WebSocketServer({ noServer: true, maxPayload: 300 * 1024 });
const OFFLINE = JSON.stringify({ t: 'status', screen: 0, screens: 1, control: true, error: 'This computer is offline.' });

function viewerSet(id) {
  if (!viewers.has(id)) viewers.set(id, new Set());
  return viewers.get(id);
}
// Binary messages from a computer start with one byte: 1 = JPEG picture, 2 = video keyframe, 3 = video frame, 4 = sound.
function toViewers(id, data, binary) {
  const type = binary ? data[0] : 0;
  for (const v of viewerSet(id)) {
    if (v.readyState !== 1) continue;
    if (!binary) { v.send(data, { binary: false }); continue; }
    if (type === 1) { if (v.bufferedAmount < 1024 * 1024) v.send(data, { binary: true }); continue; } // skip slow viewers
    if (type === 4) { if (v.wantsSound && v.bufferedAmount < 256 * 1024) v.send(data, { binary: true }); continue; }
    // Video: a viewer starts on a keyframe, and one that falls behind skips ahead to the next keyframe.
    if (v.bufferedAmount > 192 * 1024) { v.needKey = true; continue; }
    if (v.needKey !== false && type !== 2) { askKeyframe(id); continue; }
    v.needKey = false;
    v.send(data, { binary: true });
  }
}
/** A viewer can only start on a whole picture: ask the computer for one now, at most twice a second. */
function askKeyframe(id) {
  const h = hosts.get(id);
  if (!h || h.ws.readyState !== 1 || Date.now() - (h.keyAsked || 0) < 500) return;
  h.keyAsked = Date.now();
  h.ws.send(JSON.stringify({ t: 'keyframe' }));
}
function tellHost(id) {
  const h = hosts.get(id);
  if (h && h.ws.readyState === 1) h.ws.send(JSON.stringify({ t: 'hub', viewers: viewerSet(id).size, login: creds }));
}

// What a computer may send on to its viewers besides the picture: the speed check, clipboard text, file transfer.
const HOST_TO_VIEWER = new Set(['ping', 'echo', 'clip', 'ls', 'file', 'chunk', 'done', 'fail', 'put-ack', 'put-done', 'apps', 'sound', 'mic']);

function attachHost(id, ws) {
  const old = hosts.get(id);
  if (old) old.ws.close();
  const h = { ws, status: '', since: Date.now(), direct: null };
  hosts.set(id, h);
  console.log('Computer online: ' + id);
  tellHost(id);
  // Viewers that were already waiting told an earlier connection what they can do. Repeat it for this one.
  for (const v of viewerSet(id)) {
    if (v.lastCaps) ws.send(v.lastCaps);
    if (v.lastCursor) ws.send(v.lastCursor);
    if (v.micOn && v.lastMic) ws.send(v.lastMic);
  }
  tellSound(id);
  ws.on('message', (data, isBinary) => {
    if (isBinary) return toViewers(id, data, true);      // a screen frame
    const text = data.toString();
    if (text.length > 200 * 1024) return;
    let m; try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'hello') { // the computer's own HTTPS address, if it has one
      h.direct = typeof m.direct === 'string' && /^https:\/\/[a-z0-9.-]{4,120}$/i.test(m.direct) ? m.direct : null;
      return;
    }
    if (m.t === 'sound' && m.error) for (const v of viewerSet(id)) v.wantsSound = false; // the computer gave up on sound
    if (m.t === 'mic' && m.error) for (const v of viewerSet(id)) v.micOn = false;
    if (m.t === 'status') { h.status = text; toViewers(id, text, false); }
    else if (HOST_TO_VIEWER.has(m.t)) toViewers(id, text, false);
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    if (hosts.get(id) !== h) return;
    hosts.delete(id);
    console.log('Computer offline: ' + id);
    toViewers(id, OFFLINE, false);
  });
}

// The computer captures sound only while at least one of its viewers wants it.
function tellSound(id) {
  const h = hosts.get(id);
  if (!h || h.ws.readyState !== 1) return;
  let on = false;
  for (const v of viewerSet(id)) if (v.wantsSound) on = true;
  h.ws.send(JSON.stringify({ t: 'sound', on }));
}

function attachViewer(id, ws) {
  viewerSet(id).add(ws);
  const h = hosts.get(id);
  ws.send(h ? (h.status || JSON.stringify({ t: 'status', screen: 0, screens: 1, control: true, error: '' })) : OFFLINE);
  tellHost(id);
  ws.on('message', (data, isBinary) => {
    if (isBinary) { // the viewer's microphone, while it is the one talking
      const host = hosts.get(id);
      if (ws.micOn && data.length <= 65536 && host && host.ws.readyState === 1 && host.ws.bufferedAmount < 256 * 1024) host.ws.send(data, { binary: true });
      return;
    }
    const text = data.toString();
    let m; try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== 'object' || m.t === 'hub') return; // viewers cannot send hub commands
    if (m.t === 'caps') ws.lastCaps = text;     // remembered in case the computer reconnects
    if (m.t === 'cursor') ws.lastCursor = text;
    if (m.t === 'sound') { ws.wantsSound = m.on === true; return tellSound(id); }
    if (m.t === 'mic') { // one viewer talks at a time: the newest one
      if (m.on === true) for (const v of viewerSet(id)) v.micOn = v === ws;
      else if (!ws.micOn) return;
      else ws.micOn = false;
      ws.lastMic = text;
    }
    const host = hosts.get(id);
    if (host && host.ws.readyState === 1) host.ws.send(text);
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    viewerSet(id).delete(ws); tellHost(id);
    if (ws.wantsSound) tellSound(id);
    const host = hosts.get(id);
    if (ws.micOn && host && host.ws.readyState === 1) host.ws.send(JSON.stringify({ t: 'mic', on: false }));
  });
}

function deviceForKey(key) {
  const given = sha(key);
  let found = null;
  for (const d of readConfig().devices) {
    if (crypto.timingSafeEqual(given, Buffer.from(d.keyHash, 'hex'))) found = d;
  }
  return found;
}

server.on('upgrade', (req, socket, head) => {
  const deny = () => { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); };
  const url = req.url.split('?')[0];
  if (url === '/host') {
    const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization || '');
    const dev = m ? deviceForKey(m[1]) : null;
    if (!dev) return deny();
    return wssHost.handleUpgrade(req, socket, head, (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); attachHost(dev.id, ws); });
  }
  const v = /^\/ws\/([a-f0-9]{12})$/.exec(url);
  if (v && sameOrigin(req) && authed(req) && readConfig().devices.some((d) => d.id === v[1])) {
    return wssView.handleUpgrade(req, socket, head, (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); attachViewer(v[1], ws); });
  }
  deny();
});

// Drop dead connections and keep live ones open through the proxy.
setInterval(() => {
  checkCreds();
  for (const wss of [wssHost, wssView]) {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 25000);

if (!fs.existsSync(CONFIG)) { console.error('Not set up yet. Run: node hub.js init'); process.exit(1); }
checkCreds(); // remembers the login in use now
const port = Number(process.env.PORT) || readConfig().port || 8795;
server.listen(port, '127.0.0.1', () => console.log('Remote Desk hub is running on 127.0.0.1:' + port));
