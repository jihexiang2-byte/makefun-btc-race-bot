// Adaptive multi-hour EMA trend rider with volatility-scaled stops, extension cap,
// and depth-aware position sizing for agent-fun/bars-replay/v1 (cbBTC/USDC, 1m bars).

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 60;
const SLOW_SPAN = 200;
const VOL_SPAN = 60;
const MIN_WARM_BARS = 60;
const SLOPE_LOOKBACK = 30;

const BAND_BPS = 15;
const MIN_SLOPE_BPS = 6;
const MAX_EXT_FAST_BPS = 50;

const BASE_HARD_STOP_BPS = 90;
const MAX_HARD_STOP_BPS = 180;
const BASE_TRAIL_ARM_BPS = 180;
const BASE_TRAIL_DROP_BPS = 100;
const MAX_TRAIL_DROP_BPS = 160;

const COOLDOWN_BARS = 15;
const MAX_IMPACT_BPS = 30n;
const BUY_MAX_SLIPPAGE_BPS = 75;
const SELL_MAX_SLIPPAGE_BPS = 150;
const GUARDRAIL_ELAPSED_MS = 23 * 3_600_000;
const GUARDRAIL_WINDOW_MS = 300_000;

interface StrategyState {
  barCount: number;
  fastEma: number | null;
  slowEma: number | null;
  volEma: number;
  prevClose: number | null;
  slowHistory: number[];
  peakValue: bigint;
  lastExitSeq: number;
  wasHeld: boolean;
  totalFills: number;
  pendingProbeId: string | null;
  probeHeld: boolean;
}

const strat: StrategyState = {
  barCount: 0,
  fastEma: null,
  slowEma: null,
  volEma: 7,
  prevClose: null,
  slowHistory: [],
  peakValue: 0n,
  lastExitSeq: -1000,
  wasHeld: false,
  totalFills: 0,
  pendingProbeId: null,
  probeHeld: false,
};

function updateIndicators(close: number): void {
  strat.barCount++;
  if (strat.fastEma === null || strat.slowEma === null) {
    strat.fastEma = close;
    strat.slowEma = close;
  } else {
    const fastAlpha = 2 / (Math.min(strat.barCount, FAST_SPAN) + 1);
    const slowAlpha = 2 / (Math.min(strat.barCount, SLOW_SPAN) + 1);
    strat.fastEma += fastAlpha * (close - strat.fastEma);
    strat.slowEma += slowAlpha * (close - strat.slowEma);
  }
  if (strat.prevClose !== null && strat.prevClose > 0) {
    const absRetBps = Math.abs((close - strat.prevClose) / strat.prevClose) * 10_000;
    const volAlpha = 2 / (Math.min(strat.barCount, VOL_SPAN) + 1);
    strat.volEma += volAlpha * (absRetBps - strat.volEma);
  }
  strat.prevClose = close;
  strat.slowHistory.push(strat.slowEma);
  if (strat.slowHistory.length > SLOPE_LOOKBACK + 1) strat.slowHistory.shift();
}

