import { loadPlaces, search, toPlace, flagEmoji } from './places.js';
import { TripAnimator, MODES, legDistanceKm, UNITS, MAP_STYLES } from './animation.js';
import { exportMp4, exportWebmRealtime, canExportMp4 } from './exporter.js';
import {
  addPhotoFile, loadPhotos, prunePhotos, photoBitmap, photoThumb, exportPhotos, importPhotos,
} from './photos.js';

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = 'travel-animator-trip-v1';
const FPS = 30;

// ------------------------------------------------------------------ state
const SPEED_PRESETS = [1, 1.25, 1.5];
const newStop = () => ({ place: null, title: '', hover: null, passthrough: false, photos: [] });
const blankTrip = () => ({
  name: '',
  format: '768x768',
  view: 'globe',
  mapStyle: 'light',
  speed: 1,
  defaultHover: 1.3,
  photoTime: 2,
  countHome: false,
  units: 'mi',
  stops: [newStop(), newStop()],
  modes: ['flight'],
});

let trip = load() || blankTrip();
let animator;
let playing = false;
let playStart = 0;
let playOffset = 0;
let curT = 0;
let exporting = null;

function load() {
  try {
    const t = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (t && Array.isArray(t.stops)) return normalize(t);
  } catch { /* ignore */ }
  return null;
}
function normalize(t) {
  const out = { ...blankTrip(), ...t };
  // older saved trips had a "pace" multiplier instead of a speed
  if (t.speed === undefined && t.pace) out.speed = Math.round((1 / Number(t.pace)) * 100) / 100;
  delete out.pace;
  out.speed = Number(out.speed) > 0 ? Number(out.speed) : 1;
  out.defaultHover = Number(out.defaultHover) >= 0 ? Number(out.defaultHover) : 1.3;
  out.photoTime = Number(out.photoTime) > 0 ? Number(out.photoTime) : 2;
  out.countHome = !!out.countHome;
  out.view = out.view === 'map' ? 'map' : 'globe';
  out.mapStyle = MAP_STYLES[out.mapStyle] ? out.mapStyle : 'light';
  out.units = UNITS[out.units] ? out.units : 'mi';
  out.stops = out.stops.filter((s) => s && typeof s === 'object').map((s) => ({
    place: s.place && Number.isFinite(s.place.lat) && Number.isFinite(s.place.lon) ? s.place : null,
    title: s.title || '',
    hover: Number.isFinite(s.hover) && s.hover >= 0 ? s.hover : null,
    passthrough: !!s.passthrough,
    photos: Array.isArray(s.photos) ? s.photos.filter((id) => typeof id === 'string') : [],
  }));
  delete out.photoData; // embedded images from a trip file live in IndexedDB, not here
  if (out.stops.length === 0) out.stops = [newStop(), newStop()];
  out.modes = Array.isArray(t.modes) ? t.modes.map((m) => (MODES[m] ? m : 'flight')) : [];
  while (out.modes.length < out.stops.length - 1) out.modes.push('flight');
  out.modes = out.modes.slice(0, Math.max(0, out.stops.length - 1));
  return out;
}
function save() { localStorage.setItem(STORAGE_KEY, JSON.stringify(trip)); }
const allPhotoIds = () => trip.stops.flatMap((s) => s.photos);

// -------------------------------------------------------------- rendering
function renderStops() {
  const root = $('stops');
  root.innerHTML = '';
  trip.stops.forEach((stop, i) => {
    root.appendChild(stopCard(stop, i));
    if (i < trip.stops.length - 1) root.appendChild(modeRow(i));
  });
  updateGenerateState();
}

