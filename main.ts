// stocks-race-24h-20261202-0400: a two-sleeve Donchian breakout bot for NVDAX / QQQX / SPYX / TSLAX.
//
// Idea: 1-minute tokenized-stock prices are mostly noise, and a full round trip costs about
// 42 bps in fees, slippage and pool impact, so the bot only trades when the price proves a trend
// by printing a new high over a lookback window while sitting above its slow trend average.
// Two independent sleeves trade the same four symbols at different speeds so the entry earns
// its 20-trade guardrail without churning on noise:
//   - the SLOW sleeve rides the day's main move (120-bar breakout, 15% of equity per symbol,
//     one 10% add-on while the trend extends, half sold on a tight 0.4% trailing stop);
//   - the FAST sleeve catches shorter legs (30-bar breakout, 12.5% of equity, 0.8% trail).
// Exits are a trailing stop and a stop-loss under the entry. Long only, standard library
// only (plus the vendored kit shim), no clock, no network, no files, no randomness: the
// same bars always produce the same orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// ---------------------------------------------------------------------------
// Step 1: the fixed universe and the two sleeves' parameters (all in basis points
// where a size is involved, so every size decision is exact integer math).
// ---------------------------------------------------------------------------

// Fixed iteration order: deterministic, never a hash or set order.
const SYMBOLS: readonly string[] = ["NVDAX", "QQQX", "SPYX", "TSLAX"];

interface Sleeve {
  name: string;
  lookback: number; // bars: entry needs a new high over this many closes
  trailBps: number; // full exit when the close falls this far under its peak
  halfTrailBps: number; // slow sleeve only: sell half this far under the peak (0 = off)
  weightBps: number; // entry size, share of equity
  addBps: number; // add-on size while the trend extends (0 = off)
  maxWeightBps: number; // add-ons stop once the sleeve holds this share of equity
  stopBps: number; // full exit when the close falls this far under the entry
}

const SLEEVES: readonly Sleeve[] = [
  {
    name: "slow",
    lookback: 120,
    trailBps: 120,
    halfTrailBps: 40,
    weightBps: 1500,
    addBps: 1000,
    maxWeightBps: 2500,
    stopBps: 100,
  },
  {
    name: "fast",
    lookback: 30,
    trailBps: 80,
    halfTrailBps: 0,
    weightBps: 1250,
    addBps: 0,
    maxWeightBps: 1250,
    stopBps: 80,
  },
];

// Trading only starts once every symbol has this many closes of history, and no new
// entry is opened in the last 40 bars, so a late entry is not flattened straight away.
const MIN_HISTORY_BARS = 130;
const NO_ENTRY_LAST_BARS = 40;
// A full exit blocks re-entry in the same sleeve for this many bars (no whipsaw).
const COOLDOWN_BARS = 5;
// Buys below $50 are not worth their 42 bps round trip; sells must clear $1 unless
// they empty the sleeve (the harness waives the minimum then).
const MIN_BUY_NOTIONAL_UNITS = 50_000_000n; // $50 in micro-USDC
const MAX_SLIPPAGE_BPS = 150;

// ---------------------------------------------------------------------------
// Step 2: per-symbol market state and per-sleeve position books.
//
// The harness reports one combined position per symbol, so each sleeve keeps its own
// book, reconciled from the fills of the orders it sent (matched by client id). An
// order's fill always arrives in the very next batch, so a sleeve with an order still
// unanswered is "pending" and places nothing new until the answer lands.
// ---------------------------------------------------------------------------

interface SleeveBook {
  qty: bigint; // asset units held, at the symbol's qty_scale
  entry: number; // volume-weighted entry price, dollars per unit
  peak: number; // highest close since entry, dollars per unit
  halfSold: boolean; // the tight trailing stop already sold half
  cooldown: number; // bars left before this sleeve may re-enter
  pending: string | null; // client id of the order awaiting its fill, if any
}

interface SymbolState {
  closes: number[]; // closes in dollars, oldest first, capped
  ema120: number; // slow trend average of the closes
}

const symbols = new Map<string, SymbolState>();
const books = new Map<string, SleeveBook>(); // key: symbol + "/" + sleeve name

function bookKey(symbol: string, sleeve: string): string {
  return symbol + "/" + sleeve;
}

function getBook(symbol: string, sleeve: string): SleeveBook {
  const key = bookKey(symbol, sleeve);
  let book = books.get(key);
  if (book === undefined) {
    book = { qty: 0n, entry: 0, peak: 0, halfSold: false, cooldown: 0, pending: null };
    books.set(key, book);
  }
  return book;
}

// ---------------------------------------------------------------------------
// Step 3: small exact helpers. Prices arrive as raw integers at the symbol's
// price scale; indicator math runs in dollars as floats (deterministic: the same
// inputs always give the same floats, and nothing here reads time or randomness).
// ---------------------------------------------------------------------------

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  const scale = meta === undefined ? 7 : meta.price_scale;
  return Number(raw) / 10 ** scale;
}

function maxClose(closes: readonly number[], bars: number): number {
  let hi = -Infinity;
  const start = closes.length > bars ? closes.length - bars : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i] > hi) hi = closes[i];
  }
  return hi;
}

// ---------------------------------------------------------------------------
// Step 4: reconcile the previous batch's fills into the sleeve books.
//
// A fill carries the client id of the order it answers, so each sleeve's book is
// updated from its own fills only: a buy adds its filled quantity at its fill
// price, a sell removes its filled quantity, a rejection changes nothing. The
// pending flag clears either way, because every order is answered by next batch.
// ---------------------------------------------------------------------------

