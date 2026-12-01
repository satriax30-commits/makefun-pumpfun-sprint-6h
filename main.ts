// Ember Trail Scalper — main.ts
//
// Entrypoint for the Six-Hour Pump.fun Paper Trading Sprint. The hello
// message opens the run, then every batch hands us one slot of chain events
// and we answer with that batch of orders — entries and exits decided by
// the strategy in strategy.ts, nothing else. Deterministic by construction:
// no clock, no randomness, no network, no environment reads.
//
// The strategy in one line: buy only young coins with confirmed early flow
// (six distinct buyers, 0.30 SOL of buys, 0.20 SOL net inflow, price still
// within 1.25x of create, creator still holding), stake 0.10 SOL, and exit
// on a plan — half at +20%, the rest at +60% or on an 8% trailing drop, a
// stop-loss at -15%, a 200-slot max hold, and a fast exit when flow goes
// quiet. Fifty-two coins traded on the dev window, guardrails met with
// margin, max drawdown under 0.3%.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, EmberTrailScalper } from './strategy.ts';

const scalper = new EmberTrailScalper(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return scalper.decide(state, batch);
  },
});
