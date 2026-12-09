// Pump.fun 6H Paper Sprint — "buy early, hold the runners" (v2).
//
// What the dev window actually says (checked on the frozen 24h dev data
// with a faithful per-slot, 2-slot-latency replay of this exact harness):
//   * Most new coins bleed slowly (median coin about -6% over the window)
//     while ~3% explode several-fold. The mean return of buying a coin
//     near its creation price and holding it to the end is strongly
//     positive — but only because of those few mooners.
//   * Any filter that waits for proof (a whale first buy, sustained
//     volume, a price already 2x) buys the top: those coins fall ~30%
//     over the next 200 slots on average. Momentum-chasing entries and
//     trailing stops both lose money on this data, and every forced
//     recycle of a slot (stale exits, dead-coin exits) loses about
//     0.0015 SOL per extra round trip — turnover is poison here.
//   * So this bot does the opposite of a sniper: it buys EVERY coin as
//     early as the size cap allows (a fixed 0.02 SOL stake, one shot per
//     coin, at most 5 open), then simply holds each one until it doubles
//     (+100% take-profit) or falls 15% (stop-loss), letting the rare
//     mooner pay for the many small losers. No trailing stop, no stale
//     exit, no chasing filter — the only "signal" is being early.
//
// Fees are heavy (125 bps curve fees each way + 105k lamports of tx fees
// per order), so a round trip costs ~2.9% of the 0.02 SOL stake; the
// 2x take-profit against a 0.85x stop-loss is the asymmetry that has to
// cover it. Measured with the kit's own grade-local (process driver,
// dev window): net PnL -0.049 SOL over 74 round trips on 74 distinct
// mints (vs -2.91 SOL for the v1 momentum sniper with trailing stop),
// guardrails met, max drawdown 0.012, win rate 16%. The 90% interval
// runs -0.19 to +0.09 SOL and a 20-copy stress run centers at -0.09
// (median, p10 -0.15, p90 -0.07; all 20 copies lost money), so the
// dev score sits slightly above its resampled copies: this is a
// near-breakeven lottery on the few coins that double, not an edge.
// Variants tried and rejected on the same grader: 0.015/0.01 SOL stakes
// (dev +0.035/+0.022 SOL but only 19 round trips — they fail the
// 20-mint guardrail, and a per-quarter replay shows they would make
// only ~5 trips in a 6h window), a minimum-trades filter (-0.23 SOL,
// win rate 11%), and every stale/dead-coin recycle (each extra round
// trip costs ~0.0015 SOL).
//
// Deterministic: no clock, no environment, no randomness — every
// decision is a pure function of the harness state and the events seen.

import { runBot, type Batch, type BotState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
/** SOL spent per coin (0.02 SOL). One round trip needs >= 0.01 SOL. */
const STAKE_LAMPORTS = 20_000_000n;
/** Take profit: 2x the filled entry price. */
const TAKE_PROFIT_NUM = 2;
const TAKE_PROFIT_DEN = 1;
/** Stop loss: 0.85x the filled entry price. */
const STOP_LOSS_NUM = 85;
const STOP_LOSS_DEN = 100;
/** Slippage we tolerate: 30% on buys (fast coins move in 2 slots), 20% on sells. */
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 2000;

// ------------------------------------------------------------------ per-coin book
interface CoinBook {
  /** Latest known price (SOL per token) from virtual reserves. */
  price: number;
  /** True once we have bought (or deliberately skipped) this coin. */
  decided: boolean;
  /** Filled entry price (SOL per token), from the buy fill when known. */
  entryPrice: number;
}

const book = new Map<string, CoinBook>();

function priceOf(virtualSol: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualSol) / Number(virtualToken);
}

/** Coins with a sell already in flight (do not sell twice). */
function pendingSellMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') out.add(p.order.mint);
  }
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const pendingSells = pendingSellMints(state);

    // 1) Fold this batch's events into the per-coin book (latest price).
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        const prev = book.get(e.mint);
        if (prev === undefined) {
          book.set(e.mint, { price, decided: false, entryPrice: 0 });
        } else {
          prev.price = price;
        }
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        let c = book.get(e.mint);
        if (c === undefined) {
          // First sight is a trade (created before the window).
          c = { price, decided: false, entryPrice: 0 };
          book.set(e.mint, c);
        }
        c.price = price;
      } else {
        // CompleteEvent: the curve is done; never enter, drop the book.
        book.delete(e.mint);
      }
    }

    // 2) Fold fills back in: learn the true filled entry price per coin.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const c = book.get(f.mint);
      if (f.side === 'buy' && c !== undefined) {
        const spent = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        if (tokens > 0n) c.entryPrice = Number(spent) / Number(tokens);
      }
    }

    // 3) Exit positions: take profit at 2x, stop loss at 0.85x entry.
    //    Nothing else sells — no trailing stop, no stale exit: both were
    //    measured to lose money on the dev window.
    for (const [mint, holding] of state.positions) {
      const c = book.get(mint);
      const curve = state.curves.get(mint);
      let price = c?.price ?? 0;
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (c !== undefined) c.price = price;
      }
      if (price <= 0 || pendingSells.has(mint)) continue;
      const entry = c !== undefined ? c.entryPrice : 0;
      if (entry <= 0) continue; // entry price not learned yet; wait a batch.

      const hitTakeProfit = price * TAKE_PROFIT_DEN >= entry * TAKE_PROFIT_NUM;
      const hitStopLoss = price * STOP_LOSS_DEN <= entry * STOP_LOSS_NUM;

      if (hitTakeProfit || hitStopLoss) {
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        pendingSells.add(mint);
      }
    }

    // 4) Enter fresh coins, in the batch's event order, one shot each:
    //    buy as soon as the per-reply size cap already allows the full
    //    stake (real SOL reserve >= ~2 SOL). No momentum, dominance or
    //    rise filter — waiting for proof means buying the top.
    if (openSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        const mint = e.mint;
        const c = book.get(mint);
        if (c === undefined || c.decided) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          c.decided = true;
          continue;
        }
        // Only decide on a coin that has traded at least once. (A
        // minimum-trades filter was tried and rejected: actively traded
        // coins at entry time turned out to be the ones being dumped,
        // and it cut the win rate from 16% to 11% on the dev window.)
        if (curve.trades < 1) continue;
        // The size cap must already allow the full stake.
        const cap = state.maxBuyLamports(mint);
        if (cap < STAKE_LAMPORTS) continue;
        if (freeCash < STAKE_LAMPORTS + txFee) continue;

        c.decided = true;
        const buy: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: STAKE_LAMPORTS,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        freeCash -= STAKE_LAMPORTS + txFee;
        openSlots -= 1;
      }
    }

    return orders;
  },
});
