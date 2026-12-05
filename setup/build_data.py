#!/usr/bin/env python3
"""
One-time data builder for Travel Animator.

Downloads free / public-domain datasets and converts them into the compact
files the web app loads:

  textures/earth_<col>_<row>.jpg   4x2 tiles of a 16384x8192 Earth texture
  textures/earth_preview.jpg       2048x1024 low-res texture for fast startup
  data/places.json                 airports (IATA) + cities with coordinates
  data/borders.json                country border polylines
  data/land.json                   land + lake polygons for the 2D map styles

Sources:
  * NASA "Whole world - land and oceans" 24000x12000 (public domain, via Wikimedia Commons)
  * NASA Blue Marble Next Generation + topography + bathymetry 3600x1800 (public domain)
  * OurAirports airports.csv (public domain)
  * GeoNames cities5000 / admin1 / countryInfo (CC-BY 4.0)
  * Natural Earth 50m admin-0 boundary lines (public domain)
  * Natural Earth 10m land + lakes (public domain)

Run:  setup/.venv/bin/python setup/build_data.py
"""
import csv
import io
import json
import os
import sys
import urllib.request
import zipfile

import numpy as np
from PIL import Image, ImageFilter

Image.MAX_IMAGE_PIXELS = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "setup", "cache")
DATA = os.path.join(ROOT, "data")
TEX = os.path.join(ROOT, "textures")
UA = {"User-Agent": "travel-animator-setup/1.0"}

SOURCES = {
    "land_ocean_24000.jpg": "https://upload.wikimedia.org/wikipedia/commons/8/8f/Whole_world_-_land_and_oceans_12000.jpg",
    "bathy_3600.jpg": "https://upload.wikimedia.org/wikipedia/commons/5/56/Blue_Marble_Next_Generation_%2B_topography_%2B_bathymetry.jpg",
    "airports.csv": "https://davidmegginson.github.io/ourairports-data/airports.csv",
    "cities5000.zip": "https://download.geonames.org/export/dump/cities5000.zip",
    "admin1CodesASCII.txt": "https://download.geonames.org/export/dump/admin1CodesASCII.txt",
    "countryInfo.txt": "https://download.geonames.org/export/dump/countryInfo.txt",
    "ne_10m_land.geojson": "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_land.geojson",
    "ne_10m_lakes.geojson": "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_lakes.geojson",
    "boundary_lines.geojson": "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_boundary_lines_land.geojson",
}


