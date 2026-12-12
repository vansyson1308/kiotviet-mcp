// Probabilistic daily demand for one product, from a short sales history.
//
// The naive "14-day average" undercounts demand three ways that matter in a
// corner shop: a sold-out day records zero sales although people wanted to buy
// (censored demand), weekends sell more than weekdays, and slow items sell in
// lumps on a few days. This module fits a small model that handles all three
// and answers in distributions, not point guesses:
//
//   1. Stock-out days. A run of zero-sales days that is very unlikely under the
//      item's own rate (probability < 1%) is treated as "sold out", left out of
//      the fit and counted, instead of dragging the average down.
//   2. Day-of-week profile. Multipliers per weekday, shrunk toward 1 when there
//      is little data, for items that sell every day.
//   3. Intermittent items. Teunter-Syntetos-Babai (TSB) smoothing of the chance
//      of a sale and the size of a sale, for items with gaps between sales.
//   4. Uncertainty. Over-dispersion is measured from the residuals and the
//      level's own estimation error is added, so demand over a horizon is a
//      negative binomial (normal for large means). Reorder points become
//      service-level quantiles, and the chance of running out is explicit.
//
// Everything here is a pure function of numbers. Days are 0 = Monday ... 6 = Sunday.

export type DemandKind = 'smooth' | 'intermittent' | 'none';

export interface DemandFit {
  readonly kind: DemandKind;
  /** Mean daily demand with the weekday effect removed. */
  readonly level: number;
  /** Seven multipliers (Monday first) with mean 1. */
  readonly weekday: readonly number[];
  /** Variance / mean of daily demand, >= 1 (1 = Poisson). */
  readonly dispersion: number;
  /** Effective number of days behind the level estimate. */
  readonly effectiveDays: number;
  /** History days treated as sold out and left out of the fit. */
  readonly censoredDays: number;
  /** History days used in the fit. */
  readonly observedDays: number;
}

export interface FitOptions {
  /** Half-life of the recency weighting, in days. */
  readonly halfLifeDays?: number;
  /** A zero-sales run less likely than this under the item's own rate counts as sold out. */
  readonly censorProbability?: number;
  /** Mean daily demand below which no weekday profile is fitted. */
  readonly minLevelForWeekday?: number;
}

export interface HorizonDemand {
  readonly mean: number;
  readonly variance: number;
}

const FLAT: readonly number[] = [1, 1, 1, 1, 1, 1, 1];
const NONE: DemandFit = { kind: 'none', level: 0, weekday: FLAT, dispersion: 1, effectiveDays: 0, censoredDays: 0, observedDays: 0 };

/** Probability of a zero day under a negative binomial with this mean and variance/mean ratio. */
function zeroProbability(mean: number, dispersion: number): number {
  if (mean <= 0) return 1;
  if (dispersion <= 1.000001) return Math.exp(-mean);
  const r = mean / (dispersion - 1);
  return Math.pow(r / (r + mean), r);
}

function weightedMean(values: readonly number[], weights: readonly number[]): number {
  let sw = 0;
  let s = 0;
  values.forEach((v, i) => {
    const w = weights[i] ?? 0;
    sw += w;
    s += w * v;
  });
  return sw > 0 ? s / sw : 0;
}

/**
 * Fit daily demand.
 * @param qty  units sold per day, oldest first
 * @param dows weekday of each day (0 = Monday)
 */
