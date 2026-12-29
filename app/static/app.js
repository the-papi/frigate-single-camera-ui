'use strict';
/*
 * Frigate single camera UI – a simple Frigate viewer (PWA).
 *
 * All times are unix seconds (wall clock). Recorded playback uses Frigate's
 * VOD HLS endpoint one clock-hour at a time. VOD concatenates segments and
 * skips gaps, so we map between video time and wall time using the
 * recording segment list of that hour.
 */

const $ = (id) => document.getElementById(id);
const video = $('video');
const liveImg = $('live');
const canvas = $('timeline');
const ctx = canvas.getContext('2d');

const HOUR = 3600;
const MIN_SPAN = 60;            // 1 minute
const MAX_SPAN = 3 * 24 * HOUR; // 3 days
const MAX_SHARE_CLIP = 15 * 60; // clips longer than this are not buffered in memory on phones
const now = () => Date.now() / 1000;
const floorHour = (t) => Math.floor(t / HOUR) * HOUR;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
              (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS

// Troubleshooting: ?debug shows what the recorded-playback player is doing,
// ?player=native|hls forces one player (sticky, ?player=auto resets).
const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
let forcedPlayer = null;
try {
  if (params.has('player')) localStorage.setItem('player', params.get('player'));
  forcedPlayer = { native: 'native', hls: 'hls' }[localStorage.getItem('player')] || null;
} catch {}
const dbgLines = [];
const t0 = performance.now();
function dbg(msg) {
  if (!DEBUG) return;
  dbgLines.push(`${((performance.now() - t0) / 1000).toFixed(1)} ${msg}`);
  if (dbgLines.length > 16) dbgLines.shift();
}

// A seek that should play but hasn't called video.play() yet (recordings or the
// hour still loading): the video is paused then, but it counts as playing, so a
// quick next drag / skip keeps playing.
let playPending = false;
// A seek from live is waiting for recordings: hold the playhead where it was
// dropped instead of letting live pull it back to "now" meanwhile.
let seekPending = false;
function wantsPlay() { return state.mode === 'live' || !video.paused || playPending; }

const state = {
  camera: null,
  mode: 'live',               // 'live' | 'playback'
  cur: now(),                 // playhead (wall time), always in the middle of the timeline
  span: 24 * HOUR,            // visible timeline span (seconds); TIMELINE_HOURS sets the default
  view: { start: now() - 12 * HOUR, end: now() + 12 * HOUR }, // derived from cur + span, see syncView()
  win: null,                  // loaded HLS window {camera, start, segs}
  rec: null,                  // {start, camera} while recording a clip
  rate: 1,
  previewEnd: null,
};

let hls = null;

// ---------------------------------------------------------------- helpers

function toast(msg, isError = false, ms = 3500) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'snackbar' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), ms);
}

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (r.status === 401) {
    onUnauthorized();
    throw new Error('Not signed in');
  }
  if (!r.ok) {
    let detail = r.statusText;
    try { const j = await r.json(); detail = j.message || j.detail || detail; } catch {}
    throw new Error(detail || `HTTP ${r.status}`);
  }
  return r.json();
}

const pad = (n) => String(n).padStart(2, '0');
function fmtTime(t, withDate = true, withSec = true) {
  const d = new Date(t * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}` + (withSec ? `:${pad(d.getSeconds())}` : '');
  if (!withDate) return time;
  const today = new Date().toDateString() === d.toDateString();
  const yesterday = new Date(Date.now() - 86400000).toDateString() === d.toDateString();
  const day = today ? 'Today' : yesterday ? 'Yesterday'
    : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} ${time}`;
}
function fmtDur(s) {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

// ------------------------------------------------- recordings (per hour)

const recCache = new Map(); // key camera:hour -> {segs, fetchedAt, promise}

function getHour(camera, hour, fresh = false) {
  const key = `${camera}:${hour}`;
  const c = recCache.get(key);
  const isCurrent = hour + HOUR > now() - 30;
  const stale = c && isCurrent && now() - c.fetchedAt > 20;
  if (c && !fresh && !stale) return c.promise;
  if (c && c.loading) return c.promise;

  const entry = c || { segs: [], fetchedAt: 0 };
  entry.loading = true;
  entry.promise = api(`/api/${encodeURIComponent(camera)}/recordings?after=${hour}&before=${hour + HOUR}`)
    .then((rows) => {
      entry.segs = rows
        .map((r) => ({
          s: r.start_time,
          e: r.start_time + (r.duration || r.end_time - r.start_time),
          motion: r.motion || 0,
        }))
        .filter((r) => r.e > hour && r.s < hour + HOUR && r.e > r.s)
        .sort((a, b) => a.s - b.s);
      entry.fetchedAt = now();
      dirty = true;
      thresholdDirty = true;
      return entry.segs;
    })
    .catch((e) => {
      recCache.delete(key);
      throw e;
    })
    .finally(() => (entry.loading = false));
  recCache.set(key, entry);
  return entry.promise;
}

function ensureViewData() {
  if (!state.camera || !signedIn) return;
  const end = Math.min(state.view.end, now());
  for (let h = floorHour(state.view.start); h < end; h += HOUR) {
    getHour(state.camera, h).catch((e) => signedIn && toast(`Failed to load recordings: ${e.message}`, true));
  }
}

// ------------------------------------------------- significant motion

// A segment counts as "significant" motion when its motion value is at least
// SIG_FRACTION of the typical strong motion (90th percentile of everything
// loaded for this camera). Significant segments closer than MOTION_GAP
// seconds are merged into one motion event.
const SIG_FRACTION = 0.2;
const MOTION_GAP = 30;
const PREROLL = 2;

let thresholdDirty = true, thresholdCache = 1;
function motionThreshold() {
  if (!thresholdDirty) return thresholdCache;
  const vals = [];
  for (const [key, c] of recCache) {
    if (!key.startsWith(state.camera + ':')) continue;
    for (const sg of c.segs) if (sg.motion > 0) vals.push(sg.motion);
  }
  vals.sort((a, b) => a - b);
  thresholdCache = vals.length ? Math.max(1, vals[Math.floor(vals.length * 0.9)] * SIG_FRACTION) : 1;
  thresholdDirty = false;
  return thresholdCache;
}

/** Yield recording segments hour by hour going forward (dir=1) or backward (dir=-1) from t. */
async function* segmentsFrom(cam, t, dir, maxHours) {
  const seen = new Set();
  let hour = floorHour(t);
  for (let i = 0; i < maxHours; i++, hour += dir * HOUR) {
    if (dir > 0 && hour > now()) return;
    const segs = await getHour(cam, hour);
    const list = dir > 0 ? segs : [...segs].reverse();
    for (const sg of list) {
      if (seen.has(sg.s)) continue; // segments crossing an hour boundary show up twice
      seen.add(sg.s);
      yield sg;
    }
  }
}

async function findMotion(dir) {
  const cam = state.camera;
  const from = playheadTime();
  await getHour(cam, floorHour(from)).catch(() => {});
  const thr = motionThreshold();
  const sig = (sg) => sg.motion >= thr;

  if (dir > 0) {
    // first significant segment after `from` that isn't part of the event we're in
    let lastSigEnd = -Infinity;
    for await (const sg of segmentsFrom(cam, from - MOTION_GAP, 1, 72)) {
      if (!sig(sg)) continue;
      if (sg.s > from + PREROLL + 1 && sg.s - lastSigEnd > MOTION_GAP) return sg.s;
      lastSigEnd = Math.max(lastSigEnd, sg.e);
    }
    return null;
  }
  // backward: the start of the nearest event that begins before `from`
  // (pressing it again within the first seconds of an event goes to the one before)
  const limit = from - PREROLL - 3;
  let cand = null;
  for await (const sg of segmentsFrom(cam, limit, -1, 72)) {
    if (!sig(sg) || sg.s >= limit) continue;
    if (cand && cand.s - sg.e > MOTION_GAP) return cand.s;
    cand = sg;
  }
  return cand ? cand.s : null;
}

let motionBusy = false;
async function skipMotion(dir) {
  if (motionBusy || !state.camera) return;
  motionBusy = true;
  const btn = $(dir > 0 ? 'nextMotion' : 'prevMotion');
  btn.classList.add('busy');
  try {
    const t = await findMotion(dir);
    if (t == null) {
      toast(dir > 0 ? 'No newer motion' : 'No earlier motion in the last 3 days');
      return;
    }
    await playAt(t - PREROLL);
  } catch (e) {
    if (signedIn) toast(`Motion search failed: ${e.message}`, true);
  } finally {
    motionBusy = false;
    btn.classList.remove('busy');
  }
}

// ---------------------------------------------------- video <-> wall time

function clipSegs(segs, start, end) {
  return segs
    .map((s) => ({ s: Math.max(s.s, start), e: Math.min(s.e, end) }))
    .filter((s) => s.e > s.s);
}

function wallToVideo(t) {
  let v = 0;
  for (const s of state.win.segs) {
    if (t <= s.s) break;
    v += Math.min(t, s.e) - s.s;
  }
  return v;
}

function videoToWallIn(segs, v) {
  for (const s of segs) {
    const d = s.e - s.s;
    if (v <= d) return s.s + v;
    v -= d;
  }
  return segs.length ? segs[segs.length - 1].e : 0;
}

function videoToWall(v) {
  const segs = state.win.segs;
  for (const s of segs) {
    const d = s.e - s.s;
    if (v <= d) return s.s + v;
    v -= d;
  }
  return segs.length ? segs[segs.length - 1].e : state.win.start;
}

// --------------------------------------------------------------- playback

function setMode(mode) {
  state.mode = mode;
  const live = mode === 'live';
  $('mode').innerHTML = `<span class="dot"></span>${live ? 'LIVE' : 'RECORDING'}`;
  $('mode').className = 'badge ' + (live ? 'live' : 'rec');
  video.hidden = live;
  $('golive').hidden = live;
  $('speedWrap').hidden = live;
  $('streamWrap').hidden = !live || liveStreams.length < 2;
  if (live) {
    hidePreview();
    video.pause();
    $('spinner').hidden = true;
    startLive();
  } else {
    stopLive();
    liveImg.hidden = true;
  }
  updatePlayBtn();
}

// ---- live view
//
// Real video comes from go2rtc (bundled with Frigate) as fragmented MP4 over a
// WebSocket, fed into Media Source Extensions – the same way Frigate's own UI
// does it. Until the video plays (or if it can't: no MSE on older iPhones,
// unsupported codec, stream missing) we show snapshots from the detect stream.

// To show video sooner, a low-quality stream of the same camera (e.g.
// "<cam>_sub") is started alongside the picked one; whichever plays first is
// shown and the picked stream takes over as soon as it plays.

const liveEls = [$('liveVideo'), $('liveVideo2')];
let liveVideo = liveEls[0];       // the live <video> currently shown
const MSE_CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0',
                    'mp4a.40.2', 'mp4a.40.5', 'flac', 'opus'];
