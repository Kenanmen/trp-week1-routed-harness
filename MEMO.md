# Memo: should Copperline route its Pi sessions?

To: VP of Engineering, Copperline · From: Kenan · Date: 12 December 2026

DRAFT, 12 December, ~11:15 UTC. Written only from RESULTS.md, after all 15 counted runs.

**Recommendation:** Do not turn routing on for the team yet. On 5 held-out tasks it cost the same as the strong model alone ($1.35 against $1.34) and passed one task fewer, so each success cost $0.67 against $0.45.

**What we already know from A and B (5 tasks, one run each):**
- **Cost.** The cheap model (Nemotron) cost about 9 times less per task than the strong one (Gemini Flash-Lite): $0.031 against $0.268 on average, and less on every task.
- **Tasks passed.** The cheap model passed 1 task and the strong one passed 3. A one-task difference is noise at this size.
- **The case for routing.** One task (fusesoc) passed on the cheap model for $0.015, against $0.22 on the strong one.
- **Where routing cannot help.** Two tasks failed on both, and the strong model spent $0.58 on one of those failures.

**What routing saved and what it cost:**
- **Saved:** on hermes, routing spent $0.25 where the strong model spent $0.58; both failed, because the task is underspecified. On copier both passed, and routing was slightly cheaper ($0.151 against $0.165).
- **Cost:** on pyinfra, routing failed a task the strong model solved, and spent 2.5 times more ($0.37 against $0.15). The agent looped after its last edit until the 50-minute timeout, and nothing in the plugin ends such a loop. On ytmusicapi it spent $0.36 against $0.23, and both failed.
- **Where the money went:** long sessions, rate-limit waits and retries after provider errors. About $0.37 of Best's $1.35 was tokens on calls that then failed. Two of the five Best runs ended on Gemini 503 "high demand" errors, and the plugin kept retrying the strong model rather than moving to the cheap one.
- **What would change the answer:** a stop rule for a looping main session, and moving to the cheap model on repeated 503s. Both are listed as known gaps and were not built before the deadline. The one clear win for the cheap model, fusesoc for $0.015, shows the savings are there when the cheap model is enough.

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
