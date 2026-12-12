# Memo: should Copperline route its Pi sessions?

To: VP of Engineering, Copperline · From: Kenan · Date: 12 December 2026

DRAFT. The recommendation is held until the Best reruns finish (after 08:00 UTC). It is written only from RESULTS.md, and the answer may well be "do not route".

**Recommendation:** _pending Best. One sentence: route, do not route, or route only for X, with the one number that decides it, for example Best's cost per passed task against A's $0.447._

**What we already know from A and B (5 tasks, one run each):**
- **Cost.** The cheap model (Nemotron) cost about 9 times less per task than the strong one (Gemini Flash-Lite): $0.031 against $0.268 on average, and less on every task.
- **Tasks passed.** The cheap model passed 1 task and the strong one passed 3. A one-task difference is noise at this size.
- **The case for routing.** One task (fusesoc) passed on the cheap model for $0.015, against $0.22 on the strong one.
- **Where routing cannot help.** Two tasks failed on both, and the strong model spent $0.58 on one of those failures.

**What routing saved and what it cost:** _pending. Best against A: tasks passed, cost per passed task, median latency and wall time. Say plainly where Best did worse._

**What the first night taught us:**
- Every run that broke on the first night was broken by the plugin, not by the model.
- **Rate limits:** the free-tier errors and how Pi reacts to their wording. Pi stops on Google's "quota exceeded" text even for a one-minute limit.
- **Model switches:** switching into Gemini needs a format fix.
- **Sub-tasks:** a sub-task with no stop rule ran 843 calls.

All of these are fixed and covered by offline tests. For a team, the lesson is to test the plugin against each provider's real error formats before trusting the savings.

**What an engineer will see:**
- `/route` explains the last decisions in plain words: which model, why, and what staying would have cost.
- A receipt at the end of each task shows the model mix, the cost, the cache hit rate, and the estimated cost of staying pinned to the strong model. That last figure is labelled as an estimate, with a low and a high bound. The receipt is saved after every call, so a killed run still has one.
- Every decision is one line in `traces/*.jsonl`.

**How to turn it off:** type `/route off` in Pi, or set `COPPERLINE_ROUTING=off`. Every call is then pinned to the strong model, which is what Copperline runs today. `/route on` turns routing back on.

**What we do not know yet:**
- The overnight fixes are tested offline only.
- The stop limits for sub-tasks and the rate-limit waits are judgement calls, not tuned.
- With 5 tasks and one run each, no claim about quality is stronger than "no difference large enough to see".