function stopCard(stop, i) {
  const el = document.createElement('div');
  el.className = 'stop';
  el.innerHTML = `
    <div class="num" title="Drag to reorder">${i + 1}</div>
    <div class="body"></div>
    <div class="tools">
      <button title="Move up" data-act="up" ${i === 0 ? 'disabled' : ''}>▲</button>
      <button title="Move down" data-act="down" ${i === trip.stops.length - 1 ? 'disabled' : ''}>▼</button>
      <button title="Remove" data-act="del" ${trip.stops.length <= 1 ? 'disabled' : ''}>✕</button>
    </div>`;
  const body = el.querySelector('.body');
  el.dataset.index = String(i);
  // Only the number badge starts a drag, so text inputs keep working normally.
  el.querySelector('.num').addEventListener('mousedown', () => { el.draggable = true; });
  el.addEventListener('dragstart', (e) => {
    dragFrom = i;
    el.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(i));
  });
  el.addEventListener('dragover', (e) => {
    if (dragFrom !== null || !stop.place || !e.dataTransfer.types.includes('Files')) return;
    if (stop.passthrough && i > 0 && i < trip.stops.length - 1) return;
    e.preventDefault();
    el.classList.add('photo-drop');
  });
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('photo-drop'); });
  el.addEventListener('drop', (e) => {
    if (dragFrom !== null || !e.dataTransfer.files.length) return;
    e.preventDefault();
    el.classList.remove('photo-drop');
    if (stop.place) addPhotos(stop, e.dataTransfer.files);
  });
  el.addEventListener('dragend', () => {
    el.draggable = false;
    el.classList.remove('dragging');
    dragFrom = null;
    clearDropMarker();
  });

  if (stop.place) {
    const p = stop.place;
    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.innerHTML = `
      <div class="txt">
        <div class="main"></div>
        <div class="sub"></div>
      </div>
      <button class="ghost" title="Change">Change</button>`;
    chip.querySelector('.main').textContent = `${p.type === 'airport' ? '✈︎ ' : ''}${p.detail}`;
    chip.querySelector('.sub').textContent = `${flagEmoji(p.cc)} ${p.country} · ${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}`;
    chip.querySelector('button').onclick = () => {
      stop.place = null;
      changed();
      renderStops();
      $('stops').querySelectorAll('.stop')[i]?.querySelector('input')?.focus();
    };
    body.appendChild(chip);

    const title = document.createElement('input');
    title.className = 'title-input';
    title.placeholder = `Label on video (default: “${p.label}”)`;
    title.value = stop.title;
    title.oninput = () => { stop.title = title.value; changed(); };
    body.appendChild(title);
    body.appendChild(stopOptions(stop, i, el));
    body.appendChild(photoStrip(stop));
  } else {
    body.appendChild(searchBox(stop));
  }

  el.querySelector('.tools').onclick = (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'del') {
      trip.stops.splice(i, 1);
      trip.modes.splice(Math.min(i, trip.modes.length - 1), 1);
    } else {
      const j = act === 'up' ? i - 1 : i + 1;
      [trip.stops[i], trip.stops[j]] = [trip.stops[j], trip.stops[i]];
    }
    renderStops();
    changed();
  };
  return el;
}

/** Stop time (seconds on screen at this stop) + layover toggle. */
function stopOptions(stop, i, card) {
  const isEnd = i === 0 || i === trip.stops.length - 1;
  const row = document.createElement('div');
  row.className = 'stop-opts';
  row.innerHTML = `
    <label class="hover-time" title="How long the video stays on this stop (seconds at 1x speed). Leave empty to use the default.">
      ⏱ <input type="number" min="0" max="30" step="0.1" /> s
    </label>
    <label class="layover" title="Layover: pass straight through without stopping (no hover, small label)">
      <input type="checkbox" /> Layover
    </label>
    <button class="ghost add-photos" title="Add photos shown on the video while it stays at this stop (or drop images on the card)">📷 Add photos</button>
    <input type="file" accept="image/*" multiple hidden />`;
  const fileIn = row.querySelector('input[type=file]');
  row.querySelector('.add-photos').onclick = () => fileIn.click();
  fileIn.onchange = () => { if (fileIn.files.length) addPhotos(stop, fileIn.files); fileIn.value = ''; };
  const num = row.querySelector('.hover-time input');
  const chk = row.querySelector('.layover input');
  const sync = () => {
    const pass = stop.passthrough && !isEnd;
    card.classList.toggle('layover-stop', pass);
    row.querySelector('.add-photos').hidden = pass;
    card.querySelector('.photo-strip')?.toggleAttribute('hidden', pass || !stop.photos.length);
    num.disabled = pass;
    num.value = pass ? '' : stop.hover ?? '';
    num.placeholder = pass ? '0' : String(trip.defaultHover);
  };
  num.oninput = () => {
    const v = num.value.trim();
    stop.hover = v === '' || !(Number(v) >= 0) ? null : Number(v);
    changed();
  };
  if (isEnd) {
    row.querySelector('.layover').remove(); // first/last stop can't be a layover
  } else {
    chk.checked = stop.passthrough;
    chk.onchange = () => { stop.passthrough = chk.checked; sync(); changed(); };
  }
  queueMicrotask(sync); // the photo strip is appended after this row
  sync();
  return row;
}

