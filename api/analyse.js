// Fonction serveur Vercel : prédictions des prochains matchs (source : football-data.org).
// 1 seule requête API par compétition, mise en cache 6 h et partagée entre tous les visiteurs.
const BASE = 'https://api.football-data.org/v4';
const LEAGUES = {
  61: ['FL1', 'Ligue 1'], 2: ['CL', 'Ligue des champions'], 39: ['PL', 'Premier League'],
  140: ['PD', 'La Liga'], 135: ['SA', 'Serie A'], 78: ['BL1', 'Bundesliga']
};
const AVG = 1.35, K = 3; // moyenne de référence et poids de lissage (évite les extrêmes en début de saison)
const mem = {};

async function cached(key, ttl, fn) {
  const e = mem[key];
  if (e && Date.now() - e.t < ttl) return e.v;
  const v = await fn();
  mem[key] = { t: Date.now(), v };
  return v;
}
async function get(path) {
  const r = await fetch(BASE + path, { headers: { 'X-Auth-Token': process.env.FOOTBALL_DATA_KEY } });
  let j = {};
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(j.message || ('API ' + r.status));
  return j;
}
const loadMatches = code => cached('m' + code, 6 * 3600e3, async () => (await get('/competitions/' + code + '/matches')).matches || []);

const blank = () => ({ all: { p: 0, gf: 0, ga: 0 }, home: { p: 0, gf: 0, ga: 0 }, away: { p: 0, gf: 0, ga: 0 }, res: [] });

function buildStats(matches) {
  const T = {};
  const done = matches
    .filter(m => m.status === 'FINISHED' && m.score && m.score.fullTime && m.score.fullTime.home != null && m.score.fullTime.away != null)
    .sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  for (const m of done) {
    const h = m.score.fullTime.home, a = m.score.fullTime.away;
    for (const [id, gf, ga, v] of [[m.homeTeam.id, h, a, 'home'], [m.awayTeam.id, a, h, 'away']]) {
      const x = T[id] || (T[id] = blank());
      for (const k of ['all', v]) { x[k].p++; x[k].gf += gf; x[k].ga += ga; }
      x.res.push(gf > ga ? 'W' : gf === ga ? 'D' : 'L');
    }
  }
  return T;
}
const sh = (sum, p) => (sum + AVG * K) / (p + K);
function rates(x, v) {
  const gf = sh(x.all.gf, x.all.p), ga = sh(x.all.ga, x.all.p);
  return { gf: (gf + sh(x[v].gf, x[v].p)) / 2, ga: (ga + sh(x[v].ga, x[v].p)) / 2 };
}
function formPts(res) {
  const s = res.slice(-5); let p = 0;
  for (const c of s) p += c === 'W' ? 3 : c === 'D' ? 1 : 0;
  return s.length ? p * 5 / s.length : 7.5;
}
const pois = (l, k) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };

function predict(H, A) {
  const hr = rates(H, 'home'), ar = rates(A, 'away');
  const lh = Math.max(.2, (hr.gf + ar.ga) / 2 * (.9 + formPts(H.res) / 15 * .2));
  const la = Math.max(.2, (ar.gf + hr.ga) / 2 * (.9 + formPts(A.res) / 15 * .2));
  let p1 = 0, pn = 0, p2 = 0, btts = 0, o25 = 0; const sc = [];
  for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
    const p = pois(lh, i) * pois(la, j);
    if (i > j) p1 += p; else if (i === j) pn += p; else p2 += p;
    if (i > 0 && j > 0) btts += p; if (i + j > 2) o25 += p; sc.push([i, j, p]);
  }
  const t = p1 + pn + p2; p1 /= t; pn /= t; p2 /= t;
  sc.sort((x, y) => y[2] - x[2]);
  const mx = Math.max(p1, pn, p2);
  return { p: [p1, pn, p2], scores: sc.slice(0, 3), btts, o25, lh, la,
    conf: Math.max(35, Math.min(95, Math.round(40 + (mx - .34) * 110))) };
}

module.exports = async (req, res) => {
  try {
    if (!process.env.FOOTBALL_DATA_KEY) return res.status(500).json({ error: 'Clé FOOTBALL_DATA_KEY manquante côté serveur.' });
    const L = LEAGUES[Number(req.query.league) || 61];
    if (!L) return res.status(400).json({ error: 'Compétition inconnue.' });
    const matches = await loadMatches(L[0]);
    const T = buildStats(matches);
    const now = Date.now(), end = now + 8 * 864e5;
    const out = matches
      .filter(m => (m.status === 'SCHEDULED' || m.status === 'TIMED') && m.homeTeam && m.homeTeam.id && m.awayTeam && m.awayTeam.id
        && new Date(m.utcDate).getTime() >= now - 36e5 && new Date(m.utcDate).getTime() <= end)
      .sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate))
      .map(m => {
        const H = T[m.homeTeam.id] || blank(), A = T[m.awayTeam.id] || blank();
        return {
          id: m.id, date: m.utcDate,
          home: { name: m.homeTeam.shortName || m.homeTeam.name, logo: m.homeTeam.crest, form: H.res.slice(-5).join('') },
          away: { name: m.awayTeam.shortName || m.awayTeam.name, logo: m.awayTeam.crest, form: A.res.slice(-5).join('') },
          pred: predict(H, A)
        };
      });
    res.setHeader('Cache-Control', 'public, s-maxage=21600, stale-while-revalidate=86400');
    res.json({ league: L[1], matches: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