let liveStreams = [];             // [{label, name}] go2rtc streams for the current camera
const liveBroken = new Set();     // streams that failed to play: use snapshots for them
let liveToken = 0, snapTimer = null, snapGen = 0, liveRetry = null;
let liveConns = [];               // [{ws, el, name, primary, played, closed}]

function findLiveStreams(cfg, cam) {
  const c = cfg.cameras?.[cam] || {};
  const out = [];
  const add = (label, name) => { if (name && !out.some((s) => s.name === name)) out.push({ label, name }); };
  const ls = c.live?.streams;
  if (ls && typeof ls === 'object' && !Array.isArray(ls)) for (const [label, name] of Object.entries(ls)) add(label, name);
  if (c.live?.stream_name) add(c.live.stream_name, c.live.stream_name);
  // go2rtc streams named after the camera (e.g. "cam" and "cam_sub")
  const g = Object.keys(cfg.go2rtc?.streams || {}).filter((n) => n === cam || n.startsWith(cam + '_'));
  g.sort((a, b) => (a === cam ? -1 : b === cam ? 1 : a.localeCompare(b)));
  for (const n of g) add(n === cam ? 'Main' : n.slice(cam.length + 1), n);
  if (!out.length) add(cam, cam);
  return out;
}

function currentStream() {
  return liveStreams.find((s) => s.name === $('stream').value) || liveStreams[0];
}

/** A lower-quality stream of this camera that starts faster than `main`, if there is one. */
function quickStream(main) {
  return liveStreams.find((s) => s !== main && !liveBroken.has(s.name) &&
                                 /sub|low|\bsd\b|lq|small|mobile/i.test(`${s.label} ${s.name}`)) || null;
}

function resetLiveEl(el) {
  el.oncanplay = el.onplaying = null;
  el.pause();
  el.removeAttribute('src');
  el.srcObject = null;
  el.load();
  el.hidden = true;
}

function closeConn(conn) {
  conn.closed = true;
  if (conn.ws) { try { conn.ws.close(); } catch {} }
  liveConns = liveConns.filter((c) => c !== conn);
  resetLiveEl(conn.el);
}

function stopLive() {
  liveToken++;
  clearTimeout(snapTimer);
  clearTimeout(liveRetry);
  for (const c of [...liveConns]) closeConn(c);
}

function showSnapshots() {
  liveImg.hidden = false;
  startSnapshots(liveToken);
}

function startLive() {
  stopLive();
  const token = liveToken;
  showSnapshots();
  const MS = window.ManagedMediaSource || window.MediaSource;
  const main = currentStream();
  if (!main || !MS) return;
  const quick = quickStream(main);
  const target = liveBroken.has(main.name) ? quick : main;
  if (!target) return;
  connectLiveVideo(token, target.name, MS, liveEls[0], true);
  if (quick && quick !== target) connectLiveVideo(token, quick.name, MS, liveEls[1], false);
}

function startSnapshots(token) {
  clearTimeout(snapTimer);
  const gen = ++snapGen;
  const tick = () => {
    if (gen !== snapGen || state.mode !== 'live' || token !== liveToken || !state.camera || liveImg.hidden) return;
    if (document.hidden) { snapTimer = setTimeout(tick, 1000); return; }
    const img = new Image();
    img.onload = () => {
      if (gen !== snapGen || token !== liveToken || liveImg.hidden) return;
      liveImg.src = img.src;
      snapTimer = setTimeout(tick, 500);
    };
    img.onerror = () => { if (gen === snapGen) snapTimer = setTimeout(tick, 3000); };
    img.src = `/api/${encodeURIComponent(state.camera)}/latest.jpg?h=720&height=720&_=${Date.now()}`;
  };
  tick();
}

function connectLiveVideo(token, streamName, MS, el, primary) {
  const conn = { ws: null, el, name: streamName, primary, played: false, closed: false };
  liveConns.push(conn);
  const alive = () => token === liveToken && !conn.closed;
  const ms = new MS();
  if (window.ManagedMediaSource && MS === window.ManagedMediaSource) {
    el.disableRemotePlayback = true; // required for ManagedMediaSource (iOS 17.1+)
    el.srcObject = ms;
  } else {
    el.src = URL.createObjectURL(ms);
  }

  ms.addEventListener('sourceopen', () => {
    if (!alive()) return;
    if (!window.ManagedMediaSource) URL.revokeObjectURL(el.src);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = conn.ws = new WebSocket(`${proto}://${location.host}/live/mse/api/ws?src=${encodeURIComponent(streamName)}`);
    ws.binaryType = 'arraybuffer';
    let sb = null;
    let queue = [];

    const pump = () => {
      if (!sb || sb.updating || !alive()) return;
      try {
        if (queue.length) {
          const data = queue.length === 1 ? queue[0] : concatBuffers(queue);
          queue = [];
          sb.appendBuffer(data);
        } else if (sb.buffered.length) {
          // keep memory bounded: drop everything but the last ~10 s
          const start = sb.buffered.start(0), end = sb.buffered.end(sb.buffered.length - 1);
          if (end - start > 30) sb.remove(start, end - 10);
        }
      } catch { /* e.g. quota exceeded – the next updateend retries */ }
      // stay at the live edge (the browser drifts behind after stalls / backgrounding)
      if (sb.buffered.length) {
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (end - el.currentTime > 3) el.currentTime = end - 0.5;
      }
    };

    ws.onopen = () => {
      const codecs = MSE_CODECS.filter((c) => MS.isTypeSupported(`video/mp4; codecs="${c}"`)).join();
      ws.send(JSON.stringify({ type: 'mse', value: codecs }));
    };
    ws.onmessage = (ev) => {
      if (!alive()) return;
      if (typeof ev.data === 'string') {
        let msg = {};
        try { msg = JSON.parse(ev.data); } catch {}
        if (msg.type === 'mse') {
          try {
            sb = ms.addSourceBuffer(msg.value);
            sb.mode = 'segments';
            sb.addEventListener('updateend', pump);
          } catch (e) {
            liveFailed(token, conn, `unsupported codec (${msg.value})`);
          }
        } else if (msg.type === 'error') {
          liveFailed(token, conn, msg.value);
        }
        return;
      }
      queue.push(ev.data);
      pump();
    };
    ws.onclose = (ev) => {
      if (!alive()) return;
      if (ev.code === 4401) { api('/api/config').catch(() => {}); return; } // triggers the login screen
      liveFailed(token, conn, 'connection closed');
    };
  }, { once: true });

  el.oncanplay = () => el.play().catch(() => {});
  el.onplaying = () => {
    if (!alive() || conn.played) return;
    conn.played = true;
    const other = liveConns.find((c) => c !== conn);
    if (!primary && other?.played) { closeConn(conn); return; } // the picked stream already won
    liveVideo = el;
    el.hidden = false;
    liveImg.hidden = true;  // also stops the snapshot loop
    clearTimeout(snapTimer);
    if (primary && other) closeConn(other); // hand-over done: drop the quick stream
    };
}

