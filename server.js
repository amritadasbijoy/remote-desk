// Remote Desk host: streams this computer's screen (Mac or Windows) to a browser and replays mouse/keyboard input.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');

const DIR = __dirname;
const CONFIG_PATH = process.env.RD_CONFIG || path.join(DIR, 'config.json');
const HELPER_SRC = path.join(DIR, 'helper', 'input.swift');
const HELPER_BIN = path.join(DIR, 'helper', 'input');
const HELPER_WIN = path.join(DIR, 'helper', 'input.ps1');
const AUDIO_SRC = path.join(DIR, 'helper', 'audio.swift');
const AUDIO_BIN = path.join(DIR, 'helper', 'audio');
const WIN = process.platform === 'win32';
// RD_TEST=1: show a test pattern instead of the screen and send no mouse or keyboard input. For safe testing.
const TEST = process.env.RD_TEST === '1';
const INDEX = path.join(DIR, 'public', 'index.html');

// ---------- config ----------
function loadConfig() {
  const defaults = { port: 8790, maxWidth: 1920 };
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const cfg = { ...defaults, ...saved };
  if (!cfg.password) {
    cfg.password = crypto.randomBytes(12).toString('base64url');
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    console.log('New password created. Open config.json to see it.');
  }
  return cfg;
}
const cfg = loadConfig();
if (Number(process.env.PORT)) cfg.port = Number(process.env.PORT);

// ---------- input helper ----------
function buildHelper() {
  if (WIN) return; // the Windows helper is a PowerShell script, nothing to build
  buildOne(HELPER_SRC, HELPER_BIN, 'input');
  try { buildOne(AUDIO_SRC, AUDIO_BIN, 'sound'); } // sound is an extra: the rest works without it
  catch (e) { console.log('Sound helper could not be built: ' + e.message); }
}
function buildOne(src, bin, name) {
  if (fs.existsSync(bin) && fs.statSync(src).mtimeMs <= fs.statSync(bin).mtimeMs) return;
  console.log(`Building ${name} helper...`);
  execFileSync('swiftc', ['-O', src, '-o', bin], { stdio: 'inherit' });
}

let helper = null;
let helperInfo = { trusted: false, screens: [] };
function startHelper() {
  helper = WIN
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_WIN],
      { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    : spawn(HELPER_BIN, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  helper.on('error', (e) => { console.log('Input helper failed to start: ' + e.message); helper = null; });
  let pending = '';
  let warned = false;
  helper.stdout.on('data', (d) => {
    const lines = (pending + d).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      try { helperInfo = JSON.parse(line); } catch { continue; }
      if (!Array.isArray(helperInfo.screens)) helperInfo.screens = [];
      if (!helperInfo.trusted && !warned) {
        warned = true;
        console.log('Mouse/keyboard control is OFF: allow Accessibility for this app in System Settings, then restart.');
      }
      if (screen >= helperInfo.screens.length) screen = 0;
      broadcastJson(statusMsg());
    }
  });
  const started = helper;
  helper.on('exit', () => { if (helper === started) helper = null; });
  helper.stdin.on('error', () => {});
}
function input(line) {
  if (TEST) return;
  if (!helper) startHelper();
  helper.stdin.write(line + '\n');
}