/** Thumbnails of a stop's photos, with remove and reorder. */
function photoStrip(stop) {
  const strip = document.createElement('div');
  strip.className = 'photo-strip';
  strip.hidden = !stop.photos.length;
  stop.photos.forEach((id, k) => {
    const th = document.createElement('div');
    th.className = 'thumb';
    const url = photoThumb(id);
    if (url) th.style.backgroundImage = `url("${url}")`;
    else { th.classList.add('missing'); th.title = 'Image missing (load the trip file that contains it)'; }
    th.innerHTML = `
      <button data-act="left" title="Show earlier" ${k === 0 ? 'hidden' : ''}>‹</button>
      <button data-act="del" title="Remove photo">✕</button>
      <button data-act="right" title="Show later" ${k === stop.photos.length - 1 ? 'hidden' : ''}>›</button>`;
    th.onclick = (e) => {
      const act = e.target.dataset.act;
      if (!act) return;
      if (act === 'del') stop.photos.splice(k, 1);
      else {
        const j = act === 'left' ? k - 1 : k + 1;
        [stop.photos[k], stop.photos[j]] = [stop.photos[j], stop.photos[k]];
      }
      changed();
      renderStops();
    };
    strip.appendChild(th);
  });
  return strip;
}

async function addPhotos(stop, files) {
  const status = $('status');
  status.classList.remove('err');
  const list = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|avif|heic)$/i.test(f.name));
  if (!list.length) return;
  status.textContent = `Adding ${list.length} photo${list.length > 1 ? 's' : ''}…`;
  const errors = [];
  for (const f of list) {
    try { stop.photos.push(await addPhotoFile(f)); }
    catch (e) { errors.push(e.message); }
  }
  status.textContent = errors.join(' · ');
  status.classList.toggle('err', errors.length > 0);
  changed();
  renderStops();
}

