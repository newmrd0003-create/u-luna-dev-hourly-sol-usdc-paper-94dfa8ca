// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1, long/flat, deterministic).
//
// The final window is only 72 hourly bars over seven Solana assets, scored on net PnL
// against a buy-and-hold baseline, with guardrails of at least 8 trades and at most 25%
// drawdown. A plain 24-bar momentum book reacts a day late and holds too few names to
// use the weight cap, so this bot trades a faster, broader rotation instead:
//
//   - Score: every symbol is ranked by a volatility-adjusted blend of 4/9/18/36-bar log
//     returns (short horizons weighted most, each scaled by 1/sqrt(horizon), the blend
//     divided by recent hourly volatility), plus a small bonus when the close breaks the
//     trailing 18-bar high and a small penalty for an extended parabolic move (a 4-bar
//     spike far above its 18-bar trend is usually the top, not the entry).
//   - Trend filter: eligibility needs a positive score, the close at/above an EMA-style
//     trailing mean (or a strongly positive 4-bar move), and a non-negative 9-bar return
//     unless the 4-bar move is decisive. Nothing eligible means cash: sitting out a
//     falling window is how a long/flat book beats buy-and-hold.
//   - Regime sizing: market breadth (share of the universe up over 9 bars) plus the
//     median 9-bar return set the book at 4, 3 or 2 names, each just under hello's
//     weight cap, mildly tilted toward the higher scores. A broad selloff shrinks the
//     book instead of rotating full-size into the least-bad loser.
//   - Rebalance every 6 bars (first once 4 bars of history exist, or on the first
//     tradable bar after warm-up), with a 15% incumbency bonus so a held name is not
//     churned out for a marginal score gap: round trips pay fee + slippage + pool
//     impact, so turnover must earn its keep. That cadence also clears the 8-trade
//     guardrail comfortably without overtrading. Drifted weights are trimmed/topped up.
//   - Exits between rebalances, checked every bar: hard stop at -7% from cost (hourly
//     memecoin noise makes a tighter stop whipsaw more than it protects), and a
//     trailing exit once a position was up at least 5% and gives back 6% from its peak.
//     A stopped name is banned for 10 bars so a falling knife is not re-bought at once.
//   - Sells settle before buys: a rebalance that sells anything sends its buys on the
//     next bar with the proceeds in cash (a sell never funds a same-reply buy). Every
//     cap in hello is respected (open positions, orders per bar, weight, min notional),
//     with a 6% slippage bound (10% on stop exits, where getting out matters most).
//
// No clock, no randomness, no environment reads: identical bars in, identical orders out.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const MIN_HISTORY = 4;
const MAX_NAMES = 4;
const LOOKBACKS: readonly (readonly [number, number])[] = [[4, 0.4], [9, 0.3], [18, 0.2], [36, 0.1]];
const INCUMBENCY_BONUS = 1.15;
const HARD_STOP = -0.07;
const TRAIL_ARM = 1.05;
const TRAIL_GIVEBACK = 0.94;
const STOP_BAN_BARS = 10;
const BUY_SLIPPAGE_BPS = 600;
const STOP_SLIPPAGE_BPS = 1000;

/** Latest close per symbol for every batch so far (null before its first bar), indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Best value/cost ratio seen for each open position, for the trailing exit. */
const peakRatio = new Map<string, number>();
/** Symbol -> first seq it may be bought again after a stop exit. */
const bannedUntil = new Map<string, number>();
let nextRebalance = MIN_HISTORY;
/** Target weights (bps of equity) chosen on a selling rebalance bar, bought on the next bar. */
let pending: { symbol: string; bps: number }[] | null = null;