function concatBuffers(chunks) {
  let n = 0;
  for (const c of chunks) n += c.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(new Uint8Array(c), o); o += c.byteLength; }
  return out;
}

function liveFailed(token, conn, reason) {
  if (token !== liveToken || conn.closed) return;
  if (!conn.primary) {
    // the quick stream is only a head start – drop it quietly
    const shown = !conn.el.hidden;
    closeConn(conn);
    if (shown) showSnapshots();
    return;
  }
  const wasPlaying = conn.played;
  stopLive(); // invalidates token
  const t = liveToken;
  showSnapshots();
  if (wasPlaying) {
    // dropped after it worked (network hiccup, Frigate restart): reconnect shortly
    liveRetry = setTimeout(() => { if (state.mode === 'live' && t === liveToken && !document.hidden) startLive(); }, 3000);
    return;
  }
  liveBroken.add(conn.name);
  console.warn(`Live stream ${conn.name} unavailable:`, reason);
  const fallback = quickStream(currentStream());
  if (fallback) {
    toast(`Selected stream unavailable – showing ${fallback.label}`);
    startLive();
  } else {
    toast('Live video unavailable – showing snapshots instead');
  }
}

$('stream').onchange = () => {
  try { localStorage.setItem(`stream:${state.camera}`, $('stream').value); } catch {}
  liveBroken.delete($('stream').value); // give a manually picked stream another chance
  if (state.mode === 'live') startLive();
};

function goLive() {
  if (hls) { hls.destroy(); hls = null; }
  state.win = null;
  playPending = seekPending = false;
  setMode('live');
  state.cur = now();
}

/**
 * Start recorded playback at wall time t (snapped to the nearest recording
 * if t falls into a gap). dir < 0 means "searching backwards".
 */
let playSeq = 0; // a newer seek / drag cancels a playAt() still waiting for recordings
async function playAt(t, { autoplay = true, dir = 1, previewEnd = null, prefetch = false } = {}) {
  const cam = state.camera;
  const seq = ++playSeq;
  if (!prefetch) { state.previewEnd = previewEnd; playPending = autoplay; seekPending = true; updatePlayBtn(); }
  for (let guard = 0; guard < 24 * 7; guard++) {
    if (t >= now() - 5) {
      if (prefetch) return;
      seekPending = false;
      if (state.mode === 'live') { state.cur = now(); hidePreview(); } else goLive();
      return;
    }
    const hour = floorHour(t);
    const isCurrent = hour + HOUR > now() - 60;
    let segs;
    try {
      segs = clipSegs(await getHour(cam, hour, isCurrent), hour, hour + HOUR);
    } catch (e) {
      if (!prefetch && seq === playSeq) seekPending = false;
      if (signedIn) toast(`Failed to load recordings: ${e.message}`, true);
      return;
    }
    if (cam !== state.camera || seq !== playSeq || (scrub && !prefetch)) return;
    if (!prefetch) autoplay = playPending; // play / pause may have been pressed meanwhile

    if (dir < 0) {
      // Last segment starting before t; if t is in a gap after it, jump near its end.
      const prev = [...segs].reverse().find((s) => s.s <= t);
      if (prev) {
        if (t > prev.e) t = Math.max(prev.s, prev.e - 10);
        return loadAndSeek(cam, hour, segs, t, autoplay, prefetch);
      }
      t = hour - 0.001; // try previous hour
      continue;
    }

    const seg = segs.find((s) => s.e > t + 0.05);
    if (seg) return loadAndSeek(cam, hour, segs, Math.max(t, seg.s), autoplay, prefetch);
    t = hour + HOUR; // nothing left in this hour, try the next one
  }
  seekPending = false;
  toast('No recordings found there', true);
}

let nativeHlsFailed = false;
// iPhones (ManagedMediaSource) get small buffers like in Frigate's UI, they evict aggressively
const HLS_BUFFER = isIOS ? { length: 10, size: 20e6 } : { length: 30, size: 60e6 };
const PREFETCH_BUFFER = 4; // seconds: a prefetch loads just the segment at the target
// ---- preview frame
//
// Loading recorded video can take a moment (especially on iPhones), so show a
// still of the target moment meanwhile (Frigate cuts it from the recording),
// and while scrubbing outside the loaded hour. Hidden once the video has the frame.

const preview = $('preview');
let previewOn = false, previewWant = null, previewBusy = false, previewAt = 0;
const PREVIEW_GAP = 250; // ms between preview requests (each one makes Frigate run ffmpeg)

function showPreview(t) {
  previewOn = true;
  previewWant = t;
  if (!previewBusy) loadPreview(); // one request at a time, the latest wish wins
}

function loadPreview() {
  if (previewWant == null || !state.camera) return;
  const wait = previewAt + PREVIEW_GAP - performance.now();
  if (wait > 0) {
    previewBusy = true;
    setTimeout(() => { previewBusy = false; loadPreview(); }, wait);
    return;
  }
  const t = previewWant;
  previewWant = null;
  previewAt = performance.now();
  previewBusy = true;
  const img = new Image();
  const done = (ok) => {
    previewBusy = false;
    if (ok && previewOn) { preview.src = img.src; preview.hidden = false; }
    if (previewWant != null) loadPreview();
  };
  img.onload = () => done(true);
  img.onerror = () => done(false); // e.g. a gap in the recordings
  img.src = `/api/${encodeURIComponent(state.camera)}/recordings/${t.toFixed(1)}/snapshot.jpg?height=480`;
}

function hidePreview() {
  previewOn = false;
  previewWant = null;
  preview.hidden = true;
}

const isBuffered = (v) => {
  const b = video.buffered;
  for (let i = 0; i < b.length; i++) if (v >= b.start(i) && v <= b.end(i) - 0.3) return true;
  return false;
};

/**
 * Show recorded video at wall time t, loading its hour if needed. With
 * `prefetch` (while the timeline is being dragged) only the loading happens –
 * in the background, without switching modes – so letting go starts quickly.
 */