// ---------- auth ----------
const sessions = new Map(); // token -> when it stops working (30 days, like the cookie)
const SESSION_MS = 30 * 24 * 3600 * 1000;
let fails = 0;
let lockedUntil = 0;

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function passwordOk(p) { return crypto.timingSafeEqual(sha(p), sha(cfg.password)); }
function cookieToken(req) {
  const m = /(?:^|;\s*)rd=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function authed(req) {
  const t = cookieToken(req);
  if (!t || !sessions.has(t)) return false;
  if (sessions.get(t) > Date.now()) return true;
  sessions.delete(t);
  return false;
}

// ---------- sign-in tickets from the hub ----------
const usedTickets = new Map(); // nonce -> expiry, so a ticket cannot be used twice
function ticketOk(ticket) {
  if (!cfg.hub || !cfg.hub.key) return false;
  const m = /^(\d{10,16})\.([A-Za-z0-9_-]{16,64})\.([a-f0-9]{64})$/.exec(String(ticket));
  if (!m) return false;
  const exp = Number(m[1]), now = Date.now();
  if (exp < now || exp > now + 120000 || usedTickets.has(m[2])) return false;
  const secret = sha(cfg.hub.key).toString('hex'); // the hub stores exactly this value for the device
  const want = crypto.createHmac('sha256', secret).update(m[1] + '.' + m[2]).digest();
  if (!crypto.timingSafeEqual(want, Buffer.from(m[3], 'hex'))) return false;
  for (const [n, e] of usedTickets) if (e < now) usedTickets.delete(n);
  usedTickets.set(m[2], exp);
  return true;
}

// ---------- http ----------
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
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    fs.createReadStream(INDEX).pipe(res);
    return;
  }
  // Status for the menu bar app. Answered only to programs on this computer.
  // (A request passed on by the Tailscale HTTPS proxy also arrives from this computer, but carries x-forwarded-for.)
  if (req.method === 'GET' && url === '/status' && !req.headers['x-forwarded-for'] &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
    let hubHost = '';
    try { hubHost = new URL(cfg.hub.url).host; } catch { /* no hub set */ }
    return json(res, 200, {
      ok: true,
      control: !!helperInfo.trusted,
      capture: helperInfo.capture !== false,
      hub: !hubHost ? 'off' : (hubWs && hubWs.readyState === 1 ? 'connected' : 'connecting'),
      hubHost,
      viewers: wss.clients.size + hubViewers,
    });
  }
  if (req.method === 'GET' && url === '/session') {
    return json(res, authed(req) ? 200 : 401, { ok: authed(req) });
  }
  if (req.method === 'POST' && url === '/login') {
    if (Date.now() < lockedUntil) return json(res, 429, { error: 'Too many tries. Wait 5 minutes.' });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    // Checked again: many tries sent at the same moment all passed the first check before any of them was counted.
    if (Date.now() < lockedUntil) return json(res, 429, { error: 'Too many tries. Wait 5 minutes.' });
    if (!passwordOk(body && body.password)) {
      fails += 1;
      if (fails >= 5) { lockedUntil = Date.now() + 5 * 60 * 1000; fails = 0; }
      return json(res, 401, { error: 'Wrong password' });
    }
    fails = 0;
    const token = crypto.randomBytes(24).toString('base64url');
    sessions.set(token, Date.now() + SESSION_MS);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `rd=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
    });
  }
  // One-tap sign-in from the hub. The hub's device list posts a short-lived ticket here; it is signed with a
  // secret only the hub and this computer share (derived from the device key), and each ticket works once.
  if (req.method === 'POST' && url === '/sso') {
    let ticket = '';
    try { ticket = new URLSearchParams(await readBody(req)).get('t') || ''; } catch { /* too large */ }
    if (!ticketOk(ticket)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('This sign-in link is not valid any more. Go back and try again.'); }
    const token = crypto.randomBytes(24).toString('base64url');
    sessions.set(token, Date.now() + SESSION_MS);
    res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store', 'Set-Cookie': `rd=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
    return res.end();
  }
  if (req.method === 'POST' && url === '/logout') {
    sessions.delete(cookieToken(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'rd=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  res.writeHead(404); res.end('Not found');
});

// ---------- screen stream ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 300 * 1024 });
let ff = null;
let screen = 0;
let streamError = '';
let showCursor = true; // a viewer in Mouse mode draws its own pointer and turns this off
const EOI = Buffer.from([0xff, 0xd9]);
const AUD = Buffer.from([0, 0, 1, 9]); // start of every H.264 frame (access unit delimiter)

// Every binary message starts with one byte that says what follows.
const F_JPEG = 1, F_KEY = 2, F_DELTA = 3, F_SOUND = 4;

// Two ways to send the picture. Each has quality levels, worst to best. One ffmpeg has a branch for every level, so
// switching level needs no restart. For video only the branch in use runs; the others are paused and cost nothing.
//   video: H.264. Sharp at low data use. Needs a viewer that can decode it. It is encoded by x264 tuned for
//          zero delay: measured on this Mac, a change on screen leaves as a frame after about 60 ms. The Mac's
//          hardware encoder took about 285 ms because it holds frames back (set "encoder": "hardware" in
//          config.json to use it anyway; it needs less CPU).
//   jpeg:  single pictures. Works in every browser; used when a viewer cannot do video.
const JPEGS = [
  { name: 'Low', width: 1120, q: 14, extra: [] },
  { name: 'Medium', width: 1600, q: 9, extra: [] },
  { name: 'HD', width: 1920, q: 5, extra: ['-pix_fmt', 'yuvj444p'] }, // 4:4:4 colour keeps text crisp
];
const MODES = {
  video: {
    start: 1,
    levels: [
      { name: 'Low', width: 960, fps: 30, kbps: 350 },
      { name: 'Medium', width: 1280, fps: 30, kbps: 900 },
      { name: 'HD', width: 1920, fps: 30, kbps: 2500 },
      { name: 'HD+', width: 1920, fps: 30, kbps: 6000 },
    ],
  },
  // Used instead of "video" when every viewer is connected straight to this computer (same Wi-Fi or the direct
  // link) and none through the hub: the same levels plus one at the screen's full sharpness. It needs a fast
  // network, so the quality control only climbs to it when answers stay quick. "ultra": false in config.json turns it off.
  direct: { start: 3, levels: [] },
  jpeg: {
    start: 3,
    levels: [[0, 6], [0, 12], [1, 10], [1, 15], [1, 24], [2, 12], [2, 20], [2, 30]]
      .map(([pic, fps]) => ({ name: `${JPEGS[pic].name} ${fps}`, pic, fps })),
  },
};
MODES.direct.levels = [...MODES.video.levels, { name: 'Ultra HD', width: 3840, fps: 30, kbps: 24000, full: true }];
let mode = 'jpeg';
let level = MODES.jpeg.start;
let lastFrameAt = 0;
const levelName = () => MODES[mode].levels[level].name + (mode !== 'jpeg' ? ' video' : '');

// Video is used only when every viewer said it can decode it.
let hubVideo = null; // what the viewers on the hub said: true, false, or null = nothing yet
function wantMode() {
  if (WIN || cfg.video === false) return 'jpeg';
  let any = false;
  for (const c of wss.clients) { if (c.video !== true) return 'jpeg'; any = true; }
  if (hubViewers > 0) { if (hubVideo !== true) return 'jpeg'; any = true; }
  if (!any) return 'jpeg';
  return hubViewers === 0 && cfg.ultra !== false ? 'direct' : 'video';
}

function statusMsg() {
  return { t: 'status', screen, screens: helperInfo.screens.length || 1, control: helperInfo.trusted, error: streamError, q: levelName(), hub: hubHostName,
    sw: (helperInfo.screens[screen] || {}).w || 0 }; // sw: the screen's width in its own points, for 1:1 touch scrolling
}
function broadcastJson(obj) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  // Nobody is watching through the hub (a direct link only): the clipboard, file lists and file pieces stay off it.
  if (hubWs && hubWs.readyState === 1 && (hubViewers > 0 || obj.t === 'status')) hubWs.send(s);
}
function sendJpeg(c, msg) {
  // Skip slow viewers instead of queueing old pictures.
  if (c.readyState === 1 && c.bufferedAmount < 512 * 1024) c.send(msg, { binary: true });
}
function sendVideo(c, msg, isKey) {
  if (c.readyState !== 1) return;
  // Falling behind: skip ahead to the next keyframe. The full-sharpness level has far bigger frames, so it gets more room.
  if (c.bufferedAmount > (MODES[mode].levels[level].full ? 1200 : 128) * 1024) { c.needKey = true; return; }
  if (c.needKey !== false && !isKey) return askKeyframe();         // a viewer has to start on a keyframe
  c.needKey = false;
  c.send(msg, { binary: true });
}
function broadcastFrame(type, data) {
  const msg = Buffer.concat([Buffer.from([type]), data]);
  const isKey = type === F_KEY;
  for (const c of wss.clients) { if (type === F_JPEG) sendJpeg(c, msg); else sendVideo(c, msg, isKey); }
  if (hubViewers > 0 && hubWs) { if (type === F_JPEG) sendJpeg(hubWs, msg); else sendVideo(hubWs, msg, isKey); }
}