export function fitDemand(qty: readonly number[], dows: readonly number[], options: FitOptions = {}): DemandFit {
  const n = qty.length;
  if (n === 0 || dows.length !== n) return NONE;
  const halfLife = options.halfLifeDays ?? 10;
  const censorP = options.censorProbability ?? 0.01;
  const minWeekdayLevel = options.minLevelForWeekday ?? 2;
  const y = qty.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  if (y.every((v) => v === 0)) return { ...NONE, observedDays: n };

  // 1. Mark stock-out runs, re-estimating the rate without them (3 passes).
  let used = y.map(() => true);
  for (let pass = 0; pass < 3; pass += 1) {
    const kept = y.filter((_, i) => used[i]);
    const mean = kept.reduce((a, b) => a + b, 0) / Math.max(1, kept.length);
    const variance = kept.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, kept.length - 1);
    const phi = Math.min(50, Math.max(1, mean > 0 ? variance / mean : 1));
    const p0 = zeroProbability(mean, phi);
    const next = y.map(() => true);
    for (let i = 0; i < n; ) {
      if (y[i] !== 0) {
        i += 1;
        continue;
      }
      let j = i;
      while (j < n && y[j] === 0) j += 1;
      if (Math.pow(p0, j - i) < censorP) for (let k = i; k < j; k += 1) next[k] = false;
      i = j;
    }
    // Never censor everything: an item can stop selling for good.
    if (!next.some(Boolean)) break;
    used = next;
  }

  const idx = y.map((_, i) => i).filter((i) => used[i]);
  const obs = idx.map((i) => y[i] ?? 0);
  const ages = idx.map((i) => n - 1 - i);
  const weights = ages.map((a) => Math.pow(0.5, a / halfLife));
  const sw = weights.reduce((a, b) => a + b, 0);
  const effectiveDays = sw > 0 ? (sw * sw) / weights.reduce((a, b) => a + b * b, 0) : 0;
  const censoredDays = n - idx.length;
  const nonzero = obs.filter((v) => v > 0);
  if (nonzero.length === 0) return { ...NONE, censoredDays, observedDays: idx.length };

  const rawMean = obs.reduce((a, b) => a + b, 0) / obs.length;
  const adi = obs.length / nonzero.length; // average inter-demand interval

  // 3. Intermittent: TSB on "sold anything today" and "how many when it did".
  if (adi > 1.32 && rawMean < minWeekdayLevel) {
    const alpha = 0.15;
    let p = nonzero.length / obs.length;
    let z = nonzero.reduce((a, b) => a + b, 0) / nonzero.length;
    for (const v of obs) {
      p += alpha * ((v > 0 ? 1 : 0) - p);
      if (v > 0) z += alpha * (v - z);
    }
    const level = p * z;
    const z2 = nonzero.reduce((a, b) => a + b * b, 0) / nonzero.length;
    const variance = p * z2 - level * level;
    const dispersion = Math.min(50, Math.max(1, level > 0 ? variance / level : 1));
    return { kind: 'intermittent', level, weekday: FLAT, dispersion, effectiveDays, censoredDays, observedDays: idx.length };
  }

  // 2. Day-of-week profile, shrunk toward 1 (prior weight of 2 days).
  let weekday: number[] = [...FLAT];
  if (rawMean >= minWeekdayLevel && obs.length >= 14) {
    const sum = new Array<number>(7).fill(0);
    const count = new Array<number>(7).fill(0);
    idx.forEach((i, k) => {
      const d = dows[i] ?? 0;
      sum[d] = (sum[d] ?? 0) + (obs[k] ?? 0);
      count[d] = (count[d] ?? 0) + 1;
    });
    weekday = sum.map((s, d) => {
      const c = count[d] ?? 0;
      const ratio = c > 0 ? s / c / rawMean : 1;
      return (c * ratio + 2) / (c + 2);
    });
    const norm = weekday.reduce((a, b) => a + b, 0) / 7;
    weekday = weekday.map((w) => w / norm);
  }

  // Recency-weighted level of de-seasonalised demand.
  const deseason = idx.map((i, k) => (obs[k] ?? 0) / (weekday[dows[i] ?? 0] ?? 1));
  const level = weightedMean(deseason, weights);

  // Over-dispersion from residuals against the fitted mean.
  let ss = 0;
  idx.forEach((i, k) => {
    const mu = level * (weekday[dows[i] ?? 0] ?? 1);
    ss += ((obs[k] ?? 0) - mu) ** 2;
  });
  const resVar = ss / Math.max(1, obs.length - 1);
  const dispersion = Math.min(50, Math.max(1, level > 0 ? resVar / level : 1));
  return { kind: 'smooth', level, weekday, dispersion, effectiveDays, censoredDays, observedDays: idx.length };
}

