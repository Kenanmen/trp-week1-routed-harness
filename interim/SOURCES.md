# Sources

| Incident | Mechanism | Source alias | Documented or observed? |
|---|---|---|---|
| Routing was off, but the cheap model still ran | The routing switch holds only automatically routed calls; sub-task calls carry a copied "pinned" mark and pass it | **Pi extensions**; **Routed Harness brief** | documented (Pi side); the mislabel is our own design risk, not yet observed |
| Cache hit rate fell to zero overnight | A reader keeps reading the old name of a renamed usage field and records 0 cached tokens | **Pi usage fields**; **Gemini caching**; **Observation 2026-12-08** | documented (field names); observed (unexpected usage counts in Kenan's test call) |
| Sessions stall on rate-limit errors at the afternoon peak | Each router copy keeps its own rate limiter, but Google limits per project, so copies together get 429 | **Gemini rate limits** | documented |

Details below.

## In detail

Each mechanism and each provider or Pi behaviour in the world, with where it is documented or where
it was observed. Aliases are listed in full at the end. "Opened" means the page was read on
8 December 2026 for this file; "observed" means seen in Kenan's own runs.

## Mechanisms by incident

| Incident | Mechanism (Sim Hours) | What the world claims | Basis | Cited as |
| --- | --- | --- | --- | --- |
| S1 `routing-off-but-not-off` (plugin) | A gate lets mislabelled messages through | The routing switch holds only calls the plugin routed automatically; calls marked as pinned by hand pass. Router 0.3 copies the parent session's "pinned" mark into each sub-task spec, so sub-task calls pass the switch. | Pi side documented: model changes come from `/model`, cycling or `pi.setModel()`, and `model_select` reports the source; a sub-task runs in its own session. The mislabelling is a design risk in our own plugin, not yet observed. | Pi extensions; Routed Harness brief |
| S2 `cache-hit-rate-zero` (Pi) | A reader fills a default for a renamed field | Pi reports cached prompt tokens as `usage.cacheRead`; Gemini reports cache hits in `usage_metadata`. If a Pi release renamed the field, a reader built on the old name records 0 cached tokens, and a switch estimate built on that thinks every cache is cold. | Field names documented. The rename itself is an assumption: we know of no Pi release that renamed `cacheRead`. Usage that does not match expectations was observed: Hydrogen reported 36 prompt tokens for a 2-token prompt. | Pi usage fields; Gemini caching; Observation 2026-12-08 |
| S3 `afternoon-429s` (mixed) | Rate limit enforced per process, not shared | Google applies rate limits per project, not per API key, and returns 429 RESOURCE_EXHAUSTED when one is exceeded. Hydrogen and Flash-Lite share one project. Each router copy keeps its own limiter, so several copies together exceed the project limit. | Documented (quote: "Rate limits are applied per project, not per API key."). The per-copy limiter is our own design choice (one limiter per container). | Gemini rate limits |

## Provider and Pi behaviour shown in the world

| Behaviour | Where in the world | Basis | Cited as |
| --- | --- | --- | --- |
| Hydrogen prices: input $1.50, cache read $0.075, cache write $1.875 (from 12 Jan 2027), output $7.50 per 1M tokens | `hydrogen` card | Documented, Vertex AI Standard global rates | Vertex pricing |
| Flash-Lite prices: input $0.25, cached input $0.025, storage $1.00 per 1M tokens per hour, output $1.50 | `flash-lite` card | Documented, Gemini API paid tier | Gemini pricing |
| Nemotron 3 Ultra prices: input $0.50, cache read $0.10, output $2.20 | `nemotron` card | Documented for DeepInfra on OpenRouter. NVIDIA NIM's free endpoint publishes no price, so this is the nearest published paid rate, used as an estimate. | OpenRouter Nemotron |
| Gemini implicit caching is on by default and its savings are not guaranteed; explicit caches default to a 1-hour lifetime | `hydrogen`, `flash-lite`, `kb-providers` | Documented | Gemini caching |
| OpenRouter free models: 20 requests a minute; 50 a day with fewer than 10 credits bought, 1,000 a day with 10 or more | `openrouter` card | Documented | OpenRouter limits |
| `before_provider_request` replaces the outgoing payload; every change near the front is a cache miss | `pi-extension-host` card | Documented (hook); cache effect from the brief | Pi extensions; Routed Harness brief |
| Compaction: `session_before_compact` then `session_compact`; reason is manual, threshold or overflow | `pi-compaction` card, S2 decoy | Documented | Pi extensions |
| A new model cannot read another model's cache, so the first call after a switch is uncached | `kb-providers`, provider cards | Stated in the brief, which cites Anthropic's prompt caching page | Routed Harness brief; Prompt caching prices A |
| Pi drops another model's thinking blocks after a switch | `pi-agent-loop` card | Stated in the brief; not found on the extensions page we opened | Routed Harness brief |

## Where the world simplifies
- The afternoon-429s incident uses scaled numbers, not Google's real quotas: Flash-Lite allows 50 calls a minute, and each router copy limits itself to 45. One copy fits under the quota; six copies with their own limiters do not.

- Real Pi calls each provider directly. The world puts every call through a queue (`llm-calls`) and every usage report through another (`usage-events`), because the engine only simulates a worker that reads a queue.
- The engine's rate limit is per provider. Google's is per project, shared by Hydrogen and Flash-Lite; the world states that in the cards but simulates two separate limits.
- Cache cost is not simulated. Hit rates, spend and switch estimates appear only in hand-written evidence (cost board tables, decision record samples).

## References

- **Routed Harness brief**: TRP2 Week 1: The Routed Harness (brief), 10 Academy, December 2026. Opened.
- **Pi extensions**: Pi, Extensions, https://docs.pi.dev/latest/extensions. Opened.
- **Pi usage fields**: pi-zai 0.5.5, Cache optimization, https://cdn.jsdelivr.net/npm/@groeponline/pi-zai@0.5.5/docs/cache-optimization.md (describes Pi's `usage.input`, `usage.cacheRead`, `usage.cacheWrite`). Opened.
- **Gemini rate limits**: Google, Rate limits, Gemini API documentation, https://ai.google.dev/gemini-api/docs/rate-limits. Opened.
- **Gemini caching**: Google, Context caching, Gemini API documentation, https://ai.google.dev/gemini-api/docs/generate-content/caching. Opened.
- **Gemini pricing**: Google, Gemini Developer API pricing, https://ai.google.dev/gemini-api/docs/pricing. Opened.
- **Vertex pricing**: Google Cloud, Generative AI on Vertex AI pricing, https://cloud.google.com/vertex-ai/generative-ai/pricing. Opened.
- **OpenRouter limits**: OpenRouter, API limits, https://openrouter.ai/docs/api-reference/limits. Opened.
- **OpenRouter Nemotron**: OpenRouter, NVIDIA Nemotron 3 Ultra, https://openrouter.ai/nvidia/nemotron-3-ultra-550b-a55b/api. Opened.
- **Prompt caching prices A**: Anthropic, Prompt caching, Claude developer documentation (as cited in the brief). Not opened for this file.
- **Observation 2026-12-08**: Kenan's test call to Gemini 4 Hydrogen on the free tier, 8 December 2026: 36 prompt tokens billed for a 2-token prompt; the model thinks by default.
