// Flat (Web Mercator) map used by the "Map" view. World units: x = lon / 360 (unwrapped,
// so a trip that keeps going east keeps increasing x), y = Mercator y / 2π, so the whole
// world is a 1 x 1 square. The renderer draws as many side-by-side copies as are on screen,
// which makes the map endless east-west.

import * as THREE from 'three';

const DEG = Math.PI / 180;
export const MAP_LAT = 85.05112878; // Web Mercator latitude limit (world is square)
export const mapY = (lat) => {
  const p = Math.max(-MAP_LAT, Math.min(MAP_LAT, lat)) * DEG;
  return Math.log(Math.tan(Math.PI / 4 + p / 2)) / (2 * Math.PI);
};

/**
 * Styles. `route`/`dot` are the route line and stop dot colours for that style.
 * Satellite uses the globe's NASA imagery; the others draw vector land and lakes.
 */
export const MAP_STYLES = {
  satellite: {
    label: 'Satellite', texture: true, bg: 0x0c2340,
    border: [0xffffff, 0.5], coast: null, route: 0x1f8fff, dot: '#1f8fff',
  },
  light: {
    label: 'Light', bg: 0xb3d1e8, water: 0xb3d1e8, land: 0xf4f1ea,
    coast: [0x7fa5c2, 0.9], border: [0xa49b8d, 0.9], route: 0x1f8fff, dot: '#1f8fff',
  },
  dark: {
    label: 'Dark', bg: 0x0e1826, water: 0x0e1826, land: 0x232c38,
    coast: [0x3f4f66, 1], border: [0x566379, 0.9], route: 0x3aa0ff, dot: '#3aa0ff',
  },
  vintage: {
    label: 'Vintage', bg: 0xbfd2c6, water: 0xbfd2c6, land: 0xeddcb5,
    coast: [0x8a6d4c, 0.9], border: [0xa88d68, 0.85], route: 0xb8412c, dot: '#b8412c',
  },
};

const isCut = (lonA, latA, lonB, latB) =>
  // edges Natural Earth adds along the antimeridian / south pole are not real coastline
  (Math.abs(lonA) > 179.99 && Math.abs(lonB) > 179.99) || (latA < -84.9 && latB < -84.9);

export class MapLayer {
  /** @param globeTiles the globe's tiles: their texture uniforms are shared, so HD loads once. */
  constructor(globeTiles, borders) {
    this.group = new THREE.Group(); // base map (one world copy at x in [-0.5, 0.5])
    this.tiles = globeTiles.map((t) => this._tile(t));
    this.tiles.forEach((m) => this.group.add(m));
    this.borders = this._lines(borders.map((flat) => [flat]), false, 4);
    this.group.add(this.borders);
    this.loaded = false;
    this.style = MAP_STYLES.light;
  }

  /** Mercator-projected copy of one globe texture tile (4 x 2 tiles of 90° x 90°). */
  _tile(t) {
    const lon0 = -180 + 90 * t.c;
    const latBottom = t.r === 0 ? 0 : -90;
    const lat0 = Math.max(latBottom, -MAP_LAT);
    const lat1 = Math.min(latBottom + 90, MAP_LAT);
    const NY = 96;
    const NX = 4;
    const pos = [];
    const uv = [];
    const idx = [];
    for (let j = 0; j <= NY; j++) {
      const lat = lat0 + ((lat1 - lat0) * j) / NY;
      for (let i = 0; i <= NX; i++) {
        const lon = lon0 + (90 * i) / NX;
        pos.push(lon / 360, mapY(lat), 0);
        uv.push((lon - lon0) / 90, (lat - latBottom) / 90);
      }
    }
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i;
        idx.push(a, a + 1, a + NX + 1, a + 1, a + NX + 2, a + NX + 1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    const mat = new THREE.ShaderMaterial({
      uniforms: { map: t.mat.uniforms.map, uvRect: t.mat.uniforms.uvRect },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D map; uniform vec4 uvRect; varying vec2 vUv;
        void main() {
          gl_FragColor = vec4(texture2D(map, uvRect.xy + vUv * uvRect.zw).rgb, 1.0);
          #include <colorspace_fragment>
        }`,
      depthTest: false,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 0;
    mesh.frustumCulled = false;
    return mesh;
  }

  /** Loads and triangulates land + lakes (only needed for the vector styles). */
  load() {
    if (!this._loading) {
      this._loading = fetch('data/land.json').then((r) => r.json()).then((data) => {
        this.land = this._fill(data.land, 1);
        this.lakes = this._fill(data.lakes, 2);
        this.coast = this._lines([...data.land, ...data.lakes], true, 3);
        this.group.add(this.land, this.lakes, this.coast);
        this.loaded = true;
        this.setStyle(this.styleName || 'light');
      });
    }
    return this._loading;
  }

  _fill(polys, order) {
    const pos = [];
    const idx = [];
    for (const rings of polys) {
      const contours = rings.map((flat) => {
        const pts = [];
        for (let i = 0; i < flat.length; i += 2) pts.push(new THREE.Vector2(flat[i] / 360, mapY(flat[i + 1])));
        return pts;
      });
      const [outer, ...holes] = contours;
      const base = pos.length / 3;
      for (const c of contours) for (const p of c) pos.push(p.x, p.y, 0);
      for (const f of THREE.ShapeUtils.triangulateShape(outer, holes)) idx.push(base + f[0], base + f[1], base + f[2]);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false }));
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    return mesh;
  }

  /** Line segments for polygon rings (closed) or border polylines (open). */
  _lines(polys, closed, order) {
    const pos = [];
    for (const rings of polys) {
      for (const flat of rings) {
        const n = flat.length / 2;
        const segs = closed ? n : n - 1;
        for (let k = 0; k < segs; k++) {
          const a = k * 2;
          const b = ((k + 1) % n) * 2;
          const [lonA, latA, lonB, latB] = [flat[a], flat[a + 1], flat[b], flat[b + 1]];
          if (Math.abs(lonA - lonB) > 180 || isCut(lonA, latA, lonB, latB)) continue;
          pos.push(lonA / 360, mapY(latA), 0, lonB / 360, mapY(latB), 0);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ transparent: true, depthTest: false, depthWrite: false }));
    lines.renderOrder = order;
    lines.frustumCulled = false;
    return lines;
  }

  setStyle(name) {
    this.styleName = MAP_STYLES[name] ? name : 'light';
    const st = MAP_STYLES[this.styleName];
    this.style = st;
    this.tiles.forEach((m) => { m.visible = !!st.texture; });
    this.borders.material.color.setHex(st.border[0]);
    this.borders.material.opacity = st.border[1];
    if (!this.loaded) return;
    this.land.visible = this.lakes.visible = !st.texture;
    if (!st.texture) {
      this.land.material.color.setHex(st.land);
      this.lakes.material.color.setHex(st.water);
    }
    this.coast.visible = !!st.coast;
    if (st.coast) {
      this.coast.material.color.setHex(st.coast[0]);
      this.coast.material.opacity = st.coast[1];
    }
  }
}