/** Demand over the given upcoming days (their weekdays), with the level's estimation error added. */
export function horizonDemand(fit: DemandFit, dows: readonly number[]): HorizonDemand {
  if (fit.level <= 0 || dows.length === 0) return { mean: 0, variance: 0 };
  const mult = dows.reduce((a, d) => a + (fit.weekday[d] ?? 1), 0);
  const mean = fit.level * mult;
  const levelVar = (fit.dispersion * fit.level) / Math.max(1, fit.effectiveDays);
  return { mean, variance: fit.dispersion * mean + levelVar * mult * mult };
}

// Standard normal CDF (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7).
function normalCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

const EXACT_UP_TO = 60; // means above this use the normal approximation

/** Probability mass of a negative binomial (Poisson when variance <= mean), k = 0, 1, 2, ... */
function* pmf(d: HorizonDemand): Generator<number> {
  const { mean, variance } = d;
  if (variance <= mean * 1.000001) {
    let p = Math.exp(-mean);
    for (let k = 0; ; k += 1) {
      yield p;
      p *= mean / (k + 1);
    }
  }
  const r = (mean * mean) / (variance - mean);
  const q = mean / (r + mean);
  let p = Math.exp(r * Math.log(1 - q));
  for (let k = 0; ; k += 1) {
    yield p;
    p *= ((k + r) / (k + 1)) * q;
  }
}

/** P(demand <= x). */
export function demandCdf(d: HorizonDemand, x: number): number {
  if (x < 0) return 0;
  if (d.mean <= 0) return 1;
  if (d.mean > EXACT_UP_TO) return normalCdf((Math.floor(x) + 0.5 - d.mean) / Math.sqrt(Math.max(d.variance, d.mean)));
  let c = 0;
  let k = 0;
  for (const p of pmf(d)) {
    c += p;
    if (k >= Math.floor(x) || c >= 1 - 1e-12) break;
    k += 1;
  }
  return Math.min(1, c);
}

/** Smallest whole number of units q with P(demand <= q) >= level. */
export function demandQuantile(d: HorizonDemand, level: number): number {
  if (d.mean <= 0) return 0;
  const target = Math.min(0.9999, Math.max(0.0001, level));
  if (d.mean > EXACT_UP_TO) {
    // Bisection on the continuity-corrected normal.
    const sd = Math.sqrt(Math.max(d.variance, d.mean));
    let lo = Math.max(0, Math.floor(d.mean - 6 * sd));
    let hi = Math.ceil(d.mean + 6 * sd);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (demandCdf(d, mid) >= target) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  let c = 0;
  let k = 0;
  for (const p of pmf(d)) {
    c += p;
    if (c >= target || k > 100_000) return k;
    k += 1;
  }
  return k;
}

/** Weekdays of the `days` days that start `startOffset` days after a day whose weekday is `todayDow`. */
export function upcomingWeekdays(todayDow: number, days: number, startOffset = 1): number[] {
  return Array.from({ length: Math.max(0, days) }, (_, i) => (((todayDow + startOffset + i) % 7) + 7) % 7);
}

/** Chance that `onHand` units run out within the next `days` days (starting tomorrow). */
export function stockoutProbability(fit: DemandFit, onHand: number, todayDow: number, days: number): number {
  if (fit.level <= 0 || days <= 0) return 0;
  if (onHand <= 0) return 1;
  return 1 - demandCdf(horizonDemand(fit, upcomingWeekdays(todayDow, days)), onHand - 1);
}

/** Expected days until `onHand` runs out at the forecast rate (weekday-aware, fractional), or null with no demand. */
export function daysOfCover(fit: DemandFit, onHand: number, todayDow: number, maxDays = 365): number | null {
  if (fit.level <= 0) return null;
  let left = Math.max(0, onHand);
  for (let day = 0; day < maxDays; day += 1) {
    const need = fit.level * (fit.weekday[(todayDow + 1 + day) % 7] ?? 1);
    if (need >= left) return Math.round((day + left / need) * 10) / 10;
    left -= need;
  }
  return maxDays;
}

/** Order-up-to quantity so that demand over `days` days is covered with probability `serviceLevel`. */
export function orderUpTo(fit: DemandFit, todayDow: number, days: number, serviceLevel: number): number {
  return demandQuantile(horizonDemand(fit, upcomingWeekdays(todayDow, days)), serviceLevel);
}

/** Monday-first weekday of a YYYY-MM-DD date. */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return (new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay() + 6) % 7;
}

export const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