function searchBox(stop) {
  const wrap = document.createElement('div');
  wrap.className = 'search';
  const input = document.createElement('input');
  input.placeholder = 'City or airport code (e.g. Paris, JFK)';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const dd = document.createElement('div');
  dd.className = 'dropdown';
  dd.hidden = true;
  wrap.append(input, dd);

  let results = [];
  let active = 0;

  const choose = (r) => {
    stop.place = toPlace(r);
    changed();
    renderStops();
    // focus the next empty search box, if any
    const next = [...document.querySelectorAll('.search input')][0];
    next?.focus();
  };

  const draw = () => {
    dd.innerHTML = '';
    if (!input.value.trim() || input.value.trim().length < 2) { dd.hidden = true; return; }
    dd.hidden = false;
    if (!results.length) {
      dd.innerHTML = '<div class="none">No matching city or airport. Try another spelling or an IATA code.</div>';
      return;
    }
    results.forEach((r, k) => {
      const o = document.createElement('div');
      o.className = 'opt' + (k === active ? ' active' : '');
      const main = r.type === 'airport' ? `${r.code} — ${r.name}` : r.name;
      const sub = r.type === 'airport'
        ? [r.city, r.country].filter(Boolean).join(' · ')
        : [r.region, r.country].filter(Boolean).join(', ') + (r.pop ? ` · pop ${fmtPop(r.pop)}` : '');
      o.innerHTML = `<div class="ico">${r.type === 'airport' ? '✈️' : '📍'}</div><div><div class="main"></div><div class="sub"></div></div>`;
      o.querySelector('.main').textContent = `${main} ${flagEmoji(r.cc)}`;
      o.querySelector('.sub').textContent = sub;
      o.onmousedown = (e) => { e.preventDefault(); choose(r); };
      dd.appendChild(o);
    });
  };

  input.oninput = () => { results = search(input.value, 12); active = 0; draw(); };
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { active = Math.min(active + 1, results.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { if (results[active]) choose(results[active]); e.preventDefault(); }
    else if (e.key === 'Escape') { dd.hidden = true; }
  };
  input.onblur = () => setTimeout(() => { dd.hidden = true; }, 120);
  input.onfocus = () => { if (input.value) draw(); };
  return wrap;
}

const fmtPop = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));

function modeRow(i) {
  const row = document.createElement('div');
  row.className = 'mode-row';
  row.innerHTML = '<div class="rail"><button class="insert" title="Insert a destination here">+</button></div>'
    + '<div class="modes"></div><div class="km"></div>';
  row.querySelector('.insert').onclick = () => insertStop(i + 1);
  const modes = row.querySelector('.modes');
  for (const [key, m] of Object.entries(MODES)) {
    const b = document.createElement('button');
    b.textContent = m.icon;
    b.title = m.label;
    if (trip.modes[i] === key) b.classList.add('on');
    b.onclick = () => { trip.modes[i] = key; changed(); renderStops(); };
    modes.appendChild(b);
  }
  const a = trip.stops[i].place;
  const b = trip.stops[i + 1].place;
  row.querySelector('.km').textContent = a && b
    ? `${MODES[trip.modes[i]].label} · ${Math.round(legDistanceKm(a, b, trip.modes[i]) * UNITS[trip.units].f).toLocaleString()} ${trip.units}`
    : MODES[trip.modes[i]].label;
  return row;
}