// ---------- sound ----------
// What the computer plays goes to the viewers that asked for it, as Opus: 48 kHz stereo, one packet every 20 ms.
// The encoder is set to a fixed rate, so every packet is exactly SOUND_PACKET bytes and the stream needs no framing.
const SOUND_KBPS = 96, SOUND_PACKET = SOUND_KBPS * 1000 / 8 / 50;
let sound = null;      // { cap, enc } while running
let hubSound = false;  // a viewer on the hub asked for sound
function wantSound() {
  if (hubSound && hubViewers > 0) return true;
  for (const c of wss.clients) if (c.sound) return true;
  return false;
}
function checkSound() { if (wantSound()) startSound(); else stopSound(); }
function soundFailed(why) {
  console.log('Sound: ' + why);
  hubSound = false;
  for (const c of wss.clients) c.sound = false;
  stopSound();
  broadcastJson({ t: 'sound', error: why });
}
function startSound() {
  if (sound) return;
  if (WIN) return soundFailed('Sound is not supported from a Windows computer yet.');
  if (!TEST && !fs.existsSync(AUDIO_BIN)) return soundFailed('The sound helper is missing on the computer.');
  const out = ['-c:a', 'libopus', '-b:a', SOUND_KBPS + 'k', '-vbr', 'off', '-frame_duration', '20', '-application', 'lowdelay',
    '-map', '0:a', '-f', 'data', '-flush_packets', '1', 'pipe:1'];
  const cap = TEST ? null : spawn(AUDIO_BIN, [], { stdio: ['ignore', 'pipe', 'pipe'] });
  const args = TEST ? ['-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-ac', '2', ...out]
    : ['-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', ...out];
  const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { stdio: [cap ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
  const me = sound = { cap, enc };
  let capErr = '';
  if (cap) {
    cap.stdout.pipe(enc.stdin);
    enc.stdin.on('error', () => {});
    cap.stderr.on('data', (d) => { capErr = (capErr + d).slice(-300); });
    cap.on('error', () => {});
    cap.on('close', () => { if (sound === me) soundFailed(capErr.trim().split('\n').pop() || 'Sound capture stopped.'); });
  }
  let rest = Buffer.alloc(0);
  enc.stdout.on('data', (d) => {
    rest = rest.length ? Buffer.concat([rest, d]) : d;
    while (rest.length >= SOUND_PACKET) {
      const msg = Buffer.concat([Buffer.from([F_SOUND]), rest.subarray(0, SOUND_PACKET)]);
      rest = rest.subarray(SOUND_PACKET);
      // Sound that is late is worthless: a viewer that falls behind just misses some.
      for (const c of wss.clients) if (c.sound && c.readyState === 1 && c.bufferedAmount < 256 * 1024) c.send(msg, { binary: true });
      if (hubSound && hubViewers > 0 && hubWs && hubWs.readyState === 1 && hubWs.bufferedAmount < 256 * 1024) hubWs.send(msg, { binary: true });
    }
  });
  enc.on('error', () => {});
  enc.on('close', () => { if (sound === me) soundFailed('The sound encoder stopped.'); });
}
function stopSound() {
  if (!sound) return;
  const { cap, enc } = sound;
  sound = null;
  if (cap) cap.kill();
  enc.kill();
}

// ---------- microphone ----------
// One viewer at a time can talk. Its voice arrives as plain 16-bit mono samples and is played into a virtual
// sound device on the computer (BlackHole), which apps there can then pick as their microphone.
let mic = null;  // { proc, from, bytes }   from = a direct viewer's socket, or null for a viewer on the hub
let micTry = 0;
// While a viewer talks, the computer's sound input is switched to the virtual device, so dictation and call apps
// hear the viewer without any setting being changed by hand. Afterwards the input that was in use comes back.
// The earlier input is also written to a file, so it is put back even if this program was stopped in between.
const MIC_PREV = path.join(DIR, 'mic-prev.txt');
function takeInput(want) {
  execFile(AUDIO_BIN, ['input'], (err, out) => {
    const uid = err ? '' : String(out).split('\t')[0].trim();
    if (!uid || !mic) return;
    execFile(AUDIO_BIN, ['input-name', want], (err2) => {
      if (err2) return console.log('Microphone: could not switch the sound input of the computer.');
      if (!fs.existsSync(MIC_PREV)) fs.writeFileSync(MIC_PREV, uid); // keep the oldest one: that is the user's own
      if (!mic) giveInputBack(); // turned off while switching
    });
  });
}
function giveInputBack(wait) { // wait: finish before returning (used when the host is stopping)
  let uid = '';
  try { uid = fs.readFileSync(MIC_PREV, 'utf8').trim(); } catch { return; }
  try { fs.unlinkSync(MIC_PREV); } catch { /* already gone */ }
  if (!uid || !fs.existsSync(AUDIO_BIN)) return;
  if (!wait) return void execFile(AUDIO_BIN, ['input-uid', uid], () => {});
  try { execFileSync(AUDIO_BIN, ['input-uid', uid], { timeout: 3000, stdio: 'ignore' }); } catch { /* the next start tries again */ }
}
function micFailed(why) {
  console.log('Microphone: ' + why);
  stopMic();
  broadcastJson({ t: 'mic', error: why });
}
function startMic(from, rate) {
  stopMic();
  const mine = ++micTry;
  rate = int(rate, 8000, 48000);
  if (WIN) return micFailed('The microphone is not supported to a Windows computer yet.');
  const play = (out) => {
    if (mine !== micTry) return; // turned off, or started again, while the device was looked up
    const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0',
      '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0', ...out], { stdio: ['pipe', 'ignore', 'ignore'] });
    const me = mic = { proc, from, bytes: 0, peak: 0 };
    proc.stdin.on('error', () => {});
    proc.on('error', () => {});
    proc.on('close', () => { if (mic === me) micFailed('The microphone player stopped on the computer.'); });
    console.log(`Microphone on (${from ? 'direct' : 'hub'}, ${rate} Hz).`);
  };
  if (TEST) return play(['-f', 'null', '-']);
  // Find the virtual device by name. ffmpeg prints its list of sound devices on the error stream.
  const want = String(cfg.micDevice || 'BlackHole').toLowerCase();
  execFile('ffmpeg', ['-hide_banner', '-f', 'lavfi', '-i', 'anullsrc', '-t', '0.1', '-f', 'audiotoolbox', '-list_devices', 'true', '-'],
    { timeout: 8000 }, (err, so, se) => {
      if (mine !== micTry) return;
      let index = -1;
      for (const line of String(se || '').split('\n')) {
        const m = /\]\s*\[(\d+)\]\s+(.*),\s*\S+\s*$/.exec(line);
        if (m && m[2].toLowerCase().includes(want)) { index = Number(m[1]); break; }
      }
      if (index < 0) return micFailed('The microphone needs the free BlackHole sound device on the computer. It is not installed yet.');
      play(['-f', 'audiotoolbox', '-audio_device_index', String(index), '-']);
      if (mic && cfg.micSwitchInput !== false) takeInput(want);
    });
}
function micData(from, data) {
  if (!mic || mic.from !== from || data.length > 65536) return;
  const pipe = mic.proc.stdin;
  if (!pipe.writable || pipe.writableLength > 256 * 1024) return; // the player is behind: drop, do not pile up delay
  mic.bytes += data.length;
  for (let i = 0; i + 1 < data.length; i += 32) { const v = Math.abs(data.readInt16LE(i)); if (v > mic.peak) mic.peak = v; } // for the log
  pipe.write(data);
}
function stopMic(from) {
  micTry++;
  if (!mic || (from !== undefined && mic.from !== from)) return;
  const { proc, bytes, peak } = mic;
  mic = null;
  console.log(`Microphone off after ${Math.round(bytes / 1024)} KB, loudest ${Math.round(peak / 327.67)}%.`);
  proc.stdin.end();
  setTimeout(() => proc.kill(), 500).unref();
  giveInputBack();
}

function captureArgs() {
  if (TEST) return ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30'];
  const cur = showCursor ? '1' : '0';
  // Capture at 60 a second even though 30 are sent: each sent frame is then at most 17 ms old instead of 33.
  if (!WIN) return ['-f', 'avfoundation', '-capture_cursor', cur, '-framerate', '60', '-i', `Capture screen ${screen}:none`];
  const args = ['-f', 'gdigrab', '-framerate', '30', '-draw_mouse', cur];
  // One screen: grab the whole desktop. More than one: grab only the chosen screen's area.
  const s = helperInfo.screens[screen];
  if (helperInfo.screens.length > 1 && s && s.w > 0 && s.h > 0) {
    args.push('-offset_x', String(s.x), '-offset_y', String(s.y), '-video_size', `${s.w}x${s.h}`);
  }
  return args.concat('-i', 'desktop');
}

/** True when an H.264 frame carries an SPS (type 7) or IDR (type 5) unit near its start: a keyframe. */
function isKeyframe(au) {
  const end = Math.min(au.length - 4, 600);
  for (let i = 0; i < end; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      const type = au[i + 3] & 31;
      if (type === 7 || type === 5) return true;
      if (type === 1) return false;
    }
  }
  return false;
}