function sizeBuyNotional(state: BarsState, symbol: string, desired: bigint): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const byWeight = state.weightRoom(symbol);
  let slice = desired < byWeight ? desired : byWeight;
  if (state.cash < slice) slice = state.cash;
  if (slice < minNotional) return 0n;

  const impact = state.impactBps(symbol, slice);
  if (impact !== null && impact > MAX_IMPACT_BPS) {
    slice = (slice * MAX_IMPACT_BPS) / impact;
  }
  return slice >= minNotional ? slice : 0n;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') strat.totalFills++;
      if (strat.pendingProbeId !== null && fill.client_id === strat.pendingProbeId) {
        strat.probeHeld = fill.status === 'filled';
        strat.pendingProbeId = null;
      }
    }

    const symbol = state.hello.symbols[0]?.symbol;
    if (symbol === undefined) return [];
    const bar = batch.bars.find((b) => b.symbol === symbol);
    const held = state.positions.get(symbol);

    if (strat.wasHeld && held === undefined) {
      strat.lastExitSeq = batch.seq;
      strat.peakValue = 0n;
      strat.probeHeld = false;
    }
    strat.wasHeld = held !== undefined;

    if (bar === undefined) return [];

    const close = Number(bar.c);
    updateIndicators(close);

    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (held !== undefined && strat.probeHeld) {
      return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS }];
    }

    const orders: OrderInput[] = [];
    const indicatorsReady =
      strat.barCount >= MIN_WARM_BARS &&
      strat.slowHistory.length > SLOPE_LOOKBACK &&
      strat.fastEma !== null &&
      strat.slowEma !== null;

    if (indicatorsReady) {
      const fastEma = strat.fastEma!;
      const slowEma = strat.slowEma!;
      const diffBps = ((fastEma - slowEma) / slowEma) * 10_000;
      const prevSlow = strat.slowHistory[0]!;
      const slopeBps = ((slowEma - prevSlow) / prevSlow) * 10_000;
      const extFastBps = ((close - fastEma) / fastEma) * 10_000;

      const dynStopBps = Math.max(BASE_HARD_STOP_BPS, Math.min(MAX_HARD_STOP_BPS, Math.round(strat.volEma * 15)));
      const dynTrailArmBps = Math.max(BASE_TRAIL_ARM_BPS, Math.round(strat.volEma * 28));
      const dynTrailDropBps = Math.max(BASE_TRAIL_DROP_BPS, Math.min(MAX_TRAIL_DROP_BPS, Math.round(strat.volEma * 16)));

      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        if (value > strat.peakValue) strat.peakValue = value;
        const costNum = Number(held.cost);
        const valNum = Number(value);
        const peakNum = Number(strat.peakValue);
        const retBps = costNum > 0 ? ((valNum - costNum) * 10_000) / costNum : 0;
        const peakRetBps = costNum > 0 ? ((peakNum - costNum) * 10_000) / costNum : 0;
        const ddBps = peakNum > 0 ? ((peakNum - valNum) * 10_000) / peakNum : 0;

        const exitTrend = diffBps < -BAND_BPS;
        const exitTrail = peakRetBps >= dynTrailArmBps && ddBps >= dynTrailDropBps;
        const exitStop = retBps <= -dynStopBps;

        if (exitTrend || exitTrail || exitStop) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
        }
      } else if (state.positions.size < state.hello.caps.max_open_positions) {
        if (
          batch.seq - strat.lastExitSeq >= COOLDOWN_BARS &&
          diffBps > BAND_BPS &&
          slopeBps >= MIN_SLOPE_BPS &&
          extFastBps <= MAX_EXT_FAST_BPS &&
          close > slowEma
        ) {
          const fullTarget = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
          const slice = sizeBuyNotional(state, symbol, fullTarget);
          if (slice >= minNotional) {
            strat.peakValue = 0n;
            const buy: BuyInput = { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS };
            orders.push(buy);
          }
        }
      }
    }

    if (orders.length === 0 && strat.totalFills === 0 && strat.pendingProbeId === null && held === undefined) {
      const stepMs = state.hello.bar_interval === '1m' ? 60_000 : state.hello.bar_interval === '1h' ? 3_600_000 : 86_400_000;
      const scoredStartMs = state.hello.first_close_ms + state.warmupBars * stepMs;
      const elapsedMs = batch.t - scoredStartMs;
      if (elapsedMs >= GUARDRAIL_ELAPSED_MS && elapsedMs < GUARDRAIL_ELAPSED_MS + GUARDRAIL_WINDOW_MS) {
        const probeSlice = sizeBuyNotional(state, symbol, minNotional * 2n);
        if (probeSlice >= minNotional) {
          const clientId = state.clientId();
          strat.pendingProbeId = clientId;
          orders.push({ side: 'buy', symbol, notional_quote_units: probeSlice, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS, client_id: clientId });
        }
      }
    }

    return orders;
  },
});