/** Insert an empty destination at index `at`; the gap's transport mode is used for both new legs. */
function insertStop(at) {
  trip.stops.splice(at, 0, newStop());
  trip.modes.splice(at, 0, trip.modes[at - 1] || 'flight');
  renderStops();
  changed();
  const card = $('stops').querySelectorAll('.stop')[at];
  card?.querySelector('.search input')?.focus();
  card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function validTrip() {
  return trip.stops.length >= 2 && trip.stops.every((s) => s.place);
}

function updateGenerateState() {
  const ok = validTrip();
  $('generate').disabled = !ok || !!exporting;
  // (the DOM can briefly have a different number of cards than trip.stops while re-rendering)
  const anyPlace = trip.stops.some((s) => s.place);
  $('stops').querySelectorAll('.stop').forEach((el, i) => {
    el.classList.toggle('invalid', !!trip.stops[i] && !trip.stops[i].place && !ok && anyPlace);
  });
}

// ----------------------------------------------------------- drag & drop
let dragFrom = null;

function clearDropMarker() {
  document.querySelectorAll('.stop.drop-before, .stop.drop-after')
    .forEach((c) => c.classList.remove('drop-before', 'drop-after'));
}

/** Insertion index (0..n) for a pointer at clientY, based on card midpoints. */
function dropIndexAt(clientY) {
  const cards = [...document.querySelectorAll('#stops .stop')];
  for (let k = 0; k < cards.length; k++) {
    const r = cards[k].getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return k;
  }
  return cards.length;
}

function setupDragAndDrop() {
  const root = $('stops');
  document.addEventListener('mouseup', () => {
    if (dragFrom === null) document.querySelectorAll('.stop[draggable="true"]').forEach((c) => { c.draggable = false; });
  });
  // Dropping an image outside a stop card shouldn't make the browser open the file.
  for (const ev of ['dragover', 'drop']) {
    window.addEventListener(ev, (e) => { if (dragFrom === null && e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  }
  root.addEventListener('dragover', (e) => {
    if (dragFrom === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const idx = dropIndexAt(e.clientY);
    const cards = [...root.querySelectorAll('.stop')];
    clearDropMarker();
    if (idx === dragFrom || idx === dragFrom + 1) return; // no-op position
    if (idx < cards.length) cards[idx].classList.add('drop-before');
    else cards[cards.length - 1].classList.add('drop-after');
  });
  root.addEventListener('dragleave', (e) => {
    if (!root.contains(e.relatedTarget)) clearDropMarker();
  });
  root.addEventListener('drop', (e) => {
    if (dragFrom === null) return;
    e.preventDefault();
    let to = dropIndexAt(e.clientY);
    const from = dragFrom;
    clearDropMarker();
    if (to > from) to -= 1;
    if (to === from) return;
    const [moved] = trip.stops.splice(from, 1);
    trip.stops.splice(to, 0, moved);
    dragFrom = null;
    renderStops();
    changed();
  });
}

// ---------------------------------------------------------------- preview
let rebuildTimer = 0;
function changed() {
  save();
  updateGenerateState();
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(rebuildPreview, 150);
}

function applyFormat() {
  const [w, h] = trip.format.split('x').map(Number);
  animator.setSize(w, h);
  fitPreview();
}

/** Scale the on-screen canvas to fit the stage (the video itself keeps full resolution). */
function fitPreview() {
  const wrap = $('canvasWrap');
  const [w, h] = trip.format.split('x').map(Number);
  const k = Math.min(wrap.clientWidth / w, wrap.clientHeight / h);
  if (!(k > 0)) return;
  $('out').style.width = `${Math.floor(w * k)}px`;
  $('out').style.height = `${Math.floor(h * k)}px`;
}

function rebuildPreview() {
  if (!animator || exporting) return;
  applyFormat();
  const ok = validTrip();
  $('emptyMsg').hidden = ok;
  if (!ok) {
    animator.plan = null;
    const ctx = animator.ctx;
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(0, 0, animator.width, animator.height);
    updateTime();
    return;
  }
  animator.setTrip(tripForAnimator());
  curT = Math.min(curT, animator.duration);
  animator.renderFrame(curT);
  updateTime();
}

function tripForAnimator() {
  const stops = trip.stops.map((s) => ({ ...s, images: s.photos.map(photoBitmap).filter(Boolean) }));
  return { stops, view: trip.view, mapStyle: trip.mapStyle, modes: trip.modes, speed: trip.speed, defaultHover: trip.defaultHover, photoTime: trip.photoTime, countHome: trip.countHome, units: trip.units };
}

function updateTime() {
  const d = animator?.duration || 0;
  $('time').textContent = `${curT.toFixed(1)} / ${d.toFixed(1)} s`;
  $('scrub').value = d ? Math.round((curT / d) * 1000) : 0;
}

function setPlaying(on) {
  if (on && !animator.plan) return;
  playing = on;
  $('play').textContent = on ? '❚❚' : '▶';
  if (on) {
    if (curT >= animator.duration - 0.05) curT = 0;
    playOffset = curT;
    playStart = performance.now();
    requestAnimationFrame(tick);
  }
}

function tick() {
  if (!playing || exporting) return;
  curT = playOffset + (performance.now() - playStart) / 1000;
  if (curT >= animator.duration) { curT = animator.duration; setPlaying(false); }
  animator.renderFrame(curT);
  updateTime();
  if (playing) requestAnimationFrame(tick);
}

// ----------------------------------------------------------------- export
async function generate() {
  if (!validTrip() || exporting) return;
  setPlaying(false);
  const status = $('status');
  status.classList.remove('err');
  exporting = { cancelled: false };
  updateGenerateState();
  $('progressWrap').hidden = false;
  $('progressBar').style.width = '0%';
  try {
    applyFormat();
    animator.setTrip(tripForAnimator());
    status.textContent = 'Loading map data…';
    await animator.whenReady();
    const t0 = performance.now();
    const onProgress = (f) => {
      $('progressBar').style.width = `${(f * 100).toFixed(1)}%`;
      status.textContent = `Rendering… ${Math.round(f * 100)}%`;
    };
    let blob;
    let ext;
    if (canExportMp4()) {
      blob = await exportMp4(animator, { fps: FPS, onProgress, signal: exporting });
      ext = 'mp4';
    } else {
      status.textContent = 'Recording in real time (this browser lacks WebCodecs)…';
      blob = await exportWebmRealtime(animator, { fps: FPS, onProgress, signal: exporting });
      ext = 'webm';
    }
    const name = (trip.name.trim() || 'travel-animation').replace(/[\\/:*?"<>|]+/g, '-');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const sp = trip.speed !== 1 ? ` at ${trip.speed}×` : '';
    status.textContent = `Done: ${a.download} (${(blob.size / 1e6).toFixed(1)} MB, ${animator.duration.toFixed(1)} s video${sp}, rendered in ${secs} s)`;
  } catch (e) {
    if (e.message === 'cancelled') status.textContent = 'Cancelled.';
    else { status.textContent = `Export failed: ${e.message}`; status.classList.add('err'); console.error(e); }
  } finally {
    exporting = null;
    $('progressWrap').hidden = true;
    updateGenerateState();
    animator.renderFrame(curT);
  }
}

// ------------------------------------------------------------------ speed
function markSpeed(key) {
  $('speedBtns').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.speed === String(key)));
}

function syncSpeedUI() {
  const preset = SPEED_PRESETS.includes(trip.speed);
  markSpeed(preset ? trip.speed : 'custom');
  $('speedCustom').hidden = preset;
  if (!preset) $('speedCustom').value = trip.speed;
}

function setSpeed(v, fromCustom = false) {
  const frac = animator.duration ? curT / animator.duration : 0; // keep playhead position
  trip.speed = v;
  save();
  if (!fromCustom) syncSpeedUI();
  else markSpeed('custom');
  if (animator.plan) {
    animator.setTrip(tripForAnimator());
    curT = frac * animator.duration;
    if (playing) { playOffset = curT; playStart = performance.now(); }
    else animator.renderFrame(curT);
    updateTime();
  }
}

// ------------------------------------------------------------- save/load
async function saveTripFile() {
  // embed the photos so the file is self-contained
  const photoData = await exportPhotos(allPhotoIds());
  const data = Object.keys(photoData).length ? { ...trip, photoData } : trip;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(trip.name.trim() || 'trip').replace(/[\\/:*?"<>|]+/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function loadTripFile(file) {
  try {
    const t = JSON.parse(await file.text());
    if (!Array.isArray(t.stops)) throw new Error('not a trip file');
    if (t.photoData) await importPhotos(t.photoData);
    trip = normalize(t);
    await loadPhotos(allPhotoIds());
    syncControls();
    renderStops();
    changed();
    $('status').classList.remove('err');
    $('status').textContent = `Loaded ${file.name}`;
  } catch (e) {
    $('status').textContent = `Could not load file: ${e.message}`;
    $('status').classList.add('err');
  }
}

function syncControls() {
  $('tripName').value = trip.name;
  $('format').value = trip.format;
  $('view').value = trip.view;
  $('mapStyle').value = trip.mapStyle;
  $('mapStyle').disabled = trip.view !== 'map';
  $('defaultHover').value = trip.defaultHover;
  $('photoTime').value = trip.photoTime;
  $('countHome').checked = trip.countHome;
  $('units').value = trip.units;
  syncSpeedUI();
}

// ------------------------------------------------------------------ boot
async function main() {
  $('status').textContent = 'Loading places and globe…';
  $('mapStyle').innerHTML = Object.entries(MAP_STYLES).map(([k, st]) => `<option value="${k}">${st.label}</option>`).join('');
  syncControls();
  animator = new TripAnimator($('out'));
  await Promise.all([
    loadPlaces(),
    animator.init(),
    loadPhotos(allPhotoIds()).then(() => prunePhotos(allPhotoIds())).catch((e) => console.warn('photos:', e)),
  ]);
  $('status').textContent = '';
  renderStops();
  rebuildPreview();
  new ResizeObserver(fitPreview).observe($('canvasWrap'));
  animator.hdReady.then(() => { if (!playing) animator.renderFrame(curT); });
  animator.onAssetsLoaded = () => { if (!playing && !exporting && animator.plan) animator.renderFrame(curT); };

  $('addStop').onclick = () => {
    trip.stops.push(newStop());
    if (trip.stops.length > 1) trip.modes.push(trip.modes[trip.modes.length - 1] || 'flight');
    changed();
    renderStops();
    const inputs = document.querySelectorAll('.search input');
    inputs[inputs.length - 1]?.focus();
  };
  $('tripName').oninput = (e) => { trip.name = e.target.value; save(); };
  $('format').onchange = (e) => { trip.format = e.target.value; changed(); };
  $('view').onchange = (e) => { trip.view = e.target.value; $('mapStyle').disabled = trip.view !== 'map'; changed(); };
  $('mapStyle').onchange = (e) => { trip.mapStyle = e.target.value; changed(); };
  $('defaultHover').oninput = (e) => {
    const v = Number(e.target.value);
    if (e.target.value === '' || !(v >= 0)) return;
    trip.defaultHover = v;
    document.querySelectorAll('.hover-time input:not(:disabled)').forEach((el) => { el.placeholder = String(v); });
    changed();
  };
  $('photoTime').oninput = (e) => {
    const v = Number(e.target.value);
    if (!(v >= 0.3)) return;
    trip.photoTime = v;
    changed();
  };
  $('countHome').onchange = (e) => { trip.countHome = e.target.checked; changed(); };
  $('units').onchange = (e) => { trip.units = e.target.value; changed(); renderStops(); };
  setupDragAndDrop();
  $('speedBtns').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.speed === 'custom') {
      $('speedCustom').hidden = false;
      $('speedCustom').focus();
      $('speedCustom').select();
      markSpeed('custom');
      return;
    }
    setSpeed(Number(b.dataset.speed));
  };
  $('speedCustom').oninput = (e) => {
    const v = Number(e.target.value);
    if (v >= 0.1 && v <= 10) setSpeed(v, true);
  };
  $('generate').onclick = generate;
  $('cancel').onclick = () => { if (exporting) exporting.cancelled = true; };
  $('play').onclick = () => setPlaying(!playing);
  $('scrub').oninput = (e) => {
    setPlaying(false);
    curT = (e.target.value / 1000) * (animator.duration || 0);
    if (animator.plan) animator.renderFrame(curT);
    updateTime();
  };
  $('saveTrip').onclick = saveTripFile;
  $('loadTrip').onclick = () => $('loadFile').click();
  $('loadFile').onchange = (e) => { if (e.target.files[0]) loadTripFile(e.target.files[0]); e.target.value = ''; };
  $('clearTrip').onclick = () => {
    if (!confirm('Start a new trip? The current one will be cleared (save it first if you want to keep it).')) return;
    trip = blankTrip();
    curT = 0;
    prunePhotos([]).catch(() => {});
    syncControls();
    changed();
    renderStops();
  };
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
      e.preventDefault();
      setPlaying(!playing);
    }
  });
}

main().catch((e) => {
  console.error(e);
  $('status').textContent = `Failed to start: ${e.message}. Did you run ./start.sh (the app must be served over http)?`;
  $('status').classList.add('err');
});
