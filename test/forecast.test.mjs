import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  fitDemand, horizonDemand, demandCdf, demandQuantile, stockoutProbability, daysOfCover, orderUpTo,
  upcomingWeekdays, weekdayOf, createKiotVietMcpServer, countWords, DemoSource
} from '../dist/index.js';

const dows = (n, start = 0) => Array.from({ length: n }, (_, i) => (start + i) % 7);

test('weekdayOf: Monday is 0', () => {
  assert.equal(weekdayOf('2026-12-14'), 0); // Monday
  assert.equal(weekdayOf('2026-12-12'), 5); // Saturday
  assert.deepEqual(upcomingWeekdays(6, 3), [0, 1, 2]);
});

test('no sales means kind none, no cover limit, no reorder', () => {
  const fit = fitDemand(new Array(28).fill(0), dows(28));
  assert.equal(fit.kind, 'none');
  assert.equal(daysOfCover(fit, 5, 0), null);
  assert.equal(stockoutProbability(fit, 0, 0, 7), 0);
});

test('sold-out days are not read as zero demand (censoring)', () => {
  const steady = Array.from({ length: 28 }, (_, i) => 20 + ((i * 7) % 5) - 2);
  const withGap = steady.map((q, i) => (i >= 10 && i < 14 ? 0 : q));
  const a = fitDemand(steady, dows(28));
  const b = fitDemand(withGap, dows(28));
  assert.equal(a.censoredDays, 0);
  assert.equal(b.censoredDays, 4);
  assert.ok(Math.abs(b.level - a.level) / a.level < 0.1, `level ${b.level} vs ${a.level}`);
  // The old 14-day average would have dropped by ~4/14.
  assert.equal(b.kind, 'smooth');
});

test('weekend profile is learned', () => {
  const week = [10, 10, 10, 10, 12, 18, 16];
  const qty = dows(28).map((d) => week[d]);
  const fit = fitDemand(qty, dows(28));
  assert.ok(fit.weekday[5] > 1.25, `saturday ${fit.weekday[5]}`);
  assert.ok(fit.weekday[1] < 0.95, `tuesday ${fit.weekday[1]}`);
  const sat = horizonDemand(fit, [5]).mean;
  const tue = horizonDemand(fit, [1]).mean;
  assert.ok(sat > tue * 1.4);
});

test('lumpy slow movers are intermittent, not smooth', () => {
  const qty = new Array(28).fill(0);
  for (const i of [2, 9, 13, 20, 26]) qty[i] = 3;
  const fit = fitDemand(qty, dows(28));
  assert.equal(fit.kind, 'intermittent');
  assert.equal(fit.censoredDays, 0, 'quiet days of a slow mover are not stock-outs');
  assert.ok(fit.level > 0.3 && fit.level < 0.9, `level ${fit.level}`);
});

test('distribution: quantiles bracket the mean and cdf is monotone', () => {
  for (const d of [{ mean: 3, variance: 3 }, { mean: 12, variance: 30 }, { mean: 400, variance: 900 }]) {
    let prev = -1;
    for (let x = 0; x <= d.mean * 3; x += Math.max(1, Math.round(d.mean / 20))) {
      const c = demandCdf(d, x);
      assert.ok(c >= prev - 1e-12 && c <= 1 + 1e-12);
      prev = c;
    }
    const q10 = demandQuantile(d, 0.1);
    const q50 = demandQuantile(d, 0.5);
    const q90 = demandQuantile(d, 0.9);
    assert.ok(q10 <= q50 && q50 <= q90);
    assert.ok(Math.abs(q50 - d.mean) <= Math.sqrt(d.variance) * 0.6 + 1, `median ${q50} mean ${d.mean}`);
    assert.ok(demandCdf(d, q90) >= 0.9);
  }
  // Poisson(3): P(X<=3) = 0.6472
  assert.ok(Math.abs(demandCdf({ mean: 3, variance: 3 }, 3) - 0.6472) < 1e-3);
});