function loadAndSeek(cam, hour, segs, t, autoplay, prefetch = false) {
  if (!prefetch) {
    seekPending = false;
    setMode('playback');
    state.cur = t;
    if (hls) hls.config.maxBufferLength = HLS_BUFFER.length; // a prefetched hour now really plays
  }
  const w = state.win;
  const same = w && w.camera === cam && w.start === hour && w.segs.length === segs.length;
  if (same) {
    const pos = wallToVideo(t);
    if (!w.loaded) {
      // still loading (e.g. prefetched while dragging): just retarget where it starts
      w.startPos = pos;
      w.ready = false;
      if (!prefetch) { w.autoplay = autoplay; showPreview(t); $('spinner').hidden = false; }
      return;
    }
    if (!prefetch && !isBuffered(pos)) showPreview(t);
    video.currentTime = pos; // reported right away once loaded
    w.startPos = pos;
    w.ready = true;
    if (autoplay && !prefetch) { playPending = false; video.play().catch(() => {}); }
    return;
  }

  state.win = { camera: cam, start: hour, segs, autoplay: autoplay && !prefetch, loaded: false, ready: false };
  const startPos = state.win.startPos = wallToVideo(t);
  if (!prefetch) showPreview(t);
  // master.m3u8 (like Frigate's own UI) announces codecs + bitrate, which Apple's player wants up front
  const url = `/vod/${encodeURIComponent(cam)}/start/${hour}/end/${hour + HOUR}/master.m3u8`;
  dbg(`${prefetch ? 'prefetch' : 'load'} ${new Date(hour * 1000).toLocaleTimeString()} +${Math.round(startPos)}s`);
  if (!prefetch) $('spinner').hidden = false;

  if (hls) { hls.destroy(); hls = null; }
  const win = state.win;
  const onReady = () => {
    if (state.win !== win) return;
    win.loaded = true;
    video.currentTime = win.startPos; // may have been retargeted while loading
    video.playbackRate = state.rate;
    if (win.autoplay) { playPending = false; video.play().catch(() => {}); }
  };

  // iPhone / iPad: Safari's native HLS player starts faster and stalls less than
  // hls.js on ManagedMediaSource. Elsewhere (and if native fails) use hls.js.
  const hlsOk = !!(window.Hls && Hls.isSupported());
  const native = video.canPlayType('application/vnd.apple.mpegurl');
  const useNative = forcedPlayer ? forcedPlayer === 'native'
    : native && (isIOS || !hlsOk) && !nativeHlsFailed;
  dbg(`player: ${useNative ? 'native' : 'hls.js'}`);
  if (useNative) {
    video.src = url;
    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.onerror = () => {
      video.onerror = null;
      dbg(`native error ${video.error?.code}: ${video.error?.message || ''}`);
      if (!hlsOk || forcedPlayer) { toast('Playback error', true); $('spinner').hidden = true; return; }
      nativeHlsFailed = true; // fall back to hls.js from now on
      const resume = win.autoplay || state.mode === 'playback';
      state.win = null;
      loadAndSeek(cam, hour, segs, videoToWallIn(segs, win.startPos), win.autoplay, !resume);
    };
  } else if (hlsOk) {
    video.onerror = null;
    hls = new Hls({
      startPosition: startPos, enableWorker: true, maxBufferSize: HLS_BUFFER.size,
      maxBufferLength: prefetch ? PREFETCH_BUFFER : HLS_BUFFER.length,
    });
    if (DEBUG) {
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, d) => dbg(`manifest: ${d.levels.length} level(s) ${d.levels[0]?.codecSet || ''}`));
      hls.on(Hls.Events.FRAG_LOADED, (_e, d) => dbg(`frag ${d.frag.sn} ${Math.round(d.frag.stats.loading.end - d.frag.stats.loading.start)} ms`));
      hls.on(Hls.Events.ERROR, (_e, d) => dbg(`hls ${d.fatal ? 'FATAL ' : ''}${d.details}`));
    }
    hls.on(Hls.Events.MANIFEST_PARSED, onReady);
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      if (data.response?.code === 401) { onUnauthorized(); return; }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
      toast(`Playback error: ${data.details}`, true);
      $('spinner').hidden = true;
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else {
    toast('This browser cannot play HLS', true);
  }
}

function togglePlay() {
  if (state.mode === 'live') {
    // "Pause" live: switch to recordings just before now.
    playAt(now() - 30, { dir: -1, autoplay: false });
    return;
  }
  const w = state.win;
  if (wantsPlay()) {
    playPending = false;
    if (w) w.autoplay = false;
    video.pause();
  } else if (w && !w.loaded) { // still loading: start playing once it's there
    w.autoplay = playPending = true;
  } else {
    video.play().catch(() => {});
  }
  updatePlayBtn();
}

function step(sec) {
  const t = playheadTime() + sec;
  playAt(t, { dir: Math.sign(sec), autoplay: wantsPlay() });
}

const playheadTime = () => (state.mode === 'live' && !scrub && !seekPending ? now() : state.cur);

function updatePlayBtn() {
  const playing = wantsPlay();
  $('play').firstElementChild.textContent = playing ? 'pause' : 'play_arrow';
}

video.addEventListener('timeupdate', () => {
  const w = state.win;
  if (state.mode !== 'playback' || !w || scrub) return;
  if (!w.ready) {
    // A freshly loaded hour reports position 0 (= the top of the hour) until the
    // initial seek lands – don't let the playhead flash back there meanwhile.
    if (Math.abs(video.currentTime - w.startPos) > 1.5) return;
    w.ready = true;
  }
  state.cur = videoToWall(video.currentTime);
  if (state.previewEnd && state.cur >= state.previewEnd) {
    video.pause();
    state.previewEnd = null;
  }
});
video.addEventListener('playing', () => { $('spinner').hidden = true; hidePreview(); updatePlayBtn(); });
video.addEventListener('seeked', () => {
  const w = state.win;
  // the initial seek landed (or was clamped to the end because the target is past the video)
  if (w && (Math.abs(video.currentTime - w.startPos) <= 1.5 || video.currentTime >= video.duration - 1)) w.ready = true;
  if (state.mode === 'playback' && (!scrub || isBuffered(video.currentTime))) hidePreview();
});
video.addEventListener('pause', updatePlayBtn);
video.addEventListener('play', updatePlayBtn);
video.addEventListener('waiting', () => { if (state.mode === 'playback') $('spinner').hidden = false; });
video.addEventListener('canplay', () => { $('spinner').hidden = true; });
video.addEventListener('ended', () => {
  if (state.mode !== 'playback' || !state.win) return;
  // Continue into the next hour (or refresh the current one).
  const segs = state.win.segs;
  const end = segs.length ? segs[segs.length - 1].e : state.win.start + HOUR;
  playAt(end + 0.1, { previewEnd: state.previewEnd });
});

// --------------------------------------------------------------- timeline

let dirty = true;
let cssW = 0, cssH = 0;

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  cssW = canvas.clientWidth;
  cssH = canvas.clientHeight;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  dirty = true;
}
new ResizeObserver(resizeCanvas).observe(canvas);

// Timeline colors come from the CSS theme tokens (light/dark aware).
let C = {};
function readColors() {
  const cs = getComputedStyle(canvas); // the canvas, so the immersive layout's scoped overrides apply
  const g = (n) => cs.getPropertyValue(n).trim();
  C = {
    rec: g('--tl-rec'), motion: g('--md-primary'), label: g('--md-on-surface-variant'),
    grid: g('--tl-grid'), gridStrong: g('--tl-grid-strong'), future: g('--tl-future'),
    sel: g('--tl-sel'), selEdge: g('--tl-sel-edge'), playhead: g('--md-error'),
    now: g('--md-outline'), tipBg: g('--md-inverse-surface'), tipFg: g('--md-inverse-on-surface'),
  };
  dirty = true;
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);
const FONT = '500 11px Roboto, system-ui, sans-serif';

const span = () => state.span;
const tToX = (t) => ((t - state.view.start) / span()) * cssW;
const xToT = (x) => state.view.start + (x / cssW) * span();

// The playhead sits in the middle; the timeline moves underneath it.
let lastDataKey = '';
function syncView() {
  state.view = { start: state.cur - state.span / 2, end: state.cur + state.span / 2 };
  const key = `${state.camera}:${floorHour(state.view.start)}:${floorHour(state.view.end)}`;
  if (key !== lastDataKey) { lastDataKey = key; ensureViewData(); }
}

function setSpan(s) {
  state.span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, s));
  dirty = true;
  syncView();
}
const zoom = (factor) => setSpan(state.span * factor);

const TICK_STEPS = [10, 30, 60, 300, 600, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];

