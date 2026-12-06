// Trip animation renderer: a textured 3D globe (three.js) with routes, plus a 2D
// overlay (labels, dots, vehicle icons). Everything is a pure function of time `t`,
// so the same code drives the live preview and the frame-by-frame video export.

import * as THREE from 'three';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { flagEmoji, continentOf, CONTINENT_NAMES } from './places.js';
import { MapLayer, MAP_STYLES, mapY } from './map2d.js';

export { MAP_STYLES };

export const MODES = {
  flight: { icon: '✈️', label: 'Flight' },
  train: { icon: '🚆', label: 'Train' },
  car: { icon: '🚗', label: 'Car' },
  bus: { icon: '🚌', label: 'Bus' },
  boat: { icon: '⛴️', label: 'Boat' },
};

const DEG = Math.PI / 180;
const EARTH_KM = 6371;
const KM_PER_MILE = 1.609344;
/** Factor and label for displaying distances stored in km. */
export const UNITS = { mi: { f: 1 / KM_PER_MILE, label: 'mi' }, km: { f: 1, label: 'km' } };
const DIGIT_FONT = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", Arial, sans-serif';
const ROUTE_COLOR = 0x1f8fff;
const DOT_COLOR = '#1f8fff';
const BG_COLOR = 0x1b1b1b;
const TILE_COLS = 4;
const TILE_ROWS = 2;
// A stop with photos is framed off-centre (precomputed per stop) and the camera flies straight
// to that framing; the first photo starts popping up just before the camera settles.
const PHOTO_EARLY = 0.35; // seconds before arrival that the first photo starts to appear
const PHOTO_SCALE = 0.82; // photo size relative to the space available beside/below the location
const INTRO_SHIFT = 0.9; // the first stop eases into its off-centre framing over this long
// Overlay sizes relative to the original design (1 = original size).
const LABEL_K = 1.5; // location name labels
const ODO_K = 1.9; // per-mode odometers
const STRIP_K = 1.55; // country flag strip
// Closing summary: while the outro camera pulls back, the flag strip, odometers and total glide
// to the centre and grow over a dimming map, arriving together with the camera.
const ODO_ROWS = 2; // odometers stack at most this many high; further modes start a new column
const SUMMARY_STRIP_SCALE = 2.0; // flag strip size in the summary (relative to its in-video size)
const SUMMARY_ODO_SCALE = 1.1; // odometer size in the summary (relative to its in-video size)
const SUMMARY_HOLD = 2.8; // time the finished summary stays on screen
const SUMMARY_DIM = 0.45; // opacity of the dark scrim behind the summary

// ------------------------------------------------------------------ helpers
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOut = (t) => 1 - Math.pow(1 - t, 3);
const easeOutBack = (t) => { const c = 1.9; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); };
/** Inverse of easeInOut on [0,1] (bisection; it's monotonic). */
function invEaseInOut(y) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (easeInOut(m) < y) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
/** 0→1 fade-in starting at a, 1→0 fade-out ending at b. */
const window01 = (t, a, b, fin = 0.35, fout = 0.35) =>
  t < a || t > b ? 0 : Math.min(clamp((t - a) / fin, 0, 1), clamp((b - t) / fout, 0, 1));

export function llToVec(lat, lon, r = 1) {
  const phi = (lon + 180) * DEG;
  const theta = (90 - lat) * DEG;
  return new THREE.Vector3(
    -Math.cos(phi) * Math.sin(theta) * r,
    Math.cos(theta) * r,
    Math.sin(phi) * Math.sin(theta) * r,
  );
}

function slerp(a, b, t, out = new THREE.Vector3()) {
  const d = Math.acos(clamp(a.dot(b), -1, 1));
  if (d < 1e-6) return out.copy(a);
  if (Math.PI - d < 1e-3) {
    // Antipodal: go via an arbitrary perpendicular great circle.
    const perp = new THREE.Vector3(0, 1, 0).cross(a).normalize();
    if (perp.lengthSq() < 1e-6) perp.set(1, 0, 0);
    return out.copy(a).multiplyScalar(Math.cos(t * d)).addScaledVector(perp, Math.sin(t * d));
  }
  const s = Math.sin(d);
  return out.copy(a).multiplyScalar(Math.sin((1 - t) * d) / s).addScaledVector(b, Math.sin(t * d) / s);
}

const angleBetween = (a, b) => Math.acos(clamp(a.dot(b), -1, 1));

// ------------------------------------------------------- flight routing
// Real airliners rarely fly over the polar caps. Flights whose great circle would
// go beyond these latitudes are bent to skirt the cap instead (soft limit).
export const FLIGHT_LAT_MAX = 72;
export const FLIGHT_LAT_MIN = -58;
// Trans-Pacific flights (e.g. Seoul -> New York) stay much further south than the great
// circle: they cross the North Pacific south of Alaska. Used when the great circle's
// northernmost point falls in the PACIFIC_FROM..PACIFIC_TO longitude band.
export const FLIGHT_LAT_MAX_PACIFIC = 58;
const PACIFIC_FROM = 130; // degrees east (Japan)
const PACIFIC_TO = 240;   // = 120°W (British Columbia); cap eases back over 20° each side

function northCapAt(lon) {
  const L = ((lon % 360) + 360) % 360;
  const w = smoothstep(PACIFIC_FROM - 20, PACIFIC_FROM, L) * (1 - smoothstep(PACIFIC_TO, PACIFIC_TO + 20, L));
  return lerp(FLIGHT_LAT_MAX, FLIGHT_LAT_MAX_PACIFIC, w);
}
function vecToLat(v) { return Math.asin(clamp(v.y, -1, 1)) / DEG; }
function vecToLon(v) { return Math.atan2(v.z, -v.x) / DEG - 180; }

/**
 * Ground track of a leg as n+1 unit vectors, plus its length in radians.
 *
 * Everything follows the great circle, except flights whose great circle would cross the
 * latitude cap. Those are bowed sideways (away from the pole) by a smooth bump that is zero
 * at both airports and peaks where the great circle peaks, using the smallest bow that keeps
 * the route under the cap. The result is always one smooth arc, with no corners or flat runs.
 */
export function legTrack(a, b, mode) {
  const A = llToVec(a.lat, a.lon);
  const B = llToVec(b.lat, b.lon);
  const d = angleBetween(A, B);
  const n = clamp(Math.ceil(d / DEG) * 3, 48, 600);
  const gc = [];
  for (let j = 0; j <= n; j++) gc.push(slerp(A, B, j / n));
  if (mode !== 'flight' || d < 1e-4) return { points: gc, length: d };

  // Find the great circle's most poleward point (north or south).
  let iN = 0;
  let iS = 0;
  for (let j = 1; j <= n; j++) {
    if (gc[j].y > gc[iN].y) iN = j;
    if (gc[j].y < gc[iS].y) iS = j;
  }
  const latN = vecToLat(gc[iN]);
  const latS = vecToLat(gc[iS]);

  // North cap depends on where the route peaks: lower over the North Pacific, except for
  // near-polar routes, which real airlines fly over the Arctic. Stops beyond a cap raise it.
  const regional = lerp(northCapAt(vecToLon(gc[iN])), FLIGHT_LAT_MAX, smoothstep(78, 82, latN));
  const capN = Math.max(regional, a.lat, b.lat);
  const capS = Math.min(FLIGHT_LAT_MIN, a.lat, b.lat);

  let side;     // +1: bow toward the equator from the north, -1: from the south
  let peakIdx;
  if (latN > capN) { side = 1; peakIdx = iN; }
  else if (latS < capS) { side = -1; peakIdx = iS; }
  else return { points: gc, length: d };

  // Unit normal of the great-circle plane, oriented toward the equator side of the peak.
  const normal = new THREE.Vector3().crossVectors(A, B);
  if (normal.lengthSq() < 1e-10) normal.set(0, 1, 0).cross(A); // (near-)antipodal fallback
  normal.normalize();
  if (normal.y * side > 0) normal.negate();

  // Bump shape: a smooth beta-like curve u^a (1-u)^b, peaking (=1) where the great circle
  // peaks. a, b >= 1.1 so it leaves and joins both airports gently (no sharp initial turn).
  const uPeak = clamp(peakIdx / n, 0.3, 0.7);
  const sum = 3.6;
  const ea = sum * uPeak;
  const eb = sum * (1 - uPeak);
  const norm = Math.pow(uPeak, ea) * Math.pow(1 - uPeak, eb);
  const bump = (u) => (Math.pow(u, ea) * Math.pow(1 - u, eb)) / norm;

  const track = (k) => gc.map((g, j) => {
    const delta = k * bump(j / n);
    return g.clone().multiplyScalar(Math.cos(delta)).addScaledVector(normal, Math.sin(delta));
  });
  const fits = (pts) => pts.every((v) => {
    const lat = vecToLat(v);
    return lat <= capN + 0.05 && lat >= capS - 0.05;
  });

  // Smallest bow (in radians) that keeps the whole route within the caps.
  let lo = 0;
  let hi = 0.7;
  for (let it = 0; it < 30; it++) {
    const mid = (lo + hi) / 2;
    if (fits(track(mid))) hi = mid; else lo = mid;
  }
  const pts = track(hi);
  return resampleEven(pts, n);
}

