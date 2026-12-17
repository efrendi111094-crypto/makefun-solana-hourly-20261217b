// Regime Rotation — Solana hourly bars, 72h forward window.
// Beats buy-and-hold the only honest way available long-only: hold the
// strongest four of seven symbols at near-full weight while the market
// regime is risk-on, and step aside to cash (or one defensive leader)
// when it is not, so a falling window hurts the baseline, not us.
// BTC-race lessons wired in: regime gate before any entry, no buying a
// symbol stretched far above its fast average (never at the session
// high), a hard per-position stop, a trailing exit, few episodes
// (rebalance at most every 4 bars, trade only on a real target change),
// and a cooldown with halved weights after two consecutive stops.
// Deterministic: no clock, no environment, no randomness.

import { BPS, runBars, type Bar, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const WEIGHT_BPS = 2300; // 23% per name, 92% invested when risk-on
const DEFENSIVE_WEIGHT_BPS = 1200;
const REBALANCE_EVERY = 4; // bars
const STOP_RATIO = 0.93; // -7% hard stop from cost
const TRAIL_DROP = 0.9; // -10% from peak close since entry, once up 6%+
const MIN_TRADE_BPS = 350; // ignore target changes under 3.5% of equity
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;
const MAX_IMPACT_BPS = 35n;

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  fastWarm: number[];
  slowWarm: number[];
}

interface HeldInfo {
  peakClose: number;
  entryBar: number;
}

const series = new Map<string, Series>();
const heldInfo = new Map<string, HeldInfo>();
let lastRebalanceBar = -100;
let fillsSeen = 0;
let consecutiveStops = 0;
let cooldownUntilBar = -1;
let halvedUntilBar = -1;
const pendingExit = new Map<string, { wasStop: boolean; cost: bigint }>();

function emaStep(s: Series, close: number): void {
  const step = (span: number, warm: number[], value: number | null): number | null => {
    if (value !== null) return value + (2 / (span + 1)) * (close - value);
    warm.push(close);
    if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
    return null;
  };
  s.emaFast = step(8, s.fastWarm, s.emaFast);
  s.emaSlow = step(21, s.slowWarm, s.emaSlow);
}

function pushBar(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, fastWarm: [], slowWarm: [] };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  if (!(close > 0)) return;
  s.closes.push(close);
  if (s.closes.length > 240) s.closes.shift();
  emaStep(s, close);
  const h = heldInfo.get(bar.symbol);
  if (h !== undefined && close > h.peakClose) h.peakClose = close;
}

/** Return over the last `bars` closes (shorter history: what exists). */
function momentum(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n < 3) return 0;
  const back = Math.min(bars, n - 1);
  const then = s.closes[n - 1 - back];
  return then > 0 ? s.closes[n - 1] / then - 1 : 0;
}

/** Stdev of hourly log-ish returns over the last `bars` closes. */
function volatility(s: Series, bars: number): number {
  const n = s.closes.length;
  const from = Math.max(1, n - bars);
  if (n - from < 4) return 0.01;
  let mean = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    mean += s.closes[i] / s.closes[i - 1] - 1;
    count += 1;
  }
  mean /= count;
  let acc = 0;
  for (let i = from; i < n; i++) {
    const r = s.closes[i] / s.closes[i - 1] - 1 - mean;
    acc += r * r;
  }
  return Math.sqrt(acc / count);
}

interface Scored {
  symbol: string;
  score: number;
  mom12: number;
  mom24: number;
  aboveSlow: boolean;
  stretched: boolean;
  close: number;
}

