// Polar Night SOL Hourly Sprint bot.
// Two sleeves: (1) mean reversion after a sharp 6h drop, (2) extreme
// confirmed trend. Cash otherwise. Deterministic, no clock or random.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MR_Z = -2.0;
const MR_WEIGHT = 0.25;
const MR_TAKE = 0.015;
const STOP = 0.04;
const TREND_SCORE = 2.0;
const TREND_WEIGHT = 0.25;
const BAND = 0.04;

interface Held {
  mode: 'mr' | 'trend';
  weight: number;
  entrySeq: number;
  entryPrice: number;
  peak: number;
}

const closes = new Map<string, number[]>();
const emas = new Map<string, number>();
const held = new Map<string, Held>();
let filledTrades = 0;

function recordBars(state: BarsState, batch: Batch): Set<string> {
  const seen = new Set<string>();
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    if (!info) continue;
    const price = Number(bar.c) / 10 ** info.price_scale;
    if (!(price > 0)) continue;
    seen.add(bar.symbol);
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(price);
    closes.set(bar.symbol, hist);
    const prev = emas.get(bar.symbol);
    emas.set(bar.symbol, prev === undefined ? price : price * (2 / 25) + prev * (23 / 25));
  }
  return seen;
}

function zScore(symbol: string, lookback: number): { z: number; ret: number } | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length <= lookback) return null;
  const k = hist.length - 1;
  const ret = hist[k] / hist[k - lookback] - 1;
  const rets: number[] = [];
  for (let i = Math.max(1, k - 23); i <= k; i++) rets.push(Math.log(hist[i] / hist[i - 1]));
  if (rets.length < 3) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return { z: ret / Math.max(vol * Math.sqrt(lookback), 1e-9), ret };
}

function trendGap(symbol: string): number | null {
  const hist = closes.get(symbol);
  const ema = emas.get(symbol);
  if (!hist || ema === undefined) return null;
  return hist[hist.length - 1] / ema - 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    const seen = recordBars(state, batch);
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    const hist = seq + 1;
    if (hist < 7) return [];
    const relax = hist >= 60 && filledTrades < 8;
    const mrZ = relax ? -1.4 : MR_Z;
    const trendThr = relax ? 0.4 : TREND_SCORE;
    const entryWeight = relax ? 0.05 : MR_WEIGHT;
    const targets = new Map<string, number>();

    // Trend scores for every symbol with enough history.
    const scores = new Map<string, number>();
    const cand: Array<{ score: number; symbol: string }> = [];
    if (hist >= 13) {
      for (const symbol of state.symbols.keys()) {
        const z12 = zScore(symbol, 12);
        if (!z12) continue;
        const z24 = hist > 24 ? zScore(symbol, 24) : null;
        const score = 0.6 * z12.z + 0.4 * (z24 ? z24.z : z12.z);
        scores.set(symbol, score);
        const gap = trendGap(symbol);
        if (score > trendThr && gap !== null && gap > 0.005 && z12.ret > 0.01) {
          cand.push({ score, symbol });
        }
      }
      cand.sort((a, b) => b.score - a.score);
    }

    // Mean-reversion entries first, sharpest drop first, at most four.
    const mrNew: Array<{ z: number; symbol: string }> = [];
    for (const symbol of state.symbols.keys()) {
      if (state.positions.has(symbol) || !seen.has(symbol)) continue;
      const z6 = zScore(symbol, 6);
      const gap = trendGap(symbol);
      if (z6 && z6.z < mrZ && (hist < 13 || (gap !== null && gap > -0.05))) {
        mrNew.push({ z: z6.z, symbol });
      }
    }
    mrNew.sort((a, b) => a.z - b.z);
    for (const { symbol } of mrNew.slice(0, 4)) {
      targets.set(symbol, entryWeight);
      const h = closes.get(symbol)!;
      held.set(symbol, { mode: 'mr', weight: entryWeight, entrySeq: seq, entryPrice: h[h.length - 1], peak: h[h.length - 1] });
    }

    // Extreme-trend entries, at most two, only with a day of history.
    if (hist >= 25 || relax) {
      for (const { symbol } of cand.slice(0, 2)) {
        if (targets.has(symbol) || state.positions.has(symbol) || !seen.has(symbol)) continue;
        targets.set(symbol, relax ? 0.05 : TREND_WEIGHT);
        const h = closes.get(symbol)!;
        held.set(symbol, { mode: 'trend', weight: relax ? 0.05 : TREND_WEIGHT, entrySeq: seq, entryPrice: h[h.length - 1], peak: h[h.length - 1] });
      }
    }

    // Held positions: exit rules override, otherwise hold target weight.
    for (const symbol of state.positions.keys()) {
      const h = closes.get(symbol);
      if (!h) continue;
      const px = h[h.length - 1];
      let pos = held.get(symbol);
      if (!pos) {
        pos = { mode: 'trend', weight: TREND_WEIGHT, entrySeq: seq, entryPrice: px, peak: px };
        held.set(symbol, pos);
      }
      pos.peak = Math.max(pos.peak, px);
      const z6 = zScore(symbol, 6);
      const score = scores.get(symbol) ?? 0;
      const exit = pos.mode === 'mr'
        ? px > pos.entryPrice * (1 + MR_TAKE) || px < pos.entryPrice * (1 - STOP)
          || (z6 !== null && z6.z > 0.5) || seq - pos.entrySeq > 18
        : px < pos.entryPrice * (1 - STOP) || px < pos.peak * 0.95 || score < 0;
      if (exit) {
        targets.set(symbol, 0);
        held.delete(symbol);
      } else {
        targets.set(symbol, pos.weight);
      }
    }

    // Translate target weights into orders inside cash and weight caps.
    const equity = Number(state.equity) / 1e6;
    let cashLeft = (Number(state.cash) / 1e6) * 0.99;
    const orders: OrderInput[] = [];
    for (const [symbol, weight] of targets) {
      const pos = state.positions.get(symbol);
      const cur = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const diff = equity * Math.min(0.25, weight) - cur;
      if (weight === 0 && pos) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 1000 });
      } else if (diff > Math.max(75, BAND * equity)) {
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(diff, room, cashLeft);
        if (spend < 75) continue;
        const impact = state.impactBps(symbol, BigInt(Math.floor(spend * 1e6)));
        if (impact !== null && impact > 80n) continue;
        cashLeft -= spend;
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: 300,
        });
      } else if (diff < -Math.max(75, BAND * equity) && pos && cur > 0) {
        const frac = Math.min(1, -diff / cur);
        orders.push({
          side: 'sell', symbol,
          qty: (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n,
          max_slippage_bps: 1000,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
