// Trend Rider Stocks — 240-bar breakout pyramid across four xStocks.
// Buys a new 240-bar high in slices, rides the trend with a 1% trailing stop,
// exits in two parts. Long only, deterministic, no clock, no randomness.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 240;
const SLICES = 4;
const EXIT_PARTS = 2;
const STOP_BPS = 100;
const MAX_SLIP_BPS = 200;
const MIN_NOTIONAL = 1_000_000n;
const WEIGHT_BPS: Record<string, number> = { NVDAX: 4000, TSLAX: 4000, QQQX: 1000, SPYX: 1000 };

interface SymState {
  slices: number;
  peak: number;
  exitParts: number;
}

const closes = new Map<string, number[]>();
const symState = new Map<string, SymState>();

function stateFor(symbol: string): SymState {
  let st = symState.get(symbol);
  if (st === undefined) {
    st = { slices: 0, peak: 0, exitParts: 0 };
    symState.set(symbol, st);
  }
  return st;
}

function maxOf(xs: number[], from: number, to: number): number {
  let m = -Infinity;
  for (let i = from; i < to; i++) if (xs[i]! > m) m = xs[i]!;
  return m;
}

function minOf(xs: number[], from: number, to: number): number {
  let m = Infinity;
  for (let i = from; i < to; i++) if (xs[i]! < m) m = xs[i]!;
  return m;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) {
    const sym = state.symbols.get(bar.symbol);
    if (sym === undefined) continue;
    const scale = 10 ** sym.price_scale;
    let hist = closes.get(bar.symbol);
    if (hist === undefined) {
      hist = [];
      closes.set(bar.symbol, hist);
    }
    hist.push(Number(bar.c) / scale);
  }
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];
  let plannedSpend = 0n;
  const symbols = Object.keys(WEIGHT_BPS);
  for (const symbol of symbols) {
    const hist = closes.get(symbol);
    const weight = WEIGHT_BPS[symbol]!;
    if (hist === undefined || hist.length < LOOK + 1) continue;
    const n = hist.length;
    const c = hist[n - 1]!;
    const hi = maxOf(hist, n - LOOK - 1, n - 1);
    const lo = minOf(hist, n - LOOK - 1, n - 1);
    const st = stateFor(symbol);
    const held = state.positions.get(symbol);
    const qty = held === undefined ? 0n : held.qty;
    // Self-heal: the account is truth. A rejected order must never desync the
    // slice machine from the real position (flat => reset; holding with no
    // slices recorded => treat as fully built so it never pyramids on itself).
    if (qty === 0n) {
      st.slices = 0;
      st.peak = 0;
      st.exitParts = 0;
    } else if (st.slices === 0) {
      st.slices = SLICES;
      if (c > st.peak) st.peak = c;
    }
    if (qty > 0n) {
      if (c > st.peak) st.peak = c;
      const stopHit = c < lo || c < st.peak * (1 - STOP_BPS / 10000);
      if (stopHit) {
        const partsLeft = EXIT_PARTS - st.exitParts;
        const part = qty / BigInt(partsLeft);
        if (part > 0n) {
          orders.push({ side: 'sell', symbol, qty: part, max_slippage_bps: MAX_SLIP_BPS });
        }
        st.exitParts += 1;
        if (st.exitParts >= EXIT_PARTS) {
          st.slices = 0;
          st.peak = 0;
          st.exitParts = 0;
        }
      } else if (st.slices < SLICES && c > hi) {
        const slice = (state.equity * BigInt(weight)) / 10000n / BigInt(SLICES);
        const room = state.weightRoom(symbol);
        let spend = slice;
        if (spend > room) spend = room;
        const cashLeft = state.cash - plannedSpend;
        if (spend > cashLeft) spend = cashLeft;
        if (spend >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
          plannedSpend += spend;
          st.slices += 1;
        }
      }
    } else if (c > hi) {
      const slice = (state.equity * BigInt(weight)) / 10000n / BigInt(SLICES);
      const room = state.weightRoom(symbol);
      let spend = slice;
      if (spend > room) spend = room;
      const cashLeft = state.cash - plannedSpend;
      if (spend > cashLeft) spend = cashLeft;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
        plannedSpend += spend;
        st.slices = 1;
        st.peak = c;
        st.exitParts = 0;
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