function draw() {
  const W = cssW, H = cssH;
  if (!W) return;
  ctx.clearRect(0, 0, W, H);

  const AXIS_H = 20;
  const top = AXIS_H, bottom = H - 4, barH = bottom - top;
  const tNow = now();

  // future area
  const xNow = tToX(tNow);
  if (xNow < W) {
    ctx.fillStyle = C.future;
    ctx.fillRect(Math.max(0, xNow), 0, W, H);
  }

  // recordings coverage + motion, bucketed per 2px
  const BW = 2;
  const nb = Math.ceil(W / BW);
  const cover = new Uint8Array(nb);
  const motion = new Float32Array(nb);
  const values = [];
  if (state.camera) {
    for (let h = floorHour(state.view.start); h < state.view.end; h += HOUR) {
      const c = recCache.get(`${state.camera}:${h}`);
      if (!c) continue;
      for (const s of c.segs) {
        if (s.e < state.view.start || s.s > state.view.end) continue;
        const b0 = Math.max(0, Math.floor(tToX(s.s) / BW));
        const b1 = Math.min(nb - 1, Math.floor(tToX(s.e) / BW));
        for (let b = b0; b <= b1; b++) {
          cover[b] = 1;
          if (s.motion > motion[b]) motion[b] = s.motion;
        }
        if (s.motion > 0) values.push(s.motion);
      }
    }
  }
  // normalize against ~95th percentile so one big spike doesn't flatten everything
  values.sort((a, b) => a - b);
  const ref = values.length ? Math.max(1, values[Math.floor(values.length * 0.95)]) : 1;

  ctx.fillStyle = C.rec;
  for (let b = 0; b < nb; b++) if (cover[b]) ctx.fillRect(b * BW, top, BW, barH);

  ctx.fillStyle = C.motion;
  const thr = motionThreshold();
  for (let b = 0; b < nb; b++) {
    if (!motion[b]) continue;
    const v = Math.min(1, Math.sqrt(motion[b] / ref));
    const h = Math.max(2, v * (barH - 2));
    ctx.globalAlpha = motion[b] >= thr ? 1 : 0.35; // minor motion is ignored by the skip buttons
    ctx.fillRect(b * BW, bottom - h, BW - 0.5, h);
  }
  ctx.globalAlpha = 1;

  // ticks
  const s = span();
  const step = TICK_STEPS.find((st) => (st / s) * W >= 80) || 86400;
  const tz = -new Date(state.view.start * 1000).getTimezoneOffset() * 60;
  let t = Math.floor((state.view.start + tz) / step) * step - tz;
  ctx.font = FONT;
  ctx.textBaseline = 'middle';
  for (; t <= state.view.end; t += step) {
    const x = Math.round(tToX(t)) + 0.5;
    const d = new Date(t * 1000);
    const midnight = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
    ctx.strokeStyle = midnight ? C.gridStrong : C.grid;
    ctx.beginPath(); ctx.moveTo(x, AXIS_H - 6); ctx.lineTo(x, H); ctx.stroke();
    ctx.fillStyle = C.label;
    const label = midnight || step >= 86400
      ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
      : fmtTime(t, false, step < 60);
    ctx.fillText(label, x + 3, AXIS_H / 2);
  }

  // now line
  if (xNow >= 0 && xNow <= W) {
    ctx.strokeStyle = C.now;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(xNow + 0.5, top); ctx.lineTo(xNow + 0.5, H); ctx.stroke();
    ctx.setLineDash([]);
  }

  // clip being recorded: from its start to the playhead
  if (state.rec && state.rec.camera === state.camera) {
    const a = state.rec.start, b = playheadTime();
    const x0 = tToX(Math.min(a, b)), x1 = tToX(Math.max(a, b));
    ctx.fillStyle = 'rgba(255, 59, 48, 0.25)';
    ctx.fillRect(x0, top, Math.max(2, x1 - x0), barH);
    ctx.fillStyle = '#ff3b30';
    ctx.fillRect(Math.round(tToX(a)) - 1, top, 2, barH);
  }

  // playhead
  const xp = tToX(state.cur);
  if (xp >= -2 && xp <= W + 2) {
    ctx.fillStyle = C.playhead;
    ctx.fillRect(Math.round(xp) - 1, top - 4, 2, H - top + 4);
    ctx.beginPath();
    ctx.moveTo(xp - 5, top - 6); ctx.lineTo(xp + 5, top - 6); ctx.lineTo(xp, top);
    ctx.fill();
  }

  // hover label
  const lx0 = hoverX;
  if (lx0 != null) {
    const ht = xToT(lx0);
    const txt = fmtTime(ht, s > 20 * HOUR);
    ctx.font = FONT;
    const tw = ctx.measureText(txt).width + 12;
    const lx = Math.min(W - tw, Math.max(0, lx0 - tw / 2));
    ctx.fillStyle = C.tipBg;
    ctx.beginPath(); ctx.roundRect(lx, 1, tw, 18, 4); ctx.fill();
    ctx.fillStyle = C.tipFg;
    ctx.fillText(txt, lx + 6, 10);
    ctx.fillStyle = C.label;
    ctx.fillRect(lx0, top, 1, barH);
  }
}

let lastDrawnX = null, lastDrawnSec = 0;
function frame() {
  if (state.mode === 'live' && !scrub && !seekPending) state.cur = now();
  syncView();

  const xp = Math.round((state.cur / span()) * cssW * 2); // redraw once the timeline moved by ½ px
  const sec = Math.floor(now());
  if (dirty || xp !== lastDrawnX || sec !== lastDrawnSec) {
    draw();
    dirty = false;
    lastDrawnX = xp;
    lastDrawnSec = sec;
    $('clock').textContent = fmtTime(state.cur);
    updateRecUI();
  }
  requestAnimationFrame(frame);
}

// ---- timeline interaction: drag to scrub, pinch-zoom, tap to seek
//
// Dragging moves the timeline under the fixed playhead, so it scrubs the
// video: while dragging, the loaded hour shows preview frames; on release
// playback continues from there (or goes live when dragged up to "now").

let drag = null;   // {x0, t0, moved}
let pinch = null;  // {d0, span0}
let scrub = null;  // {wasPlaying, seekAt, prefetchTimer} while the playhead is being dragged
// Easy on the server (a Raspberry Pi is enough for Frigate): while dragging, only
// video that's already buffered is shown; loading starts once the drag has rested
// for PREFETCH_DWELL ms, and then only the segment at that spot.
const PREFETCH_DWELL = 400;
let hoverX = null;
const pointers = new Map();

function scrubStart() {
  if (scrub) return;
  scrub = { wasPlaying: wantsPlay(), seekAt: 0 };
  playSeq++;
  if (state.mode === 'playback') video.pause();
}

function scrubTo(t) {
  state.cur = Math.min(now(), t);
  dirty = true;
  const w = state.win;
  const at = performance.now();
  const inWin = w && w.loaded && w.camera === state.camera && floorHour(state.cur) === w.start;
  const buffered = inWin && isBuffered(wallToVideo(state.cur));
  if (buffered && at - scrub.seekAt > 100) { // frames we already have: no network
    scrub.seekAt = at;
    const v = wallToVideo(state.cur);
    if (video.fastSeek) video.fastSeek(v); else video.currentTime = v;
  }
  if (state.mode === 'live' || !buffered) showPreview(state.cur);
  // Start loading the spot once the drag rests there (moves of a few px don't count).
  if (scrub.dwellT == null || (Math.abs(state.cur - scrub.dwellT) / span()) * cssW > 4) {
    scrub.dwellT = state.cur;
    clearTimeout(scrub.prefetchTimer);
    scrub.prefetchTimer = setTimeout(() => { if (scrub) playAt(state.cur, { prefetch: true }); }, PREFETCH_DWELL);
  }
}

function scrubEnd() {
  const s = scrub;
  if (!s) return;
  clearTimeout(s.prefetchTimer);
  scrub = null;
  playAt(state.cur, { autoplay: s.wasPlaying });
}

function pinchDist() {
  const [a, b] = [...pointers.values()];
  return Math.max(20, Math.abs(a.x - b.x));
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.offsetX });
  if (pointers.size === 2) {
    drag = null;
    pinch = { d0: pinchDist(), span0: state.span };
    return;
  }
  if (pointers.size > 2) return;
  drag = { x0: e.offsetX, t0: playheadTime(), moved: false };
});

canvas.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') { hoverX = e.offsetX; dirty = true; }
  if (pointers.has(e.pointerId)) pointers.get(e.pointerId).x = e.offsetX;

  if (pinch && pointers.size >= 2) {
    setSpan(pinch.span0 * (pinch.d0 / pinchDist()));
    return;
  }
  if (!drag) return;
  const dx = e.offsetX - drag.x0;
  if (Math.abs(dx) > (e.pointerType === 'mouse' ? 4 : 8)) drag.moved = true;
  if (!drag.moved) return;
  canvas.classList.add('dragging');
  scrubStart();
  scrubTo(drag.t0 - (dx / cssW) * span());
});