/** Resample a polyline on the unit sphere to n+1 points evenly spaced by arc length. */
function resampleEven(dense, n) {
  const cum = [0];
  for (let i = 1; i < dense.length; i++) cum.push(cum[i - 1] + angleBetween(dense[i - 1], dense[i]));
  const total = cum[cum.length - 1];
  const out = [];
  let k = 0;
  for (let j = 0; j <= n; j++) {
    const target = (total * j) / n;
    while (k < dense.length - 2 && cum[k + 1] < target) k++;
    const seg = cum[k + 1] - cum[k];
    const f = seg > 0 ? clamp((target - cum[k]) / seg, 0, 1) : 0;
    out.push(dense[k].clone().lerp(dense[k + 1], f).normalize());
  }
  return { points: out, length: total };
}

export function legDistanceKm(a, b, mode) {
  return Math.round(legTrack(a, b, mode).length * EARTH_KM);
}

// White top-down airplane silhouette (nose pointing to -y), in a 100x100 box.
const PLANE_PATH = new Path2D(
  'M0 -50 C5 -48 6.5 -41 6.5 -31 L6.5 -12 L49 11 L49 20 L6.5 7 L5.5 31 L19 41 L19 48 L0 43 ' +
  'L-19 48 L-19 41 L-5.5 31 L-6.5 7 L-49 20 L-49 11 L-6.5 -12 L-6.5 -31 C-6.5 -41 -5 -48 0 -50 Z',
);