function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith("_")) continue; // the harness's own closes
    const parts = fill.client_id.split("-");
    if (parts.length !== 4) continue; // not one of ours: side-seq-symbol-sleeve
    const side = parts[0];
    const symbol = parts[2];
    const sleeveName = parts[3];
    const book = getBook(symbol, sleeveName);
    if (book.pending !== fill.client_id) continue;
    book.pending = null;
    if (fill.status !== "filled") continue;
    const qty = BigInt(fill.qty);
    if (qty === 0n) continue;
    if (side === "b") {
      const fillPrice = priceOf(state, symbol, fill.price);
      const oldQty = book.qty;
      book.entry =
        oldQty === 0n
          ? fillPrice
          : (Number(oldQty) * book.entry + Number(qty) * fillPrice) / Number(oldQty + qty);
      book.qty = oldQty + qty;
      book.peak = Math.max(book.peak, fillPrice);
    } else {
      book.qty = book.qty > qty ? book.qty - qty : 0n;
      if (book.qty === 0n) {
        book.entry = 0;
        book.peak = 0;
        book.halfSold = false;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Step 5: one batch's decisions. History first, then at most one order per sleeve:
// exits before entries, buys sized in whole basis points of equity and capped by
// the cash still free inside this reply and by the harness's per-symbol weight cap,
// so an order the market would refuse is never sent. Fills of earlier batches are
// already reflected in state.cash, so no reservation carries across batches.
// ---------------------------------------------------------------------------

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(state, batch);
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;

  // History update: only bars that actually closed this minute extend the series.
  const barSymbols = new Set<string>();
  for (const bar of batch.bars) {
    barSymbols.add(bar.symbol);
    let sym = symbols.get(bar.symbol);
    if (sym === undefined) {
      sym = { closes: [], ema120: 0 };
      symbols.set(bar.symbol, sym);
    }
    const close = priceOf(state, bar.symbol, bar.c);
    sym.closes.push(close);
    if (sym.closes.length > 400) sym.closes.splice(0, sym.closes.length - 400);
    const alpha = 2 / 121;
    sym.ema120 = sym.closes.length === 1 ? close : sym.ema120 + (close - sym.ema120) * alpha;
  }

  // The last batch's orders would be rejected (after_end), so answer it empty.
  const lastSeq = state.warmupBars + 1440 - 1;
  if (state.seq >= lastSeq) return orders;

  // Cash the buys of this reply may still spend, drawn down as orders are added:
  // the buys of one reply may together spend at most the cash held when deciding,
  // and a reply's sells never fund its buys.
  let cashLeft = state.cash;

  for (const symbol of SYMBOLS) {
    if (!barSymbols.has(symbol)) continue; // no bar this minute: no decision
    const sym = symbols.get(symbol);
    if (sym === undefined || sym.closes.length < MIN_HISTORY_BARS) continue;
    const close = sym.closes[sym.closes.length - 1];
    const equity = state.equity > 0n ? state.equity : state.cash;
    const noEntry = state.seq >= state.warmupBars + 1440 - NO_ENTRY_LAST_BARS;

    for (const sleeve of SLEEVES) {
      const book = getBook(symbol, sleeve.name);
      if (book.pending !== null) continue; // awaiting last batch's fill
      if (book.qty > 0n) {
        // Holding: track the peak, then test the exits in order.
        book.peak = Math.max(book.peak, close);
        if (
          sleeve.halfTrailBps > 0 &&
          !book.halfSold &&
          close < book.peak * (1 - sleeve.halfTrailBps / 10000)
        ) {
          const half = book.qty / 2n;
          if (half > 0n) {
            const cid = `s-${state.seq}-${symbol}-${sleeve.name}`;
            orders.push({ side: "sell", symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
            book.pending = cid;
            book.halfSold = true;
            continue;
          }
        }
        if (
          close < book.peak * (1 - sleeve.trailBps / 10000) ||
          close < book.entry * (1 - sleeve.stopBps / 10000)
        ) {
          const cid = `s-${state.seq}-${symbol}-${sleeve.name}`;
          orders.push({ side: "sell", symbol, qty: book.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
          book.pending = cid;
          book.cooldown = COOLDOWN_BARS;
          continue;
        }
        // Still trending: one add-on while the sleeve is under its max weight.
        if (sleeve.addBps > 0) {
          const heldValue = state.value(symbol, book.qty);
          const maxHeld = (equity * BigInt(sleeve.maxWeightBps)) / 10000n;
          if (
            heldValue < maxHeld &&
            close >= maxClose(sym.closes, 30) &&
            close > book.entry * 1.003
          ) {
            const wanted = (equity * BigInt(sleeve.addBps)) / 10000n;
            const room = state.weightRoom(symbol);
            const spend = wanted < room ? wanted : room;
            if (spend >= MIN_BUY_NOTIONAL_UNITS && spend <= cashLeft) {
              const cid = `b-${state.seq}-${symbol}-${sleeve.name}`;
              orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
              book.pending = cid;
              cashLeft -= spend;
            }
          }
        }
      } else {
        // Flat: cool down after an exit, then enter on a confirmed breakout.
        if (book.cooldown > 0) {
          book.cooldown -= 1;
          continue;
        }
        if (noEntry) continue;
        const breakout = close >= maxClose(sym.closes, sleeve.lookback);
        if (breakout && close > sym.ema120) {
          const wanted = (equity * BigInt(sleeve.weightBps)) / 10000n;
          const room = state.weightRoom(symbol);
          const spend = wanted < room ? wanted : room;
          if (spend >= MIN_BUY_NOTIONAL_UNITS && spend <= cashLeft) {
            const cid = `b-${state.seq}-${symbol}-${sleeve.name}`;
            orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
            book.pending = cid;
            cashLeft -= spend;
          }
        }
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