function endPointer(e, cancelled) {
  pointers.delete(e.pointerId);
  if (pinch) {
    if (pointers.size < 2) { pinch = null; scrubEnd(); }
    return;
  }
  if (!drag) return;
  canvas.classList.remove('dragging');
  const d = drag;
  drag = null;
  if (d.moved) scrubEnd();
  else if (!cancelled) playAt(xToT(e.offsetX));
}
canvas.addEventListener('pointerup', (e) => endPointer(e, false));
canvas.addEventListener('pointercancel', (e) => endPointer(e, true));
canvas.addEventListener('pointerleave', (e) => {
  if (e.pointerType === 'mouse') { hoverX = null; dirty = true; }
});

let wheelTimer = null;
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    scrubStart();
    scrubTo(state.cur + (e.deltaX / cssW) * span());
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(scrubEnd, 300);
  } else {
    zoom(Math.exp(e.deltaY * 0.002));
  }
}, { passive: false });

$('zoomIn').onclick = () => zoom(0.5);
$('zoomOut').onclick = () => zoom(2);

// ------------------------------------------------------------------ clips
//
// Like HikConnect: press Record → the playhead time becomes the clip start and
// a REC timer runs while you watch (live or recorded) → press Stop → the clip
// from start to the current playhead is cut by Frigate and offered in a sheet
// (preview, save/share or download).

const MIN_CLIP = 2;           // seconds
const REC_LAG_TIMEOUT = 60;   // max seconds to wait for Frigate to write the last segment

function startRecording() {
  if (!state.camera) return;
  state.rec = { start: playheadTime(), camera: state.camera };
  $('recBtn').setAttribute('aria-pressed', 'true');
  $('recBtn').querySelector('.icon').textContent = 'stop';
  $('recBtn').querySelector('.lbl').textContent = 'Stop';
  $('recBtn').title = 'Stop recording (R)';
  $('recBadge').hidden = false;
  $('player').classList.add('recording');
  updateRecUI();
  if (state.mode === 'playback' && !wantsPlay()) video.play().catch(() => {});
}

function updateRecUI() {
  if (!state.rec) return;
  $('recTime').textContent = fmtDur(Math.abs(playheadTime() - state.rec.start));
}

function cancelRecording() {
  state.rec = null;
  $('recBtn').setAttribute('aria-pressed', 'false');
  $('recBtn').querySelector('.icon').textContent = 'fiber_manual_record';
  $('recBtn').querySelector('.lbl').textContent = 'Record';
  $('recBtn').title = 'Record a clip (R)';
  $('recBadge').hidden = true;
  $('player').classList.remove('recording');
  dirty = true;
}

function stopRecording() {
  const rec = state.rec;
  if (!rec) return;
  let a = rec.start, b = playheadTime();
  if (b < a) [a, b] = [b, a]; // user scrubbed backwards while recording
  cancelRecording();
  if (b - a < MIN_CLIP) { toast('Clip too short – record a bit longer', true); return; }
  if (state.mode === 'playback') video.pause();
  finishClip(rec.camera, Math.floor(a), Math.ceil(b));
}

$('recBtn').onclick = () => (state.rec ? stopRecording() : startRecording());

function clipFileName(cam, s, e) {
  const d = new Date(s * 1000);
  return `${cam}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_` +
         `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}_${e - s}s.mp4`;
}
const clipUrl = (cam, s, e) => `/api/${encodeURIComponent(cam)}/start/${s}/end/${e}/clip.mp4`;

function canShareFiles() {
  try {
    return !!navigator.canShare && navigator.canShare({ files: [new File([''], 'x.mp4', { type: 'video/mp4' })] });
  } catch { return false; }
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

// ---- finished clip sheet

let clipJob = null; // {ctl, cam, s, e, file, blobUrl}

function setSheetStatus(text, kind = 'busy', progress = null) {
  const st = $('sheetStatus');
  st.hidden = kind === 'hidden';
  st.className = 'sheet-status' + (kind === 'error' ? ' error' : kind === 'done' ? ' done' : '');
  $('sheetStatusText').textContent = text;
  const pr = $('sheetProgress');
  pr.hidden = kind !== 'busy';
  pr.classList.toggle('indeterminate', progress == null);
  pr.querySelector('.bar').style.width = progress == null ? '' : `${Math.round(progress * 100)}%`;
}

function showDownload(href, name, primary) {
  const a = $('sheetDownload');
  a.href = href;
  a.download = name;
  a.hidden = false;
  a.className = 'btn wide ' + (primary ? 'filled' : 'tonal');
}

async function finishClip(cam, s, e) {
  closeSheet();
  const job = clipJob = { ctl: new AbortController(), cam, s, e, file: null, blobUrl: null };
  const name = clipFileName(cam, s, e);
  const share = canShareFiles();

  $('sheetInfo').textContent = `${fmtTime(s)} → ${fmtTime(e, false)} · ${fmtDur(e - s)}`;
  $('sheetVideo').hidden = true;
  $('sheetShare').hidden = true;
  $('sheetDownload').hidden = true;
  $('sheetClose').textContent = 'Discard';
  $('sheet').hidden = false;

  try {
    // 1) Frigate writes ~10 s segments with some delay – wait until the end is on disk.
    if (e > now() - 120) {
      const deadline = now() + REC_LAG_TIMEOUT;
      setSheetStatus('Waiting for the camera to finish recording…');
      while (now() < deadline) {
        const segs = await getHour(cam, floorHour(e - 1), true);
        if (segs.length && segs[segs.length - 1].e >= e - 1) break;
        await sleep(3000, job.ctl.signal);
      }
    }
    if (job !== clipJob) return;

    // 2) Long clips are not buffered in memory – offer a direct download instead.
    if (e - s > MAX_SHARE_CLIP) {
      setSheetStatus('Long clip – too big for a preview, download it directly.', 'done');
      showDownload(clipUrl(cam, s, e), name, true);
      $('sheetClose').textContent = 'Close';
      return;
    }

    // 3) Fetch the MP4 (Frigate cuts it on the fly) with progress.
    setSheetStatus('Preparing clip…');
    const r = await fetch(clipUrl(cam, s, e), { signal: job.ctl.signal });
    if (r.status === 401) { onUnauthorized(); return; }
    if (!r.ok) {
      let detail = `Frigate returned ${r.status}`;
      try { const j = await r.json(); detail = j.message || j.detail || detail; } catch {}
      throw new Error(detail);
    }
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      setSheetStatus(`Downloading… ${(loaded / 1048576).toFixed(1)} MB`, 'busy', total ? loaded / total : null);
    }
    if (job !== clipJob) return;
    const file = new File(chunks, name, { type: 'video/mp4' });
    if (file.size < 1024) throw new Error('No recordings found for this time');

    job.file = file;
    job.blobUrl = URL.createObjectURL(file);
    $('sheetVideo').src = job.blobUrl;
    $('sheetVideo').hidden = false;
    $('sheetInfo').textContent += ` · ${(file.size / 1048576).toFixed(1)} MB`;
    setSheetStatus('', 'hidden');
    $('sheetShare').hidden = !share;
    showDownload(job.blobUrl, name, !share);
    $('sheetClose').textContent = 'Done';
  } catch (err) {
    if (err.name === 'AbortError' || job !== clipJob) return;
    setSheetStatus(`Couldn't create the clip: ${err.message}`, 'error');
    $('sheetClose').textContent = 'Close';
  }
}

function closeSheet() {
  const job = clipJob;
  clipJob = null;
  if (job) {
    job.ctl.abort();
    if (job.blobUrl) setTimeout(() => URL.revokeObjectURL(job.blobUrl), 60000); // let a started download finish
  }
  $('sheet').hidden = true;
  $('sheetVideo').pause();
  $('sheetVideo').removeAttribute('src');
}

$('sheetShare').onclick = async () => {
  if (!clipJob?.file) return;
  try {
    await navigator.share({ files: [clipJob.file], title: clipJob.file.name });
  } catch (err) {
    if (err.name !== 'AbortError') toast(`Sharing failed: ${err.message}`, true);
  }
};