// Only one capture may run at a time: a new one started while the old one is still closing gets no picture.
const dying = new Set(); // captures that were told to stop and have not exited yet
let wantStart = false;
let startTimer = null;
/** Start shortly after a viewer joins, so its first messages (video yes/no, pointer, screen) are already in. */
function scheduleStart() {
  if (ff || startTimer) return;
  startTimer = setTimeout(() => { startTimer = null; if (viewerCount() > 0) startStream(); }, 300);
}
/** Restart the capture if what the viewers can do no longer matches how the picture is being sent. */
function checkMode() { if (ff && (wantMode() !== mode || (mode === 'direct' && ultraWidth() !== ultraNow))) { stopStream(); startStream(); } }
/** How wide the full-sharpness level should be: as wide as the biggest screen among the viewers, no more.
 *  Pixels a viewer's screen cannot show only make its decoder and the network work harder. */
let ultraNow = 0;
function ultraWidth() {
  let w = 0;
  for (const c of wss.clients) w = Math.max(w, c.px || 3840);
  return Math.min(3840, Math.max(1920, Math.ceil(w / 16) * 16));
}

// Commands to the running ffmpeg. Each video branch starts with two filters: "metadata@gN" is a gate (while it is
// enabled it drops every frame), and "setpts@kN" moves the clock ahead. The encoder makes a keyframe when 2 seconds
// passed since the last one, so a jump of the clock gets one at once.
let video = null; // { proc, open: levels that run, jump: clock offset per level, current: the level being sent, keyAt }
function tellVideo(line) { if (video && video.proc.stdin.writable) video.proc.stdin.write('c' + line + '\n'); }
function keyframeNow(i) {
  video.jump[i] += 61; // frames of the shared 30-a-second clock: just over 2 seconds
  tellVideo(`setpts@k${i} -1 expr PTS+${video.jump[i]}`);
}
/** Runs the wanted level, and pauses the others once its first keyframe has taken over. */
function checkLevels() {
  if (!video || ff !== video.proc) return;
  if (!video.open.has(level)) {
    video.open.add(level);
    keyframeNow(level);
    tellVideo(`metadata@g${level} -1 enable 0`);
    video.openedAt = Date.now();
  } else if (video.current !== level && Date.now() - video.openedAt > 1500) { // it runs but no keyframe came: ask again
    video.openedAt = Date.now();
    tellVideo(`metadata@g${level} -1 enable 0`);
    keyframeNow(level);
  }
  if (video.current !== level) return;
  for (const i of [...video.open]) if (i !== level) { video.open.delete(i); tellVideo(`metadata@g${i} -1 enable 1`); }
}
/** A viewer needs a whole picture (it just joined, fell behind, or lost a frame). At most two a second. */
function askKeyframe() {
  if (!video || ff !== video.proc || video.current !== level || Date.now() - video.keyAt < 500) return;
  video.keyAt = Date.now();
  keyframeNow(level);
}

function startStream() {
  if (ff) return;
  if (dying.size > 0) { wantStart = true; return; } // start as soon as the old capture is gone
  wantStart = false;
  streamError = '';
  const next = wantMode();
  if (next !== mode) { mode = next; level = MODES[mode].start; failedAt.fill(0); baseRtt = Infinity; goodRun = 0; }
  const maxW = Number(cfg.maxWidth) || 1920;
  if (mode === 'direct') {
    ultraNow = ultraWidth();
    const top = MODES.direct.levels[MODES.direct.levels.length - 1];
    top.width = ultraNow;
    top.kbps = ultraNow > 2600 ? 24000 : 16000;
  }
  const outs = mode !== 'jpeg' ? MODES[mode].levels : JPEGS;
  const software = mode !== 'jpeg' && cfg.encoder !== 'hardware';
  // One shared 30-a-second step, then one branch per level. (Measured: a branch with its own frame rate adds delay.)
  const gate = (i) => (mode !== 'jpeg' ? `metadata@g${i}=mode=select:key=rd:enable=${i === level ? 0 : 1},setpts@k${i}=PTS,` : '');
  const graph = `[0:v]fps=30,split=${outs.length}${outs.map((o, i) => `[s${i}]`).join('')};` +
    outs.map((o, i) => `[s${i}]${gate(i)}scale='min(${o.full ? o.width : Math.min(o.width, maxW)},iw)':-2${software ? ',format=yuv420p' : ''}[o${i}]`).join(';');
  const args = ['-hide_banner', '-loglevel', 'error', '-stats_period', '0.05', ...captureArgs(), '-filter_complex', graph];
  outs.forEach((o, i) => {
    if (mode !== 'jpeg') {
      // A keyframe every 2 seconds (or when asked for), no B-frames, a marker in front of every frame.
      // "passthrough": a paused branch must not be filled up with repeated frames.
      const enc = software
        // maxrate/bufsize keep any one frame (keyframes too) to about a quarter second of data, so no big bursts.
        ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-b:v', `${o.kbps}k`, '-maxrate', `${o.kbps}k`, '-bufsize', `${Math.round(o.kbps / 4)}k`]
        : ['-c:v', 'h264_videotoolbox', '-realtime', '1', '-allow_sw', '1', '-b:v', `${o.kbps}k`];
      args.push('-map', `[o${i}]`, ...enc, '-fps_mode', 'passthrough', '-g', '600',
        '-force_key_frames', 'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+2))', '-bf', '0', '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', `pipe:${3 + i}`);
    } else {
      args.push('-map', `[o${i}]`, '-c:v', 'mjpeg', '-q:v', String(o.q), ...o.extra, '-f', 'mjpeg', `pipe:${3 + i}`);
    }
  });
  const proc = spawn('ffmpeg', args, { stdio: [mode === 'jpeg' ? 'ignore' : 'pipe', 'ignore', 'pipe', ...outs.map(() => 'pipe')] });
  ff = proc;
  const mine = video = mode === 'jpeg' ? null : { proc, open: new Set([level]), jump: outs.map(() => 0), current: level, keyAt: Date.now(), openedAt: 0 };
  if (proc.stdin) proc.stdin.on('error', () => {});
  const procMode = mode;
  let gotFrame = false;
  const first = () => {
    if (!gotFrame && streamError) { streamError = ''; broadcastJson(statusMsg()); }
    gotFrame = true;
  };
  outs.forEach((o, i) => {
    let buf = Buffer.alloc(0);
    let scan = 0;
    const pipe = proc.stdio[3 + i];
    pipe.on('error', () => {});
    if (procMode !== 'jpeg') {
      let arrivals = 0; // counts data events, to see whether anything arrived while a timer was waiting
      const emit = (au) => {
        first();
        if (ff !== proc) return;
        const key = isKeyframe(au);
        if (mine.current !== level && i === level && key) { mine.current = level; checkLevels(); } // switch levels on a keyframe
        if (i === mine.current) broadcastFrame(key ? F_KEY : F_DELTA, au);
      };
      pipe.on('data', (chunk) => {
        arrivals += 1;
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          const next = buf.indexOf(AUD, Math.max(scan, 4)); // the marker of the following frame
          if (next === -1) { scan = Math.max(4, buf.length - 3); break; }
          const end = buf[next - 1] === 0 ? next - 1 : next; // start codes are 3 or 4 bytes long
          const au = buf.subarray(0, end);
          buf = buf.subarray(end);
          scan = 0;
          emit(au);
        }
        // What is left is the newest frame. The encoder writes a frame in one go, so if nothing more arrives in
        // the next few milliseconds it is complete: send it now rather than when the next frame starts (33 ms
        // later). Frames too big for one pipe-full get a little longer. If a frame is ever cut short anyway,
        // the viewer drops it and carries on from the next keyframe.
        if (buf.length > 6) {
          const seen = arrivals;
          setTimeout(() => setImmediate(() => {
            if (seen !== arrivals || ff !== proc || !buf.length) return;
            const au = buf;
            buf = Buffer.alloc(0);
            scan = 0;
            emit(au);
          }), buf.length < 60 * 1024 ? 3 : 8);
        }
      });
    } else {
      pipe.on('data', (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          const end = buf.indexOf(EOI, scan);
          if (end === -1) { scan = Math.max(0, buf.length - 1); break; }
          const frame = buf.subarray(0, end + 2);
          buf = buf.subarray(end + 2);
          scan = 0;
          first();
          if (ff !== proc) return;
          const lv = MODES.jpeg.levels[level];
          if (i !== lv.pic) continue;                                         // not the picture in use right now
          const now = Date.now();
          if (lv.fps < 30 && now - lastFrameAt < 1000 / lv.fps - 8) continue; // keep to this level's frame rate
          lastFrameAt = now;
          broadcastFrame(F_JPEG, frame);
        }
      });
    }
  });
  let errText = '';
  // ffmpeg also answers every command here; only real errors are of interest.
  proc.stdio[2].on('data', (d) => { errText = (errText + String(d).replace(/Enter command:[^\n]*\n?|Command reply[^\n]*\n?/g, '').trim()).slice(-600); });
  proc.on('error', (e) => { errText = String(e.message); });
  // No picture after a few seconds usually means macOS is waiting for permission.
  const waitTimer = setTimeout(() => {
    if (ff !== proc || gotFrame || WIN) return;
    streamError = 'No picture yet. On the Mac, allow Screen Recording (System Settings > Privacy & Security), then reconnect.';
    broadcastJson(statusMsg());
  }, 4000);
  proc.on('close', () => {
    clearTimeout(waitTimer);
    if (ff !== proc) return; // replaced or stopped on purpose
    ff = null;
    streamError = gotFrame ? 'Screen capture stopped.' : 'Screen capture failed. ' +
      (WIN ? 'Check that ffmpeg is installed on the PC. ' : 'Allow Screen Recording for this app in System Settings. ') +
      errText.trim();
    console.log(streamError);
    broadcastJson(statusMsg());
    // A capture that was working and stopped (a monitor plugged in or out, a new resolution) is started again.
    // Three stops within a minute: give up, so a capture that cannot run does not loop.
    const now = Date.now();
    captureStops = captureStops.filter((t) => now - t < 60000);
    if (!gotFrame || captureStops.length >= 3) return;
    captureStops.push(now);
    input('info'); // the list of screens may have changed
    setTimeout(() => {
      if (ff || viewerCount() === 0) return;
      if (screen >= (helperInfo.screens.length || 1)) screen = 0;
      startStream();
    }, 1500);
  });
  broadcastJson(statusMsg());
}
let captureStops = []; // when the capture last stopped by itself
function stopStream() {
  if (!ff) return;
  const proc = ff;
  ff = null;
  dying.add(proc);
  proc.once('close', () => {
    dying.delete(proc);
    if (wantStart && dying.size === 0) { wantStart = false; if (viewerCount() > 0) startStream(); }
  });
  proc.kill('SIGTERM');
  // A capture stuck on a permission prompt ignores SIGTERM.
  setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); }, 1500).unref();
}

