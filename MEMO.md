# Memo: should Copperline route its Pi sessions?

To: VP of Engineering, Copperline · From: Kenan · Date: 12 December 2026 · Source: RESULTS.md (5 held-out tasks, one run each per configuration)

**Recommendation:** Do not turn routing on for the team yet. On 5 held-out tasks it cost the same as the strong model alone ($1.35 against $1.34) and passed one task fewer, so each success cost $0.67 against $0.45.

**The two pinned baselines:**
- The cheap model (Nemotron) cost about 9 times less than the strong one (Gemini Flash-Lite): $0.16 against $1.34 in total, and less on every task. It passed 1 task to the strong model's 3.
- One task (fusesoc) passed on the cheap model for $0.015, against $0.22 on the strong one. That is the saving routing is meant to capture.
- Two tasks failed on every configuration, so no routing could help there.

**What routing saved and what it cost:**
- **Saved:** on hermes it spent $0.25 where the strong model spent $0.58 (both failed; the task is underspecified). On copier both passed, and routing was slightly cheaper ($0.151 against $0.165).
- **Cost:** on pyinfra it failed a task the strong model solved, and spent 2.5 times more ($0.37 against $0.15). The agent looped after its last edit until the 50-minute timeout, and nothing in the plugin ends such a loop. On ytmusicapi it spent $0.36 against $0.23; both failed.
- **Where the money went:** long sessions, rate-limit waits and retries. About $0.37 of routing's $1.35 was tokens on calls that then failed. Two of the five routed runs ended on Gemini 503 "high demand" errors while the plugin kept retrying the strong model.
- **What would change the answer:** a stop rule for a looping session, and moving to the cheap model on repeated 503s. Both are known gaps, not built before the deadline.

**What an engineer will see:**
- `/route` explains the last decisions in plain words: which model, why, and what staying would have cost.
- A receipt for each task: model mix, cost, cache hit rate, and an estimate (with bounds) of the cost of staying on the strong model. It is saved after every call, so a killed run still has one.
- Every decision is one line in `traces/*.jsonl`.

**How to turn it off:** type `/route off` in Pi, or set `COPPERLINE_ROUTING=off`. Every call then goes to the strong model, which is what Copperline runs today. `/route on` turns it back on.

**Lessons and limits:**
- Every run that broke on the first night was broken by the plugin, not the model: free-tier error wording (Pi stops on Google's "quota exceeded" even for a one-minute limit), a format rule for switching into Gemini, and a sub-task with no stop rule. All were fixed; the rate-limit waits and the Gemini fix then worked in the live runs. Test a router against each provider's real errors before trusting its savings.
- The stop limits and waits are judgement calls, not tuned. With 5 tasks and one run each, no quality difference here is larger than run-to-run noise.
