// Render: a browser video editor. Everything runs locally; nothing is uploaded.
import * as MB from './vendor/mediabunny.min.mjs';

const $ = id => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

const TRACKS = [
  { id: 'V3', kind: 'video' }, { id: 'V2', kind: 'video' }, { id: 'V1', kind: 'video' },
  { id: 'A1', kind: 'audio' }, { id: 'A2', kind: 'audio' },
];
const MIN_DUR = 0.1;
const FPS = 30; // timeline frame rate, used for timecode and frame stepping
const newGrade = () => ({
  lift: { x: 0, y: 0, m: 0 }, gamma: { x: 0, y: 0, m: 0 }, gain: { x: 0, y: 0, m: 0 },
  exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0,
});

let project = { name: 'Untitled project', clips: [], muted: {} };
let media = new Map(); // id -> {id,name,kind,blob,url,duration,thumb,img}
let selected = null, time = 0, playing = false, rate = 1, pps = 60, page = 'edit';
let dirty = true; // preview needs redraw
let rendering = false;

/* ---------- helpers ---------- */
const clipById = id => project.clips.find(c => c.id === id);
const totalDur = () => project.clips.reduce((m, c) => Math.max(m, c.start + c.dur), 0);
const trackKind = id => TRACKS.find(t => t.id === id).kind;
const tc = (t, fps = FPS) => {
  const f = Math.round(t * fps);
  return [f / fps / 3600, (f / fps / 60) % 60, (f / fps) % 60, f % fps].map(n => String(Math.floor(n)).padStart(2, '0')).join(':');
};
const status = msg => { $('status').textContent = msg; };
const fadeGain = (c, t) => {
  const local = t - c.start;
  let g = 1;
  if (c.fadeIn > 0) g = Math.min(g, local / c.fadeIn);
  if (c.fadeOut > 0) g = Math.min(g, (c.dur - local) / c.fadeOut);
  return clamp(g, 0, 1);
};
const activeAt = t => project.clips.filter(c => t >= c.start && t < c.start + c.dur);
// bottom track first, so later entries draw on top
const visualAt = t => activeAt(t).filter(c => trackKind(c.track) === 'video' && !project.muted[c.track])
  .sort((a, b) => TRACKS.findIndex(x => x.id === b.track) - TRACKS.findIndex(x => x.id === a.track));

// `selected` is the main clip. `picked` only counts while it still contains it, so any
// code that sets `selected` to another clip also drops the multi-selection.
let picked = new Set();
const selection = () => picked.has(selected) ? [...picked].filter(clipById) : clipById(selected) ? [selected] : [];
function select(ids, main = ids.at(-1)) { picked = new Set(ids); selected = main ?? null; }

/* ---------- history and persistence ---------- */
let undoStack = [], redoStack = [], lastState = JSON.stringify(project);
function commit() {
  const s = JSON.stringify(project);
  if (s === lastState) return;
  undoStack.push(lastState);
  if (undoStack.length > 100) undoStack.shift();
  redoStack = [];
  lastState = s;
  save();
  syncButtons();
}
function restore(from, to) {
  if (!from.length) return;
  to.push(lastState);
  lastState = from.pop();
  project = JSON.parse(lastState);
  if (!clipById(selected)) selected = null;
  save();
  refresh();
}

let dbPromise;
const db = () => dbPromise ??= new Promise((res, rej) => {
  const r = indexedDB.open('cutroom', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('project'); r.result.createObjectStore('media', { keyPath: 'id' }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
}
const noSave = () => status('Could not save in this browser. Your work is lost if you close the tab.');
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => idb('project', 'readwrite', s => s.put(project, 'current')).catch(noSave), 300);
}

/* ---------- media ---------- */
const once = (target, ev) => new Promise((res, rej) => {
  target.addEventListener(ev, res, { once: true });
  target.addEventListener('error', () => rej(new Error('This browser cannot read that file.')), { once: true });
});
function thumbOf(source, w, h) {
  const c = el('canvas', { width: 160, height: 90 });
  const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, 160, 90);
  if (source) {
    const s = Math.min(160 / w, 90 / h);
    g.drawImage(source, (160 - w * s) / 2, (90 - h * s) / 2, w * s, h * s);
  } else {
    g.fillStyle = '#2f7a55'; g.font = '40px sans-serif'; g.fillText('♪', 66, 60);
  }
  return c.toDataURL('image/jpeg', 0.7);
}
async function probe(rec) {
  rec.url = URL.createObjectURL(rec.blob);
  if (rec.kind === 'image') {
    rec.img = new Image(); rec.img.src = rec.url;
    await rec.img.decode();
    rec.duration = 0;
    rec.thumb = thumbOf(rec.img, rec.img.naturalWidth, rec.img.naturalHeight);
    return;
  }
  const v = el(rec.kind === 'video' ? 'video' : 'audio', { preload: 'auto', muted: true, src: rec.url });
  await once(v, 'loadedmetadata');
  if (!Number.isFinite(v.duration)) { v.currentTime = 1e7; await once(v, 'durationchange'); }
  rec.duration = v.duration;
  if (rec.kind === 'video') {
    v.currentTime = Math.min(0.5, v.duration / 2);
    await once(v, 'seeked');
    rec.thumb = thumbOf(v, v.videoWidth, v.videoHeight);
  } else rec.thumb = thumbOf(null);
  v.removeAttribute('src'); v.load();
}
async function addMedia(blob, name) {
  const kind = blob.type.split('/')[0];
  if (!['video', 'audio', 'image'].includes(kind)) return status(`${name}: not a video, audio or image file.`);
  const rec = { id: uid(), name, kind, blob };
  try { await probe(rec); } catch (e) { return status(`${name}: this browser cannot read that file.`); }
  media.set(rec.id, rec);
  idb('media', 'readwrite', s => s.put({ id: rec.id, name, kind, blob })).catch(noSave);
  renderPool();
  return rec;
}
function renderPool() {
  const pool = $('pool');
  pool.replaceChildren(...[...media.values()].map(m => {
    const card = el('div', { className: 'media', draggable: true, title: `${m.name}\nDrag to the timeline, or double-click to add` },
      el('img', { src: m.thumb, alt: '' }), el('span', { textContent: m.name }),
      el('button', { textContent: '×', title: 'Remove from project', onclick: () => removeMedia(m.id) }));
    card.ondragstart = e => e.dataTransfer.setData('text/cutroom', m.id);
    card.ondblclick = () => addClip(m);
    return card;
  }));
  if (!media.size) pool.append(el('div', { className: 'empty', textContent: 'Drop video, audio or images here. Your files stay on this device.' }));
}
async function removeMedia(id) {
  const used = project.clips.some(c => c.mediaId === id);
  if (used && !await ask('This file is used on the timeline. Remove it and its clips? Undo cannot bring the file back.')) return;
  project.clips = project.clips.filter(c => c.mediaId !== id);
  media.delete(id);
  idb('media', 'readwrite', s => s.delete(id)).catch(noSave);
  undoStack = []; redoStack = []; lastState = JSON.stringify(project);
  if (!clipById(selected)) selected = null;
  save(); renderPool(); refresh();
}