// ---------- quality control ----------
// Once a second every viewer gets a tiny "ping" on the same connection as the picture and answers it.
// If the answer comes back late, pictures are queueing up, so the quality steps down at once.
// When answers stay quick for a few seconds, it steps up again. Nothing restarts, so nothing freezes.
let pingId = 0, pingSent = 0, pingExpected = 0, pongs = [];
const sentAt = new Map();  // ping id -> time sent (last few), so late answers still count as slow ones
let recentAnswers = [];    // answers per ping lately; a viewer that never answers is left out
let baseRtt = Infinity, goodRun = 0, holdUntil = 0, lastUpAt = 0, lastUpLevel = -1;
const failedAt = new Array(16).fill(0); // when stepping up to a level last went badly
const viewerCount = () => wss.clients.size + hubViewers;

// ---------- display and lock ----------
// The host never locks the computer by itself. The Lock button in the viewer locks the Mac and turns its display
// off. A viewer joining wakes the display again, so the lock screen is there to type the computer's password into.
// Optional: "lockAfter" in config.json (minutes) locks the same way that long after the last viewer left.
let present = false, lockTimer = null, displayOff = false;
function wakeDisplay() {
  displayOff = false;
  if (!WIN && !TEST) spawn('caffeinate', ['-u', '-t', '5'], { stdio: 'ignore' }).on('error', () => {});
}
function lockNow() {
  if (TEST) return;
  if (WIN) return void spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { stdio: 'ignore' }).on('error', () => {});
  displayOff = true;
  execFile('ioreg', ['-n', 'Root', '-d1', '-a'], (err, out) => {
    if (err || !String(out).includes('CGSSessionScreenIsLocked')) { input('key 12 1 10'); input('key 12 0 10'); } // Ctrl+Cmd+Q
    setTimeout(() => {
      if (!displayOff) return; // someone clicked or typed in the meantime
      spawn('pmset', ['displaysleepnow'], { stdio: 'ignore' }).on('error', () => {});
    }, 1500);
  });
}
/** Call whenever a viewer joined or left. */
function presence() {
  if (WIN || TEST) return;
  const on = viewerCount() > 0;
  if (on) { clearTimeout(lockTimer); lockTimer = null; }
  if (on && !present) wakeDisplay();
  else if (!on && present) {
    const minutes = Number(cfg.lockAfter) || 0;
    if (minutes > 0 && !displayOff) lockTimer = setTimeout(() => { lockTimer = null; if (viewerCount() === 0) lockNow(); }, minutes * 60000);
  }
  present = on;
}
function setLevel(n) {
  n = Math.max(0, Math.min(MODES[mode].levels.length - 1, n));
  if (n === level) return;
  level = n;
  checkLevels();
  broadcastJson(statusMsg());
}
setInterval(() => {
  const now = Date.now();
  if (!ff || viewerCount() === 0) {
    level = MODES[mode].start; baseRtt = Infinity; goodRun = 0; pingSent = 0; failedAt.fill(0); recentAnswers = []; sentAt.clear();
    return;
  }
  checkLevels();
  recentAnswers.push(pongs.length);
  if (recentAnswers.length > 10) recentAnswers.shift();
  const responders = Math.min(pingExpected, Math.max(...recentAnswers));
  if (pingSent && responders > 0) {
    const complete = pongs.length >= responders;
    const worst = complete ? Math.max(...pongs) : 2500;         // no answer within a second counts as very slow
    if (complete) baseRtt = Math.min(baseRtt + 0.5, worst, 400); // the normal delay of this connection
    const extra = worst - (Number.isFinite(baseRtt) ? baseRtt : worst);
    if (extra > 150 && now >= holdUntil) {
      if (level === lastUpLevel && now - lastUpAt < 15000) failedAt[level] = now; // just tried, the link could not carry it
      setLevel(level - (extra > 600 ? 2 : 1));
      goodRun = 0; holdUntil = now + 2000;
    } else if (extra < 60) {
      goodRun += 1;
      // Step up after 5 good seconds, but do not retry a level that failed in the last minute.
      if (goodRun >= 5 && now >= holdUntil && level < MODES[mode].levels.length - 1 && now - failedAt[level + 1] > 60000) {
        setLevel(level + 1);
        lastUpAt = now; lastUpLevel = level;
        goodRun = 0; holdUntil = now + 2000;
      }
    } else goodRun = 0;
  }
  pingId += 1; pingSent = now; pingExpected = viewerCount(); pongs = [];
  sentAt.set(pingId, now); sentAt.delete(pingId - 6);
  broadcastJson({ t: 'ping', id: pingId });
}, 1000).unref();

