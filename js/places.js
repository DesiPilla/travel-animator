// Place lookup: airports (IATA codes) and cities, all with coordinates.
// Data comes from data/places.json (built by setup/build_data.py).

let DB = null;

const norm = (s) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function flagEmoji(cc) {
  if (!cc || cc.length !== 2) return '';
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

export const CONTINENT_NAMES = {
  NA: 'North America', SA: 'South America', EU: 'Europe', AF: 'Africa',
  AS: 'Asia', OC: 'Oceania', AN: 'Antarctica',
};

/** Continent code (NA, SA, EU, AF, AS, OC, AN) for an ISO country code, or '' if unknown. */
export function continentOf(cc) {
  return (DB && DB.continents[(cc || '').toUpperCase()]) || '';
}

export async function loadPlaces() {
  if (DB) return DB;
  const res = await fetch('data/places.json');
  const raw = await res.json();
  const countries = raw.countries;
  const countryNorm = {};
  for (const [cc, name] of Object.entries(countries)) countryNorm[cc] = norm(name);

  const airports = raw.airports.map(([code, name, city, cc, lat, lon, rank]) => ({
    type: 'airport', code, name, city, cc, lat, lon, rank,
    country: countries[cc] || cc,
    _n: norm(name), _c: norm(city),
  }));
  const byCode = new Map(airports.map((a) => [a.code, a]));

  const cities = raw.cities.map(([name, ascii, region, cc, lat, lon, pop, alts]) => ({
    type: 'city', name, region: region === name ? '' : region, cc, lat, lon, pop,
    country: countries[cc] || cc,
    _n: norm(name), _a: ascii ? norm(ascii) : '',
    _alts: alts ? alts.split('|').map(norm) : null,
  }));

  // Hand-added places (small islands, villages, parks...) from data/custom_places.json.
  // They rank above same-named cities so they're easy to find.
  try {
    const custom = await (await fetch('data/custom_places.json', { cache: 'no-store' })).json();
    for (const c of custom) {
      if (!c.name || typeof c.lat !== 'number' || typeof c.lon !== 'number') continue;
      cities.unshift({
        type: 'city', name: c.name, region: c.region || '', cc: (c.cc || '').toUpperCase(),
        lat: c.lat, lon: c.lon, pop: 0, custom: true,
        country: countries[(c.cc || '').toUpperCase()] || c.country || '',
        _n: norm(c.name), _a: '',
        _alts: (c.aliases || []).map(norm),
      });
    }
  } catch (e) {
    console.warn('custom_places.json not loaded:', e);
  }

  DB = { countries, continents: raw.continents || {}, countryNorm, airports, byCode, cities };
  return DB;
}

/** Turn a DB record into the place object stored in a trip. */
export function toPlace(r) {
  if (r.type === 'airport') {
    return {
      type: 'airport', code: r.code, label: r.city || r.name,
      detail: `${r.code} · ${r.name}`, country: r.country, cc: r.cc, lat: r.lat, lon: r.lon,
    };
  }
  return {
    type: 'city', label: r.name,
    detail: [r.name, r.region].filter(Boolean).join(', '),
    country: r.country, cc: r.cc, lat: r.lat, lon: r.lon,
  };
}

/** Search airports + cities. Returns up to `limit` DB records, best first. */
export function search(query, limit = 10) {
  if (!DB) return [];
  const raw = query.trim();
  if (raw.length < 2) return [];

  // "Paris, France" / "Portland, OR" -> name part + qualifier
  const [namePart, ...rest] = raw.split(',');
  const q = norm(namePart);
  const qual = norm(rest.join(','));
  if (!q) return [];

  const matchesQual = (r) => {
    if (!qual) return true;
    return (
      norm(r.cc) === qual ||
      DB.countryNorm[r.cc]?.startsWith(qual) ||
      (r.region && norm(r.region).startsWith(qual))
    );
  };

  const results = [];
  const seen = new Set();
  const push = (r, score) => {
    const key = r.type + (r.code || '') + r.name + r.lat;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ r, score });
  };

  // Exact IATA code wins outright.
  if (/^[a-z]{3}$/i.test(raw)) {
    const a = DB.byCode.get(raw.toUpperCase());
    if (a) push(a, 1e12);
  }

  // Cities: prefix match on name / ascii / alternate names, ranked by population.
  for (const c of DB.cities) {
    let s = 0;
    if (c._n === q || c._a === q) s = c.pop >= 100000 || c.custom ? 3 : 2.1;
    else if (c._n.startsWith(q) || (c._a && c._a.startsWith(q))) s = 2;
    else if (c._alts && c._alts.some((a) => a === q)) s = 2.9;
    else if (q.length >= 4 && c._alts && c._alts.some((a) => a.startsWith(q))) s = 1.9;
    else continue;
    if (!matchesQual(c)) continue;
    push(c, s * 1e9 + (c.custom ? 9.99e8 : Math.min(c.pop, 9.99e8)));
  }

  // Airports: code prefix, city prefix, or name contains.
  if (q.length >= 2) {
    for (const a of DB.airports) {
      let s = 0;
      const codeN = a.code.toLowerCase();
      if (codeN === q) s = 5;
      else if (a._c === q) s = 2.5;
      else if (codeN.startsWith(q) && q.length >= 2) s = 1.8;
      else if (a._c.startsWith(q)) s = 1.6;
      else if (q.length >= 4 && (a._n.startsWith(q) || a._n.includes(' ' + q))) s = 2.2 - a.rank * 0.15;
      else if (q.length >= 3 && a._n.includes(q)) s = 1.2;
      else continue;
      if (!matchesQual(a)) continue;
      push(a, s * 1e9 + (3 - a.rank) * 1e8);
    }
  }

  results.sort((x, y) => y.score - x.score);
  return results.slice(0, limit).map((x) => x.r);
}

/** Resolve free text to the single best place (used for importing plain-text lists). */
export function resolve(text) {
  const hits = search(text, 1);
  return hits.length ? toPlace(hits[0]) : null;
}
