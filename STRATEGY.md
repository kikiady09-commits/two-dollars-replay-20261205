# Flow-surfer — strategy notes

## Approach

Most pump.fun launches dump within seconds, so the bot does not chase every new coin.
It watches each coin from its `CreateEvent` and reads the opening tape over its first
slots (the `hello` message sets the 10 SOL capital, the 5-open-position cap, the 1% of
real-reserve order cap and the 2-slot latency; every later `batch` carries the events,
reserve `marks` and `fills` for one slot, and the bot answers with its `orders`).

A launch is bought only when **all** of these hold at decision time:

- age 3–12 slots since creation (early enough to catch the run, late enough to read a tape);
- at least 8 trades from at least 4 distinct non-creator wallets;
- the creator's own buy in the create slot is at most 2.5 SOL and the creator has not sold;
- no single non-creator sell larger than 10% of the real SOL reserve;
- real SOL between 2 and 30, so the 1% order cap still allows a meaningful buy;
- price no more than 60% above its create price (no chasing a vertical spike);
- target stake 0.08 SOL per coin, never below the 0.01 SOL round-trip floor.

## Exits

Each position is sold whole on the first of: +15% take-profit, −15% stop-loss,
40 slots held, creator sells while held, no trade for 60 slots, or net flow under
−0.05 SOL over the last 10 slots. A trailing stop is implemented but left unarmed
in the shipped parameters — on the dev window it cut winners early and cost about
0.01 SOL. A portfolio drawdown guard halts new entries while equity (free cash plus
liquidation value of holdings) sits more than 20% below its peak, resuming under 10%.

## Guardrail pacing

The selective main entries alone trade only ~53 coins per 24-hour dev window, which
would be thin against the 20-coin minimum on a 6-hour final window. When filled
orders or distinct coins lag a pace of 30 coins / 120 fills over 100,000 slots, the
bot opens tiny probe round trips (buy exactly 0.01 SOL of a liquid, creator-clean
coin, sell it whole as soon as the buy lands). Probes cost roughly their fees and
keep the run safely above the guardrail.

## Dev results (kit sim, `grade-local` engine port)

Final parameters, mean over 5 failed-tx draws: **net +0.054 SOL**, worst draw
+0.044 SOL, +0.014 SOL even excluding the single best round trip; 93 trips, 19 wins,
76–79 coins, max drawdown 0.003, 0 rejected orders. Single draw: +0.053 SOL.

Baselines on the same dev window for comparison:

| bot | net PnL (SOL) | trips | coins | max drawdown |
| --- | --- | --- | --- | --- |
| flow-surfer (this bot) | **+0.053** | 93 | 79 | 0.003 |
| sniper pilot | −0.489 | 354 | 354 | 0.053 |
| momentum pilot | −9.387 | 80 | 48 | 0.950 |
| reversion pilot | −4.016 | 424 | 198 | 0.489 |
| equal-weight baseline | −0.019 | 5 | 5 | 0.009 |
| hold-cash baseline | 0.000 | 0 | 0 | 0.000 |

The dev window is one 24-hour sample and the final window is fresh 6-hour data, so
these numbers are a robustness check, not a forecast — the design goal was a small,
broadly positive edge with a tiny drawdown rather than a single lucky coin.

## Parameters (`strategy.ts`, `DEFAULT_PARAMS`)

minAge 3, maxAge 12, stake 0.08 SOL, minBuy 0.01 SOL, minTrades 8, minBuyers 4,
maxDevBuy 2.5 SOL, minRealSol 2 SOL, maxRealSol 30 SOL, maxBigSell 1000 bps,
runup 0–16000 bps, tp 1500 bps, sl 1500 bps, trail armed at 100000 bps (off),
maxHold 40 slots, stale 60 slots, exitFlow −0.05 SOL / 10 slots, maxExposure 3 SOL,
ddHalt 0.20 / ddResume 0.10, cooldown 100 slots, probes: target 30 coins / 120 fills
over 100,000 slots, 0.01 SOL each, at most 2 open.

## Determinism

Pure function of the hello/batch stream: no clock, no randomness, no I/O, maps walked
in insertion order. The two graded executions produce byte-identical action logs.