/* ---------- clips ---------- */
const overlaps = (track, start, dur, skip) => project.clips.some(c => c.track === track && c.id !== skip && start < c.start + c.dur - 1e-6 && start + dur > c.start + 1e-6);
function freeStart(track, start, dur, skip) {
  if (!overlaps(track, start, dur, skip)) return start;
  const others = project.clips.filter(c => c.track === track && c.id !== skip);
  const spots = others.flatMap(c => [c.start + c.dur, c.start - dur]).filter(s => s >= 0 && !overlaps(track, s, dur, skip));
  return spots.sort((a, b) => Math.abs(a - start) - Math.abs(b - start))[0] ?? 0;
}
function makeClip(type, track, start, dur, extra = {}) {
  return { id: uid(), type, track, start, dur, in: 0, x: 0, y: 0, scale: 1, rot: 0, opacity: 1, volume: 1, fadeIn: 0, fadeOut: 0, grade: newGrade(), ...extra };
}
function addClip(m, track, start) {
  const want = m.kind === 'audio' ? 'audio' : 'video';
  if (!track || trackKind(track) !== want) track = want === 'audio' ? 'A1' : 'V1';
  const dur = m.kind === 'image' ? 5 : m.duration;
  const end = project.clips.filter(c => c.track === track).reduce((x, c) => Math.max(x, c.start + c.dur), 0);
  const c = makeClip(m.kind, track, freeStart(track, start ?? end, dur), dur, { mediaId: m.id, name: m.name });
  project.clips.push(c);
  selected = c.id; commit(); refresh();
}
function addGenerated(type) {
  const extra = type === 'title'
    ? { name: 'Title', text: 'Your title', size: 96, color: '#ffffff', font: 'sans-serif' }
    : { name: 'Solid', color: '#1d3557' };
  const track = ['V2', 'V3', 'V1'].find(t => !overlaps(t, time, 4)) ?? 'V3';
  const c = makeClip(type, track, freeStart(track, time, 4), 4, extra);
  project.clips.push(c);
  selected = c.id;
  if (time < c.start || time >= c.start + c.dur) time = c.start;
  commit(); refresh();
}
function split() {
  const ids = selection();
  const targets = activeAt(time).filter(c => !ids.length || ids.includes(c.id));
  const list = targets.length ? targets : activeAt(time);
  for (const c of list) {
    const a = time - c.start;
    if (a < MIN_DUR || c.dur - a < MIN_DUR) continue;
    const b = { ...structuredClone(c), id: uid(), start: time, dur: c.dur - a, in: c.in + a, fadeIn: 0 };
    c.dur = a; c.fadeOut = 0;
    project.clips.push(b);
    selected = b.id;
  }
  commit(); refresh();
}
function remove(ripple) {
  const ids = selection();
  if (!ids.length) return;
  // latest first, so each ripple shift leaves the earlier clips where they were
  for (const c of ids.map(clipById).sort((a, b) => b.start - a.start)) {
    project.clips = project.clips.filter(x => x !== c);
    if (ripple) for (const x of project.clips) if (x.track === c.track && x.start >= c.start) x.start -= c.dur;
  }
  select([]); commit(); refresh();
}

/* ---------- color grading (WebGL) ---------- */
const glCanvas = document.createElement('canvas');
const gl = glCanvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true });
let glU = {};
function initGL() {
  if (!gl) return;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 p;varying vec2 v;void main(){v=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0,1);}'));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, `precision mediump float;varying vec2 v;uniform sampler2D t;
uniform vec3 lift,gam,gain;uniform float expo,con,sat,temp,tint;
void main(){vec4 s=texture2D(t,v);vec3 c=s.rgb*pow(2.0,expo);
c*=vec3(1.0+temp*.25+tint*.1,1.0-tint*.2,1.0-temp*.25+tint*.1);
c=c*gain+lift*(1.0-c);
c=pow(max(c,0.0),1.0/gam);
c=(c-.5)*(1.0+con)+.5;
float l=dot(c,vec3(.2126,.7152,.0722));c=mix(vec3(l),c,1.0+sat);
gl_FragColor=vec4(clamp(c,0.0,1.0),s.a);}`));
  gl.linkProgram(p); gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(p, 'p');
  gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const [k, val] of [['TEXTURE_MIN_FILTER', 'LINEAR'], ['TEXTURE_WRAP_S', 'CLAMP_TO_EDGE'], ['TEXTURE_WRAP_T', 'CLAMP_TO_EDGE']]) gl.texParameteri(gl.TEXTURE_2D, gl[k], gl[val]);
  for (const n of ['lift', 'gam', 'gain', 'expo', 'con', 'sat', 'temp', 'tint']) glU[n] = gl.getUniformLocation(p, n);
}
initGL();
// wheel position -> per-channel offset (red at top, green lower left, blue lower right)
const wheelRGB = w => [-w.y, 0.866 * -w.x + 0.5 * w.y, 0.866 * w.x + 0.5 * w.y];
const isNeutral = g => [g.lift, g.gamma, g.gain].every(w => !w.x && !w.y && !w.m) && !g.exposure && !g.contrast && !g.saturation && !g.temperature && !g.tint;
function graded(source, w, h, g) {
  if (!gl || isNeutral(g)) return source;
  const s = Math.min(1, 1920 / w);
  const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  if (glCanvas.width !== cw || glCanvas.height !== ch) { glCanvas.width = cw; glCanvas.height = ch; }
  gl.viewport(0, 0, cw, ch);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.uniform3fv(glU.lift, wheelRGB(g.lift).map(v => v * 0.25 + g.lift.m * 0.25));
  gl.uniform3fv(glU.gam, wheelRGB(g.gamma).map(v => Math.pow(2, v * 0.8 + g.gamma.m)));
  gl.uniform3fv(glU.gain, wheelRGB(g.gain).map(v => 1 + v * 0.5 + g.gain.m * 0.6));
  gl.uniform1f(glU.expo, g.exposure); gl.uniform1f(glU.con, g.contrast); gl.uniform1f(glU.sat, g.saturation);
  gl.uniform1f(glU.temp, g.temperature); gl.uniform1f(glU.tint, g.tint);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  return glCanvas;
}

/* ---------- compositor ---------- */
// Positions and sizes are in 1920x1080 units, so every output resolution looks the same.
function composite(ctx, t, sourceFor) {
  const W = ctx.canvas.width, H = ctx.canvas.height, k = H / 1080;
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  for (const c of visualAt(t)) {
    let src, w = 1920, h = 1080;
    if (c.type === 'solid') {
      src = el('canvas', { width: 16, height: 9 });
      const g = src.getContext('2d'); g.fillStyle = c.color; g.fillRect(0, 0, 16, 9);
    } else if (c.type !== 'title') {
      const s = sourceFor(c);
      if (!s) continue;
      [src, w, h] = [s.src, s.w, s.h];
    }
    ctx.save();
    ctx.globalAlpha = c.opacity * fadeGain(c, t);
    ctx.translate(W / 2 + c.x * k, H / 2 + c.y * k);
    ctx.rotate(c.rot * Math.PI / 180);
    ctx.scale(c.scale, c.scale);
    if (c.type === 'title') {
      ctx.font = `700 ${c.size * k}px ${c.font}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = c.color;
      ctx.shadowColor = '#000a'; ctx.shadowBlur = 12 * k;
      const lines = c.text.split('\n');
      lines.forEach((line, i) => ctx.fillText(line, 0, (i - (lines.length - 1) / 2) * c.size * k * 1.2));
    } else {
      const fit = Math.min(W / w, H / h);
      ctx.drawImage(graded(src, w, h, c.grade), -w * fit / 2, -h * fit / 2, w * fit, h * fit);
    }
    ctx.restore();
  }
}