$('sheetClose').onclick = closeSheet;
$('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) closeSheet(); });

// ---------------------------------------------------------- video gestures
//
// Double-tap the left / right half of the video to skip ∓10 s (keep tapping to
// skip further, like YouTube). Pinch or the mouse wheel zooms into the picture,
// dragging pans it while zoomed.

const player = $('player');
const stage = $('stage');
const MAX_ZOOM = 8;
const SKIP = 10;
const zv = { s: 1, x: 0, y: 0 };   // stage transform: translate(x, y) scale(s)
const vPointers = new Map();       // pointerId -> {x, y} (player coordinates)
let vGesture = null;               // {kind: 'pan' | 'pinch', ...}
let lastTap = null;                // {t, x, y}
let burst = null;                  // {dir, n, base, autoplay, until} while double-tap skipping
let tapTimer = null;

function applyZoom() {
  const W = player.clientWidth, H = player.clientHeight;
  zv.s = Math.min(MAX_ZOOM, Math.max(1, zv.s));
  if (zv.s < 1.02) { zv.s = 1; zv.x = zv.y = 0; }
  zv.x = Math.min(0, Math.max(W * (1 - zv.s), zv.x));
  zv.y = Math.min(0, Math.max(H * (1 - zv.s), zv.y));
  stage.style.transform = zv.s === 1 ? '' : `translate(${zv.x}px, ${zv.y}px) scale(${zv.s})`;
  player.classList.toggle('zoomed', zv.s > 1);
  $('zoomReset').hidden = zv.s === 1;
  $('zoomReset').lastElementChild.textContent = `${zv.s.toFixed(1)}×`;
}

/** Zoom to scale s, keeping the picture point under (px, py) where it is. */
function zoomVideoAt(px, py, s) {
  const cx = (px - zv.x) / zv.s, cy = (py - zv.y) / zv.s;
  zv.s = Math.min(MAX_ZOOM, Math.max(1, s));
  zv.x = px - cx * zv.s;
  zv.y = py - cy * zv.s;
  applyZoom();
}

function resetVideoZoom() {
  zv.s = 1;
  applyZoom();
}

function localPt(e) {
  const r = player.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
const onControl = (e) => e.target.closest('.overlay > *');

function startVideoGesture() {
  const pts = [...vPointers.values()];
  if (pts.length >= 2) {
    const [a, b] = pts;
    vGesture = {
      kind: 'pinch', moved: true, s0: zv.s, d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      cx: ((a.x + b.x) / 2 - zv.x) / zv.s, cy: ((a.y + b.y) / 2 - zv.y) / zv.s,
    };
  } else if (pts.length === 1) {
    vGesture = { kind: 'pan', moved: false, p0: pts[0], x0: zv.x, y0: zv.y };
  } else {
    vGesture = null;
  }
}

player.addEventListener('pointerdown', (e) => {
  if (onControl(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
  player.setPointerCapture(e.pointerId);
  vPointers.set(e.pointerId, localPt(e));
  startVideoGesture();
});

player.addEventListener('pointermove', (e) => {
  const g = vGesture;
  if (!g || !vPointers.has(e.pointerId)) return;
  vPointers.set(e.pointerId, localPt(e));
  const pts = [...vPointers.values()];
  if (g.kind === 'pinch' && pts.length >= 2) {
    const [a, b] = pts;
    zv.s = Math.min(MAX_ZOOM, Math.max(1, g.s0 * (Math.hypot(a.x - b.x, a.y - b.y) / g.d0)));
    // keep the picture point that was between the fingers between them
    zv.x = (a.x + b.x) / 2 - g.cx * zv.s;
    zv.y = (a.y + b.y) / 2 - g.cy * zv.s;
    applyZoom();
  } else if (g.kind === 'pan') {
    const dx = pts[0].x - g.p0.x, dy = pts[0].y - g.p0.y;
    if (Math.hypot(dx, dy) > (e.pointerType === 'mouse' ? 4 : 10)) g.moved = true;
    if (g.moved && zv.s > 1) {
      zv.x = g.x0 + dx;
      zv.y = g.y0 + dy;
      applyZoom();
    }
  }
});

function endVideoPointer(e, cancelled) {
  if (!vPointers.has(e.pointerId)) return;
  vPointers.delete(e.pointerId);
  const g = vGesture;
  if (vPointers.size) {           // one finger of a pinch lifted: keep panning, it's no tap
    startVideoGesture();
    vGesture.moved = true;
    return;
  }
  vGesture = null;
  if (!cancelled && g?.kind === 'pan' && !g.moved) onVideoTap(localPt(e));
}
player.addEventListener('pointerup', (e) => endVideoPointer(e, false));
player.addEventListener('pointercancel', (e) => endVideoPointer(e, true));

player.addEventListener('wheel', (e) => {
  if (onControl(e)) return;
  e.preventDefault();
  const p = localPt(e);
  zoomVideoAt(p.x, p.y, zv.s * Math.exp(-e.deltaY * 0.002));
}, { passive: false });

new ResizeObserver(applyZoom).observe(player);
$('zoomReset').onclick = resetVideoZoom;

function onVideoTap(p) {
  const t = performance.now();
  const dir = p.x < player.clientWidth / 2 ? -1 : 1;
  clearTimeout(tapTimer);
  if (burst && t < burst.until && burst.dir === dir) { // already skipping: every tap adds 10 s
    burst.n++;
    burst.until = t + 700;
    burstSkip();
    return;
  }
  if (lastTap && t - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 80) {
    lastTap = null;
    if (dir > 0 && state.mode === 'live') return; // nothing to skip to
    burst = { dir, n: 1, base: playheadTime(), autoplay: wantsPlay(), until: t + 700 };
    burstSkip();
    return;
  }
  lastTap = { t, x: p.x, y: p.y };
  tapTimer = setTimeout(toggleControls, 300); // single tap (no second one came)
}

function burstSkip() {
  const sec = burst.dir * SKIP * burst.n;
  flashSeek(burst.dir, Math.abs(sec));
  playAt(burst.base + sec, { dir: burst.dir, autoplay: burst.autoplay });
}

function flashSeek(dir, sec) {
  const el = $('seekFlash');
  el.className = 'seek-flash ' + (dir < 0 ? 'left' : 'right');
  el.firstElementChild.textContent = dir < 0 ? 'fast_rewind' : 'fast_forward';
  el.lastElementChild.textContent = `${sec} s`;
  el.hidden = false;
  el.getAnimations().forEach((a) => { a.cancel(); a.play(); });
  clearTimeout(flashSeek.t);
  flashSeek.t = setTimeout(() => (el.hidden = true), 700);
}

// ---- immersive: video fills the screen, controls over it, hidden after a few seconds of playback
//
// In phone landscape and in fullscreen. Fullscreen takes the whole page so the
// controls come along; iPhones can't fullscreen a page (only a bare <video>,
// without our timeline), so there it's just this layout ("pseudo" fullscreen).

const landscape = matchMedia('(orientation: landscape) and (max-height: 500px)');
const HIDE_CONTROLS_MS = 4000;
let hideTimer = null;
let pseudoFullscreen = false;
const isFullscreen = () => !!document.fullscreenElement || pseudoFullscreen;
const immersive = () => document.body.classList.contains('immersive');

function updateImmersive() {
  document.body.classList.toggle('immersive', landscape.matches || isFullscreen());
  $('fullscreen').firstElementChild.textContent = isFullscreen() ? 'fullscreen_exit' : 'fullscreen';
  readColors();
  showControls();
}

function showControls() {
  document.body.classList.remove('controls-hidden');
  clearTimeout(hideTimer);
  if (immersive()) hideTimer = setTimeout(hideControls, HIDE_CONTROLS_MS);
}

function hideControls() {
  const busy = drag || pinch || scrub || vGesture || !$('sheet').hidden ||
               (state.mode === 'playback' && video.paused) || document.activeElement?.tagName === 'SELECT';
  if (busy) showControls(); // check again later
  else document.body.classList.add('controls-hidden');
}

function toggleControls() {
  if (document.body.classList.contains('controls-hidden') || !immersive()) showControls();
  else { clearTimeout(hideTimer); document.body.classList.add('controls-hidden'); }
}

// any touch on the controls (not the picture, that toggles them) keeps them up
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#stage')) showControls(); }, true);
document.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showControls(); });
video.addEventListener('play', showControls);
landscape.addEventListener('change', updateImmersive);
document.addEventListener('fullscreenchange', updateImmersive);
updateImmersive();

// --------------------------------------------------------------- controls

$('play').onclick = togglePlay;
$('back').onclick = () => step(-10);
$('fwd').onclick = () => step(10);
$('prevMotion').onclick = () => skipMotion(-1);
$('nextMotion').onclick = () => skipMotion(1);
$('golive').onclick = goLive;
$('speed').onchange = (e) => {
  state.rate = Number(e.target.value);
  video.playbackRate = state.rate;
};
$('fullscreen').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (pseudoFullscreen) { pseudoFullscreen = false; updateImmersive(); }
  else if (document.fullscreenEnabled) document.documentElement.requestFullscreen().catch(() => {});
  else { pseudoFullscreen = true; updateImmersive(); }
};

document.addEventListener('keydown', (e) => {
  if (!signedIn || e.target.matches('input, select, textarea')) return;
  if (!$('sheet').hidden) { if (e.key === 'Escape') closeSheet(); return; }
  switch (e.key) {
    case ' ': e.preventDefault(); togglePlay(); break;
    case 'ArrowLeft': e.preventDefault(); step(e.shiftKey ? -60 : -10); break;
    case 'ArrowRight': e.preventDefault(); step(e.shiftKey ? 60 : 10); break;
    case 'r': case 'R': $('recBtn').click(); break;
    case 'n': case 'N': skipMotion(1); break;
    case 'p': case 'P': skipMotion(-1); break;
    case 'Escape':
      if (state.rec) { cancelRecording(); toast('Recording discarded'); }
      break;
    case 'l': case 'L': goLive(); break;
    case '+': case '=': zoom(0.5); break;
    case '-': zoom(2); break;
    case 'f': case 'F': $('fullscreen').click(); break;
  }
});

$('camera').onchange = (e) => selectCamera(e.target.value);

function selectCamera(cam) {
  state.camera = cam;
  liveStreams = frigateConfig ? findLiveStreams(frigateConfig, cam) : [{ label: cam, name: cam }];
  const sel = $('stream');
  sel.innerHTML = '';
  for (const s of liveStreams) sel.add(new Option(s.label, s.name));
  let savedStream = null;
  try { savedStream = localStorage.getItem(`stream:${cam}`); } catch {}
  if (liveStreams.some((s) => s.name === savedStream)) sel.value = savedStream;
  thresholdDirty = true;
  resetVideoZoom();
  try { localStorage.setItem('camera', cam); } catch {}
  cancelRecording();
  goLive();
  ensureViewData();
}

// ------------------------------------------------------------------- auth

let signedIn = false;

function stopEverything() {
  signedIn = false;
  if (hls) { hls.destroy(); hls = null; }
  stopLive();
  video.pause();
  state.win = null;
  state.camera = null;
  recCache.clear();
  cancelRecording();
  closeSheet();
}

function showLogin(message) {
  stopEverything();
  $('app').hidden = true;
  $('installBanner').hidden = true;
  $('login').hidden = false;
  $('loginError').hidden = !message;
  $('loginError').textContent = message || '';
  setTimeout(() => ($('loginUser').value ? $('loginPass') : $('loginUser')).focus(), 50);
}

function onUnauthorized() {
  if (!$('login').hidden) return;
  showLogin(signedIn ? 'Your session expired – please sign in again.' : '');
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  $('loginError').hidden = true;
  try {
    const r = await fetch('/_ui/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: $('loginUser').value.trim(), password: $('loginPass').value }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.detail || `Sign in failed (${r.status})`);
    $('loginPass').value = '';
    $('login').hidden = true;
    start();
  } catch (err) {
    $('loginError').textContent = err.message;
    $('loginError').hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
});

$('logout').onclick = async () => {
  await fetch('/_ui/logout', { method: 'POST' }).catch(() => {});
  showLogin();
};

// --------------------------------------------------------- install prompt
//
// Chromium (Android, desktop) fires `beforeinstallprompt` when the app is
// installable – we keep it and show our own banner with an Install button.
// iOS has no such API, so there we explain Share → Add to Home Screen.

const INSTALL_SNOOZE_DAYS = 30;
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let installEvent = null;

function installSnoozed() {
  try {
    const t = Number(localStorage.getItem('installDismissed') || 0);
    return Date.now() - t < INSTALL_SNOOZE_DAYS * 86400000;
  } catch { return false; }
}

function maybeShowInstall() {
  if (isStandalone || !signedIn || installSnoozed()) return;
  const sub = $('installSub');
  if (installEvent) {
    sub.textContent = 'Open it from your home screen, fullscreen like a normal app.';
    $('installBtn').hidden = false;
  } else if (isIOS) {
    sub.innerHTML = 'Tap <span class="icon">ios_share</span> <b>Share</b>, then <b>Add to Home Screen</b>.';
    $('installBtn').hidden = true;
  } else {
    return;
  }
  $('installBanner').hidden = false;
}

function hideInstall(snooze) {
  $('installBanner').hidden = true;
  if (snooze) try { localStorage.setItem('installDismissed', String(Date.now())); } catch {}
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // suppress Chrome's own mini-infobar, we show ours
  installEvent = e;
  maybeShowInstall();
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  hideInstall(false);
  toast('Installed – you can open it from your home screen');
});
$('installBtn').onclick = async () => {
  if (!installEvent) return;
  const e = installEvent;
  installEvent = null;
  hideInstall(false);
  e.prompt();
  const { outcome } = await e.userChoice.catch(() => ({}));
  if (outcome === 'dismissed') hideInstall(true);
};
$('installClose').onclick = () => hideInstall(true);

// ------------------------------------------------------------------- init

let frigateConfig = null;

async function start() {
  let cfg, ui = {};
  try {
    [cfg, ui] = await Promise.all([api('/api/config'), api('/_ui/config').catch(() => ({}))]);
  } catch (e) {
    if ($('login').hidden) toast(`Cannot reach Frigate: ${e.message}`, true, 10000);
    return;
  }
  signedIn = true;
  frigateConfig = cfg;
  $('login').hidden = true;
  $('app').hidden = false;
  setTimeout(maybeShowInstall, 4000); // don't greet people with a popup instantly

  const cams = Object.entries(cfg.cameras || {})
    .filter(([, c]) => c.enabled !== false)
    .map(([name]) => name);
  if (!cams.length) { toast('No cameras found in Frigate config', true, 10000); return; }

  const sel = $('camera');
  sel.innerHTML = '';
  for (const c of cams) sel.add(new Option(c.replace(/_/g, ' '), c));
  $('cameraWrap').hidden = cams.length < 2;

  let saved = null;
  try { saved = localStorage.getItem('camera'); } catch {}
  const cam = [saved, ui.default_camera].find((c) => c && cams.includes(c)) || cams[0];
  if (ui.timeline_hours > 0) setSpan(ui.timeline_hours * HOUR);
  sel.value = cam;
  selectCamera(cam);
}

if (DEBUG) {
  const box = document.createElement('pre');
  box.className = 'debug-log';
  document.body.append(box);
  for (const n of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'waiting', 'stalled',
                   'seeking', 'seeked', 'pause', 'ended']) {
    video.addEventListener(n, () => dbg(`${n} @${video.currentTime.toFixed(1)}`));
  }
  setInterval(() => {
    const b = video.buffered;
    const ranges = [...Array(b.length)].map((_, i) => `${b.start(i).toFixed(0)}-${b.end(i).toFixed(0)}`).join(',');
    box.textContent = `${state.mode} ${forcedPlayer || 'auto'}${isIOS ? ' iOS' : ''} rs=${video.readyState} ns=${video.networkState}` +
      ` t=${video.currentTime.toFixed(1)}/${(video.duration || 0).toFixed(0)} buf=${ranges || '-'}` +
      `${video.paused ? ' paused' : ''}${video.error ? ' err=' + video.error.code : ''}\n` + dbgLines.join('\n');
  }, 500);
}

readColors();
showControls();
requestAnimationFrame(frame);
setInterval(() => { dirty = true; ensureViewData(); }, 15000);
// coming back to the installed app after a while: refresh live + timeline right away
document.addEventListener('visibilitychange', () => {
  if (!signedIn) return;
  if (document.hidden) {
    if (state.mode === 'live') stopLive(); // don't stream video in the background
  } else {
    dirty = true;
    ensureViewData();
    if (state.mode === 'live') startLive();
  }
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
start();
