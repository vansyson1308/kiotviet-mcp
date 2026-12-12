// Backtest: the old 14-day-average reorder rule against the demand model in src/forecast.ts.
// Simulated shop, seeded and deterministic. Sales history is what a real KiotViet shop records:
// sold = min(demand, stock), so sold-out days look like low-demand days.
//
//   npm run build && node bench/backtest.mjs [--days 150] [--seed 7]
import { fitDemand, orderUpTo, stockoutProbability } from '../dist/index.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const EVAL_DAYS = arg('--days', 150);
const SEED = arg('--seed', 7);
const WARMUP = 28;
const LEAD = 2;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function poisson(r, mean) {
  if (mean > 50) return Math.max(0, Math.round(mean + Math.sqrt(mean) * gauss(r)));
  const l = Math.exp(-mean);
  let k = 0;
  let p = r();
  while (p > l) { k += 1; p *= r(); }
  return k;
}
function gauss(r) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}
function gamma(r, shape) { // Marsaglia-Tsang, shape >= 1 via boost
  if (shape < 1) return gamma(r, shape + 1) * Math.pow(r(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x;
    let v;
    do { x = gauss(r); v = 1 + c * x; } while (v <= 0);
    v = v ** 3;
    const u = r();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

const WEEK = [0.9, 0.85, 0.9, 0.95, 1.1, 1.45, 1.35]; // Monday first

function makeShop(seed) {
  const r = rng(seed);
  const skus = [];
  for (let i = 0; i < 30; i += 1) {
    const mean = 3 + Math.floor(r() * 50);
    skus.push({ kind: 'smooth', mean, phi: 1 + r() * 2.5 });
  }
  for (let i = 0; i < 15; i += 1) skus.push({ kind: 'intermittent', p: 0.12 + r() * 0.3, size: 1 + Math.floor(r() * 5) });
  return skus;
}
function meanOf(s) { return s.kind === 'smooth' ? s.mean : s.p * s.size; }
function demand(r, s, dow) {
  if (s.kind === 'intermittent') return r() < s.p ? 1 + poisson(r, s.size - 1) : 0;
  const m = s.mean * WEEK[dow];
  const shape = m / (s.phi - 1 + 1e-9);
  return poisson(r, s.phi <= 1.0001 ? m : gamma(r, shape) * (m / shape));
}

// Old rule (v0.1.0): at/below minimum -> order (lead + cover) x 14-day average - on hand, else 2 x min - on hand.
export function naive(hist, onHand, minQty, cover) {
  if (onHand > minQty) return 0;
  const last = hist.slice(-14);
  const avg = last.reduce((a, b) => a + b.qty, 0) / 14;
  const need = (LEAD + cover) * avg - onHand;
  return need > 0 ? Math.ceil(need) : Math.max(0, minQty * 2 - onHand);
}
// New rule: at/below minimum or stock-out risk within the lead time > 1 - service -> order up to the service quantile.
export function model(hist, onHand, minQty, cover, service, todayDow) {
  const h = hist.slice(-28);
  const fit = fitDemand(h.map((d) => d.qty), h.map((d) => d.dow));
  const risky = fit.kind !== 'none' && stockoutProbability(fit, onHand, todayDow, LEAD) > 1 - service;
  if (onHand > minQty && !risky) return 0;
  const need = fit.kind === 'none' ? 0 : orderUpTo(fit, todayDow, LEAD + cover, service) - onHand;
  return need > 0 ? Math.ceil(need) : Math.max(0, minQty * 2 - onHand);
}

export function run(policy, { seed = SEED, evalDays = EVAL_DAYS } = {}) {
  const SEED_ = seed;
  const shop = makeShop(SEED_);
  let demanded = 0;
  let sold = 0;
  let stockoutDays = 0;
  let skuDays = 0;
  let invDays = 0; // on-hand at close, in days of that SKU's mean demand
  let orders = 0;
  shop.forEach((s, i) => {
    const r = rng(SEED_ * 1000 + i + 1); // same demand path for every policy
    const m = meanOf(s);
    const minQty = Math.max(1, Math.ceil(m * LEAD));
    let onHand = Math.ceil(m * 10);
    const pipeline = new Map();
    const hist = [];
    for (let t = 0; t < WARMUP + evalDays; t += 1) {
      const dow = t % 7;
      onHand += pipeline.get(t) ?? 0;
      pipeline.delete(t);
      if (t > 0 && pipeline.size === 0) {
        const q = policy(hist, onHand, minQty, (t - 1 + 7) % 7);
        if (q > 0) { pipeline.set(t + LEAD, q); if (t >= WARMUP) orders += 1; }
      }
      const d = demand(r, s, dow);
      const q = Math.min(d, onHand);
      onHand -= q;
      hist.push({ qty: q, dow });
      if (t >= WARMUP) {
        demanded += d;
        sold += q;
        skuDays += 1;
        if (d > q) stockoutDays += 1;
        invDays += m > 0 ? onHand / m : 0;
      }
    }
  });
  return { fill: sold / demanded, stockoutPct: (100 * stockoutDays) / skuDays, invDays: invDays / skuDays, orders };
}

function main() {
const rows = [];
for (const cover of [7, 10, 14]) rows.push([`old rule, cover ${cover} d`, run((h, o, m, dow) => naive(h, o, m, cover))]);
for (const [cover, sl] of [[7, 0.9], [7, 0.95], [7, 0.98]]) rows.push([`model, cover ${cover} d, service ${sl}`, run((h, o, m, dow) => model(h, o, m, cover, sl, (dow + 1) % 7))]);
console.log(`45 SKUs (30 daily sellers, 15 slow), lead time ${LEAD} d, ${EVAL_DAYS} days after a ${WARMUP}-day warm-up, seed ${SEED}\n`);
console.log('| Policy | Fill rate | SKU-days sold out | Avg stock (days of demand) | Orders |');
console.log('|---|---|---|---|---|');
for (const [name, x] of rows) console.log(`| ${name} | ${(x.fill * 100).toFixed(1)}% | ${x.stockoutPct.toFixed(1)}% | ${x.invDays.toFixed(1)} | ${x.orders} |`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
