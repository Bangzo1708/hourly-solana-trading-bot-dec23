// Backtest for main.ts on the kit dev dataset, against the buy-and-hold baseline.
// Mirrors the strategy logic in main.ts parameter-for-parameter and simulates the
// harness market model: orders decided on bar k fill at bar k+1 open, moved by
// 5 bps slippage and constant-product impact 1 + a/D1 (+ a/D2), 10 bps fee,
// positions flattened at the last close. Reports the full dev window, rolling
// 72h windows (the final window's length), and the same on an inverted tape
// (returns flipped) as an up-market sanity check. Usage:
//   node backtest.mjs [kitDir] ['{"SEED_WEIGHT":0.12}']   (param overrides)

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const KIT = process.argv[2] || '/home/hatch/workspace/makefun/kit/hourly-solana-dec23/u-anhtan7d123-hourly-solana-trading-3554cf3e-kit';
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const SCALES = { FARTCOIN: 10, JITOSOL: 7, POPCAT: 11, RAY: 9, SOL: 7, WETH: 6, WIF: 10 };
const CAPITAL = 10000; // USDC
const FEE = 0.001;
const SLIP = 0.0005;

const DEFAULTS = {
  SEED_WEIGHT: 0.13, TARGET_WEIGHT: 0.15, MAX_TOTAL: 0.98, CHECK_EVERY: 12,
  EMA_SPAN: 24, TREND_BAND: 0.005, REGIME_HOURS: 18, REGIME_OFF: -0.01,
  REGIME_ON: 0.002, RISK_OFF_SCALE: 0.3, DRAWDOWN_BRAKE: 0.05,
  DEADBAND: 0.03, STOP_LOSS: -0.06,
};

let bars = {}; // symbol -> [{o,c,oDepth,cDepth}] prices in USDC, depths in USDC
for (const sym of SYMBOLS) {
  const raw = gunzipSync(readFileSync(join(KIT, 'dataset', 'bars', `${sym}.ndjson.gz`))).toString('utf8');
  bars[sym] = raw.trim().split('\n').map((line) => {
    const b = JSON.parse(line);
    const scale = 10 ** SCALES[sym];
    return {
      t: b.t, o: Number(b.o) / scale, c: Number(b.c) / scale,
      oDepth: b.o_depth.map((d) => Number(d) / 1e6),
      cDepth: b.c_depth.map((d) => Number(d) / 1e6),
    };
  });
}
const N = bars[SYMBOLS[0]].length;

function impact(amountUsdc, depths) {
  let m = 1;
  for (const d of depths) if (d > 0) m += amountUsdc / d;
  return m;
}