test('stock-out risk falls with stock; order-up-to rises with service level', () => {
  const qty = dows(28).map((d, i) => 10 + ((i * 3) % 7) - 3);
  const fit = fitDemand(qty, dows(28));
  let prev = 1.01;
  for (const onHand of [0, 10, 20, 30, 50, 80]) {
    const p = stockoutProbability(fit, onHand, 0, 3);
    assert.ok(p <= prev + 1e-12, `${onHand}: ${p}`);
    prev = p;
  }
  const mean = horizonDemand(fit, upcomingWeekdays(0, 7)).mean;
  const o90 = orderUpTo(fit, 0, 7, 0.9);
  const o99 = orderUpTo(fit, 0, 7, 0.99);
  assert.ok(o90 >= mean && o99 > o90, `${mean} ${o90} ${o99}`);
  const cover = daysOfCover(fit, 35, 0);
  assert.ok(cover > 2.5 && cover < 4.5, `cover ${cover}`);
});

class OneShop {
  constructor(products, history) { this.products = products; this.history = history; }
  shopName = 'Test'; currency = 'VND'; timezone = 'Asia/Ho_Chi_Minh';
  async loadSnapshot() {
    const today = '2026-12-12';
    const sales = new Map();
    for (let back = 28; back >= 0; back -= 1) {
      const d = new Date(Date.UTC(2026, 11, 12) - back * 86_400_000).toISOString().slice(0, 10);
      const day = new Map();
      for (const [sku, series] of Object.entries(this.history)) day.set(sku, { qty: back === 0 ? 0 : series[28 - back], revenue: 0 });
      sales.set(d, day);
    }
    return { today, products: this.products, sales };
  }
}

async function connect(source, options) {
  const server = createKiotVietMcpServer(source, options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

test('suggest_reorder flags an item above its minimum that will still run out', async () => {
  const fast = Array.from({ length: 28 }, (_, i) => 30 + ((i * 5) % 7) - 3);
  const source = new OneShop([
    { sku: 'A', name: 'Ice Cream Cone', unit: 'piece', barcode: null, onHand: 40, minQty: 20, price: 15000, cost: 10000 },
    { sku: 'B', name: 'Notebook', unit: 'piece', barcode: null, onHand: 40, minQty: 20, price: 15000, cost: 10000 }
  ], { A: fast, B: new Array(28).fill(1) });
  const client = await connect(source);
  const low = await client.callTool({ name: 'get_low_stock', arguments: {} });
  assert.deepEqual(low.structuredContent.items.map((i) => i.sku), [], 'neither is at its KiotViet minimum');
  const r = await client.callTool({ name: 'suggest_reorder', arguments: {} });
  const lines = r.structuredContent.lines ?? r.structuredContent.items;
  assert.deepEqual(lines.map((l) => l.sku), ['A']);
  assert.ok(lines[0].stockout_risk > 0.5);
  assert.ok(countWords(r.content[0].text) <= 35);
});

test('forecast_demand: found, ambiguous, not found', async () => {
  const client = await connect(new DemoSource('2026-09-25'));
  const milk = await client.callTool({ name: 'forecast_demand', arguments: { product: 'milk', days: 7 } });
  const f = milk.structuredContent.forecast;
  assert.equal(milk.structuredContent.status, 'found');
  assert.equal(f.sku, 'SP001');
  assert.ok(f.low_units <= f.expected_units && f.expected_units <= f.high_units);
  assert.ok(f.expected_units > 60 && f.expected_units < 120, `milk ${f.expected_units}`);
  assert.equal(f.busiest_day, 'Saturday');
  assert.ok(countWords(milk.content[0].text) <= 35);
  const amb = await client.callTool({ name: 'forecast_demand', arguments: { product: 'sauce' } });
  assert.equal(amb.structuredContent.status, 'ambiguous');
  const none = await client.callTool({ name: 'forecast_demand', arguments: { product: 'durian' } });
  assert.equal(none.structuredContent.status, 'not_found');
});

test('backtest: the model sells out less than the old rule while holding no more stock', async () => {
  const { run, naive, model } = await import('../bench/backtest.mjs');
  for (const seed of [3, 7]) {
    const old = run((h, o, m) => naive(h, o, m, 14), { seed, evalDays: 90 });
    const neu = run((h, o, m, dow) => model(h, o, m, 7, 0.9, (dow + 1) % 7), { seed, evalDays: 90 });
    assert.ok(neu.fill > old.fill, `seed ${seed}: fill ${neu.fill} vs ${old.fill}`);
    assert.ok(neu.stockoutPct < old.stockoutPct, `seed ${seed}: stock-outs ${neu.stockoutPct} vs ${old.stockoutPct}`);
    assert.ok(neu.invDays <= old.invDays * 1.05, `seed ${seed}: stock ${neu.invDays} vs ${old.invDays}`);
  }
});