/* ---------- preview playback ---------- */
const players = new Map(); // clip id -> media element
function playerFor(c) {
  let p = players.get(c.id);
  const m = media.get(c.mediaId);
  if (!p && m) {
    p = el(m.kind === 'video' ? 'video' : 'audio', { src: m.url, preload: 'auto', playsInline: true });
    p.addEventListener('seeked', () => { dirty = true; });
    p.addEventListener('loadeddata', () => { dirty = true; });
    players.set(c.id, p);
  }
  return p;
}
function syncPlayers() {
  for (const [id, p] of players) if (!clipById(id)) { p.pause(); p.removeAttribute('src'); p.load(); players.delete(id); }
  for (const c of project.clips) {
    if (c.type !== 'video' && c.type !== 'audio') continue;
    const active = time >= c.start && time < c.start + c.dur;
    const soon = !active && c.start > time && c.start - time < 2;
    if (!active && !soon) { players.get(c.id)?.pause(); continue; }
    const p = playerFor(c);
    if (!p) continue;
    const want = c.in + Math.max(0, time - c.start);
    p.volume = project.muted[c.track] ? 0 : clamp(c.volume * (active ? fadeGain(c, time) : 0), 0, 1);
    p.playbackRate = Math.abs(rate) || 1;
    if (active && playing && rate > 0) {
      if (Math.abs(p.currentTime - want) > 0.25 * rate) p.currentTime = want;
      if (p.paused) p.play().catch(() => {});
    } else {
      if (!p.paused) p.pause();
      if (!p.seeking && Math.abs(p.currentTime - want) > 0.02) p.currentTime = want;
    }
  }
}
const liveSource = c => {
  const m = media.get(c.mediaId);
  if (!m) return null;
  if (m.kind === 'image') return { src: m.img, w: m.img.naturalWidth, h: m.img.naturalHeight };
  const p = players.get(c.id);
  return p && p.readyState >= 2 ? { src: p, w: p.videoWidth, h: p.videoHeight } : null;
};
const pctx = $('preview').getContext('2d');
let lastTick = performance.now(), scopeAt = 0;
function tick(now) {
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (!rendering) {
    if (playing) {
      time += dt * rate;
      if (time >= totalDur() || time <= 0) { time = clamp(time, 0, totalDur()); setPlaying(false); }
      updatePlayhead(true);
    }
    syncPlayers();
    if (playing || dirty) {
      composite(pctx, time, liveSource);
      dirty = false;
      if (page === 'color' && now - scopeAt > 120) { drawScopes(); scopeAt = now; }
    }
  }
  requestAnimationFrame(tick);
}
function setPlaying(v, r = 1) {
  if (rendering) return;
  playing = v; rate = r;
  if (v && r > 0 && time >= totalDur() - 0.02) time = 0;
  $('btnPlay').textContent = v ? 'Pause' : 'Play';
  dirty = true;
}
function seek(t) {
  time = clamp(t, 0, Math.max(totalDur(), 0));
  updatePlayhead(); dirty = true;
}

/* ---------- scopes ---------- */
const scopeSrc = el('canvas', { width: 256, height: 144 });
const sctx = scopeSrc.getContext('2d', { willReadFrequently: true });
function drawScopes() {
  sctx.drawImage($('preview'), 0, 0, 256, 144);
  const d = sctx.getImageData(0, 0, 256, 144).data;
  const wave = $('waveform').getContext('2d');
  const img = wave.createImageData(256, 140);
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < d.length; i += 4) {
    hist[0][d[i]]++; hist[1][d[i + 1]]++; hist[2][d[i + 2]]++;
    const luma = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    const o = ((139 - Math.round(luma / 255 * 139)) * 256 + (i / 4) % 256) * 4;
    img.data[o] += 40; img.data[o + 1] += 90; img.data[o + 2] += 50; img.data[o + 3] = 255;
  }
  wave.putImageData(img, 0, 0);
  const h = $('histogram').getContext('2d');
  h.globalCompositeOperation = 'source-over';
  h.clearRect(0, 0, 256, 100);
  h.globalCompositeOperation = 'lighter';
  const max = Math.max(...hist.map(a => Math.max(...a.slice(2, 254)))) || 1;
  hist.forEach((a, c) => {
    h.fillStyle = ['#b33', '#3a3', '#36c'][c];
    a.forEach((n, x) => { const y = Math.min(100, n / max * 100); h.fillRect(x, 100 - y, 1, y); });
  });
}