// ---------- apps (Mac) ----------
// The viewer's Apps list: what is running (tap to switch to it) and what is installed (tap to open it).
// The viewer sends back only a number from the list it was given, never a path or a name.
let appList = [];
function listApps() {
  if (TEST) { appList = [{ n: 'Finder', r: 1 }, { n: 'Safari', r: 1 }, { n: 'Calculator' }, { n: 'Notes' }]; return broadcastJson({ t: 'apps', list: appList }); }
  if (WIN) return broadcastJson({ t: 'apps', list: [] });
  execFile('lsappinfo', ['list'], { maxBuffer: 4 * 1024 * 1024 }, async (err, out) => {
    const apps = new Map(); // path -> { n, r, path }
    for (const block of err ? [] : String(out).split(/^\s*\d+\) /m)) { // one block per running program
      const m = /bundle path="([^"\n]+\.app)"/.exec(block);
      if (m && block.includes('type="Foreground"')) apps.set(m[1], { n: path.basename(m[1], '.app'), r: 1, path: m[1] });
    }
    for (const dir of ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', path.join(os.homedir(), 'Applications')]) {
      const names = await fs.promises.readdir(dir).catch(() => []);
      for (const f of names) {
        const full = path.join(dir, f);
        if (f.endsWith('.app') && !f.startsWith('.') && !apps.has(full)) apps.set(full, { n: f.slice(0, -4), path: full });
      }
    }
    appList = [...apps.values()].sort((a, b) => (b.r || 0) - (a.r || 0) || a.n.localeCompare(b.n));
    broadcastJson({ t: 'apps', list: appList.map((a) => ({ n: a.n, r: a.r })) });
  });
}
function openApp(i) {
  const a = appList[i];
  if (a && a.path && !TEST) execFile('open', ['-a', a.path], () => {});
}

// ---------- clipboard and files ----------
// Paste: text from the viewer goes on this computer's clipboard and Cmd+V is pressed.
// Copy: Cmd+C is pressed and the clipboard text is sent to the viewer.
// Files: the viewer can browse the home folder, download a file from it, and upload a file into it.
const HOME = process.env.RD_HOME || os.homedir();
const MAX_FILE = 200 * 1024 * 1024;
const CHUNK = 48 * 1024;
let testClipboard = ''; // RD_TEST=1 never touches the real clipboard
const downloads = new Map(); // id -> { fd, size, pos, seq, acked }
const uploads = new Map();   // id -> { fd, file, rel, got, size }

/** Turns a path relative to the home folder into a full path, or null if it would leave the home folder. */
function homePath(rel) {
  const full = path.resolve(HOME, String(rel || '').replace(/^[/\\]+/, ''));
  return full === HOME || full.startsWith(HOME + path.sep) ? full : null;
}
const relPath = (full) => path.relative(HOME, full).split(path.sep).join('/');

// Without a language setting (as when the host starts by itself at login) pbcopy and pbpaste ruin everything but English.
const UTF8 = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
function setClipboard(text, done) {
  if (TEST) { testClipboard = text; return done(); }
  const p = spawn(WIN ? 'clip' : 'pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'], env: UTF8 });
  p.on('error', () => {});
  p.on('close', done);
  p.stdin.on('error', () => {});
  p.stdin.end(text);
}
function getClipboard(done) {
  if (TEST) return done(testClipboard);
  const [cmd, args] = WIN ? ['powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']] : ['pbpaste', []];
  execFile(cmd, args, { maxBuffer: 2 * 1024 * 1024, env: UTF8 }, (err, out) => done(err ? '' : String(out)));
}
/** Presses a letter with Cmd (Ctrl on Windows): 8 = C, 9 = V. */
function pressShortcut(macKey) {
  if (WIN) {
    const vk = WIN_KEYS[macKey];
    for (const line of ['key 162 1 0', `key ${vk} 1 0`, `key ${vk} 0 0`, 'key 162 0 0']) input(line);
  } else {
    input(`key ${macKey} 1 8`);
    input(`key ${macKey} 0 8`);
  }
}

async function listFolder(rel) {
  const full = homePath(rel);
  if (!full) return broadcastJson({ t: 'ls', path: '', entries: [], error: 'That folder is outside your home folder.' });
  try {
    const items = (await fs.promises.readdir(full, { withFileTypes: true })).filter((d) => !d.name.startsWith('.')).slice(0, 1000);
    const entries = [];
    for (const d of items) {
      if (d.isDirectory()) entries.push({ n: d.name, d: 1 });
      else if (d.isFile()) {
        const st = await fs.promises.stat(path.join(full, d.name)).catch(() => null);
        if (st) entries.push({ n: d.name, s: st.size });
      }
    }
    entries.sort((a, b) => (b.d || 0) - (a.d || 0) || a.n.localeCompare(b.n));
    broadcastJson({ t: 'ls', path: relPath(full), entries });
  } catch (e) {
    broadcastJson({ t: 'ls', path: relPath(full), entries: [], error: e.code === 'EPERM' || e.code === 'EACCES'
      ? 'This computer has not allowed access to that folder yet.' : 'Cannot open that folder.' });
  }
}