// ---- strategy port (keep in sync with main.ts) ----
function makeBot(P) {
  const book = new Map();
  let started = false;
  let riskOn = true;
  let peakEquity = 0;
  let ordersPlaced = 0;
  const retOver = (closes, hours) => {
    const n = closes.length;
    if (n < 2) return 0;
    const back = Math.min(hours, n - 1);
    const then = closes[n - 1 - back];
    return then > 0 ? closes[n - 1] / then - 1 : 0;
  };
  const median = (xs) => {
    const sorted = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };

  // ctx: {seq, cash, equity, positions: Map sym->{qty,cost}, closesNow: Map sym->close}
  return function decide(ctx) {
    const { seq, equity, positions, closesNow } = ctx;
    if (equity > peakEquity) peakEquity = equity;
    for (const sym of SYMBOLS) {
      let s = book.get(sym);
      if (!s) { s = { closes: [], ema: 0, onTrend: true }; book.set(sym, s); }
      const close = closesNow.get(sym);
      s.closes.push(close);
      if (s.closes.length > 96) s.closes.shift();
      const k = 2 / (P.EMA_SPAN + 1);
      s.ema = s.ema === 0 ? close : s.ema + k * (close - s.ema);
    }
    const valueOf = (sym) => (positions.get(sym)?.qty ?? 0) * closesNow.get(sym);
    const orders = [];
    let cashLeft = ctx.cash;
    const placeBuy = (symbol, wantValue) => {
      const room = Math.max(0, 0.25 * equity - valueOf(symbol));
      const amount = Math.min(Math.floor(wantValue), cashLeft, room);
      if (amount < 1) return;
      orders.push({ side: 'buy', symbol, notional: amount });
      cashLeft -= amount;
      ordersPlaced++;
    };
    const placeSell = (symbol, sellValue, currentValue) => {
      const pos = positions.get(symbol);
      if (!pos || pos.qty <= 0 || currentValue <= 0) return;
      const qty = sellValue >= currentValue * 0.98 ? pos.qty : (pos.qty * Math.floor(sellValue)) / Math.floor(currentValue);
      if (qty <= 0) return;
      orders.push({ side: 'sell', symbol, qty });
      ordersPlaced++;
    };

    if (!started) {
      started = true;
      for (const sym of SYMBOLS) placeBuy(sym, P.SEED_WEIGHT * equity);
      return orders;
    }
    for (const sym of SYMBOLS) {
      const pos = positions.get(sym);
      if (!pos || pos.qty <= 0) continue;
      const value = valueOf(sym);
      if (pos.cost > 0 && value / pos.cost - 1 <= P.STOP_LOSS) placeSell(sym, value, value);
    }
    if (orders.length > 0) return orders;

    if (seq % P.CHECK_EVERY !== 0) {
      if (ordersPlaced < 10 && seq >= 54) {
        const byRet = [...SYMBOLS].sort(
          (a, b) => retOver(book.get(b).closes, P.REGIME_HOURS) - retOver(book.get(a).closes, P.REGIME_HOURS),
        );
        const strongest = byRet[0];
        const weakestHeld = [...byRet].reverse().find((sym) => valueOf(sym) > 0.03 * equity);
        if (strongest && weakestHeld && strongest !== weakestHeld) {
          placeSell(weakestHeld, 0.03 * equity, valueOf(weakestHeld));
          placeBuy(strongest, 0.03 * equity);
        }
      }
      return orders;
    }

    const regime = median(SYMBOLS.map((sym) => retOver(book.get(sym).closes, P.REGIME_HOURS)));
    if (riskOn && regime < P.REGIME_OFF) riskOn = false;
    else if (!riskOn && regime > P.REGIME_ON) riskOn = true;

    for (const sym of SYMBOLS) {
      const s = book.get(sym);
      const last = s.closes[s.closes.length - 1];
      if (s.onTrend && last < s.ema * (1 - P.TREND_BAND)) s.onTrend = false;
      else if (!s.onTrend && last > s.ema * (1 + P.TREND_BAND)) s.onTrend = true;
    }

    let scale = riskOn ? 1 : P.RISK_OFF_SCALE;
    if (peakEquity > 0 && equity / peakEquity - 1 < -P.DRAWDOWN_BRAKE) scale *= 0.5;

    const targets = new Map();
    let targetSum = 0;
    for (const sym of SYMBOLS) {
      const w = book.get(sym).onTrend ? Math.min(0.23, P.TARGET_WEIGHT * scale) : 0;
      targets.set(sym, w);
      targetSum += w;
    }
    if (targetSum > P.MAX_TOTAL) {
      for (const sym of SYMBOLS) targets.set(sym, targets.get(sym) * (P.MAX_TOTAL / targetSum));
    }

    for (const sym of SYMBOLS) {
      const value = valueOf(sym);
      if (value <= 0) continue;
      const weight = value / equity;
      const target = targets.get(sym) ?? 0;
      if (weight - target > P.DEADBAND) placeSell(sym, (weight - target) * equity, value);
    }
    for (const sym of SYMBOLS) {
      if (orders.some((o) => o.symbol === sym)) continue;
      const weight = valueOf(sym) / equity;
      const target = targets.get(sym) ?? 0;
      if (target - weight > P.DEADBAND) placeBuy(sym, (target - weight) * equity);
    }
    return orders.slice(0, 16);
  };
}

