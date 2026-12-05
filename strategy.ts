// Flow-surfer: launch-timing bot for the agent-fun/replay/v2 pump.fun replay.
//
// Idea: most pump.fun launches dump within seconds, but the ones that run share a readable
// opening tape — in their first slots several distinct wallets buy, net SOL flows in, the
// creator has not sold, and no single seller dumps a big chunk of the reserve. This bot watches
// every coin from its CreateEvent, buys only launches whose opening tape passes that filter,
// and then gets out fast: a tight stop, a trailing stop armed on a small gain, a full take
// profit on a big run, a short maximum hold, and an immediate exit if the creator sells or the
// tape goes stale. A portfolio drawdown guard halts new entries while equity sits far below
// its peak, so a bad stretch cannot grind the 10 SOL down coin by coin.
//
// Everything is a pure function of the hello and batch stream: no clock, no randomness, no
// I/O, no unordered iteration (maps are walked in insertion order, which the batch stream
// fixes), so the two graded executions produce byte-identical action logs.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest / oldest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for; also the guardrail round-trip floor. */
  minBuyLamports: number;
  /** Opening-tape filters. */
  minTrades: number;
  minBuyers: number;
  /** Net lamports bought minus sold over the opening tape, at least this. */
  minNetFlowLamports: number;
  /** Creator's own buys in the create slot: at most this (a huge dev buy is a bundle). */
  maxDevBuy: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window (skip vertical spikes already run up). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the net flow over flowWindow slots falls below minus this many lamports. */
  flowWindow: number;
  exitFlowLamports: number;
  /** Most lamports of cost across all open positions at once (drawdown guard, sizing). */
  maxExposureLamports: number;
  /** Halt new entries while equity drawdown from its peak exceeds this fraction. */
  ddHalt: number;
  /** Resume entries once the drawdown is back under this fraction. */
  ddResume: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins holding a round trip of at
   * least 0.01 SOL each. The selective main entries alone may not reach that in a 6-hour
   * final window, so when the bot's own filled-order count or coin count lags a pace (target
   * over paceSlots of block slots), it opens tiny probe round trips: buy probeLamports of a
   * liquid coin and sell it whole as soon as the buy lands. A probe costs roughly its fees.
   */
  targetCoins: number;
  targetFills: number;
  paceSlots: number;
  probeLamports: number;
  maxProbes: number;
}

// v1 settings: small stakes, fast exits, strict opening tape. Tuned with the kit sim tools.
export const DEFAULT_PARAMS: Params = {
  minAge: 3,
  maxAge: 12,
  stakeLamports: 80_000_000,
  minBuyLamports: 10_000_000,
  minTrades: 8,
  minBuyers: 4,
  minNetFlowLamports: 0,
  maxDevBuy: 2_500_000_000,
  minRealSol: 2_000_000_000,
  maxRealSol: 30_000_000_000,
  maxBigSellBps: 1000,
  minRunupBps: 0,
  maxRunupBps: 16000,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 1500,
  slBps: 1500,
  trailArmBps: 100000,
  trailBps: 400,
  maxHold: 40,
  exitOnDevSell: true,
  staleSlots: 60,
  flowWindow: 10,
  exitFlowLamports: 50_000_000,
  maxExposureLamports: 3_000_000_000,
  ddHalt: 0.2,
  ddResume: 0.1,
  cooldownSlots: 100,
  targetCoins: 30,
  targetFills: 120,
  paceSlots: 100_000,
  probeLamports: 10_000_000,
  maxProbes: 2,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  /** Slot of the first batch seen, for guardrail pacing. */
  let firstSlot: number | null = null;
  /** Equity peak (lamports) for the drawdown guard; null until the first batch. */
  let peakEquity: bigint | null = null;
  let halted = false;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          coolUntil: -1,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  /** Net lamports bought minus sold over the coin's whole opening tape so far. */
  function openingNet(c: Coin): bigint {
    return c.bought - c.soldByOthers;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      if (firstSlot === null) firstSlot = state.slot;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      const traded = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
        if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
          const c = coins.get(f.mint);
          if (c !== undefined) c.coolUntil = state.slot + P.cooldownSlots;
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Portfolio equity for the drawdown guard: free cash plus liquidation value of holdings.
      let equity = state.freeCashLamports();
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        if (mk !== undefined) equity += sellValue(pos.token_amount, mk.vq, mk.vt);
        else {
          const cv = state.curves.get(mint);
          if (cv !== undefined) equity += sellValue(pos.token_amount, cv.virtual_quote_reserves, cv.virtual_token_reserves);
        }
      }
      if (peakEquity === null || equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      if (halted ? dd < P.ddResume : dd > P.ddHalt) halted = !halted;

      // Exits first (probe positions are sold by the probe logic below, not here).
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, sellingProbe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPending(state, mint, 'sell')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sellingProbe) probes.set(mint, true);
      }

      // Entries: launches whose opening tape shows real buyers piling in.
      if (!halted) {
        let free = state.freeCashLamports() - tx * BigInt(orders.length);
        let open = state.committedPositionCount();
        let exposure = 0n;
        for (const pos of state.positions.values()) exposure += pos.cost_lamports;
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.complete) continue;
          const age = state.slot - c.createSlot;
          if (age < P.minAge) continue;
          if (age > P.maxAge) {
            c.done = true;
            continue;
          }
          if (state.slot < c.coolUntil) continue;
          if (open >= state.hello.caps.max_open_positions) break;
          if (exposure + stake > BigInt(P.maxExposureLamports)) break;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (hasPending(state, c.mint, 'buy') || state.positions.has(c.mint)) continue;
          // Opening-tape filter: creator clean, real buyers, net inflow, no big dump.
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          const rq = curve.real_quote_reserves;
          if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
          if (c.devBuy > BigInt(P.maxDevBuy)) continue;
          if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) continue;
          if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
          if (openingNet(c) < BigInt(P.minNetFlowLamports)) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
          if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = stake < maxBuy ? stake : maxBuy;
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          exposure += amount;
          open += 1;
          c.done = true;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < P.maxProbes && firstSlot !== null) {
        const pace = Math.min(1, (state.slot - firstSlot) / P.paceSlots);
        const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
        const needFills = myFills < Math.ceil(P.targetFills * pace);
        if (needCoins || needFills) {
          let free = state.freeCashLamports() - tx * BigInt(orders.length);
          const probe = BigInt(P.probeLamports);
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (probes.has(mint) || state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const c = coins.get(mint);
            if (c !== undefined && c.devSold) continue;
            // Liquid enough that the 1% cap covers the probe with margin.
            if (Number(curve.real_quote_reserves) / 1e9 < 1.5) continue;
            if (state.maxBuyLamports(mint) < probe) continue;
            if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
            if (free < probe + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: probe, max_slippage_bps: P.buySlippageBps });
            probes.set(mint, false);
            free -= probe + tx;
          }
        }
      }
      return orders;
    },
  };
}