function logReturn(symbol: string, horizon: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= horizon) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - horizon];
  if (now === null || now === undefined || then === null || then === undefined || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Stdev of the last up-to-24 hourly log returns; floored so a dead-flat name cannot explode the score. */
function hourlyVol(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.min(0.05, Math.max(0.004, Math.sqrt(variance)));
}

/** Exponentially weighted trailing mean (half-life ~9 bars) of the last up-to-36 closes. */
function trendMean(symbol: string): number | null {
  const series = (closes.get(symbol) ?? []).filter((c): c is number => c !== null && c !== undefined);
  if (series.length === 0) return null;
  const window = series.slice(-36);
  let num = 0;
  let den = 0;
  for (let i = 0; i < window.length; i++) {
    const age = window.length - 1 - i;
    const w = Math.pow(0.5, age / 9);
    num += w * window[i]!;
    den += w;
  }
  return num / den;
}

/** Highest close of the 18 bars before the latest one, or null with too little history. */
function priorHigh(symbol: string): number | null {
  const series = (closes.get(symbol) ?? []).filter((c): c is number => c !== null && c !== undefined);
  if (series.length < 8) return null;
  return Math.max(...series.slice(-19, -1));
}

interface Scored { symbol: string; score: number; rankScore: number }

/** Eligible symbols, best first: positive blended momentum, trend filter passed, not stop-banned. */
function rankUniverse(state: BarsState, seq: number): Scored[] {
  const scored: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    if ((bannedUntil.get(symbol) ?? -1) > seq) continue;
    if (state.close(symbol) === null) continue;
    let blend = 0;
    let weight = 0;
    for (const [horizon, w] of LOOKBACKS) {
      const r = logReturn(symbol, horizon);
      if (r === null) continue;
      blend += (w * r) / Math.sqrt(horizon);
      weight += w;
    }
    if (weight === 0) continue;
    const vol = hourlyVol(symbol);
    let score = blend / weight / (vol + 0.006);
    const series = closes.get(symbol) ?? [];
    const last = series[series.length - 1];
    const mean = trendMean(symbol);
    const fast = logReturn(symbol, 4) ?? 0;
    const mid = logReturn(symbol, 9);
    // Breakout bonus: a fresh 18-bar high in an uptrend tends to follow through hourly.
    const high = priorHigh(symbol);
    if (last !== null && last !== undefined && high !== null && last >= high) score *= 1.12;
    // Parabolic penalty: a 4-bar spike that dwarfs the 18-bar trend is extended; fade its rank.
    const slow = logReturn(symbol, 18);
    if (slow !== null && fast > 0.09 && fast > 2.2 * Math.max(slow, 0)) score *= 0.8;
    if (score <= 0) continue;
    const inTrend = last !== null && last !== undefined && mean !== null && last >= mean * 0.995;
    if (!inTrend && fast <= 0.006) continue;
    if (mid !== null && mid < -0.01 && fast <= 0.012) continue;
    const held = state.positions.has(symbol);
    scored.push({ symbol, score, rankScore: held ? score * INCUMBENCY_BONUS : score });
  }
  scored.sort((a, b) => (b.rankScore - a.rankScore) || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

/** How many names to hold: 4 in a broad advance, fewer as breadth and the median name deteriorate. */
function slotCount(state: BarsState): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 9) ?? logReturn(symbol, 4);
    if (r !== null) rets.push(r);
  }
  const sorted = [...rets].sort((a, b) => a - b);
  const median = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)]!;
  const breadth = rets.length === 0 ? 0.5 : rets.filter((r) => r > 0).length / rets.length;
  const byRegime = median < -0.035 || breadth < 0.3 ? 2 : median < -0.012 || breadth < 0.45 ? 3 : MAX_NAMES;
  return Math.max(1, Math.min(byRegime, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar));
}

/** Target weight per chosen name in bps: near-equal, mildly tilted to score, under the weight cap. */
function targetWeights(state: BarsState, chosen: Scored[]): { symbol: string; bps: number }[] {
  if (chosen.length === 0) return [];
  const capBps = Math.min(state.hello.caps.max_weight_bps - 100, Math.floor(9600 / chosen.length));
  const avgScore = chosen.reduce((s, c) => s + c.score, 0) / chosen.length;
  return chosen.map((c) => {
    const tilt = avgScore > 0 ? 0.78 + 0.22 * (c.score / avgScore) : 1;
    const bps = Math.max(1000, Math.min(capBps, Math.round(capBps * tilt)));
    return { symbol: c.symbol, bps };
  });
}