function scoreAll(symbols: string[]): Scored[] {
  const out: Scored[] = [];
  for (const symbol of symbols) {
    const s = series.get(symbol);
    if (s === undefined || s.closes.length < 6) continue;
    const close = s.closes[s.closes.length - 1];
    const mom12 = momentum(s, 12);
    const mom24 = momentum(s, 24);
    const vol = volatility(s, 24);
    // Momentum per unit of chop; raw momentum still counts most.
    const score = 0.55 * mom24 + 0.45 * mom12 - 1.2 * vol;
    out.push({
      symbol,
      score,
      mom12,
      mom24,
      aboveSlow: s.emaSlow === null || close > s.emaSlow,
      stretched: s.emaFast !== null && close > s.emaFast * 1.12,
      close,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) pushBar(bar);
    const scoredBar = state.seq - state.warmupBars;

    // Loss accounting from fills of exits we sent.
    for (const f of batch.fills) {
      if (f.status === 'filled') fillsSeen += 1;
      const pend = pendingExit.get(f.client_id);
      if (pend !== undefined) {
        pendingExit.delete(f.client_id);
        if (f.status === 'filled') {
          if (pend.wasStop && BigInt(f.notional_quote_units) < pend.cost) {
            consecutiveStops += 1;
            if (consecutiveStops >= 2) {
              cooldownUntilBar = scoredBar + 8;
              halvedUntilBar = scoredBar + 24;
            }
          } else if (!pend.wasStop) {
            consecutiveStops = 0;
          }
        }
      }
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const scored = scoreAll(symbols);
    if (scored.length === 0) return [];
    const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const equity = state.equity;

    // ---- hard exits every bar: stop-loss and trailing ----
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const info = heldInfo.get(symbol);
      const s = bySymbol.get(symbol);
      const value = state.value(symbol, pos.qty);
      if (pos.cost <= 0n || value === 0n) continue;
      const ratio = Number(value) / Number(pos.cost);
      let exit = false;
      let wasStop = false;
      if (ratio <= STOP_RATIO) {
        exit = true;
        wasStop = true;
      } else if (
        info !== undefined &&
        s !== undefined &&
        info.peakClose > 0 &&
        s.close <= info.peakClose * TRAIL_DROP &&
        ratio > 1.06
      ) {
        exit = true;
      } else if (s !== undefined && !s.aboveSlow && s.mom12 < -0.03 && ratio < 1) {
        exit = true; // trend broke under water: do not ride it down
        wasStop = true;
      }
      if (!exit) continue;
      const order: SellInput = { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
      const id = state.clientId();
      orders.push({ ...order, client_id: id });
      pendingExit.set(id, { wasStop, cost: pos.cost });
      exiting.add(symbol);
      heldInfo.delete(symbol);
    }

    // ---- rotation, at most every REBALANCE_EVERY bars ----
    const due = scoredBar - lastRebalanceBar >= REBALANCE_EVERY || state.positions.size === 0;
    // Guardrail: at least 8 trades. Late in a 72h window, force activity.
    const needTrades = scoredBar >= 56 && fillsSeen + orders.length < 10;
    if (!due && !needTrades) return orders;
    lastRebalanceBar = scoredBar;

    const aboveCount = scored.filter((s) => s.aboveSlow).length;
    const medianMom24 = [...scored].sort((a, b) => a.mom24 - b.mom24)[Math.floor(scored.length / 2)].mom24;
    const riskOn = aboveCount >= Math.ceil(scored.length / 2) && medianMom24 > -0.02;
    const inCooldown = scoredBar < cooldownUntilBar;
    const weightScale = scoredBar < halvedUntilBar ? 0.5 : 1;

    const targets = new Map<string, bigint>();
    if (riskOn && !inCooldown) {
      const picks = scored.filter((s) => s.score > 0 && s.aboveSlow && !s.stretched).slice(0, TOP_N);
      for (const p of picks) {
        targets.set(p.symbol, (equity * BigInt(Math.round(WEIGHT_BPS * weightScale))) / BPS);
      }
    } else if (!inCooldown) {
      // Risk-off: only a clear defensive leader, small.
      const leader = scored[0];
      if (leader !== undefined && leader.mom12 > 0.01 && leader.aboveSlow && !leader.stretched) {
        targets.set(leader.symbol, (equity * BigInt(Math.round(DEFENSIVE_WEIGHT_BPS * weightScale))) / BPS);
      }
    }

    // Sells: held names no longer targeted, or far above target.
    for (const [symbol, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (exiting.has(symbol)) continue;
      const value = state.value(symbol, pos.qty);
      const target = targets.get(symbol) ?? 0n;
      const excess = value - target;
      const minTrade = (equity * BigInt(MIN_TRADE_BPS)) / BPS;
      if (target === 0n || excess > minTrade) {
        const sellValue = target === 0n ? value : excess;
        if (sellValue < minNotional && target !== 0n) continue;
        const qty = target === 0n ? pos.qty : (pos.qty * sellValue) / (value === 0n ? 1n : value);
        if (qty === 0n) continue;
        const id = state.clientId();
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id });
        pendingExit.set(id, { wasStop: false, cost: (pos.cost * qty) / pos.qty });
        exiting.add(symbol);
        if (target === 0n) heldInfo.delete(symbol);
      }
    }

    // Buys: targeted names below target, funded by cash on hand only
    // (sell proceeds land next bar and fund the next rebalance).
    let cash = state.cash;
    for (const [symbol, target] of targets) {
      if (orders.length >= maxOrders) break;
      if (exiting.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const value = pos === undefined ? 0n : state.value(symbol, pos.qty);
      const shortfall = target - value;
      const minTrade = (equity * BigInt(MIN_TRADE_BPS)) / BPS;
      if (shortfall <= minTrade) continue;
      let amount = shortfall;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cash) amount = cash;
      if (amount < minNotional) continue;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) {
        // Thin pool: shrink toward the impact budget instead of skipping,
        // but never below an 8%-of-equity meaningful position.
        amount = (amount * MAX_IMPACT_BPS) / impact;
        const floor = (equity * 800n) / BPS;
        if (amount < floor) amount = floor;
        if (amount > cash) amount = cash;
        if (amount < minNotional) continue;
      }
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS } as BuyInput);
      cash -= amount;
      const s = bySymbol.get(symbol);
      if (pos === undefined && s !== undefined) {
        heldInfo.set(symbol, { peakClose: s.close, entryBar: scoredBar });
      }
    }

    // Last-resort guardrail trades: small, in the strongest name only.
    if (needTrades && orders.length === 0 && scored.length > 0) {
      const leader = scored[0];
      const pos = state.positions.get(leader.symbol);
      if (pos === undefined) {
        const amount = (equity * 600n) / BPS; // 6% probe
        if (amount >= minNotional && amount <= cash && amount <= state.weightRoom(leader.symbol)) {
          orders.push({ side: 'buy', symbol: leader.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          heldInfo.set(leader.symbol, { peakClose: leader.close, entryBar: scoredBar });
        }
      } else {
        const qty = pos.qty / 4n;
        if (qty > 0n) {
          const id = state.clientId();
          orders.push({ side: 'sell', symbol: leader.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id });
          pendingExit.set(id, { wasStop: false, cost: pos.cost / 4n });
        }
      }
    }
    return orders;
  },
});
