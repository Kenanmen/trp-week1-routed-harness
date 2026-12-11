# Memo: should Copperline route its Pi sessions?

To: VP of Engineering, Copperline · From: Kenan · Date: _after the held-out runs_

TEMPLATE. The recommendation is written only from RESULTS.md, and it may well be "do not route".

**Recommendation:** _one sentence: route / do not route / route only for X, with the one number that decides it._

**What routing saved and what it cost on these 5 tasks:** _Best vs A: tasks passed, cost per passed task (reference prices), median latency, wall time. Say plainly where Best did worse. One task is 20 points of pass rate, so small differences are noise._

**What an engineer will see:**
- `/route` explains the last decisions in plain words: which model, why, and what staying would have cost.
- A receipt at the end of each task shows the model mix, the cost, the cache hit rate and the estimated cost of staying pinned to the strong model. The receipt labels that last figure as an estimate.
- Every decision is one line in `traces/*.jsonl`.

**How to turn it off:** type `/route off` in Pi, or set `COPPERLINE_ROUTING=off`. Every call is then pinned to the strong model, which is what Copperline runs today. `/route on` turns routing back on.

**What we do not know yet:** _the biggest open risks from KNOWN_GAPS.md, in one or two lines._