/** Buys that move each target name toward its weight, funded from cash on hand, caps respected. */
function buysToward(state: BarsState, targets: readonly { symbol: string; bps: number }[], seq: number): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const room = state.hello.caps.max_open_positions - state.positions.size;
  const wanted: { symbol: string; amount: bigint }[] = [];
  let newNames = 0;
  for (const t of targets) {
    if ((bannedUntil.get(t.symbol) ?? -1) > seq) continue;
    const held = state.positions.get(t.symbol);
    if (held === undefined) {
      if (newNames >= room) continue;
      newNames++;
    }
    const desired = (state.equity * BigInt(t.bps)) / BPS;
    const current = held === undefined ? 0n : state.value(t.symbol, held.qty);
    let amount = desired - current;
    // Ignore dust top-ups: below 1.5% of equity the fee+impact eats the point of the trade.
    if (amount < minNotional || amount * 1000n < state.equity * 15n) continue;
    const weightRoom = (state.weightRoom(t.symbol) * 98n) / 100n;
    if (amount > weightRoom) amount = weightRoom;
    if (amount >= minNotional) wanted.push({ symbol: t.symbol, amount });
  }
  const total = wanted.reduce((s, w) => s + w.amount, 0n);
  const spendable = (state.cash * 99n) / 100n;
  const orders: BuyInput[] = [];
  for (const w of wanted) {
    const amount = total > spendable && total > 0n ? (w.amount * spendable) / total : w.amount;
    if (amount >= minNotional) {
      orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Full exits for positions that hit the hard stop or gave back too much from their peak. */
function stopExits(state: BarsState, seq: number): SellInput[] {
  const exits: SellInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.cost === 0n) continue;
    const ratio = Number(state.value(symbol, pos.qty)) / Number(pos.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);
    const hardStop = ratio - 1 <= HARD_STOP;
    const trailing = peak >= TRAIL_ARM && ratio <= peak * TRAIL_GIVEBACK;
    if (hardStop || trailing) {
      exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: STOP_SLIPPAGE_BPS });
      bannedUntil.set(symbol, seq + STOP_BAN_BARS);
      peakRatio.delete(symbol);
    }
  }
  for (const symbol of [...peakRatio.keys()]) {
    if (!state.positions.has(symbol)) peakRatio.delete(symbol);
  }
  return exits;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(MIN_HISTORY, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? null : Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const stops = stopExits(state, seq);
    const stopped = new Set(stops.map((s) => s.symbol));

    // A selling rebalance last bar left buys for this bar, now that proceeds are cash.
    if (pending !== null) {
      const targets = pending.filter((t) => !stopped.has(t.symbol));
      pending = null;
      return [...stops, ...buysToward(state, targets, seq)].slice(0, maxOrders);
    }
    if (seq < nextRebalance) {
      // Stops just emptied the book mid-cycle: pull the next look-in closer (3 bars) so a
      // rebound is not watched from cash for the rest of the 6-bar cycle.
      if (stops.length > 0 && stops.length >= state.positions.size) {
        nextRebalance = Math.min(nextRebalance, seq + 3);
      }
      return stops.slice(0, maxOrders);
    }

    const chosen = rankUniverse(state, seq)
      .filter((c) => !stopped.has(c.symbol))
      .slice(0, slotCount(state));
    const targets = targetWeights(state, chosen);
    // Flat or nearly flat: look again in 3 bars instead of waiting out the full cycle, so a
    // rebound after a cash exit is not missed for most of a day.
    nextRebalance = seq + (targets.length === 0 ? 3 : REBALANCE_EVERY);

    const targetBySymbol = new Map(targets.map((t) => [t.symbol, t.bps]));
    const sells: SellInput[] = [...stops];
    for (const [symbol, pos] of state.positions) {
      if (stopped.has(symbol)) continue;
      const bps = targetBySymbol.get(symbol);
      if (bps === undefined) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: BUY_SLIPPAGE_BPS });
        peakRatio.delete(symbol);
        continue;
      }
      // Trim a name that drifted well above target; the cash funds next bar's top-ups.
      const desired = (state.equity * BigInt(bps)) / BPS;
      const current = state.value(symbol, pos.qty);
      const excess = current - desired;
      if (current > 0n && excess * 1000n > state.equity * 25n && excess * 100n > desired * 12n) {
        const qty = (pos.qty * excess) / current;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pending = targets;
      return sells.slice(0, maxOrders) as OrderInput[];
    }
    return buysToward(state, targets, seq).slice(0, maxOrders);
  },
});
