# Findings nobody asked about

These are provider and platform behaviours we found in our own runs. Each one cost at least one real run, and each comes with its evidence. The attempts kept as evidence are under `runs/broken/<config>/` and `runs/superseded/Best/` (FAILURES.md, section 2).

## 1. Gemini says "quota exceeded … billing" for a one-minute limit, and Pi treats that as final
- **What happens.** On a per-minute limit, Gemini's free tier answers HTTP 429 with "You exceeded your current quota, please check your plan and billing details", plus a `retryDelay` of about 47 s. Pi 1.8.0 has a list of messages it never retries, and "quota exceeded" and "billing" are on it (`pi-ai/dist/utils/retry.js`). So a 47-second limit ends the whole task.
- **Evidence:** the A/copier attempt 1 trace (`http-429` events), FAILURES.md bug 2, and `tests/ratelimit.test.ts`, which runs Pi's own `isRetryableAssistantError` on Google's error body.

## 2. Gemini's per-day error carries a retry delay that is no use
- **What happens.** The per-day limit (`GenerateRequestsPerDayPerProjectPerModel-FreeTier`) comes with a `RetryInfo.retryDelay`. In our run it said 6,837 s, and a report on Google's developer forum shows "1s" for the same limit. A client cannot tell a per-minute limit from a per-day one by the delay. Only the `QuotaFailure.quotaId` says which it is.
- **Evidence:** the Best/hermes 1.6.0 trace (`http-429-pass`, `http-429-daily` events at call 17), FAILURES.md bug 5, and `src/rate-limit.ts` `classifyRateLimit()`.

## 3. NVIDIA's rate limit gives no hint at all
- **What happens.** NVIDIA's free API answers `{"status":429,"title":"Too Many Requests"}`, with no Retry-After header and no quota id. The timing of our runs shows a short window: calls succeed again a few seconds later. A client that backs off for a few seconds and then gives up loses the run.
- **Evidence:** the B/hermes attempt 1 and 2 traces (`http-429-pass` "unknown rate limit"), and FAILURES.md bug 4.

## 4. A switch into Gemini needs a thought signature that the other model never made
- **What happens.** Gemini 3 rejects a request whose earlier tool calls have no thought signature. Pi drops other providers' signatures, as it should, so any mid-task switch from another model into Gemini fails with HTTP 400. Google's documentation gives a dummy value for this case, but the page on switching models does not mention it.
- **Evidence:** the Best/copier attempt 1 trace (Gemini 400 at call 15), FAILURES.md bug 1, and the mock test `GEMINI_A=1 tests/integration/run.sh`.

## 5. Two held-out tasks fail for reasons no router can fix
- **hermes-webui-330.** Its tests need the `HERMES_WEBUI_SKIP_ONBOARDING` variable, which the task instruction never names, because its Interface section is empty. A and B failed the same 4 tests.
- **ytmusicapi-909.** All three configurations skipped the `PlaylistSortOrder` class that the instruction names, so the test file failed to import.
- **Evidence:** the verifier output in `runs/`, and FAILURES.md section 3.
