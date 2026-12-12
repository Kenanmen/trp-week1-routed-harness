// Same-model wait-and-retry for short (per-minute) rate limits.
//
// Gemini answers a per-MINUTE limit with HTTP 429 whose message says "You exceeded your current quota,
// please check your plan and billing details". Pi 1.8.0 treats "quota exceeded" / "billing" wording as
// a final error (pi-ai utils/retry.js NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN), so one per-minute
// 429 ends the whole task. The same wording is used for the per-DAY limit, and that body also carries
// a short RetryInfo.retryDelay (e.g. "1s") that does not help. So the delay alone cannot tell them
// apart: we read the QuotaFailure quotaId ("...PerMinute..." vs "...PerDay...").
//
// What this does: wraps fetch. On a 429 that is per-minute (or unknown but with a server-given delay),
// it waits the delay the provider asked for and sends the SAME request again: same model, same key,
// same body. It never changes model, so pinned A and B runs stay pinned. A per-day 429 is passed
// straight through (Pi then fails the call; in Best the router moves on). Bounded by max waits and a
// max delay from the policy.

export type RateLimitKind = "minute" | "day" | "unknown";

export interface RateLimitInfo {
	kind: RateLimitKind;
	retryDelaySeconds?: number;
	quotaIds: string[];
}

function parseDuration(s: unknown): number | undefined {
	if (typeof s !== "string") return undefined;
	const m = /^(\d+(?:\.\d+)?)s$/.exec(s.trim());
	return m ? Number(m[1]) : undefined;
}

export function classifyRateLimit(bodyText: string, retryAfterHeader?: string | null): RateLimitInfo {
	let body: any = null;
	try {
		body = JSON.parse(bodyText);
	} catch {
		body = null;
	}
	const err = Array.isArray(body) ? body[0]?.error : body?.error;
	const details: any[] = Array.isArray(err?.details) ? err.details : [];
	const quotaIds: string[] = [];
	let retryDelaySeconds: number | undefined;
	for (const d of details) {
		const type = String(d?.["@type"] ?? "");
		if (type.endsWith("google.rpc.QuotaFailure")) {
			for (const v of d.violations ?? []) if (v?.quotaId) quotaIds.push(String(v.quotaId));
		} else if (type.endsWith("google.rpc.RetryInfo")) {
			retryDelaySeconds = parseDuration(d.retryDelay);
		}
	}
	const message = String(err?.message ?? bodyText ?? "");
	if (retryDelaySeconds === undefined) {
		const m = /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
		if (m) retryDelaySeconds = Number(m[1]);
	}
	if (retryDelaySeconds === undefined && retryAfterHeader && /^\d+(\.\d+)?$/.test(retryAfterHeader.trim())) {
		retryDelaySeconds = Number(retryAfterHeader.trim());
	}
	let kind: RateLimitKind = "unknown";
	if (quotaIds.some((q) => /PerDay/i.test(q)) || /per.?day|daily/i.test(message)) kind = "day";
	else if (quotaIds.some((q) => /PerMinute/i.test(q)) || /per.?minute/i.test(message)) kind = "minute";
	return { kind, retryDelaySeconds, quotaIds };
}

export interface WaitPolicy {
	maxWaits: number;
	maxDelaySeconds: number;
	/** Waits for a bare 429 (no delay, no quota id, nothing saying per-day). Empty: pass it through. */
	bareWaitSeconds?: number[];
}

export interface WaitEvent {
	kind: RateLimitKind;
	action: "wait" | "pass-through";
	/** True when the provider gave no delay and the wait came from bare_429_wait_seconds. */
	bare?: boolean;
	maxWaits?: number;
	waitSeconds?: number;
	attempt: number;
	quotaIds: string[];
	url: string;
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
		const t = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			reject(signal?.reason ?? new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Returns a fetch that waits and resends on short 429s. `sleepMs` is injectable for tests. */
export function makeRetryingFetch(
	inner: typeof fetch,
	policy: WaitPolicy,
	onEvent: (e: WaitEvent) => void = () => {},
	sleepMs: (ms: number, signal?: AbortSignal | null) => Promise<void> = sleep,
	/**
	 * Called on a per-day 429 that is passed on. Return a message to replace the provider's error
	 * with a plain rate-limit error that Pi retries (the router then routes the retry elsewhere), or
	 * null to pass the provider's error through unchanged (Pi stops, as in pinned runs).
	 */
	replaceDaily: (info: RateLimitInfo) => string | null = () => null,
): typeof fetch {
	return (async (input: any, init?: any) => {
		// A streamed request body cannot be sent twice; leave those alone.
		const body = init?.body;
		const resendable = body === undefined || body === null || typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer;
		const baseRequest = typeof Request !== "undefined" && input instanceof Request ? input : null;
		const url = baseRequest ? baseRequest.url : String(input);
		for (let attempt = 0; ; attempt++) {
			const res = await inner(baseRequest ? baseRequest.clone() : input, init);
			if (res.status !== 429 || !resendable) return res;
			const text = await res.clone().text();
			const info = classifyRateLimit(text, res.headers.get("retry-after"));
			const delay = info.retryDelaySeconds;
			const bareSteps = policy.bareWaitSeconds ?? [];
			let waitSeconds: number | null = null;
			let bare = false;
			let maxWaits = policy.maxWaits;
			if (info.kind !== "day" && delay !== undefined) {
				// The provider said how long: wait that, plus a little margin.
				if (delay <= policy.maxDelaySeconds && attempt < policy.maxWaits) waitSeconds = delay + 1;
			} else if (info.kind !== "day" && info.quotaIds.length === 0) {
				// Bare 429 (e.g. NVIDIA's {"status":429,"title":"Too Many Requests"}): a short-window limit.
				bare = true;
				maxWaits = bareSteps.length;
				if (attempt < bareSteps.length) waitSeconds = bareSteps[attempt];
			}
			if (waitSeconds === null) {
				onEvent({ kind: info.kind, action: "pass-through", attempt, quotaIds: info.quotaIds, url, bare, maxWaits });
				const replacement = info.kind === "day" ? replaceDaily(info) : null;
				if (replacement !== null) {
					// Pi stops on Google's "quota exceeded ... billing" wording; this wording is retried.
					const body = JSON.stringify({ error: { code: 429, status: "RATE_LIMITED", message: replacement } });
					const headers = new Headers(res.headers);
					headers.delete("content-length");
					headers.set("content-type", "application/json");
					return new Response(body, { status: 429, statusText: res.statusText, headers });
				}
				return res;
			}
			onEvent({ kind: info.kind, action: "wait", waitSeconds, attempt: attempt + 1, quotaIds: info.quotaIds, url, bare, maxWaits });
			await sleepMs(waitSeconds * 1000, init?.signal ?? baseRequest?.signal);
		}
	}) as typeof fetch;
}