def fetch(name):
    path = os.path.join(CACHE, name)
    if not os.path.exists(path):
        print(f"  downloading {name} ...")
        req = urllib.request.Request(SOURCES[name], headers=UA)
        with urllib.request.urlopen(req) as r, open(path + ".part", "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        os.replace(path + ".part", path)
    return path


# ----------------------------------------------------------------- textures
def build_textures(width=16384, cols=4, rows=2):
    print("Building Earth texture ...")
    land = Image.open(fetch("land_ocean_24000.jpg")).convert("RGB").resize(
        (width, width // 2), Image.LANCZOS)
    bathy = Image.open(fetch("bathy_3600.jpg")).convert("RGB").filter(
        ImageFilter.GaussianBlur(0.8)).resize(
        (width, width // 2), Image.BICUBIC)

    L = np.asarray(land, dtype=np.float32)
    B = np.asarray(bathy, dtype=np.float32)

    # The NASA land image paints all water a flat (11,10,50). Build a soft mask.
    ocean_rgb = np.array([11, 10, 50], dtype=np.float32)
    dist = np.sqrt(((L - ocean_rgb) ** 2).sum(axis=2))
    mask = (dist < 18).astype(np.uint8) * 255
    mask_img = Image.fromarray(mask, "L").filter(ImageFilter.GaussianBlur(1.2))
    M = np.asarray(mask_img, dtype=np.float32)[..., None] / 255.0

    # Water colour: bathymetry, brightened to the vivid blue of the reference video.
    water = B * 1.0 + np.array([10, 24, 46], dtype=np.float32)
    # Lakes are near-black (blue channel < ~20) in the bathymetry image, while even
    # the deepest ocean has blue >= ~45 -> paint lakes a bright lake blue.
    lake = np.array([52, 128, 200], dtype=np.float32)
    lake_w = np.clip((20 - B[..., 2:3]) / 6.0, 0, 1) * (B[..., 2:3] - B[..., 0:1] < 14)
    water = water * (1 - lake_w) + lake * lake_w

    # Slight saturation/brightness lift on land to match the reference look.
    land_px = L * 1.06 + 4
    out = land_px * (1 - M) + water * M
    out = np.clip(out, 0, 255).astype(np.uint8)
    img = Image.fromarray(out, "RGB")
    del L, B, M, out

    os.makedirs(TEX, exist_ok=True)
    tw = width // cols
    for r in range(rows):
        for c in range(cols):
            tile = img.crop((c * tw, r * tw, (c + 1) * tw, (r + 1) * tw))
            tile.save(os.path.join(TEX, f"earth_{c}_{r}.jpg"), quality=88)
    img.resize((2048, 1024), Image.LANCZOS).save(
        os.path.join(TEX, "earth_preview.jpg"), quality=88)
    print(f"  wrote {cols * rows} tiles of {tw}x{tw} + preview")


# ------------------------------------------------------------------- places
def build_places():
    print("Building places ...")
    countries = {}
    continents = {}
    with open(fetch("countryInfo.txt"), encoding="utf-8") as f:
        for line in f:
            if line.startswith("#"):
                continue
            p = line.rstrip("\n").split("\t")
            if len(p) > 8:
                countries[p[0]] = p[4]
                continents[p[0]] = p[8]  # AF AS EU NA OC SA AN
    # Friendlier names for a few GeoNames defaults.
    countries.update({"US": "United States", "GB": "United Kingdom",
                      "KR": "South Korea", "KP": "North Korea", "RU": "Russia",
                      "IR": "Iran", "SY": "Syria", "LA": "Laos", "VN": "Vietnam",
                      "BO": "Bolivia", "VE": "Venezuela", "TZ": "Tanzania",
                      "CZ": "Czechia", "MD": "Moldova", "TW": "Taiwan"})

    admin1 = {}
    with open(fetch("admin1CodesASCII.txt"), encoding="utf-8") as f:
        for line in f:
            p = line.rstrip("\n").split("\t")
            if len(p) >= 2:
                admin1[p[0]] = p[1]

    cities = []
    with zipfile.ZipFile(fetch("cities5000.zip")) as z:
        with z.open("cities5000.txt") as f:
            for line in io.TextIOWrapper(f, encoding="utf-8"):
                p = line.rstrip("\n").split("\t")
                name, ascii_name = p[1], p[2]
                lat, lon = round(float(p[4]), 4), round(float(p[5]), 4)
                cc, a1 = p[8], p[10]
                pop = int(p[14] or 0)
                region = admin1.get(f"{cc}.{a1}", "")
                # Common alternate spellings (e.g. Marrakech / Marrakesh) for larger cities.
                alts = []
                if pop >= 100000 and p[3]:
                    seen = {name.lower(), ascii_name.lower()}
                    for alt in p[3].split(","):
                        al = alt.lower()
                        if al in seen or len(alt) > 30 or not alt.isascii() or not alt[:1].isalpha():
                            continue
                        seen.add(al)
                        alts.append(alt)
                        if len(alts) >= 8:
                            break
                cities.append([name, ascii_name if ascii_name != name else "",
                               region, cc, lat, lon, pop, "|".join(alts)])
    cities.sort(key=lambda c: -c[6])

    airports = []
    with open(fetch("airports.csv"), encoding="utf-8") as f:
        for row in csv.DictReader(f):
            iata = (row.get("iata_code") or "").strip()
            if len(iata) != 3 or row["type"] == "closed":
                continue
            if row["type"] not in ("large_airport", "medium_airport") and \
                    row.get("scheduled_service") != "yes":
                continue
            rank = {"large_airport": 0, "medium_airport": 1}.get(row["type"], 2)
            airports.append([iata, row["name"], row.get("municipality") or "",
                             row["iso_country"],
                             round(float(row["latitude_deg"]), 4),
                             round(float(row["longitude_deg"]), 4), rank])
    airports.sort(key=lambda a: (a[6], a[0]))

    os.makedirs(DATA, exist_ok=True)
    with open(os.path.join(DATA, "places.json"), "w", encoding="utf-8") as f:
        json.dump({"countries": countries, "continents": continents,
                   "airports": airports, "cities": cities},
                  f, ensure_ascii=False, separators=(",", ":"))
    print(f"  {len(airports)} airports, {len(cities)} cities, {len(countries)} countries")


# ------------------------------------------------------------------ borders
def build_borders():
    print("Building borders ...")
    with open(fetch("boundary_lines.geojson"), encoding="utf-8") as f:
        gj = json.load(f)
    lines = []
    for feat in gj["features"]:
        g = feat["geometry"]
        parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
        for part in parts:
            flat = []
            for lon, lat in part:
                flat += [round(lon, 3), round(lat, 3)]
            lines.append(flat)
    with open(os.path.join(DATA, "borders.json"), "w") as f:
        json.dump(lines, f, separators=(",", ":"))
    print(f"  {len(lines)} border lines")


def _simplify(ring, tol):
    """Douglas-Peucker on an (n, 2) array of lon/lat (closed ring, first == last)."""
    pts = np.asarray(ring, dtype=np.float64)
    if len(pts) < 5:
        return pts
    keep = np.zeros(len(pts), dtype=bool)
    keep[0] = keep[-1] = True
    # split closed rings at the point farthest from the start so DP has a real baseline
    far = int(np.argmax(((pts - pts[0]) ** 2).sum(1)))
    keep[far] = True
    stack = [(0, far), (far, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        a, b = pts[i], pts[j]
        seg = pts[i + 1:j]
        ab = b - a
        L = np.hypot(*ab)
        if L < 1e-12:
            d = np.hypot(*(seg - a).T)
        else:
            d = np.abs(ab[0] * (seg[:, 1] - a[1]) - ab[1] * (seg[:, 0] - a[0])) / L
        k = int(np.argmax(d))
        if d[k] > tol:
            m = i + 1 + k
            keep[m] = True
            stack += [(i, m), (m, j)]
    return pts[keep]


def _ring_area(pts):
    x, y = pts[:, 0], pts[:, 1]
    return abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) / 2


def build_land(tol=0.01, min_land=0.0008, min_lake=0.02):
    """Land and lake polygons (lon/lat, simplified) for the flat 2D map styles."""
    print("Building land ...")
    out = {}
    for key, name, min_area in (("land", "ne_10m_land.geojson", min_land), ("lakes", "ne_10m_lakes.geojson", min_lake)):
        with open(fetch(name), encoding="utf-8") as f:
            gj = json.load(f)
        polys = []
        npts = 0
        for feat in gj["features"]:
            g = feat["geometry"]
            if g is None:
                continue
            for poly in ([g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]):
                rings = []
                for r, ring in enumerate(poly):
                    arr = np.asarray(ring, dtype=np.float64)
                    if _ring_area(arr) < (min_area if r == 0 else min_area * 4):
                        if r == 0:
                            break  # outer ring too small: skip the whole polygon
                        continue
                    simp = _simplify(arr, tol)
                    if len(simp) < 4:
                        if r == 0:
                            break
                        continue
                    rings.append([round(float(v), 3) for v in simp[:-1].ravel()])  # drop closing point
                    npts += len(simp) - 1
                if rings:
                    polys.append(rings)
        out[key] = polys
        print(f"  {key}: {len(polys)} polygons, {npts} points")
    with open(os.path.join(DATA, "land.json"), "w") as f:
        json.dump(out, f, separators=(",", ":"))


if __name__ == "__main__":
    os.makedirs(CACHE, exist_ok=True)
    steps = sys.argv[1:] or ["places", "borders", "land", "textures"]
    if "places" in steps:
        build_places()
    if "borders" in steps:
        build_borders()
    if "land" in steps:
        build_land()
    if "textures" in steps:
        build_textures()
    print("Done.")
