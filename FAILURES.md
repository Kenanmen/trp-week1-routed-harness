# Failures

TEMPLATE, to be filled from the held-out runs only. Nothing below is a result yet.

Every failure of the plugin seen in the runs, each with the run it was seen in and the prediction it matches, where one fits.

## Failures seen

| # | What failed | Run (config / task id / trace file) | Matches prediction | Mechanism |
|---|---|---|---|---|
| 1 | _e.g. 429 stall: all NVIDIA keys cooling, OpenRouter free also out_ | _runs/Best/<id>/.../agent/copperline/<session>.jsonl, events `http-429`_ | _Sessions stall on rate-limit errors at the afternoon peak_ | _why it happened_ |

## Prediction outcomes

One row per prediction in PREDICTIONS.md. Use the name exactly as written there. Outcome is 1 if it happened in the held-out runs and 0 if not. `scripts/brier.ts` reads this table.

| Prediction | Outcome (1/0) | Evidence | Why it did or did not happen |
|---|---|---|---|
| Routing was off, but the cheap model still ran | ? | | |
| Cache hit rate fell to zero overnight | ? | | |
| Sessions stall on rate-limit errors at the afternoon peak | ? | | |

Brier score: _run `node --experimental-strip-types scripts/brier.ts` once every outcome is 0 or 1, and paste the line it prints._

## Failures nobody predicted
_Each one, with its run and its mechanism._