/** Nobody is connected any more: unfinished file transfers are closed, so they cannot block the next ones. */
function dropTransfers() {
  if (viewerCount() > 0) return;
  for (const id of [...downloads.keys()]) endDownload(id, 'Cancelled.');
  for (const id of [...uploads.keys()]) endUpload(id, 'Cancelled.');
}
function endDownload(id, error) {
  const d = downloads.get(id);
  if (!d) return;
  downloads.delete(id);
  fs.close(d.fd, () => {});
  broadcastJson(error ? { t: 'fail', id, error } : { t: 'done', id });
}
/** Sends the next pieces of a download. At most 8 pieces are on the way at a time; the viewer confirms each. */
function pumpDownload(id) {
  const d = downloads.get(id);
  if (!d || d.busy) return;
  if (d.pos >= d.size) { if (d.acked >= d.seq) endDownload(id); return; }
  if (d.seq - d.acked >= 8) return;
  d.busy = true;
  const buf = Buffer.alloc(Math.min(CHUNK, d.size - d.pos));
  fs.read(d.fd, buf, 0, buf.length, d.pos, (err, n) => {
    d.busy = false;
    if (!downloads.has(id)) return;
    if (err || n <= 0) return endDownload(id, 'Could not read the file.');
    d.pos += n;
    broadcastJson({ t: 'chunk', id, q: d.seq, d: buf.subarray(0, n).toString('base64') });
    d.seq += 1;
    pumpDownload(id);
  });
}
function startDownload(id, rel) {
  const full = homePath(rel);
  if (!full || downloads.size >= 2) return broadcastJson({ t: 'fail', id, error: 'Cannot send that file.' });
  fs.open(full, 'r', (err, fd) => {
    if (err) return broadcastJson({ t: 'fail', id, error: 'Cannot open that file.' });
    fs.fstat(fd, (e2, st) => {
      if (e2 || !st.isFile() || st.size > MAX_FILE) {
        fs.close(fd, () => {});
        return broadcastJson({ t: 'fail', id, error: st && st.size > MAX_FILE ? 'The file is larger than 200 MB.' : 'Cannot send that file.' });
      }
      downloads.set(id, { fd, size: st.size, pos: 0, seq: 0, acked: 0, busy: false });
      broadcastJson({ t: 'file', id, name: path.basename(full), size: st.size });
      pumpDownload(id);
    });
  });
}

function startUpload(id, m) {
  const dir = homePath(m.dir);
  const name = path.basename(String(m.name || 'file')).replace(/[\\/:]/g, '_').replace(/^\.+/, '') || 'file';
  const size = Number(m.size) || 0;
  if (!dir || size > MAX_FILE || uploads.size >= 2) return broadcastJson({ t: 'fail', id, error: size > MAX_FILE ? 'The file is larger than 200 MB.' : 'Cannot save there.' });
  // Never overwrite: "name.txt" becomes "name (1).txt" if it exists.
  const ext = path.extname(name), stem = path.basename(name, ext);
  let file = path.join(dir, name);
  for (let i = 1; fs.existsSync(file) && i < 1000; i++) file = path.join(dir, `${stem} (${i})${ext}`);
  fs.open(file, 'wx', (err, fd) => {
    if (err) return broadcastJson({ t: 'fail', id, error: 'Cannot save in that folder.' });
    uploads.set(id, { fd, file, got: 0, size });
    broadcastJson({ t: 'put-ack', id, q: -1 }); // ready for the first piece
  });
}
function uploadData(id, m) {
  const u = uploads.get(id);
  if (!u || typeof m.d !== 'string') return;
  const buf = Buffer.from(m.d, 'base64');
  if (u.got + buf.length > MAX_FILE) return endUpload(id, 'The file is larger than 200 MB.');
  fs.write(u.fd, buf, 0, buf.length, u.got, (err) => {
    if (err) return endUpload(id, 'Could not write the file.');
    broadcastJson({ t: 'put-ack', id, q: int(m.q, 0, 1e9) });
  });
  u.got += buf.length;
}
function endUpload(id, error) {
  const u = uploads.get(id);
  if (!u) return;
  uploads.delete(id);
  fs.close(u.fd, () => {
    if (error) { fs.unlink(u.file, () => {}); broadcastJson({ t: 'fail', id, error }); }
    else broadcastJson({ t: 'put-done', id, path: relPath(u.file) });
  });
}

// ---------- input messages ----------
const num = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0).toFixed(5);
const int = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : 0)));

// The viewer sends Mac key codes. On Windows they are turned into Windows key codes here.
// Cmd (54, 55) becomes Ctrl, so Cmd+C on a Mac keyboard copies on the PC.
const WIN_KEYS = { 0: 0x41, 1: 0x53, 2: 0x44, 3: 0x46, 4: 0x48, 5: 0x47, 6: 0x5a, 7: 0x58, 8: 0x43, 9: 0x56, 11: 0x42,
  12: 0x51, 13: 0x57, 14: 0x45, 15: 0x52, 16: 0x59, 17: 0x54, 18: 0x31, 19: 0x32, 20: 0x33, 21: 0x34, 22: 0x36,
  23: 0x35, 24: 0xbb, 25: 0x39, 26: 0x37, 27: 0xbd, 28: 0x38, 29: 0x30, 30: 0xdd, 31: 0x4f, 32: 0x55, 33: 0xdb,
  34: 0x49, 35: 0x50, 36: 0x0d, 37: 0x4c, 38: 0x4a, 39: 0xde, 40: 0x4b, 41: 0xba, 42: 0xdc, 43: 0xbc, 44: 0xbf,
  45: 0x4e, 46: 0x4d, 47: 0xbe, 48: 0x09, 49: 0x20, 50: 0xc0, 51: 0x08, 53: 0x1b, 54: 0xa3, 55: 0xa2, 56: 0xa0,
  57: 0x14, 58: 0xa4, 59: 0xa2, 60: 0xa1, 61: 0xa5, 62: 0xa3, 76: 0x0d, 96: 0x74, 97: 0x75, 98: 0x76, 99: 0x72,
  100: 0x77, 101: 0x78, 103: 0x7a, 109: 0x79, 111: 0x7b, 115: 0x24, 116: 0x21, 117: 0x2e, 118: 0x73, 119: 0x23,
  120: 0x71, 121: 0x22, 122: 0x70, 123: 0x25, 124: 0x27, 125: 0x28, 126: 0x26 };
const WIN_EXTENDED = new Set([54, 61, 62, 76, 115, 116, 117, 119, 121, 123, 124, 125, 126]);