// --------------------------------------------------------------- the class
export class TripAnimator {
  constructor(outCanvas) {
    this.out = outCanvas;
    this.ctx = outCanvas.getContext('2d');
    this.glCanvas = document.createElement('canvas');
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.glCanvas, antialias: true, preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(1);
    this.renderer.setClearColor(BG_COLOR, 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.01, 10);
    this.routeGroup = new THREE.Group();
    this.scene.add(this.routeGroup);
    // 2D map view: orthographic camera over a flat Mercator map (built on first use).
    this.view = 'globe';
    this.ortho = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0.1, 100);
    this.ortho.position.set(0, 0, 10);
    this.mapBase = new THREE.Scene();
    this.mapRoutes = new THREE.Scene();
    this.mapRouteGroup = new THREE.Group();
    this.mapRoutes.add(this.mapRouteGroup);
    this.map = null;
    this.onAssetsLoaded = null; // called when lazily loaded map data arrives
    this.plan = null;
    this.width = 0;
    this.height = 0;
    this.hdLoaded = false;
  }

  async init() {
    this._buildGlobe();
    const [borders] = await Promise.all([
      fetch('data/borders.json').then((r) => r.json()),
      this._loadPreviewTexture(),
    ]);
    this._buildBorders(borders);
    this._bordersData = borders;
    this.hdReady = this._loadHDTextures(); // continues in background
  }

  get isMap() { return this.view === 'map'; }

  /** Create the 2D map (cheap) and start loading its land/lake shapes (async). */
  _ensureMap() {
    if (!this.map) {
      this.map = new MapLayer(this.tiles, this._bordersData);
      this.mapBase.add(this.map.group);
      this.mapReady = this.map.load().then(() => this.onAssetsLoaded?.());
    }
    return this.mapReady;
  }

  /** Resolves once everything the current view needs for a full-quality render is loaded. */
  whenReady() {
    return Promise.all([this.hdReady, this.isMap ? this._ensureMap() : null]);
  }

  /** Route / dot colours for the current view and style. */
  get routeColor() { return this.isMap ? this.map.style.route : ROUTE_COLOR; }
  get dotColor() { return this.isMap ? this.map.style.dot : DOT_COLOR; }

  // ------------------------------------------------------------- globe
  _buildGlobe() {
    this.tiles = [];
    for (let r = 0; r < TILE_ROWS; r++) {
      for (let c = 0; c < TILE_COLS; c++) {
        const geo = new THREE.SphereGeometry(
          1, 96, 96,
          (c * 2 * Math.PI) / TILE_COLS, (2 * Math.PI) / TILE_COLS,
          (r * Math.PI) / TILE_ROWS, Math.PI / TILE_ROWS,
        );
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            map: { value: null },
            uvRect: { value: new THREE.Vector4(0, 0, 1, 1) },
            lightDir: { value: new THREE.Vector3(0, 0, 1) },
          },
          vertexShader: /* glsl */ `
            varying vec2 vUv; varying vec3 vN; varying vec3 vW;
            void main() {
              vUv = uv; vN = normalize(position);
              vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
              gl_Position = projectionMatrix * viewMatrix * w;
            }`,
          fragmentShader: /* glsl */ `
            uniform sampler2D map; uniform vec4 uvRect; uniform vec3 lightDir;
            varying vec2 vUv; varying vec3 vN; varying vec3 vW;
            void main() {
              vec3 c = texture2D(map, uvRect.xy + vUv * uvRect.zw).rgb;
              float diff = max(dot(vN, lightDir), 0.0);
              c *= 0.70 + 0.42 * diff;
              vec3 V = normalize(cameraPosition - vW);
              float rim = pow(1.0 - max(dot(vN, V), 0.0), 3.0);
              c += vec3(0.25, 0.45, 0.85) * rim * 0.25;
              gl_FragColor = vec4(c, 1.0);
              #include <colorspace_fragment>
            }`,
        });
        const mesh = new THREE.Mesh(geo, mat);
        this.scene.add(mesh);
        this.tiles.push({ mesh, mat, c, r });
      }
    }
  }

  async _loadPreviewTexture() {
    const tex = await new THREE.TextureLoader().loadAsync('textures/earth_preview.jpg');
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    for (const t of this.tiles) {
      t.mat.uniforms.map.value = tex;
      t.mat.uniforms.uvRect.value.set(
        t.c / TILE_COLS, (TILE_ROWS - 1 - t.r) / TILE_ROWS, 1 / TILE_COLS, 1 / TILE_ROWS);
    }
  }

  async _loadHDTextures() {
    if (this.renderer.capabilities.maxTextureSize < 4096) return;
    const loader = new THREE.TextureLoader();
    const aniso = this.renderer.capabilities.getMaxAnisotropy();
    const texes = await Promise.all(this.tiles.map((t) =>
      loader.loadAsync(`textures/earth_${t.c}_${t.r}.jpg`)));
    texes.forEach((tex, i) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = aniso;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      const t = this.tiles[i];
      t.mat.uniforms.map.value = tex;
      t.mat.uniforms.uvRect.value.set(0, 0, 1, 1);
      this.renderer.initTexture(tex);
    });
    this.hdLoaded = true;
  }

  _buildBorders(lines) {
    const pos = [];
    for (const flat of lines) {
      for (let i = 0; i + 3 < flat.length; i += 2) {
        const a = llToVec(flat[i + 1], flat[i], 1.0006);
        const b = llToVec(flat[i + 3], flat[i + 2], 1.0006);
        pos.push(a.x, a.y, a.z, b.x, b.y, b.z);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const mat = new THREE.LineBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false,
    });
    this.borders = new THREE.LineSegments(geo, mat);
    this.scene.add(this.borders);
  }

  // -------------------------------------------------------------- sizing
  setSize(w, h) {
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.out.width = w;
    this.out.height = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.S = Math.min(w, h) / 768; // UI scale relative to the 768px reference video
    if (this.plan) this._buildRoutes();
  }

  // ---------------------------------------------------------------- plan
  /**
   * trip = {
   *   stops: [{ place: {lat, lon, label, country, cc}, title?, hover?: seconds|null, passthrough?: bool }],
   *   modes: ['flight', ...], speed: 1, defaultHover: 1.3, photoTime: 2,
   * }
   * Each stop may carry `images: [ImageBitmap]`, shown one after another while the video
   * stays at that stop (the stop time is extended to fit them).
   * Times inside the plan are "animation time" (1x); `speed` only rescales playback.
   */
  setTrip(trip) {
    const defHover = Number.isFinite(trip.defaultHover) && trip.defaultHover >= 0 ? trip.defaultHover : 1.3;
    this.speed = clamp(Number(trip.speed) || 1, 0.1, 10);
    this.unit = UNITS[trip.units] || UNITS.mi;
    this.view = trip.view === 'map' ? 'map' : 'globe';
    if (this.isMap) {
      this._ensureMap();
      this.map.setStyle(trip.mapStyle);
    }
    const photoTime = Number(trip.photoTime) > 0 ? clamp(Number(trip.photoTime), 0.3, 30) : 2;
    const n = trip.stops.length;
    const stops = trip.stops.map((s, i) => {
      const pass = !!s.passthrough && i > 0 && i < n - 1; // first/last stop can't be a layover
      const h = s.hover !== null && s.hover !== '' && Number.isFinite(Number(s.hover)) && Number(s.hover) >= 0
        ? Number(s.hover) : defHover;
      const images = pass ? [] : (s.images || []).filter(Boolean);
      const photoDur = images.length ? images.length * photoTime - PHOTO_EARLY : 0;
      return {
        ...s,
        v: llToVec(s.place.lat, s.place.lon),
        title: (s.title || '').trim() || s.place.label,
        pass,
        images,
        hover: pass ? 0 : Math.max(h, photoDur),
      };
    });

    const legs = [];
    for (let i = 0; i < n - 1; i++) {
      const mode = trip.modes[i] || 'flight';
      const track = legTrack(stops[i].place, stops[i + 1].place, mode);
      const d = track.length;
      legs.push({ i, A: stops[i].v, B: stops[i + 1].v, d, km: Math.round(d * EARTH_KM), mode, ground: track.points });
    }

    // Map coordinates with unwrapped longitude: each leg continues from where the previous
    // one ended, so going east past 180° keeps x increasing instead of jumping back.
    stops[0].mp = new THREE.Vector3(stops[0].place.lon / 360, mapY(stops[0].place.lat), 0);
    let mMinX = stops[0].mp.x;
    let mMaxX = mMinX;
    legs.forEach((leg, k) => {
      let xDeg = stops[k].mp.x * 360;
      let prev = vecToLon(leg.ground[0]);
      leg.mground = leg.ground.map((g, j) => {
        const lon = vecToLon(g);
        if (j > 0) xDeg += ((((lon - prev) % 360) + 540) % 360) - 180;
        prev = lon;
        const x = xDeg / 360;
        mMinX = Math.min(mMinX, x);
        mMaxX = Math.max(mMaxX, x);
        return new THREE.Vector3(x, mapY(vecToLat(g)), 0);
      });
      stops[k + 1].mp = leg.mground[leg.mground.length - 1].clone();
    });
    // Journeys: runs of legs between real stops; layovers are passed through without stopping.
    const journeys = [];
    let cur = null;
    legs.forEach((leg, k) => {
      if (!cur) cur = { from: k, legs: [] };
      cur.legs.push(leg);
      leg.journey = cur;
      if (!stops[k + 1].pass) { cur.to = k + 1; journeys.push(cur); cur = null; }
    });
    for (const J of journeys) {
      J.d = J.legs.reduce((x, l) => x + l.d, 0);
      J.km = J.legs.reduce((x, l) => x + l.km, 0);
      let acc = 0;
      J.legs.forEach((leg, idx) => {
        if (J.d > 1e-9) { leg.f0 = acc / J.d; acc += leg.d; leg.f1 = acc / J.d; }
        else { leg.f0 = idx / J.legs.length; leg.f1 = (idx + 1) / J.legs.length; }
      });
    }

    // Close-up camera distance at each real stop: tighter when neighbouring journeys are short.
    const stopAlt = stops.map((_, i) => {
      const adj = journeys.filter((J) => J.from === i || J.to === i).map((J) => J.d);
      const m = adj.length ? Math.min(...adj) : 0.3;
      return clamp(0.12 + 0.55 * m, 0.22, 0.45);
    });
    // During a stop the camera slowly pushes in (less for short stops, none for zero).
    const holdShrink = stops.map((st, i) => (i === 0 ? 1 : lerp(1, 0.93, clamp(st.hover / 1.3, 0, 1))));

    // Timeline (animation time)
    const segs = [];
    let t = 0;
    segs.push({ type: 'intro', t0: t, t1: (t += 0.6 + stops[0].hover), stop: 0 });
    stops[0].photoT0 = 0.6 - PHOTO_EARLY;
    journeys.forEach((J, idx) => {
      const dur = J.d < 1e-4 ? 0.8 : clamp(1.7 + 0.8 * J.d, 1.7, 3.4 + 0.6 * (J.legs.length - 1));
      J.t0 = t;
      J.t1 = t + dur;
      J.altA = stopAlt[J.from] * (idx === 0 ? 1 : holdShrink[J.from]);
      J.altB = stopAlt[J.to];
      J.peak = clamp(J.d * 1.05, 0, 2.0);
      for (const leg of J.legs) {
        leg.t0 = J.t0 + invEaseInOut(leg.f0) * dur;
        leg.t1 = J.t0 + invEaseInOut(leg.f1) * dur;
      }
      segs.push({ type: 'journey', t0: t, t1: (t += dur), J });
      stops[J.to].photoT0 = t - PHOTO_EARLY;
      segs.push({ type: 'hold', t0: t, t1: (t += stops[J.to].hover), stop: J.to });
    });
    const outroMove = 3.0;
    // camera pulls back while the summary glides in, then the summary holds
    const outro = { type: 'outro', t0: t, t1: (t += outroMove + SUMMARY_HOLD), move: outroMove };
    segs.push(outro);

    // Outro framing: centroid of all stops + a distance that fits them on screen.
    const centroid = new THREE.Vector3();
    stops.forEach((st) => centroid.add(st.v));
    if (centroid.lengthSq() < 1e-6) centroid.copy(stops[n - 1].v);
    centroid.normalize();
    let thetaMax = 0;
    stops.forEach((st) => { thetaMax = Math.max(thetaMax, angleBetween(centroid, st.v)); });
    outro.centroid = centroid;
    outro.thetaMax = thetaMax;

    const total = legs.reduce((x, l) => x + l.km, 0);

    // Odometers: one per transport mode, in order of first use.
    const trackers = [];
    for (const leg of legs) {
      if (leg.d < 1e-4) continue;
      let tr = trackers.find((x) => x.mode === leg.mode);
      if (!tr) { tr = { mode: leg.mode, firstT: leg.t0, total: 0, legs: [] }; trackers.push(tr); }
      tr.total += leg.km;
      tr.legs.push(leg);
    }
    // Give each leg a whole number of display units (rounded cumulatively), so the odometer
    // always rests on whole numbers and its final reading matches the rounded total exactly.
    for (const tr of trackers) {
      let cum = 0;
      let prev = 0;
      for (const leg of tr.legs) {
        cum += leg.d * EARTH_KM * this.unit.f;
        leg.units = Math.round(cum) - prev;
        prev += leg.units;
      }
      tr.units = prev;
      tr.digits = Math.max(4, String(tr.units).length);
    }

    // Countries: first arrival in each new country (layovers don't count; the starting
    // country is "home" and skipped unless countHome is set).
    const homeCC = stops[0].place.cc;
    const countHome = !!trip.countHome;
    const visits = [];
    const seen = new Set();
    stops.forEach((st, i) => {
      const cc = st.place.cc;
      if (!cc || st.pass || seen.has(cc)) return;
      if (!countHome && cc === homeCC) return;
      const Ji = journeys.find((J) => J.to === i);
      seen.add(cc);
      visits.push({ cc, flag: flagEmoji(cc), cont: continentOf(cc) || '??', t: i === 0 ? 0.3 : Ji.t1 });
    });

    // 2D map framing: stop zoom matches the globe's close-ups (view height in map units).
    const mVh = stops.map((st, i) => 2 * stopAlt[i] * Math.tan(17.5 * DEG) * 1.1
      / (2 * Math.PI * Math.max(0.15, Math.cos(st.place.lat * DEG))));
    for (const J of journeys) {
      let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
      for (const leg of J.legs) {
        for (const p of leg.mground) {
          x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
        }
      }
      J.mExt = { w: x1 - x0, h: y1 - y0 };
    }
    {
      let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
      stops.forEach((st) => {
        x0 = Math.min(x0, st.mp.x); x1 = Math.max(x1, st.mp.x); y0 = Math.min(y0, st.mp.y); y1 = Math.max(y1, st.mp.y);
      });
      outro.mCenter = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, 0);
      outro.mExt = { w: x1 - x0, h: y1 - y0 };
    }

    this.plan = { stops, legs, journeys, segs, stopAlt, holdShrink, outro, totalKm: total, duration: t, trackers, visits, photoTime, mVh, mMinX, mMaxX };
    this._buildRoutes();
    return this.plan;
  }

  /** Length of the output video in seconds (after the speed multiplier). */
  get duration() { return this.plan ? this.plan.duration / this.speed : 0; }

  _fitDistance(theta) {
    const vHalf = (this.camera.fov / 2) * DEG;
    const hHalf = Math.atan(Math.tan(vHalf) * this.camera.aspect);
    const half = Math.min(vHalf, hHalf) * 0.9;
    for (let D = 1.25; D < 3.9; D += 0.02) {
      const th = Math.min(theta * 1.08 + 0.05, Math.acos(1 / D) - 0.02);
      const off = Math.atan2(Math.sin(th), D - Math.cos(th));
      if (off < half && Math.cos(theta) > 1 / D - 0.05) return D - 1;
    }
    return 2.9;
  }

  _buildRoutes() {
    for (const group of [this.routeGroup, this.mapRouteGroup]) {
      for (const child of [...group.children]) {
        child.geometry.dispose();
        child.material.dispose();
        group.remove(child);
      }
    }
    const S = this.S || 1;
    const map = this.isMap;
    // world units differ: globe radius 1 vs. map width 1 (= 2π radians at the equator)
    const dashK = map ? 1 / (2 * Math.PI) : 1;
    for (const leg of this.plan.legs) {
      const N = leg.ground.length - 1;
      const pts = [];
      const flat = [];
      const h = leg.mode === 'flight' ? 0.004 + 0.12 * leg.d : 0;
      for (let j = 0; j <= N; j++) {
        const u = j / N;
        let p;
        if (map) p = leg.mground[j].clone();
        else {
          const r = leg.mode === 'flight' ? 1.0015 + h * Math.sin(Math.PI * u) : 1.0015;
          p = leg.ground[j].clone().multiplyScalar(r);
        }
        pts.push(p);
        flat.push(p.x, p.y, p.z);
      }
      leg.points = pts;
      const geo = new LineGeometry();
      geo.setPositions(flat);
      const dashed = leg.mode === 'train' || leg.mode === 'boat';
      const mat = new LineMaterial({
        color: this.routeColor,
        linewidth: 5 * S,
        worldUnits: false,
        dashed,
        dashSize: (leg.mode === 'boat' ? 0.008 : 0.004) * dashK,
        gapSize: (leg.mode === 'boat' ? 0.005 : 0.003) * dashK,
        depthTest: !map,
      });
      mat.resolution.set(this.width || 768, this.height || 768);
      const line = new Line2(geo, mat);
      if (dashed) line.computeLineDistances();
      line.frustumCulled = false;
      line.renderOrder = 2;
      (map ? this.mapRouteGroup : this.routeGroup).add(line);
      leg.line = line;
      leg.segCount = N;
    }
  }

  // ------------------------------------------------------------- camera
  _tiltFor(alt) {
    return (4 + 40 * (1 - smoothstep(0.22, 1.3, alt))) * DEG;
  }

  _setCamera(target, alt) {
    const n = target.clone().normalize();
    const east = new THREE.Vector3(0, 1, 0).cross(n);
    if (east.lengthSq() < 1e-8) east.set(1, 0, 0);
    east.normalize();
    const north = n.clone().cross(east);
    const tilt = this._tiltFor(alt);
    const pos = n.clone()
      .addScaledVector(n, alt * Math.cos(tilt))
      .addScaledVector(north, -alt * Math.sin(tilt));
    const cam = this.camera;
    cam.position.copy(pos);
    cam.up.copy(north);
    cam.lookAt(n);
    cam.near = Math.max(0.001, alt * 0.03);
    cam.far = pos.length() + 2;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();

    // Light from the upper-left of the camera for gentle relief shading.
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    const right = new THREE.Vector3().crossVectors(fwd, cam.up).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    const L = fwd.clone().negate().multiplyScalar(0.8).addScaledVector(up, 0.55).addScaledVector(right, -0.35).normalize();
    for (const t of this.tiles) t.mat.uniforms.lightDir.value.copy(L);
  }

  _cameraAt(t) {
    const P = this.plan;
    const seg = P.segs.find((sg) => t < sg.t1) || P.segs[P.segs.length - 1];
    const u = clamp((t - seg.t0) / Math.max(1e-9, seg.t1 - seg.t0), 0, 1);
    if (seg.type === 'intro') {
      return { target: P.stops[0].v, alt: lerp(1.25, P.stopAlt[0], easeInOut(u)) };
    }
    if (seg.type === 'hold') {
      const a = P.stopAlt[seg.stop];
      return { target: P.stops[seg.stop].v, alt: lerp(a, a * P.holdShrink[seg.stop], u) };
    }
    if (seg.type === 'journey') {
      const J = seg.J;
      const S = easeInOut(u);
      const { leg, s } = this._legAtFraction(J, S);
      return {
        target: this._groundOnLeg(leg, s),
        alt: lerp(J.altA, J.altB, S) + J.peak * Math.sin(Math.PI * S),
      };
    }
    // outro
    const lastIdx = P.stops.length - 1;
    const s = easeInOut(clamp((t - seg.t0) / seg.move, 0, 1));
    const a0 = P.stopAlt[lastIdx] * P.holdShrink[lastIdx];
    const fit = this._fitDistance(P.outro.thetaMax);
    const target = slerp(P.stops[lastIdx].v, P.outro.centroid, s);
    // gentle continuous drift to keep the final shot alive
    target.applyAxisAngle(new THREE.Vector3(0, 1, 0), (t - seg.t0) * 1.5 * DEG);
    return { target, alt: lerp(a0, fit, s) };
  }

  /** Which leg of a journey is at overall journey fraction S, and the progress within it. */
  _legAtFraction(J, S) {
    let leg = J.legs[J.legs.length - 1];
    for (const l of J.legs) { if (S <= l.f1) { leg = l; break; } }
    const span = leg.f1 - leg.f0;
    return { leg, s: span > 0 ? clamp((S - leg.f0) / span, 0, 1) : 1 };
  }

  // ----------------------------------------------------------- 2D map
  /** Largest view height: never wider than the whole world, never taller than it. */
  _mapVhMax() { return Math.min(1, this.height / this.width); }

  /** Map camera (centre x/y + view height, in map units) at animation time t. Mirrors _cameraAt. */
  _mapCameraAt(t) {
    const P = this.plan;
    const aspect = this.width / this.height;
    const vhMax = this._mapVhMax();
    const seg = P.segs.find((sg) => t < sg.t1) || P.segs[P.segs.length - 1];
    const u = clamp((t - seg.t0) / Math.max(1e-9, seg.t1 - seg.t0), 0, 1);
    let c;
    let vh;
    if (seg.type === 'intro') {
      c = P.stops[0].mp;
      vh = lerp(Math.max(vhMax * 0.7, P.mVh[0]), P.mVh[0], easeInOut(u));
    } else if (seg.type === 'hold') {
      c = P.stops[seg.stop].mp;
      const a = P.mVh[seg.stop];
      vh = lerp(a, a * P.holdShrink[seg.stop], u);
    } else if (seg.type === 'journey') {
      const J = seg.J;
      const S = easeInOut(u);
      const { leg, s } = this._legAtFraction(J, S);
      c = this._mapPointOnLeg(leg, s);
      const a = P.mVh[J.from] * (J === P.journeys[0] ? 1 : P.holdShrink[J.from]);
      const b = P.mVh[J.to];
      // zoom out mid-journey just enough to see the whole hop
      const need = Math.max(J.mExt.w / aspect, J.mExt.h) * 1.3;
      const peak = Math.max(0, need - (a + b) / 2);
      vh = lerp(a, b, S) + peak * Math.sin(Math.PI * S);
    } else {
      const last = P.stops.length - 1;
      const s = easeInOut(clamp((t - seg.t0) / seg.move, 0, 1));
      c = P.stops[last].mp.clone().lerp(P.outro.mCenter, s);
      c.x += (t - seg.t0) * 0.004; // slow eastward drift keeps the final shot alive
      const fit = Math.max(P.outro.mExt.w / aspect, P.outro.mExt.h) * 1.35 + 0.01;
      vh = lerp(P.mVh[last] * P.holdShrink[last], fit, s);
    }
    return { x: c.x, y: c.y, vh: clamp(vh, 0.002, vhMax) };
  }

  _mapPointOnLeg(leg, s) {
    const N = leg.mground.length - 1;
    const f = s * N;
    const j = Math.min(Math.floor(f), N - 1);
    return leg.mground[j].clone().lerp(leg.mground[j + 1], f - j);
  }

  /** x of the centre of what's on screen (the photo view offset moves it off the camera). */
  _mapViewCenterX() {
    const cam = this.ortho;
    return cam.position.x + (cam.view?.enabled ? (cam.view.offsetX / this.width) * (cam.right - cam.left) : 0);
  }

  _setMapCamera({ x, y, vh }) {
    const vw = vh * (this.width / this.height);
    const cam = this.ortho;
    // Keep what's on screen inside the map vertically (beyond ±85° there is no map). A stop
    // with photos shifts the view (setViewOffset), so clamp the visible centre, not the camera.
    const off = cam.view?.enabled ? (cam.view.offsetY / this.height) * vh : 0;
    const vc = vh < 1 ? clamp(y - off, -0.5 + vh / 2, 0.5 - vh / 2) : 0;
    const cy = vc + off;
    cam.left = -vw / 2;
    cam.right = vw / 2;
    cam.top = vh / 2;
    cam.bottom = -vh / 2;
    cam.position.set(x, cy, 10);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
  }

  /** Draw the endless map: every world copy that overlaps the view, then routes on top. */
  _renderMap() {
    const r = this.renderer;
    const cam = this.ortho;
    const cx = this._mapViewCenterX();
    const half = (cam.right - cam.left) / 2;
    const copies = (a, b) => {
      const out = [];
      for (let m = Math.ceil(cx - half - b); m <= Math.floor(cx + half - a); m++) out.push(m);
      return out;
    };
    r.autoClear = false;
    r.setClearColor(this.map.style.bg, 1);
    r.clear();
    for (const m of copies(-0.5, 0.5)) {
      this.map.group.position.x = m;
      this.map.group.updateMatrixWorld(true);
      r.render(this.mapBase, cam);
    }
    for (const m of copies(this.plan.mMinX, this.plan.mMaxX)) {
      this.mapRouteGroup.position.x = m;
      this.mapRouteGroup.updateMatrixWorld(true);
      r.render(this.mapRoutes, cam);
    }
    r.autoClear = true;
    r.setClearColor(BG_COLOR, 1);
  }

  // ------------------------------------------------------------ helpers
  _project(v) {
    if (this.isMap) {
      // nearest copy of the endless map to the camera
      const q = v.clone();
      q.x += Math.round(this._mapViewCenterX() - q.x);
      const p = q.project(this.ortho);
      return { x: (p.x + 1) * 0.5 * this.width, y: (1 - p.y) * 0.5 * this.height, z: p.z };
    }
    const p = v.clone().project(this.camera);
    return { x: (p.x + 1) * 0.5 * this.width, y: (1 - p.y) * 0.5 * this.height, z: p.z };
  }

  /** Screen-space anchor of a stop (globe: just above the surface; map: flat position). */
  _stopPos(st) { return this.isMap ? st.mp : st.v.clone().multiplyScalar(1.002); }

  _visible(v) {
    if (this.isMap) return true;
    const C = this.camera.position;
    const d = v.clone().sub(C);
    const a = d.dot(d);
    const b = 2 * C.dot(d);
    const c = C.dot(C) - 1;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return true;
    const t1 = (-b - Math.sqrt(disc)) / (2 * a);
    return !(t1 > 1e-4 && t1 < 0.999);
  }

  _legProgress(leg, t) {
    const J = leg.journey;
    if (t <= J.t0) return 0;
    if (t >= J.t1) return 1;
    const S = easeInOut((t - J.t0) / (J.t1 - J.t0));
    const span = leg.f1 - leg.f0;
    return span > 0 ? clamp((S - leg.f0) / span, 0, 1) : (S >= leg.f1 ? 1 : 0);
  }

  _groundOnLeg(leg, s) {
    const f = s * leg.segCount;
    const j = Math.min(Math.floor(f), leg.segCount - 1);
    return leg.ground[j].clone().lerp(leg.ground[j + 1], f - j).normalize();
  }

  _pointOnLeg(leg, s) {
    const f = s * leg.segCount;
    const j = Math.min(Math.floor(f), leg.segCount - 1);
    return leg.points[j].clone().lerp(leg.points[j + 1], f - j);
  }

  // ------------------------------------------------------------- render
  renderFrame(t) {
    if (!this.plan) return;
    const P = this.plan;
    t = clamp(t * this.speed, 0, P.duration); // video time -> animation time
    const camera = this.isMap ? this.ortho : this.camera;
    // While a stop shows photos, shift the frame so the location sits off-centre.
    const shift = this._photoShift(t);
    if (shift.k > 0) camera.setViewOffset(this.width, this.height, -shift.dx, -shift.dy, this.width, this.height);
    else if (camera.view?.enabled) camera.clearViewOffset();
    if (this.isMap) this._setMapCamera(this._mapCameraAt(t));
    else {
      const cam = this._cameraAt(t);
      this._setCamera(cam.target, cam.alt);
    }

    for (const leg of P.legs) {
      const s = this._legProgress(leg, t);
      leg.line.visible = s > 0;
      leg.line.geometry.instanceCount = Math.max(0, Math.min(leg.segCount, Math.ceil(s * leg.segCount)));
    }
    if (this.isMap) this._renderMap();
    else this.renderer.render(this.scene, this.camera);

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.drawImage(this.glCanvas, 0, 0);
    this._drawOverlay(t);
  }

  _drawOverlay(t) {
    const P = this.plan;
    const S = this.S;
    const ctx = this.ctx;
    const n = P.stops.length;
    const outroT = P.outro.t0;
    const jIn = (i) => P.journeys.find((J) => J.to === i);
    const jOut = (i) => P.journeys.find((J) => J.from === i);
    const legDur = (l) => l.t1 - l.t0;

    // Timing windows for each stop (animation time)
    const win = P.stops.map((st, i) => {
      if (st.pass) {
        const arrive = P.legs[i - 1].t1;
        return { pass: true, arrive, dot: arrive, label: [arrive - 0.35, arrive + 1.1] };
      }
      const Ji = jIn(i);
      const Jo = jOut(i);
      const lastIn = Ji && Ji.legs[Ji.legs.length - 1];
      const firstOut = Jo && Jo.legs[0];
      const start = Ji ? lastIn.t0 + 0.45 * legDur(lastIn) : -1;
      const end = Jo ? firstOut.t0 + 0.3 * legDur(firstOut) : outroT + 0.7;
      const kmEnd = Jo ? firstOut.t0 + 0.25 * legDur(firstOut) : outroT + 0.7;
      return { pass: false, dot: start, label: [start, end], km: Ji ? [Ji.t1, kmEnd, Ji.km] : null, arrive: Ji ? Ji.t1 : -1 };
    });

    // Dots
    for (let i = 0; i < n; i++) {
      const w = win[i];
      const a = clamp((t - w.dot) / 0.3, 0, 1);
      if (a <= 0) continue;
      const v = this._stopPos(P.stops[i]);
      if (!this._visible(v)) continue;
      const p = this._project(v);
      const big = (t < outroT ? 1 : lerp(1, 0.8, clamp((t - outroT) / 1.5, 0, 1))) * (w.pass ? 0.62 : 1);
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 9.5 * S * big, 0, Math.PI * 2);
      ctx.fillStyle = this.dotColor;
      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = 4 * S;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 1.5 * S;
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.stroke();
      ctx.globalAlpha = 1;

      // Arrival pulse ring (real stops only)
      if (!w.pass && i > 0) {
        const dt = t - w.arrive;
        if (dt >= 0 && dt < 0.9) {
          const k = easeOut(dt / 0.9);
          ctx.beginPath();
          ctx.arc(p.x, p.y, (10 + 20 * k) * S, 0, Math.PI * 2);
          ctx.lineWidth = 3.5 * S * (1 - k * 0.5);
          ctx.strokeStyle = `rgba(255,255,255,${0.95 * (1 - k)})`;
          ctx.stroke();
        }
      }
    }

    // Vehicle
    const legNow = P.legs.find((l) => t > l.t0 && t < l.t1);
    if (legNow && legNow.d > 1e-4) this._drawVehicle(legNow, this._legProgress(legNow, t));

    // Labels: big ones for real stops (+ "+N km"), small passing labels for layovers
    for (let i = 0; i < n; i++) {
      const w = win[i];
      const a = window01(t, w.label[0], w.label[1], w.pass ? 0.25 : 0.35, w.pass ? 0.4 : 0.35);
      if (a <= 0) continue;
      const v = this._stopPos(P.stops[i]);
      if (!this._visible(v)) continue;
      const p = this._project(v);
      if (w.pass) {
        this._drawSmallLabel(p, P.stops[i], a, []);
        continue;
      }
      this._drawBigLabel(p, P.stops[i], a);
    }

    this._drawPhotos(t);

    const odoL = this._odoLayout(t);
    const stripL = this._stripLayout(t);
    const totalText = `${P.trackers.reduce((x, tr) => x + tr.units, 0).toLocaleString('en-US')} ${this.unit.label} total`;
    const sum = this._summaryLayout(t, odoL, stripL);

    // Closing summary: dim the map so the centred panels read clearly
    if (sum) {
      ctx.save();
      ctx.fillStyle = `rgba(0,0,0,${SUMMARY_DIM * sum.u})`;
      ctx.fillRect(0, 0, this.width, this.height);
      ctx.restore();
    }

    if (odoL) odoL.center = sum ? sum.u : 0;
    if (odoL) this._withSummaryMove(odoL.rect, sum && sum.odo, () => this._drawOdometers(t, odoL));
    if (stripL) this._drawFlagStrip(t, stripL, sum && sum.strip);

    if (t > outroT) {
      const ta = clamp((t - outroT) / 0.6, 0, 1);
      const p = sum ? sum.pill : { x: this.width / 2, y: this.height * 0.78, size: 18 * S, u: 0 };
      this._drawPill(totalText, p.x, p.y, 700, p.size, ta, lerp(0.35, 0.62, p.u));
    }
  }

  /**
   * Where everything goes in the closing summary, or null before it starts. The flag strip
   * (wrapped onto several lines if it gets too wide), odometers and total are stacked in the
   * middle of the frame. u is the 0→1 glide progress.
   */
  _summaryLayout(t, odoL, stripL) {
    const P = this.plan;
    // same timing and easing as the outro camera move, so both arrive together
    const u = easeInOut(clamp((t - P.outro.t0) / P.outro.move, 0, 1));
    if (u <= 0 || (!odoL && !stripL)) return null;
    const W = this.width;
    const H = this.height;
    const S = this.S;
    const gap = 26 * S;
    const pillSize = 40 * S;
    const pillH = pillSize + 12 * S;
    const maxW = W * 0.92;

    const ro = odoL && odoL.rect;
    let so = ro ? Math.min(SUMMARY_ODO_SCALE, (W * 0.8) / ro.w) : 0;
    const blocks = (stripL ? 1 : 0) + (ro ? 1 : 0) + 1;
    const fixed = pillH + gap * (blocks - 1);
    // Flag strip: the biggest size (up to SUMMARY_STRIP_SCALE) whose wrapped layout still fits
    // the height left over; bigger sizes need more lines, so this also keeps the line count low.
    let ks = 0;
    let wrap = null;
    if (stripL) {
      const roomS = H * 0.86 - fixed - (ro ? ro.h * so : 0);
      for (let cand = SUMMARY_STRIP_SCALE; ; cand *= 0.92) {
        ks = cand;
        wrap = this._stripWrap(stripL, maxW / ks);
        if (wrap.w * ks > maxW) ks = maxW / wrap.w; // a single group still too wide: shrink
        if (wrap.h * ks <= roomS || cand < 0.5) break;
      }
    }
    const scaled = (wrap ? wrap.h * ks : 0) + (ro ? ro.h * so : 0);
    const room = H * 0.86 - fixed;
    if (scaled > room) { ks *= room / scaled; so *= room / scaled; }
    const totalH = fixed + (wrap ? wrap.h * ks : 0) + (ro ? ro.h * so : 0);

    let y = (H - totalH) / 2;
    const out = { u };
    if (wrap) {
      out.strip = { x: (W - wrap.w * ks) / 2, y, s: ks, wrap, u };
      y += wrap.h * ks + gap;
    }
    if (ro) {
      out.odo = { x: (W - ro.w * so) / 2, y, s: so, u };
      y += ro.h * so + gap;
    }
    // The total rides just under the odometers as they glide, so it never crosses them.
    const size = lerp(18 * S, pillSize, u);
    const h = size + 12 * S;
    let py = y + pillH / 2;
    if (ro) {
      const o = out.odo;
      const bottom = lerp(ro.y, o.y, u) + ro.h * lerp(1, o.s, u);
      py = bottom + lerp(10 * S, gap, u) + h / 2;
    }
    out.pill = { x: W / 2, y: py, size, u };
    return out;
  }

  /** Run draw() with the context moved/scaled so `rect` glides towards target (x, y, s) by target.u. */
  _withSummaryMove(rect, target, draw) {
    if (!target || target.u <= 0) { draw(); return; }
    const ctx = this.ctx;
    const s = lerp(1, target.s, target.u);
    ctx.save();
    ctx.translate(lerp(rect.x, target.x, target.u), lerp(rect.y, target.y, target.u));
    ctx.scale(s, s);
    ctx.translate(-rect.x, -rect.y);
    draw();
    ctx.restore();
  }

  /**
   * Rolling-digit odometers (bottom-left), one per transport mode, counting up live.
   * At most ODO_ROWS rows: modes fill a column bottom-up (a newly used mode slides in at the
   * bottom and pushes the one above it up), then the next mode starts a new column to the right.
   * If all the columns would not fit across the video, the whole grid is scaled down.
   */
  _odoLayout(t) {
    const P = this.plan;
    if (!P.trackers.length) return null;
    const ctx = this.ctx;
    const dims = (S) => {
      ctx.save();
      ctx.font = `600 ${14 * S}px ${FONT}`;
      const unitW = ctx.measureText(this.unit.label).width;
      ctx.restore();
      const d = {
        S, unitW, cellW: 14 * S, cellH: 23 * S, pad: 8 * S, gap: 6 * S, colGap: 8 * S, iconW: 22 * S, margin: 14 * S,
      };
      d.rowH = d.cellH + d.pad * 2 - 4 * S;
      d.rowW = (tr) => d.pad + d.iconW + 6 * S + tr.digits * d.cellW + 6 * S + d.unitW + d.pad;
      d.colW = [];
      P.trackers.forEach((tr, i) => {
        const c = Math.floor(i / ODO_ROWS);
        d.colW[c] = Math.max(d.colW[c] || 0, d.rowW(tr));
      });
      d.allW = d.colW.reduce((a, w) => a + w, 0) + d.colGap * (d.colW.length - 1);
      return d;
    };
    let D = dims(this.S * ODO_K);
    const avail = this.width - 2 * D.margin;
    if (D.allW > avail) D = dims(D.S * (avail / D.allW));
    const { S, rowH, gap, colGap, margin } = D;

    const visible = P.trackers
      .map((tr, i) => ({ tr, col: Math.floor(i / ODO_ROWS), k: easeOut(clamp((t - tr.firstT) / 0.45, 0, 1)) }))
      .filter((x) => x.k > 0);
    if (!visible.length) return null;
    const bottom = this.height - margin;
    const cols = [];
    for (const it of visible) (cols[it.col] ||= []).push(it);
    let cx = margin;
    let top = bottom;
    let right = margin;
    cols.forEach((items, c) => {
      const colH = items.reduce((h, x, i) => h + rowH * x.k + (i ? gap * x.k : 0), 0);
      let y = bottom - colH;
      top = Math.min(top, y);
      for (const it of items) {
        it.y = y;
        it.x = cx;
        it.w = D.rowW(it.tr);
        it.colW = D.colW[c];
        y += (rowH + gap) * it.k;
      }
      right = cx + D.colW[c];
      cx += D.colW[c] + colGap;
    });
    return { ...D, visible, rect: { x: margin, y: top, w: right - margin, h: bottom - top } };
  }

  _drawOdometers(t, L) {
    const S = L.S;
    const ctx = this.ctx;
    const { cellW, cellH, pad, rowH, iconW } = L;
    for (const { tr, k, x: x0, y, w, colW, col } of L.visible) {
      let v = 0;
      for (const leg of tr.legs) v += leg.units * this._legProgress(leg, t);
      if (Math.abs(v - Math.round(v)) < 1e-6) v = Math.round(v); // no float residue mid-roll

      ctx.save();
      ctx.globalAlpha = k;
      // rows are left-aligned in their column normally and centred in the closing summary;
      // the first column slides in from the left edge
      const x = x0 - (col === 0 ? (1 - k) * 30 * S : 0) + (colW - w) / 2 * (L.center || 0);
      this._roundRect(x, y, w, rowH, 8 * S);
      ctx.fillStyle = 'rgba(22,22,22,0.62)';
      ctx.fill();

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.font = `${17 * S}px ${FONT}`;
      ctx.fillText(MODES[tr.mode].icon, x + pad + iconW / 2, y + rowH / 2 + 1 * S);

      const dx0 = x + pad + iconW + 6 * S;
      const dy = y + (rowH - cellH) / 2;
      const intPart = Math.floor(v);
      const lead = String(intPart).length; // digits that are not leading zeros
      for (let d = 0; d < tr.digits; d++) {
        const place = tr.digits - 1 - d; // 10^place
        const p10 = Math.pow(10, place);
        const digit = Math.floor(v / p10) % 10;
        const rem = v % p10;
        const roll = place === 0 ? v - Math.floor(v) : Math.max(0, rem - (p10 - 1));
        const cx = dx0 + d * cellW;
        ctx.save();
        this._roundRect(cx + 1 * S, dy, cellW - 2 * S, cellH, 3 * S);
        ctx.fillStyle = 'rgba(255,255,255,0.09)';
        ctx.fill();
        ctx.clip();
        ctx.font = `700 ${16 * S}px ${DIGIT_FONT}`;
        ctx.fillStyle = place < lead || (intPart === 0 && place === 0) ? '#ffffff' : 'rgba(255,255,255,0.35)';
        const mid = dy + cellH / 2 + 1 * S;
        ctx.fillText(String(digit), cx + cellW / 2, mid - roll * cellH);
        if (roll > 0) ctx.fillText(String((digit + 1) % 10), cx + cellW / 2, mid + (1 - roll) * cellH);
        ctx.restore();
      }
      ctx.textAlign = 'left';
      ctx.font = `600 ${14 * S}px ${FONT}`;
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.fillText(this.unit.label, dx0 + tr.digits * cellW + 6 * S, y + rowH / 2 + 1 * S);
      ctx.restore();
    }
  }

  /**
   * Top strip: flags of newly visited countries grouped by continent, plus a counter.
   * Positions are in strip-local units (before the strip's own scale): the counter centre,
   * each continent label's left edge and each flag's centre, all relative to the top of
   * their line. `nat` is the normal one-line arrangement.
   */
  _stripLayout(t) {
    const P = this.plan;
    const S = this.S * STRIP_K;
    const ctx = this.ctx;
    const shown = P.visits.filter((v) => t >= v.t);
    if (!shown.length) return null;

    const flag = 30 * S;
    const fGap = 5 * S;
    const gGap = 16 * S;
    const labelSize = 9.5 * S;
    const lineStep = 58 * S; // distance between lines when wrapped
    ctx.save();

    // groups in order of first visit to each continent
    const groups = [];
    for (const v of shown) {
      let g = groups.find((x) => x.cont === v.cont);
      if (!g) { g = { cont: v.cont, items: [] }; groups.push(g); }
      g.items.push(v);
    }
    ctx.font = `700 ${labelSize}px ${FONT}`;
    for (const g of groups) {
      g.label = (CONTINENT_NAMES[g.cont] || 'Other').toUpperCase();
      g.labelW = ctx.measureText(g.label).width + g.label.length * 0.8 * S;
      g.flagsW = g.items.length * flag + (g.items.length - 1) * fGap;
      g.w = Math.max(g.labelW, g.flagsW);
    }
    const n = shown.length;
    ctx.font = `800 ${24 * S}px ${FONT}`;
    const numW = ctx.measureText(String(n)).width;
    ctx.font = `600 ${9.5 * S}px ${FONT}`;
    const word = n === 1 ? 'COUNTRY' : 'COUNTRIES';
    const counterW = Math.max(numW, ctx.measureText(word).width + word.length * 0.8 * S);
    ctx.restore();

    const pad = 12 * S;
    const h = 68 * S;
    // one-line arrangement
    let x = pad + counterW + gGap;
    const nat = { counter: { x: pad + counterW / 2, y: 0 }, labels: [], flags: [] };
    for (const g of groups) {
      nat.labels.push({ x, y: 0 });
      g.items.forEach((v, i) => nat.flags.push({ x: x + i * (flag + fGap) + flag / 2, y: 0 }));
      x += g.w + gGap;
    }
    nat.w = x - gGap + pad;
    nat.h = h;

    const k = Math.min(1, (this.width - 20 * S) / nat.w); // shrink to fit if many flags
    const w = nat.w * k;
    const x0 = (this.width - w) / 2;
    const y0 = 12 * S;
    return {
      S, shown, flag, fGap, gGap, labelSize, lineStep, groups, n, word, counterW, pad, h, nat, k, x0, y0,
      rect: { x: x0, y: y0, w, h: h * k },
    };
  }

  /**
   * The strip re-flowed to be at most maxW wide (strip-local units): the counter stays on the
   * left, centred vertically, and the continent groups wrap onto extra lines to its right.
   * A group too long for one line continues on the next (its label shows once).
   */
  _stripWrap(L, maxW) {
    const { flag, fGap, gGap, pad, counterW, groups, h, lineStep } = L;
    if (L.nat.w <= maxW) return L.nat;
    const x0 = pad + counterW + gGap;
    const lineMax = Math.max(maxW - x0 - pad, Math.max(flag, ...groups.map((g) => g.labelW)));
    const out = { labels: [], flags: [] };
    let x = 0;
    let line = 0;
    let used = 0; // widest line
    for (const g of groups) {
      if (x > 0 && x + gGap + g.w > lineMax) { line++; x = 0; } // whole group to the next line
      else if (x > 0) x += gGap;
      const labelLine = line;
      out.labels.push({ x: x0 + x, y: line * lineStep });
      const labelEnd = x + g.labelW;
      let fx = x;
      g.items.forEach((v, i) => {
        if (i > 0 && fx + flag > lineMax) { line++; fx = 0; } // group continues on the next line
        out.flags.push({ x: x0 + fx + flag / 2, y: line * lineStep });
        fx += flag + fGap;
      });
      x = line === labelLine ? Math.max(labelEnd, fx - fGap) : fx - fGap;
      used = Math.max(used, x, labelEnd);
    }
    out.h = h + line * lineStep;
    out.w = x0 + used + pad;
    out.counter = { x: pad + counterW / 2, y: (out.h - h) / 2 };
    return out;
  }

  /**
   * Draw the strip. In the closing summary every piece glides in screen space from its place in
   * the one-line strip to its place in the wrapped, enlarged one, so nothing leaves the frame.
   */
  _drawFlagStrip(t, L, target) {
    const ctx = this.ctx;
    const { S, shown, flag, labelSize, groups, n, word, nat, k, x0, y0 } = L;
    const u = target ? target.u : 0;
    const to = target ? target.wrap : nat;
    const appear = easeOut(clamp((t - shown[0].t) / 0.4, 0, 1));
    const ay = y0 - (1 - appear) * 20 * S;
    const tx = target ? target.x : x0;
    const ty = target ? target.y : ay;
    const ks = target ? target.s : k;
    const sc = lerp(k, ks, u);
    // screen position of a strip-local point, blended between the two layouts
    const at = (a, b) => ({ x: lerp(x0 + a.x * k, tx + b.x * ks, u), y: lerp(ay + a.y * k, ty + b.y * ks, u) });

    ctx.save();
    ctx.globalAlpha = appear;
    const bx = lerp(x0, tx, u);
    const by = lerp(ay, ty, u);
    this._roundRect(bx, by, lerp(nat.w * k, to.w * ks, u), lerp(nat.h * k, to.h * ks, u), 10 * S * sc);
    ctx.fillStyle = 'rgba(22,22,22,0.62)';
    ctx.fill();

    // counter (pops when it changes)
    const c = at(nat.counter, to.counter);
    const lastT = shown[shown.length - 1].t;
    const pop = 1 + 0.25 * Math.sin(Math.PI * clamp((t - lastT) / 0.35, 0, 1));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.scale(sc, sc);
    ctx.save();
    ctx.translate(0, 28 * S);
    ctx.scale(pop, pop);
    ctx.fillStyle = '#fff';
    ctx.font = `800 ${24 * S}px ${FONT}`;
    ctx.fillText(String(n), 0, 0);
    ctx.restore();
    ctx.font = `600 ${9.5 * S}px ${FONT}`;
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${0.8 * S}px`;
    ctx.fillText(word, 0, 51 * S);
    ctx.restore();

    let fi = 0;
    groups.forEach((g, gi) => {
      const lp = at(nat.labels[gi], to.labels[gi]);
      ctx.save();
      ctx.translate(lp.x, lp.y);
      ctx.scale(sc, sc);
      ctx.textAlign = 'left';
      ctx.font = `700 ${labelSize}px ${FONT}`;
      ctx.fillStyle = 'rgba(255,255,255,0.65)';
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${0.8 * S}px`;
      ctx.fillText(g.label, 0, 15 * S);
      ctx.restore();
      for (const v of g.items) {
        const fp = at(nat.flags[fi], to.flags[fi]);
        fi++;
        const s = easeOutBack(clamp((t - v.t) / 0.45, 0, 1));
        ctx.save();
        ctx.translate(fp.x, fp.y);
        ctx.scale(sc, sc);
        ctx.translate(0, 44 * S);
        ctx.scale(s, s);
        ctx.textAlign = 'center';
        ctx.font = `${flag * 1.1}px ${FONT}`;
        ctx.fillStyle = '#fff';
        ctx.fillText(v.flag, 0, 0);
        ctx.restore();
      }
    });
    ctx.restore();
  }

  _drawVehicle(leg, s) {
    const S = this.S;
    const ctx = this.ctx;
    const pos = this._pointOnLeg(leg, s);
    if (!this._visible(pos)) return;
    const p = this._project(pos);
    if (leg.mode === 'flight') {
      const ahead = this._project(this._pointOnLeg(leg, Math.min(1, s + 0.01)));
      const behind = this._project(this._pointOnLeg(leg, Math.max(0, s - 0.01)));
      const ang = Math.atan2(ahead.y - behind.y, ahead.x - behind.x) + Math.PI / 2;
      const size = 44 * S * (0.85 + 0.35 * Math.sin(Math.PI * s));
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(ang);
      ctx.scale(size / 100, size / 100);
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 6;
      ctx.fillStyle = '#f4f4ef';
      ctx.fill(PLANE_PATH);
      ctx.restore();
    } else {
      const r = 17 * S;
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = 'rgba(0,0,0,0.4)';
      ctx.shadowBlur = 8 * S;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 3 * S;
      ctx.strokeStyle = this.dotColor;
      ctx.stroke();
      ctx.font = `${19 * S}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(MODES[leg.mode].icon, p.x, p.y + 1 * S);
      ctx.restore();
    }
  }

  /** The stop whose photos are on screen at time t. */
  _photoStop(t) {
    const P = this.plan;
    return P.stops.find((s) => s.images.length && t >= s.photoT0
      && t < s.photoT0 + s.images.length * P.photoTime) || null;
  }

  /** Precomputed off-centre framing (px from centre) for a stop; zero if it has no photos. */
  _stopShift(i) {
    const st = this.plan.stops[i];
    if (!st.images.length) return { dx: 0, dy: 0 };
    const L = this._photoLayout(st);
    return { dx: L.dot.x - this.width / 2, dy: L.dot.y - this.height / 2 };
  }

  /** Screen offset of the camera target at time t. It follows the camera's own timeline and
   *  easing, so flights head straight for the off-centre framing of a stop with photos. */
  _photoShift(t) {
    const P = this.plan;
    const seg = P.segs.find((sg) => t < sg.t1) || P.segs[P.segs.length - 1];
    let a = { dx: 0, dy: 0 };
    let b = a;
    let k = 1;
    if (seg.type === 'intro') {
      b = this._stopShift(0);
      k = easeInOut(clamp((t - seg.t0) / INTRO_SHIFT, 0, 1));
    } else if (seg.type === 'hold') {
      b = this._stopShift(seg.stop);
    } else if (seg.type === 'journey') {
      a = this._stopShift(seg.J.from);
      b = this._stopShift(seg.J.to);
      k = easeInOut(clamp((t - seg.t0) / Math.max(1e-9, seg.t1 - seg.t0), 0, 1));
    } else {
      a = this._stopShift(P.stops.length - 1);
      k = easeInOut(clamp((t - seg.t0) / seg.move, 0, 1));
    }
    const dx = lerp(a.dx, b.dx, k);
    const dy = lerp(a.dy, b.dy, k);
    return { dx, dy, k: Math.abs(dx) + Math.abs(dy) > 0.01 ? 1 : 0 };
  }

  /**
   * Where a stop's photos go for the current video size: beside the location (it moves left)
   * or below it (it moves up), whichever shows this stop's photos bigger. Landscape videos
   * end up using the side, vertical ones the space below; square ones depend on the photos.
   */
  _photoLayout(st) {
    const key = `${this.width}x${this.height}`;
    if (st._layout?.key === key) return st._layout;
    const W = this.width;
    const H = this.height;
    const S = this.S;
    const margin = 18 * S;
    const top = (24 + 68 * STRIP_K) * S; // below the flag strip
    const lab = this._bigLabelSize(st);
    const frame = 9 * S;
    // Side: location at 28% across; photos to its right, clear of the label above the dot.
    const sideDot = { x: W * 0.28, y: H / 2 };
    const sideX0 = sideDot.x + Math.max(36 * S, lab.w / 2 + 18 * S);
    const side = { mode: 'side', dot: sideDot, x0: sideX0, x1: W - margin, y0: top, y1: H - margin };
    // Below: location moved up (keeping its label under the flag strip); photos underneath.
    const belowDot = { x: W / 2, y: Math.max(H * 0.3, top + lab.h + 32 * S) };
    const below = { mode: 'below', dot: belowDot, x0: margin, x1: W - margin, y0: belowDot.y + 34 * S, y1: H - 72 * S };
    const fitIn = (R, img) => Math.min((R.x1 - R.x0 - 2 * frame) / img.width, (R.y1 - R.y0 - 2 * frame) / img.height);
    const area = (R) => st.images.reduce((a, img) => a + Math.max(0, fitIn(R, img)) ** 2 * img.width * img.height, 0);
    // keep photos clear of the odometers on screen while this stop's photos are up
    const odo = this._odoLayout(st.photoT0 + st.images.length * this.plan.photoTime);
    if (odo) {
      const o = odo.rect;
      if (o.x + o.w + margin > side.x0) side.y1 = Math.min(side.y1, o.y - margin);
      below.y1 = Math.min(below.y1, o.y - margin);
    }
    const R = area(side) >= area(below) ? side : below;
    R.key = key;
    R.frame = frame;
    R.fit = (img) => Math.max(0, fitIn(R, img)) * PHOTO_SCALE;
    st._layout = R;
    return R;
  }

  /** Photos of the current stop, one at a time, next to (not over) the location. */
  _drawPhotos(t) {
    const st = this._photoStop(t);
    if (!st) return;
    const P = this.plan;
    const S = this.S;
    const ctx = this.ctx;
    const pt = P.photoTime;
    const k = Math.floor((t - st.photoT0) / pt);
    if (k < 0 || k >= st.images.length) return;
    const img = st.images[k];
    const u = t - (st.photoT0 + k * pt);
    const enterDur = Math.min(0.45, pt * 0.35);
    const exitDur = Math.min(0.3, pt * 0.25);
    const enter = clamp(u / enterDur, 0, 1);
    const exit = clamp((u - (pt - exitDur)) / exitDur, 0, 1);
    const a = clamp(enter * 2, 0, 1) * (1 - exit);
    if (a <= 0) return;

    const L = this._photoLayout(st);
    // Follow the location as it moves (slide, camera push-in).
    const v = this._stopPos(st);
    const dot = this._project(v);
    const f = L.fit(img);
    const iw = img.width * f;
    const ih = img.height * f;
    const cw = iw + 2 * L.frame;
    const ch = ih + 2 * L.frame;
    let x;
    let y;
    let ox; // grow out of the edge facing the location
    let oy;
    if (L.mode === 'side') {
      x = L.x0 + (dot.x - L.dot.x);
      y = clamp(dot.y - ch / 2, L.y0, L.y1 - ch);
      ox = x;
      oy = clamp(dot.y, y, y + ch);
    } else {
      x = clamp(dot.x - cw / 2, L.x0, L.x1 - cw);
      y = L.y0 + (dot.y - L.dot.y);
      ox = clamp(dot.x, x, x + cw);
      oy = y;
    }
    const scale = lerp(0.3, 1, easeOutBack(enter)) * lerp(1, 0.92, easeInOut(exit));

    ctx.save();
    ctx.globalAlpha = a;
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);
    ctx.translate(-ox, -oy);
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 18 * S;
    ctx.shadowOffsetY = 6 * S;
    ctx.fillStyle = '#fbfaf6';
    this._roundRect(x, y, cw, ch, 6 * S);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.imageSmoothingQuality = 'high';
    ctx.save();
    this._roundRect(x + L.frame, y + L.frame, iw, ih, 3 * S);
    ctx.clip();
    ctx.drawImage(img, x + L.frame, y + L.frame, iw, ih);
    ctx.restore();
    ctx.restore();
  }

  _roundRect(x, y, w, h, r) {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  _bigLabelSize(stop) {
    const S = this.S * LABEL_K;
    const ctx = this.ctx;
    ctx.save();
    ctx.font = `700 ${26 * S}px ${FONT}`;
    const tw = ctx.measureText(stop.title).width;
    ctx.font = `600 ${17 * S}px ${FONT}`;
    const cw = ctx.measureText(stop.place.country || '').width;
    const flag = flagEmoji(stop.place.cc);
    ctx.font = `${17 * S * 1.1}px ${FONT}`;
    const fw = flag ? ctx.measureText(flag).width + 10 * S : 0;
    ctx.restore();
    return { w: Math.max(tw, fw + cw) + 28 * S, h: 18 * S + 26 * S + 9 * S + 17 * S };
  }

  _drawBigLabel(p, stop, alpha) {
    const S = this.S * LABEL_K;
    const ctx = this.ctx;
    const titleSize = 26 * S;
    const subSize = 17 * S;
    const padX = 14 * S;
    const padY = 9 * S;
    const gap = 9 * S;
    const flag = flagEmoji(stop.place.cc);
    const country = stop.place.country || '';

    ctx.save();
    ctx.font = `700 ${titleSize}px ${FONT}`;
    const tw = ctx.measureText(stop.title).width;
    ctx.font = `600 ${subSize}px ${FONT}`;
    const cw = ctx.measureText(country).width;
    ctx.font = `${subSize * 1.1}px ${FONT}`;
    const fw = flag ? ctx.measureText(flag).width + 10 * S : 0;
    const w = Math.max(tw, fw + cw) + padX * 2;
    const h = padY * 2 + titleSize + gap + subSize;
    const rise = (1 - easeOut(alpha)) * 8 * S;
    let x = p.x - w / 2;
    let y = p.y - 26 * S - h + rise;
    x = clamp(x, 10 * S, this.width - w - 10 * S);
    y = Math.max(10 * S, y);

    ctx.globalAlpha = alpha;
    this._roundRect(x, y, w, h, 8 * S);
    ctx.fillStyle = 'rgba(28,28,28,0.38)';
    ctx.fill();

    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 5 * S;
    ctx.shadowOffsetY = 1 * S;
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.font = `700 ${titleSize}px ${FONT}`;
    ctx.fillText(stop.title, x + padX, y + padY);
    const y2 = y + padY + titleSize + gap;
    let x2 = x + padX;
    if (flag) {
      ctx.font = `${subSize * 1.1}px ${FONT}`;
      ctx.fillText(flag, x2, y2 - 1 * S);
      x2 += fw;
    }
    ctx.font = `600 ${subSize}px ${FONT}`;
    ctx.fillText(country, x2, y2);
    ctx.restore();
  }

  _drawSmallLabel(p, stop, alpha, rects) {
    const S = this.S * LABEL_K;
    const ctx = this.ctx;
    const size = 13.5 * S;
    const text = stop.title;
    const flag = flagEmoji(stop.place.cc);
    ctx.save();
    ctx.font = `700 ${size}px ${FONT}`;
    const tw = ctx.measureText(text).width;
    ctx.font = `${size}px ${FONT}`;
    const fw = flag ? ctx.measureText(flag).width + 5 * S : 0;
    const w = tw + fw;
    const x = p.x - w / 2;
    const y = p.y - 16 * S - size;
    const rect = { x: x - 3 * S, y: y - 3 * S, w: w + 6 * S, h: size + 6 * S };
    const hit = rects.some((r) => rect.x < r.x + r.w && rect.x + rect.w > r.x && rect.y < r.y + r.h && rect.y + rect.h > r.y);
    if (!hit) {
      rects.push(rect);
      ctx.globalAlpha = alpha;
      ctx.shadowColor = 'rgba(0,0,0,0.7)';
      ctx.shadowBlur = 4 * S;
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'top';
      ctx.font = `700 ${size}px ${FONT}`;
      ctx.fillText(text, x, y);
      if (flag) {
        ctx.font = `${size}px ${FONT}`;
        ctx.fillText(flag, x + tw + 5 * S, y);
      }
    }
    ctx.restore();
  }

  _drawPill(text, cx, cy, weight, size, alpha, bg) {
    if (alpha <= 0) return;
    const S = this.S;
    const ctx = this.ctx;
    ctx.save();
    ctx.font = `${weight} ${size}px ${FONT}`;
    const w = ctx.measureText(text).width + 16 * S;
    const h = size + 12 * S;
    ctx.globalAlpha = alpha;
    if (bg > 0) {
      this._roundRect(cx - w / 2, cy - h / 2, w, h, 6 * S);
      ctx.fillStyle = `rgba(28,28,28,${bg})`;
      ctx.fill();
    }
    ctx.shadowColor = 'rgba(0,0,0,0.75)';
    ctx.shadowBlur = 5 * S;
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 1 * S);
    ctx.restore();
  }
}
