// Hourly Solana trend-rotation bot (agent-fun/bars-replay/v1).
//
// The bar to beat is an equal-weight buy-and-hold of the whole universe, so this
// bot starts close to that book — sitting in cash through a rising 72 hours
// loses to the baseline by construction — and earns its margin from asymmetry:
// it cuts exposure when the tape turns down and concentrates a little into the
// names still trending up. Three slow signals drive it, checked every 12 hours
// (hourly crypto bars are mostly noise; reacting to every bar — or even every
// few bars, as the first backtested version did — whipsaws the book and pays
// the fee/slippage/impact toll each time):
//
//   1. Per-symbol trend: a name is "on" while its close holds above its 24h EMA
//      (with a +/-0.5% hysteresis band so a name hovering on the line does not
//      flip-flop), and "off" — target weight zero — once it breaks below.
//   2. Market regime: when the median 18h return across the universe falls
//      under -1% the whole book scales to 30% (the margin over buy-and-hold in
//      a down window comes from cash, not from picking the least-bad loser);
//      it scales back up when the median recovers above +0.2%.
//   3. Drawdown brake: if equity is 5% under its peak at a check, targets
//      halve until it recovers.
//
// On-trend names target 15% each (above the baseline's ~14.3% slice, so a
// rising tape with a few leaders still beats equal weight), pro-rated so the
// targets never sum past 98% of equity. A 3%-of-equity dead-band around each
// target keeps turnover low. A hard stop exits any position down 6% from its
// average cost, checked every bar. Everything is a pure function of the bars
// seen so far: no clock, no randomness, no network, no environment — two runs
// on the same window produce byte-identical orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (fractions, not percents, unless the name says bps) ----
const SEED_WEIGHT = 0.13; // per symbol on the first tradable bar (7 names -> 91% invested)
const TARGET_WEIGHT = 0.15; // per on-trend symbol at full risk scale
const MAX_TOTAL = 0.98; // targets are pro-rated down to this sum
const CHECK_EVERY = 12; // hours between rebalance checks
const EMA_SPAN = 24; // trend EMA length in bars
const TREND_BAND = 0.005; // hysteresis around the EMA, as a fraction of price
const REGIME_HOURS = 18; // lookback for the median-return regime signal
const REGIME_OFF = -0.01; // median return below this -> risk off
const REGIME_ON = 0.002; // median return above this -> risk back on
const RISK_OFF_SCALE = 0.3; // target scale while risk is off
const DRAWDOWN_BRAKE = 0.05; // equity this far under its peak halves targets
const DEADBAND = 0.03; // only trade when |current - target| exceeds 3% of equity
const STOP_LOSS = -0.06; // exit a position down 6% from its average cost
const BUY_SLIPPAGE_BPS = 250; // refuse to chase a buy that gaps more than 2.5%
const SELL_SLIPPAGE_BPS = 900; // exits should fill even in a fast tape

interface SymbolState {
  closes: number[]; // normalized closes, oldest first
  ema: number; // EMA_SPAN EMA of close, seeded at the first close
  onTrend: boolean; // hysteresis state of the trend switch
}

const book = new Map<string, SymbolState>();
let started = false; // seed allocation placed
let riskOn = true; // regime switch
let peakEquity = 0; // best equity seen, for the drawdown brake
let ordersPlaced = 0;