function onMessage(m, from) { // from = the local viewer's socket, or null when it came through the hub
  if (!m || typeof m !== 'object') return;
  if (displayOff && (m.t === 'down' || m.t === 'key')) wakeDisplay(); // after Lock, a click or key brings the display back
  switch (m.t) {
    case 'lock': return lockNow();
    case 'move':
      return input(`move ${screen} ${num(m.x)} ${num(m.y)}`);
    case 'down':
    case 'up':
      return input(`${m.t} ${m.b === 2 ? 2 : 0} ${screen} ${num(m.x)} ${num(m.y)} ${int(m.c, 1, 3)}`);
    case 'scroll':
      return input(`scroll ${int(m.dx, -2000, 2000)} ${int(m.dy, -2000, 2000)}`);
    case 'key': {
      const k = int(m.k, 0, 127);
      if (!WIN) return input(`key ${k} ${m.d ? 1 : 0} ${int(m.f, 0, 15)}`);
      const vk = WIN_KEYS[k];
      if (vk === undefined) return;
      return input(`key ${vk} ${m.d ? 1 : 0} ${WIN_EXTENDED.has(k) ? 1 : 0}`);
    }
    case 'text':
      if (typeof m.s !== 'string' || !m.s) return;
      return input(`text ${Buffer.from(m.s.slice(0, 2000), 'utf8').toString('base64')}`);
    case 'echo': // a viewer timing its own round trip to this computer
      return broadcastJson({ t: 'echo', n: String(m.n).slice(0, 16) });
    case 'pong':
      if (sentAt.has(m.id)) pongs.push(Date.now() - sentAt.get(m.id));
      return;
    case 'release':
      if (helper) input('release');
      return;
    case 'paste':
      if (typeof m.s !== 'string' || !m.s) return;
      return setClipboard(m.s.slice(0, 200000), () => {
        pressShortcut(9);
        if (m.enter === true) setTimeout(() => { input('key 36 1 0'); input('key 36 0 0'); }, 400); // after the app took the text in
      });
    case 'copy':
      pressShortcut(8);
      return void setTimeout(() => getClipboard((text) => broadcastJson({ t: 'clip', s: text.slice(0, 100000) })), 300);
    case 'ls': return void listFolder(m.path);
    case 'get': return startDownload(String(m.id).slice(0, 40), m.path);
    case 'ack': {
      const d = downloads.get(String(m.id));
      if (d) { d.acked = Math.max(d.acked, int(m.q, 0, 1e9) + 1); pumpDownload(String(m.id)); }
      return;
    }
    case 'cancel': endDownload(String(m.id), 'Cancelled.'); return endUpload(String(m.id), 'Cancelled.');
    case 'put': return startUpload(String(m.id).slice(0, 40), m);
    case 'put-data': return uploadData(String(m.id), m);
    case 'put-end': return endUpload(String(m.id));
    case 'caps': // can this viewer decode video?
      console.log(`Viewer (${from ? 'direct' : 'hub'}) video: ${m.h264 === true ? 'yes' : 'no - ' + String(m.why || 'no reason given').slice(0, 160)}`);
      if (from) { from.video = m.h264 === true; from.px = int(m.px, 0, 16000); }
      else if (m.h264 !== true) hubVideo = false;
      else if (hubVideo === null) hubVideo = true;
      return checkMode();
    case 'keyframe': return askKeyframe();
    case 'cursor':
      if (showCursor === !!m.on) return;
      showCursor = !!m.on;
      if (ff) { stopStream(); startStream(); }
      return;
    case 'sound':
      if (from) from.sound = !!m.on; else hubSound = !!m.on;
      return checkSound();
    case 'mic':
      if (m.on) return startMic(from, m.rate);
      return stopMic(from);
    case 'apps': return listApps();
    case 'open': return openApp(int(m.i, 0, 9999));
    case 'screen': {
      const count = helperInfo.screens.length || 1;
      screen = int(m.i, 0, count - 1);
      stopStream();
      startStream();
      return broadcastJson(statusMsg());
    }
    default:
  }
}

server.on('upgrade', (req, socket, head) => {
  let sameOrigin = false;
  try { sameOrigin = new URL(req.headers.origin).host === req.headers.host; } catch { /* no origin */ }
  if (req.url !== '/ws' || !sameOrigin || !authed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.send(JSON.stringify(statusMsg()));
    input('info'); // refresh screen list and control status
    presence();
    scheduleStart();
    checkMode(); // a newcomer has not said yet that it can do video
    ws.on('message', (data, isBinary) => {
      if (isBinary) return micData(ws, data); // the only binary a viewer sends is its microphone
      try { onMessage(JSON.parse(data.toString()), ws); } catch { /* ignore bad input */ }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (helper) input('release');
      presence();
      checkSound();
      stopMic(ws);
      dropTransfers();
      if (wss.clients.size === 0 && hubViewers === 0) stopStream(); else checkMode();
    });
  });
});

// ---------- hub (optional) ----------
// With "hub": { "url": "wss://.../host", "key": "..." } in config.json, this computer calls out to the hub
// and shows up in its device list. Viewers on the hub are then served through that one connection.
let hubWs = null;
let hubViewers = 0;
let hubLogin = ''; // changes when the hub's password changes
let hubHostName = ''; // shown to direct viewers as the way back to the device list
try { hubHostName = new URL(cfg.hub.url).host; } catch { /* no hub set */ }
function hubConnect() {
  if (!cfg.hub || !cfg.hub.url || !cfg.hub.key) return;
  const ws = new WebSocket(cfg.hub.url, { headers: { Authorization: 'Bearer ' + cfg.hub.key }, maxPayload: 300 * 1024, handshakeTimeout: 15000 });
  hubWs = ws;
  let alive = null;
  const beat = () => { clearTimeout(alive); alive = setTimeout(() => ws.terminate(), 70000); }; // the hub pings every 25 s
  ws.on('open', () => {
    console.log('Connected to the hub.');
    beat();
    // "direct" in config.json is this computer's own HTTPS address (Tailscale). The hub offers it as the fast link.
    if (typeof cfg.direct === 'string') ws.send(JSON.stringify({ t: 'hello', direct: cfg.direct }));
    ws.send(JSON.stringify(statusMsg()));
  });
  ws.on('ping', beat);
  ws.on('message', (data, isBinary) => {
    if (isBinary) return micData(null, data);
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t !== 'hub') return onMessage(m, null); // input from a viewer
    if (typeof m.login === 'string' && m.login !== hubLogin) {
      if (hubLogin) { // the hub got a new password: logins on this computer's own address end too
        console.log('The hub login was changed: everyone has to log in again.');
        sessions.clear();
        for (const v of wss.clients) v.close();
      }
      hubLogin = m.login;
    }
    const before = hubViewers;
    hubViewers = Math.max(0, Number(m.viewers) || 0);
    if (hubViewers === 0) { hubVideo = null; hubSound = false; stopMic(null); }
    presence();
    checkSound();
    dropTransfers();
    if (before === 0 && hubViewers > 0) ws.needKey = true;
    if (hubViewers > 0) { input('info'); scheduleStart(); ws.send(JSON.stringify(statusMsg())); }
    if (hubViewers < before && helper) input('release');
    if (hubViewers === 0 && wss.clients.size === 0) stopStream(); else checkMode();
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    clearTimeout(alive);
    if (hubWs === ws) hubWs = null;
    if (hubViewers > 0 && helper) input('release');
    hubViewers = 0; hubVideo = null; hubSound = false; stopMic(null);
    presence();
    checkSound();
    dropTransfers();
    if (wss.clients.size === 0) stopStream(); else checkMode();
    setTimeout(hubConnect, 5000).unref();
  });
}

// ---------- start ----------
if (TEST) helperInfo = { trusted: true, capture: true, screens: [{ w: 1920, h: 1080 }] };
else { buildHelper(); startHelper(); if (!WIN) giveInputBack(); } // a microphone switch left over from a stopped run is undone
// Keep the Mac and its display awake while the host is running. (On Windows the input helper does this.)
if (!WIN && !TEST) spawn('caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {});

function shutdown() {
  if (ff) ff.kill('SIGKILL');
  if (helper) helper.kill();
  if (mic) { try { mic.proc.kill(); } catch { /* gone */ } }
  if (!WIN && !TEST) giveInputBack(true); // the Mac gets its own microphone back
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Only this computer can reach the host: the hub and the Tailscale link both come in through 127.0.0.1.
// "lan": true in config.json opens it to the local network again (plain http, so only on a network you trust).
// The log is kept small: past 5 MB only its last part stays.
if (!TEST) {
  try {
    const logFile = path.join(DIR, 'host.log');
    if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.writeFileSync(logFile, fs.readFileSync(logFile).subarray(-512 * 1024));
  } catch { /* no log file */ }
}
server.listen(cfg.port, cfg.lan === true ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Remote Desk is running: http://localhost:${cfg.port}`);
  hubConnect();
});