// ---- simulator ----
function simulate(decide, start, len) {
  let cash = CAPITAL;
  const positions = new Map(); // sym -> {qty, cost}
  let trades = 0;
  let peak = CAPITAL;
  let maxDD = 0;
  const equityAt = (idx) => {
    let eq = cash;
    for (const [sym, pos] of positions) eq += pos.qty * bars[sym][idx].c;
    return eq;
  };
  for (let seq = 0; seq < len; seq++) {
    const idx = start + seq;
    const closesNow = new Map(SYMBOLS.map((s) => [s, bars[s][idx].c]));
    const equity = equityAt(idx);
    if (equity > peak) peak = equity;
    maxDD = Math.max(maxDD, 1 - equity / peak);
    const orders = decide({ seq, cash, equity, positions, closesNow });
    if (seq === len - 1) break; // last bar orders rejected (after_end)
    const next = idx + 1;
    for (const o of orders) {
      const bar = bars[o.symbol][next];
      if (o.side === 'buy') {
        const notional = Math.min(o.notional, cash);
        if (notional < 1) continue;
        const price = bar.o * (1 + SLIP) * impact(notional, bar.oDepth);
        const qty = (notional * (1 - FEE)) / price;
        const pos = positions.get(o.symbol) ?? { qty: 0, cost: 0 };
        pos.qty += qty; pos.cost += notional;
        positions.set(o.symbol, pos);
        cash -= notional;
        trades++;
      } else {
        const pos = positions.get(o.symbol);
        if (!pos || pos.qty <= 0) continue;
        const qty = Math.min(o.qty, pos.qty);
        const gross = qty * bar.o;
        const price = (bar.o * (1 - SLIP)) / impact(gross, bar.oDepth);
        const proceeds = qty * price * (1 - FEE);
        pos.cost *= 1 - qty / pos.qty;
        pos.qty -= qty;
        if (pos.qty <= 1e-12) positions.delete(o.symbol);
        cash += proceeds;
        trades++;
      }
    }
  }
  // flatten at last close
  const lastIdx = start + len - 1;
  for (const [sym, pos] of [...positions]) {
    const bar = bars[sym][lastIdx];
    const gross = pos.qty * bar.c;
    const price = (bar.c * (1 - SLIP)) / impact(gross, bar.cDepth);
    cash += pos.qty * price * (1 - FEE);
    trades++;
  }
  if (cash > peak) peak = cash;
  maxDD = Math.max(maxDD, 1 - cash / peak);
  return { pnl: cash - CAPITAL, ret: cash / CAPITAL - 1, trades, maxDD };
}

function baselineDecide() {
  let done = false;
  return ({ cash }) => {
    if (done) return [];
    done = true;
    const slice = Math.min(cash / SYMBOLS.length, 0.25 * CAPITAL);
    return SYMBOLS.map((symbol) => ({ side: 'buy', symbol, notional: slice }));
  };
}

function evaluate(P) {
  const full = simulate(makeBot(P), 0, N);
  const fullBase = simulate(baselineDecide(), 0, N);
  const wins = [];
  let guardrailFails = 0;
  for (let start = 0; start + 72 <= N; start++) {
    const s = simulate(makeBot(P), start, 72);
    const b = simulate(baselineDecide(), start, 72);
    wins.push({ start, diff: s.ret - b.ret, sRet: s.ret, bRet: b.ret, trades: s.trades, maxDD: s.maxDD });
    if (s.trades < 8 || s.maxDD > 0.25) guardrailFails++;
  }
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const sortedDiff = [...wins.map((w) => w.diff)].sort((a, b) => a - b);
  return {
    wins,
    summary: {
      fullStrat: pct(full.ret), fullBase: pct(fullBase.ret), fullDiff: pct(full.ret - fullBase.ret),
      fullStratPnlUsd: full.pnl.toFixed(2), fullBasePnlUsd: fullBase.pnl.toFixed(2),
      fullTrades: full.trades, fullMaxDD: pct(full.maxDD),
      rollWindows: wins.length,
      rollWinRate: pct(wins.filter((w) => w.diff > 0).length / wins.length),
      rollAvgDiff: pct(avg(wins.map((w) => w.diff))),
      rollMedianDiff: pct(sortedDiff[Math.floor(sortedDiff.length / 2)]),
      rollAvgStrat: pct(avg(wins.map((w) => w.sRet))),
      rollAvgBase: pct(avg(wins.map((w) => w.bRet))),
      rollAvgTrades: avg(wins.map((w) => w.trades)).toFixed(1),
      rollMinTrades: Math.min(...wins.map((w) => w.trades)),
      rollWorstDD: pct(Math.max(...wins.map((w) => w.maxDD))),
      rollAvgDD: pct(avg(wins.map((w) => w.maxDD))),
      guardrailFails,
    },
  };
}

const P = { ...DEFAULTS, ...(process.argv[3] ? JSON.parse(process.argv[3]) : {}) };
console.log(`dataset bars: ${N} per symbol, capital $${CAPITAL}`);
console.log('params:', JSON.stringify(P));
const r = evaluate(P);
console.log('DEV TAPE:', JSON.stringify(r.summary, null, 2));
console.log('rolling 72h diffs (pp):', r.wins.map((w) => (w.diff * 100).toFixed(2)).join(' '));

// Inverted tape: p' = p0^2 / p flips every return's sign — an up-market sanity check.
const original = bars;
bars = {};
for (const sym of SYMBOLS) {
  const p0 = original[sym][0].o;
  bars[sym] = original[sym].map((b) => ({ ...b, o: (p0 * p0) / b.o, c: (p0 * p0) / b.c }));
}
const inv = evaluate(P);
console.log('INVERTED TAPE (up-market sanity):', JSON.stringify(inv.summary, null, 2));
bars = original;