/* ---------- timeline ---------- */
const scroller = $('scroller');
function renderTimeline() {
  $('trackHeads').replaceChildren(...TRACKS.map(t => el('div', { className: 'head' },
    el('span', { textContent: t.id }),
    el('button', {
      textContent: t.kind === 'video' ? 'Hide' : 'Mute', className: project.muted[t.id] ? 'off' : '',
      onclick: () => { project.muted[t.id] = !project.muted[t.id]; commit(); refresh(); },
    }))));
  const width = Math.max(scroller.clientWidth, (totalDur() + 10) * pps);
  $('content').style.width = width + 'px';
  $('tracks').replaceChildren(...TRACKS.map(t => {
    const row = el('div', { className: 'track' });
    row.dataset.track = t.id;
    for (const c of project.clips.filter(x => x.track === t.id)) row.append(clipNode(c));
    return row;
  }));
  drawRuler(); updatePlayhead();
}
function clipNode(c) {
  const n = el('div', { className: `clip ${c.type}${selection().includes(c.id) ? ' sel' : ''}`, textContent: c.type === 'title' ? c.text : c.name, title: c.name },
    el('i', { className: 'l' }), el('i', { className: 'r' }));
  n.dataset.id = c.id;
  n.style.left = c.start * pps + 'px';
  n.style.width = Math.max(4, c.dur * pps) + 'px';
  for (const [len, side] of [[c.fadeIn, 'left'], [c.fadeOut, 'right']]) if (len) n.append(el('span', { className: 'fade', style: `${side}:0;width:${len * pps}px` }));
  return n;
}
function drawRuler() {
  const r = $('ruler'), w = scroller.clientWidth, x0 = scroller.scrollLeft, dpr = devicePixelRatio || 1;
  r.width = w * dpr; r.height = 24 * dpr; r.style.width = w + 'px'; r.style.height = '24px';
  const g = r.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = '#8b8b95'; g.font = '10px system-ui';
  const step = [0.5, 1, 2, 5, 10, 30, 60, 300, 600].find(s => s * pps >= 70) ?? 1200;
  for (let t = Math.floor(x0 / pps / step) * step; t * pps < x0 + w; t += step) {
    const x = t * pps - x0;
    g.fillRect(x, 14, 1, 10);
    g.fillText(tc(t).slice(3), x + 3, 11);
  }
}
function updatePlayhead(follow) {
  const x = time * pps;
  $('playhead').style.left = x + 'px';
  $('tc').textContent = tc(time);
  $('tcTotal').textContent = tc(totalDur());
  if (follow && (x > scroller.scrollLeft + scroller.clientWidth - 20 || x < scroller.scrollLeft)) scroller.scrollLeft = x - 40;
}
function snapTo(t, skip) {
  if (!$('snap').checked) return t;
  const points = [0, time, ...project.clips.filter(c => c.id !== skip).flatMap(c => [c.start, c.start + c.dur])];
  const best = points.reduce((b, p) => Math.abs(p - t) < Math.abs(b - t) ? p : b, Infinity);
  return Math.abs(best - t) * pps < 8 ? best : t;
}
function drag(onMove, onUp) {
  const end = () => { removeEventListener('pointermove', onMove); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); onUp?.(); };
  addEventListener('pointermove', onMove); addEventListener('pointerup', end); addEventListener('pointercancel', end);
}
const timeAtX = x => (x - $('content').getBoundingClientRect().left) / pps;
function scrub(e) {
  setPlaying(false); seek(timeAtX(e.clientX));
  drag(ev => seek(timeAtX(ev.clientX)));
}
$('ruler').onpointerdown = scrub;
$('tracks').onpointerdown = e => {
  if (e.button || rendering) return;
  const node = e.target.closest('.clip');
  if (!node) return boxSelect(e);
  const c = clipById(node.dataset.id);
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    const ids = selection();
    select(ids.includes(c.id) ? ids.filter(id => id !== c.id) : [...ids, c.id]);
    renderTimeline(); return renderInspector();
  }
  if (selection().length > 1 && selection().includes(c.id)) return dragGroup(e, c);
  select([c.id]);
  if (page === 'color' && (time < c.start || time >= c.start + c.dur)) seek(c.start + c.dur / 2);
  const edge = e.target.tagName === 'I' ? e.target.className : null;
  const orig = { ...c }, x0 = e.clientX;
  const m = media.get(c.mediaId);
  const limit = m && m.duration ? m.duration : Infinity; // source length, for video and audio
  const neighbours = project.clips.filter(x => x.track === c.track && x.id !== c.id);
  const prevEnd = Math.max(0, ...neighbours.filter(x => x.start < orig.start).map(x => x.start + x.dur));
  const nextStart = Math.min(Infinity, ...neighbours.filter(x => x.start > orig.start).map(x => x.start));
  let moved = false;
  renderTimeline(); renderInspector();
  drag(ev => {
    const d = (ev.clientX - x0) / pps;
    if (Math.abs(ev.clientX - x0) > 3 || Math.abs(ev.clientY - e.clientY) > 10) moved = true;
    if (!moved) return;
    if (edge === 'l') {
      const minStart = Math.max(prevEnd, limit === Infinity ? 0 : orig.start - orig.in);
      const s = clamp(snapTo(orig.start + d, c.id), minStart, orig.start + orig.dur - MIN_DUR);
      c.start = s; c.dur = orig.dur - (s - orig.start);
      if (limit !== Infinity) c.in = orig.in + (s - orig.start);
    } else if (edge === 'r') {
      const end = clamp(snapTo(orig.start + orig.dur + d, c.id), orig.start + MIN_DUR, Math.min(nextStart, orig.start + limit - orig.in));
      c.dur = end - orig.start;
    } else {
      const row = document.elementsFromPoint(ev.clientX, ev.clientY).find(n => n.classList?.contains('track'));
      const track = row && trackKind(row.dataset.track) === trackKind(orig.track) ? row.dataset.track : c.track;
      let s = Math.max(0, orig.start + d);
      const a = snapTo(s, c.id), b = snapTo(s + c.dur, c.id) - c.dur;
      s = Math.max(0, a !== s ? a : b);
      if (!overlaps(track, s, c.dur, c.id)) { c.start = s; c.track = track; }
    }
    renderTimeline(); dirty = true;
  }, () => { commit(); renderInspector(); });
};
function boxSelect(e) {
  const content = $('content'), origin = content.getBoundingClientRect();
  const x0 = e.clientX - origin.left, y0 = e.clientY - origin.top;
  const keep = e.ctrlKey || e.metaKey || e.shiftKey ? selection() : [];
  let box;
  drag(ev => {
    if (!box && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
    if (!box) content.append(box = el('div', { id: 'marquee' }));
    const r = content.getBoundingClientRect(); // re-read: the timeline may have scrolled
    const x = clamp(ev.clientX - r.left, 0, r.width), y = clamp(ev.clientY - r.top, 0, r.height);
    const area = { left: Math.min(x0, x), right: Math.max(x0, x), top: Math.min(y0, y), bottom: Math.max(y0, y) };
    Object.assign(box.style, { left: area.left + 'px', top: area.top + 'px', width: area.right - area.left + 'px', height: area.bottom - area.top + 'px' });
    const hit = [...$('tracks').querySelectorAll('.clip')].filter(n => {
      const b = n.getBoundingClientRect();
      return b.left - r.left < area.right && b.right - r.left > area.left && b.top - r.top < area.bottom && b.bottom - r.top > area.top;
    }).map(n => n.dataset.id);
    select([...new Set([...keep, ...hit])]);
    renderTimeline();
  }, () => {
    if (box) box.remove();
    else { // a plain click: clear the selection and move the playhead
      select(keep); setPlaying(false); seek(timeAtX(e.clientX)); renderTimeline();
    }
    renderInspector();
  });
}
// Moves every selected clip by the same amount, staying on its own track.
function dragGroup(e, anchor) {
  const group = selection().map(clipById), starts = group.map(c => c.start);
  const others = project.clips.filter(c => !group.includes(c));
  const anchorStart = anchor.start;
  let moved = false;
  drag(ev => {
    if (Math.abs(ev.clientX - e.clientX) > 3) moved = true;
    if (!moved) return;
    let d = (ev.clientX - e.clientX) / pps;
    if ($('snap').checked) {
      const points = [0, time, ...others.flatMap(c => [c.start, c.start + c.dur])];
      const gaps = [anchorStart + d, anchorStart + anchor.dur + d].flatMap(edge => points.map(p => p - edge));
      const best = gaps.reduce((b, g) => Math.abs(g) < Math.abs(b) ? g : b, Infinity);
      if (Math.abs(best) * pps < 8) d += best;
    }
    d = Math.max(d, -Math.min(...starts));
    const blocked = group.some((c, i) => others.some(o => o.track === c.track && starts[i] + d < o.start + o.dur - 1e-6 && starts[i] + d + c.dur > o.start + 1e-6));
    if (blocked) return;
    group.forEach((c, i) => { c.start = starts[i] + d; });
    renderTimeline(); dirty = true;
  }, () => {
    if (!moved) { select([anchor.id]); renderTimeline(); }
    commit(); renderInspector();
  });
}
$('tracks').ondragover = e => e.preventDefault();
$('tracks').ondrop = e => {
  e.preventDefault(); e.stopPropagation();
  const m = media.get(e.dataTransfer.getData('text/cutroom'));
  if (m) addClip(m, e.target.closest('.track')?.dataset.track, Math.max(0, snapTo(timeAtX(e.clientX))));
  else importFiles(e.dataTransfer.files);
};
scroller.onscroll = drawRuler;
function setZoom(v) {
  pps = clamp(v, 8, 300);
  $('zoom').value = pps;
  renderTimeline();
  scroller.scrollLeft = time * pps - scroller.clientWidth / 2;
}

/* ---------- inspector and color controls ---------- */
function slider(label, value, min, max, step, onInput, reset) {
  const input = el('input', { type: 'range', min, max, step });
  input.value = value;
  const out = el('output', { textContent: (+value).toFixed(step < 1 ? 2 : 0) });
  const set = v => { out.textContent = (+v).toFixed(step < 1 ? 2 : 0); onInput(+v); dirty = true; };
  input.oninput = () => set(input.value);
  input.onchange = () => { commit(); renderTimeline(); };
  input.ondblclick = () => { if (reset === undefined) return; input.value = reset; set(reset); commit(); renderTimeline(); };
  return el('label', { className: 'field' }, el('span', { textContent: label }), input, out);
}
function field(label, input) {
  return el('label', { className: 'field wide' }, el('span', { textContent: label }), input);
}
function renderInspector() {
  const body = $('inspectorBody');
  const c = clipById(selected);
  renderColor();
  const many = selection().length;
  if (many > 1) return body.replaceChildren(el('p', { textContent: `${many} clips selected` }), el('p', { className: 'dim', textContent: 'Drag one to move them all, or press Delete. Click a single clip to edit its settings.' }));
  if (!c) return body.replaceChildren(el('p', { className: 'dim', textContent: 'Select a clip on the timeline to edit it.' }));
  const nodes = [el('p', { textContent: c.name }), el('p', { className: 'dim', textContent: `${c.track} · ${tc(c.start)} · ${c.dur.toFixed(2)} s` })];
  const s = (label, key, min, max, step, reset) => slider(label, c[key], min, max, step, v => { c[key] = v; }, reset);
  if (c.type === 'title') {
    const text = el('textarea', { value: c.text, rows: 3 });
    text.style.cssText = 'width:100%;background:#121215;color:inherit;border:1px solid #33333b;font:inherit';
    text.oninput = () => { c.text = text.value; dirty = true; };
    text.onchange = () => { commit(); renderTimeline(); };
    const font = el('select', {}, ...[['sans-serif', 'Sans'], ['serif', 'Serif'], ['monospace', 'Mono'], ['Impact, sans-serif', 'Impact']].map(([value, textContent]) => el('option', { value, textContent })));
    font.value = c.font;
    font.onchange = () => { c.font = font.value; dirty = true; commit(); };
    nodes.push(el('h2', { textContent: 'Text' }), text, field('Font', font), s('Size', 'size', 20, 300, 1, 96));
  }
  if (c.type === 'title' || c.type === 'solid') {
    const color = el('input', { type: 'color', value: c.color });
    color.oninput = () => { c.color = color.value; dirty = true; };
    color.onchange = commit;
    nodes.push(field('Color', color));
  }
  if (trackKind(c.track) === 'video') nodes.push(el('h2', { textContent: 'Transform' }),
    s('Zoom', 'scale', 0.1, 4, 0.01, 1), s('Position X', 'x', -1920, 1920, 1, 0), s('Position Y', 'y', -1080, 1080, 1, 0),
    s('Rotation', 'rot', -180, 180, 1, 0), s('Opacity', 'opacity', 0, 1, 0.01, 1));
  if (c.type === 'video' || c.type === 'audio') nodes.push(el('h2', { textContent: 'Audio' }), s('Volume', 'volume', 0, 1, 0.01, 1));
  const maxFade = Math.min(5, c.dur / 2);
  nodes.push(el('h2', { textContent: 'Fades' }), s('Fade in', 'fadeIn', 0, maxFade, 0.05, 0), s('Fade out', 'fadeOut', 0, maxFade, 0.05, 0));
  body.replaceChildren(...nodes);
}

const gradeTarget = () => {
  const c = clipById(selected);
  if (c && ['video', 'image', 'solid'].includes(c.type)) return c;
  return visualAt(time).filter(x => x.type !== 'title').pop();
};
function renderColor() {
  const c = gradeTarget();
  const g = c ? c.grade : newGrade();
  $('wheels').replaceChildren(...['lift', 'gamma', 'gain'].map(key => wheel(key, g[key], !c)));
  $('gradeSliders').replaceChildren(el('p', { className: 'dim', textContent: c ? `Grading: ${c.name}` : 'Select a video or image clip to grade it.' }),
    ...[['Exposure', 'exposure', -2, 2], ['Contrast', 'contrast', -1, 1], ['Saturation', 'saturation', -1, 1], ['Temperature', 'temperature', -1, 1], ['Tint', 'tint', -1, 1]]
      .map(([label, key, a, b]) => slider(label, g[key], a, b, 0.01, v => { g[key] = v; }, 0)));
}
function wheel(key, w, disabled) {
  const canvas = el('canvas', { width: 192, height: 192 });
  const ctx = canvas.getContext('2d');
  const draw = () => {
    ctx.clearRect(0, 0, 192, 192);
    const ring = ctx.createConicGradient(-Math.PI / 2, 96, 96);
    ['#f33', '#f3f', '#33f', '#3ff', '#3f3', '#ff3', '#f33'].reverse().forEach((col, i) => ring.addColorStop(i / 6, col));
    ctx.lineWidth = 10; ctx.strokeStyle = ring;
    ctx.beginPath(); ctx.arc(96, 96, 88, 0, 7); ctx.stroke();
    ctx.fillStyle = '#101013'; ctx.beginPath(); ctx.arc(96, 96, 82, 0, 7); ctx.fill();
    ctx.fillStyle = '#444'; ctx.fillRect(14, 96, 164, 1); ctx.fillRect(96, 14, 1, 164);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(96 + w.x * 80, 96 + w.y * 80, 9, 0, 7); ctx.stroke();
  };
  draw();
  canvas.onpointerdown = e => {
    if (disabled) return;
    let last = e;
    const start = { x: w.x, y: w.y };
    drag(ev => {
      // relative and damped, for fine control
      const r = canvas.getBoundingClientRect().width / 2;
      let x = start.x + (ev.clientX - e.clientX) / r * 0.6, y = start.y + (ev.clientY - e.clientY) / r * 0.6;
      const len = Math.hypot(x, y);
      if (len > 1) { x /= len; y /= len; }
      w.x = x; w.y = y; last = ev; draw(); dirty = true;
    }, commit);
  };
  canvas.ondblclick = () => { w.x = w.y = w.m = 0; commit(); renderColor(); dirty = true; };
  const master = el('input', { type: 'range', min: -1, max: 1, step: 0.01, disabled, title: `${key} level` });
  master.value = w.m;
  master.oninput = () => { w.m = +master.value; dirty = true; };
  master.onchange = commit;
  return el('div', { className: 'wheel' }, el('div', { textContent: key[0].toUpperCase() + key.slice(1) }), canvas, master);
}
const LOOKS = {
  'Teal & orange': { lift: { x: 0.35, y: 0.25, m: 0 }, gain: { x: -0.2, y: -0.25, m: 0 }, contrast: 0.12, saturation: 0.1 },
  'Black & white': { saturation: -1, contrast: 0.2 },
  'Warm film': { temperature: 0.35, contrast: -0.08, lift: { x: 0, y: 0, m: 0.15 } },
  'Cold night': { temperature: -0.55, exposure: -0.35, saturation: -0.25 },
  'Punchy': { contrast: 0.3, saturation: 0.3 },
};
$('looks').replaceChildren(...Object.entries(LOOKS).map(([name, look]) => el('button', {
  textContent: name,
  onclick: () => {
    const c = gradeTarget();
    if (!c) return status('Select a video or image clip first.');
    c.grade = { ...newGrade(), ...structuredClone(look) };
    commit(); renderColor(); dirty = true;
  },
})));
$('btnResetGrade').onclick = () => { const c = gradeTarget(); if (c) { c.grade = newGrade(); commit(); renderColor(); dirty = true; } };

/* ---------- export ---------- */
let cancelled = false;
async function saveFile(blob, filename) {
  // On a claude.ai page direct downloads are blocked, so use the page's downloads capability.
  if (window.claude?.use) {
    const downloads = await window.claude.use('downloads');
    if (!downloads) throw new Error('This view cannot save files.');
    return downloads.save({ filename, data: blob });
  }
  const url = URL.createObjectURL(blob);
  el('a', { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function mixAudio(duration) {
  const sampleRate = 48000;
  const clips = project.clips.filter(c => (c.type === 'video' || c.type === 'audio') && !project.muted[c.track] && c.volume > 0);
  if (!clips.length) return null;
  const ctx = new OfflineAudioContext(2, Math.ceil(duration * sampleRate), sampleRate);
  const buffers = new Map();
  let any = false;
  for (const c of clips) {
    if (!buffers.has(c.mediaId)) {
      const bytes = await media.get(c.mediaId).blob.arrayBuffer();
      buffers.set(c.mediaId, await ctx.decodeAudioData(bytes).catch(() => null)); // null: no audio track
    }
    const buffer = buffers.get(c.mediaId);
    if (!buffer) continue;
    any = true;
    const src = new AudioBufferSourceNode(ctx, { buffer });
    const gain = new GainNode(ctx);
    gain.gain.setValueAtTime(c.fadeIn ? 0 : c.volume, c.start);
    if (c.fadeIn) gain.gain.linearRampToValueAtTime(c.volume, c.start + c.fadeIn);
    if (c.fadeOut) {
      gain.gain.setValueAtTime(c.volume, c.start + c.dur - c.fadeOut);
      gain.gain.linearRampToValueAtTime(0, c.start + c.dur);
    }
    src.connect(gain).connect(ctx.destination);
    src.start(c.start, c.in, c.dur);
  }
  return any ? ctx.startRendering() : null;
}
// Sequential frame reader for one video clip: far faster than seeking a <video> per frame.
async function frameReader(c, times) {
  const m = media.get(c.mediaId);
  try {
    const input = new MB.Input({ source: new MB.BlobSource(m.blob), formats: MB.ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (track && await track.canDecode()) {
      const first = await track.getFirstTimestamp();
      const sink = new MB.CanvasSink(track, { poolSize: 2 });
      const it = sink.canvasesAtTimestamps(times.map(t => first + t));
      let last = null;
      return {
        async next() {
          const { value } = await it.next();
          if (value) last = { src: value.canvas, w: value.canvas.width, h: value.canvas.height };
          return last;
        },
        close: () => { it.return(); input.dispose(); },
      };
    }
    input.dispose();
  } catch (e) { console.warn('Falling back to element seeking', e); }
  const v = el('video', { muted: true, preload: 'auto', src: m.url });
  await once(v, 'loadeddata');
  let i = 0;
  return {
    async next() {
      const t = Math.min(times[i++], v.duration - 0.001);
      if (Math.abs(v.currentTime - t) > 1e-4) { const p = once(v, 'seeked'); v.currentTime = t; await p; }
      return { src: v, w: v.videoWidth, h: v.videoHeight };
    },
    close: () => { v.removeAttribute('src'); v.load(); },
  };
}
async function renderVideo() {
  const duration = totalDur();
  if (!duration) return $('renderMsg').textContent = 'The timeline is empty. Add a clip first.';
  if (!window.VideoEncoder) return $('renderMsg').textContent = 'This browser cannot encode video. Use a current Chrome or Edge.';
  setPlaying(false);
  for (const p of players.values()) p.pause();
  rendering = true; cancelled = false;
  $('btnRender').disabled = true; $('btnCancel').hidden = false; $('progress').hidden = false;
  const readers = new Map();
  let output;
  try {
    const ext = $('outFormat').value, fps = +$('outFps').value, height = +$('outRes').value, width = height * 16 / 9;
    const quality = { medium: MB.QUALITY_MEDIUM, high: MB.QUALITY_HIGH, veryhigh: MB.QUALITY_VERY_HIGH }[$('outQuality').value];
    const format = ext === 'mp4' ? new MB.Mp4OutputFormat({ fastStart: 'in-memory' }) : new MB.WebMOutputFormat();
    const videoCodec = await MB.getFirstEncodableVideoCodec(ext === 'mp4' ? ['avc', 'vp9', 'av1'] : ['vp9', 'vp8', 'av1'], { width, height, bitrate: quality });
    if (!videoCodec) throw new Error(`This browser cannot encode ${ext.toUpperCase()} at this size. Try a lower resolution or the other format.`);
    $('renderMsg').textContent = 'Mixing audio…';
    const audio = await mixAudio(duration);
    const canvas = el('canvas', { width, height });
    const ctx = canvas.getContext('2d');
    output = new MB.Output({ format, target: new MB.BufferTarget() });
    const video = new MB.CanvasSource(canvas, { codec: videoCodec, bitrate: quality, keyFrameInterval: 2 });
    output.addVideoTrack(video, { frameRate: fps });
    let audioSource;
    if (audio) {
      const audioCodec = await MB.getFirstEncodableAudioCodec(ext === 'mp4' ? ['aac', 'opus'] : ['opus', 'vorbis'], { numberOfChannels: 2, sampleRate: audio.sampleRate });
      if (!audioCodec) throw new Error('This browser cannot encode audio. Mute the audio tracks to render picture only.');
      audioSource = new MB.AudioBufferSource({ codec: audioCodec, bitrate: MB.QUALITY_HIGH });
      output.addAudioTrack(audioSource);
    }
    await output.start();
    const audioDone = audioSource?.add(audio).then(() => audioSource.close());
    audioDone?.catch(() => {});
    const frames = Math.ceil(duration * fps - 1e-6);
    for (let i = 0; i < frames; i++) {
      if (cancelled) throw new Error('Render cancelled.');
      const t = i / fps;
      const sources = new Map();
      for (const c of visualAt(t)) {
        if (c.type === 'image') sources.set(c.id, liveSource(c));
        if (c.type !== 'video') continue;
        if (!readers.has(c.id)) {
          const times = [];
          for (let j = i; j < frames && j / fps < c.start + c.dur; j++) times.push(c.in + j / fps - c.start);
          readers.set(c.id, await frameReader(c, times));
        }
        sources.set(c.id, await readers.get(c.id).next());
      }
      composite(ctx, t, c => sources.get(c.id));
      await video.add(t, 1 / fps);
      if (i % 5 === 0) {
        $('progress').value = i / frames;
        $('renderMsg').textContent = `Rendering frame ${i + 1} of ${frames}`;
        pctx.drawImage(canvas, 0, 0, pctx.canvas.width, pctx.canvas.height);
        await new Promise(r => setTimeout(r));
      }
    }
    video.close();
    await audioDone;
    await output.finalize();
    const blob = new Blob([output.target.buffer], { type: format.mimeType });
    const filename = `${$('outName').value.trim() || 'video'}.${ext}`;
    $('progress').value = 1;
    $('renderMsg').textContent = `Done: ${(blob.size / 1e6).toFixed(1)} MB.`;
    window.lastRender = blob;
    const again = el('button', {
      textContent: 'Save file',
      onclick: () => saveFile(blob, filename).catch(e => status(`Not saved: ${e.message}`)),
    });
    $('renderMsg').append(' ', again);
  } catch (e) {
    console.error(e);
    await output?.cancel().catch(() => {});
    $('renderMsg').textContent = e.message;
    $('progress').hidden = true;
  } finally {
    for (const r of readers.values()) r.close();
    rendering = false; dirty = true;
    $('btnRender').disabled = false; $('btnCancel').hidden = true;
  }
}
$('btnRender').onclick = renderVideo;
$('btnCancel').onclick = () => { cancelled = true; };

/* ---------- UI wiring ---------- */
$('dlgOk').onclick = () => $('dlg').close('ok');
$('dlgCancel').onclick = () => $('dlg').close('cancel');
function ask(message, okOnly) {
  $('dlgBody').replaceChildren(typeof message === 'string' ? el('p', { textContent: message }) : message);
  $('dlgCancel').hidden = !!okOnly;
  const d = $('dlg');
  d.returnValue = '';
  d.showModal();
  return new Promise(res => d.addEventListener('close', () => res(d.returnValue === 'ok'), { once: true }));
}
function syncButtons() {
  $('btnUndo').disabled = !undoStack.length;
  $('btnRedo').disabled = !redoStack.length;
}
function refresh() {
  $('projName').value = project.name;
  time = clamp(time, 0, totalDur());
  renderTimeline(); renderInspector(); syncButtons(); dirty = true;
}
async function importFiles(files) {
  for (const f of files) { status(`Importing ${f.name}…`); if (await addMedia(f, f.name)) status(`Imported ${f.name}`); }
}
$('fileInput').onchange = e => { importFiles([...e.target.files]).then(() => { e.target.value = ''; }); };
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); importFiles(e.dataTransfer.files); });
$('btnTitle').onclick = () => addGenerated('title');
$('btnSolid').onclick = () => addGenerated('solid');
$('btnSplit').onclick = split;
$('btnDelete').onclick = () => remove(false);
$('btnRipple').onclick = () => remove(true);
$('btnUndo').onclick = () => restore(undoStack, redoStack);
$('btnRedo').onclick = () => restore(redoStack, undoStack);
$('btnPlay').onclick = () => setPlaying(!playing);
$('btnStart').onclick = () => seek(0);
$('btnEnd').onclick = () => seek(totalDur());
$('btnBack').onclick = () => { setPlaying(false); seek((Math.round(time * FPS) - 1) / FPS); };
$('btnFwd').onclick = () => { setPlaying(false); seek((Math.round(time * FPS) + 1) / FPS); };
$('zoom').oninput = e => setZoom(+e.target.value);
$('btnFit').onclick = () => { setZoom((scroller.clientWidth - 40) / (totalDur() || 10)); scroller.scrollLeft = 0; };
$('projName').onchange = e => { project.name = e.target.value; commit(); };
for (const b of $('pages').children) b.onclick = () => {
  page = b.dataset.page;
  document.body.dataset.page = page;
  for (const x of $('pages').children) x.classList.toggle('on', x === b);
  refresh();
};
$('btnNew').onclick = async () => {
  if (!await ask('Start a new project? This removes the current timeline and imported media from this browser.')) return;
  setPlaying(false);
  media.clear(); selected = null; time = 0;
  project = { name: 'Untitled project', clips: [], muted: {} };
  undoStack = []; redoStack = []; lastState = JSON.stringify(project);
  idb('media', 'readwrite', s => s.clear()).catch(noSave);
  save(); renderPool(); refresh();
};
$('btnHelp').onclick = () => {
  const table = el('table', {}, ...[['Space', 'Play / pause'], ['J K L', 'Reverse, stop, forward'], ['← →', 'Step one frame'], ['Home End', 'Start / end'],
    ['Drag empty space', 'Box select'], ['Ctrl/Shift+click', 'Add or remove a clip'], ['Ctrl+A', 'Select all'], ['S', 'Split at playhead'], ['Delete', 'Delete clip'], ['Shift+Delete', 'Ripple delete'], ['Ctrl+Z', 'Undo'], ['Ctrl+Shift+Z', 'Redo']]
    .map(([k, v]) => el('tr', {}, el('td', {}, el('kbd', { textContent: k })), el('td', { textContent: v }))));
  ask(table, true);
};
addEventListener('keydown', e => {
  if (e.target.matches('textarea,select,input:not([type=range]):not([type=checkbox])') || $('dlg').open || rendering) return;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  const act = mod ? { z: () => e.shiftKey ? restore(redoStack, undoStack) : restore(undoStack, redoStack), y: () => restore(redoStack, undoStack), b: split, a: () => { select(project.clips.map(c => c.id)); renderTimeline(); renderInspector(); } }[k] : {
    ' ': () => setPlaying(!playing),
    k: () => setPlaying(false),
    l: () => setPlaying(true, playing && rate > 0 ? Math.min(4, rate * 2) : 1),
    j: () => setPlaying(true, playing && rate < 0 ? Math.max(-4, rate * 2) : -1),
    s: split,
    delete: () => remove(e.shiftKey), backspace: () => remove(e.shiftKey),
    arrowleft: () => $('btnBack').click(), arrowright: () => $('btnFwd').click(),
    home: () => seek(0), end: () => seek(totalDur()),
  }[k];
  if (act) { e.preventDefault(); act(); }
});
addEventListener('resize', renderTimeline);

async function loadSample() {
  if (project.clips.length && !await ask('Add the sample clips to this project?')) return;
  const scene = async (name, top, bottom, sun) => {
    const c = el('canvas', { width: 1280, height: 720 }), g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 720);
    sky.addColorStop(0, top); sky.addColorStop(1, bottom);
    g.fillStyle = sky; g.fillRect(0, 0, 1280, 720);
    g.fillStyle = sun; g.beginPath(); g.arc(880, 330, 90, 0, 7); g.fill();
    ['#2a3b52', '#1b2739', '#0e1522'].forEach((col, i) => {
      g.fillStyle = col; g.beginPath(); g.moveTo(0, 720);
      for (let x = 0; x <= 1280; x += 40) g.lineTo(x, 440 + i * 80 + Math.sin(x / (130 + i * 50) + i * 2) * 55);
      g.lineTo(1280, 720); g.fill();
    });
    return addMedia(await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9)), name);
  };
  const a = await scene('Dawn.jpg', '#3a4a7a', '#f4a261', '#ffe8a3');
  const b = await scene('Noon.jpg', '#2176c7', '#bde0fe', '#ffffff');
  let at = totalDur();
  for (const m of [a, b]) { addClip(m, 'V1', at); const c = clipById(selected); c.fadeIn = c.fadeOut = 0.5; at += 5; }
  const t = makeClip('title', 'V2', freeStart('V2', at - 10 + 0.5, 4), 4, { name: 'Title', text: 'Made in Render', size: 110, color: '#ffffff', font: 'sans-serif', fadeIn: 0.8, fadeOut: 0.8, y: -200 });
  project.clips.push(t);
  selected = null; time = 1.5; commit(); refresh();
}
$('btnSample').onclick = loadSample;

(async function start() {
  try {
    const stored = await idb('media', 'readonly', s => s.getAll());
    for (const rec of stored) {
      try { await probe(rec); media.set(rec.id, rec); } catch { /* unreadable file */ }
    }
    const saved = await idb('project', 'readonly', s => s.get('current'));
    if (saved) {
      project = saved;
      project.clips = project.clips.filter(c => !c.mediaId || media.has(c.mediaId));
      lastState = JSON.stringify(project);
    }
  } catch { noSave(); }
  renderPool(); refresh();
  requestAnimationFrame(tick);
})();