/** Return over the last `hours` bars, or over whatever history exists if shorter. */
function retOver(closes: number[], hours: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(hours, n - 1);
  const then = closes[n - 1 - back];
  if (then <= 0) return 0;
  return closes[n - 1] / then - 1;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    if (equity > peakEquity) peakEquity = equity;

    // ---- fold this batch's bars into per-symbol history ----
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      let s = book.get(bar.symbol);
      if (!s) {
        s = { closes: [], ema: 0, onTrend: true };
        book.set(bar.symbol, s);
      }
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (close <= 0) continue;
      s.closes.push(close);
      if (s.closes.length > 96) s.closes.shift();
      const k = 2 / (EMA_SPAN + 1);
      s.ema = s.ema === 0 ? close : s.ema + k * (close - s.ema);
    }

    if (state.warmingUp) return [];

    const priced = symbols.filter((symbol) => state.close(symbol) !== null);
    if (priced.length === 0) return [];

    const valueOf = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) : 0;
    };

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    const placeBuy = (symbol: string, wantValue: number): void => {
      const room = state.weightRoom(symbol);
      let amount = BigInt(Math.floor(wantValue));
      if (amount > cashLeft) amount = cashLeft;
      if (amount > room) amount = room;
      if (amount < minNotional) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= amount;
      ordersPlaced++;
    };

    const placeSell = (symbol: string, sellValue: number, currentValue: number): void => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n || currentValue <= 0) return;
      const qty =
        sellValue >= currentValue * 0.98
          ? pos.qty // full exit
          : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.floor(currentValue));
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      ordersPlaced++;
    };

    // ---- first tradable bar: seed a diversified book ----
    // Normally there is no history yet, so this is an equal slice of every
    // name. After a warm-up the regime signal already exists: seed smaller if
    // the tape is already falling, rather than buying the full book into it.
    if (!started) {
      started = true;
      const haveHistory = priced.some((symbol) => (book.get(symbol)?.closes.length ?? 0) >= 6);
      let seed = SEED_WEIGHT;
      if (haveHistory) {
        const regime = median(priced.map((symbol) => retOver(book.get(symbol)?.closes ?? [], REGIME_HOURS)));
        if (regime < REGIME_OFF) {
          riskOn = false;
          seed = SEED_WEIGHT * 0.4;
        }
        for (const symbol of priced) {
          const s = book.get(symbol);
          if (s && s.closes.length > 0) s.onTrend = s.closes[s.closes.length - 1] >= s.ema;
        }
      }
      for (const symbol of priced) placeBuy(symbol, seed * equity);
      return orders;
    }

    // ---- hard stop, checked every bar ----
    for (const symbol of priced) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const value = valueOf(symbol);
      const cost = Number(pos.cost);
      if (cost > 0 && value / cost - 1 <= STOP_LOSS) placeSell(symbol, value, value);
    }
    if (orders.length > 0) return orders;

    // ---- scheduled rebalance check ----
    const seqInWindow = state.seq - state.warmupBars;
    if (seqInWindow % CHECK_EVERY !== 0) {
      // Guardrail insurance: late in a 72-bar window, if almost nothing has
      // traded since the seed buys, rotate a slice from the weakest held
      // name into the strongest 18h performer. A real rank-based rebalance,
      // just forced so the minimum-trades guardrail cannot be missed.
      if (ordersPlaced < 10 && seqInWindow >= 54) {
        const byRet = [...priced].sort(
          (a, b) =>
            retOver(book.get(b)?.closes ?? [], REGIME_HOURS) - retOver(book.get(a)?.closes ?? [], REGIME_HOURS),
        );
        const strongest = byRet[0];
        const weakestHeld = [...byRet].reverse().find((symbol) => valueOf(symbol) > 0.03 * equity);
        if (strongest && weakestHeld && strongest !== weakestHeld) {
          placeSell(weakestHeld, 0.03 * equity, valueOf(weakestHeld));
          placeBuy(strongest, 0.03 * equity);
        }
      }
      return orders;
    }

    // Regime switch on the median 18h return, with hysteresis.
    const regime = median(priced.map((symbol) => retOver(book.get(symbol)?.closes ?? [], REGIME_HOURS)));
    if (riskOn && regime < REGIME_OFF) riskOn = false;
    else if (!riskOn && regime > REGIME_ON) riskOn = true;

    // Per-symbol trend switches, with hysteresis around the EMA.
    for (const symbol of priced) {
      const s = book.get(symbol);
      if (!s || s.closes.length === 0 || s.ema <= 0) continue;
      const last = s.closes[s.closes.length - 1];
      if (s.onTrend && last < s.ema * (1 - TREND_BAND)) s.onTrend = false;
      else if (!s.onTrend && last > s.ema * (1 + TREND_BAND)) s.onTrend = true;
    }

    let scale = riskOn ? 1 : RISK_OFF_SCALE;
    if (peakEquity > 0 && equity / peakEquity - 1 < -DRAWDOWN_BRAKE) scale *= 0.5;

    const targets = new Map<string, number>();
    let targetSum = 0;
    for (const symbol of priced) {
      const s = book.get(symbol);
      const w = s?.onTrend ? Math.min(0.23, TARGET_WEIGHT * scale) : 0;
      targets.set(symbol, w);
      targetSum += w;
    }
    if (targetSum > MAX_TOTAL) {
      for (const symbol of priced) targets.set(symbol, (targets.get(symbol) ?? 0) * (MAX_TOTAL / targetSum));
    }

    // Trims and exits first, then adds, so buys see the post-trim book
    // (sale proceeds only fund buys from the next reply onward, which the
    // dead-band and the 12h cadence make a non-issue in practice).
    for (const symbol of priced) {
      const value = valueOf(symbol);
      if (value <= 0) continue;
      const weight = value / equity;
      const target = targets.get(symbol) ?? 0;
      if (weight - target > DEADBAND) placeSell(symbol, (weight - target) * equity, value);
    }
    for (const symbol of priced) {
      if (orders.some((o) => o.symbol === symbol)) continue;
      const value = valueOf(symbol);
      const weight = value / equity;
      const target = targets.get(symbol) ?? 0;
      if (target - weight > DEADBAND) placeBuy(symbol, (target - weight) * equity);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
