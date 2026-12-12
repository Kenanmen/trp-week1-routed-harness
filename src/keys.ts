// Key rotation for free tiers. Keys come only from environment variables and are never written
// to traces or logs: records name a key by its slot, e.g. "google#2".
//
//   429 -> cool the key down (Retry-After, else the policy's back-off steps) and use the next key
//   503 -> after 2 in a row on one key, cool it down briefly and use the next key
//   413 -> not a key problem; the policy switches provider
//
// Note: Google counts free-tier quota per PROJECT, and OpenRouter per ACCOUNT, so extra keys only
// help when they come from different projects/accounts.

export interface KeyState {
	slot: number;
	cooldownUntil: number;
	strikes429: number;
	consecutive503: number;
}

export const PROVIDER_ENV: Record<string, { list: string; single: string; header: string; bearer: boolean }> = {
	google: { list: "GEMINI_API_KEYS", single: "GEMINI_API_KEY", header: "x-goog-api-key", bearer: false },
	openrouter: { list: "OPENROUTER_API_KEYS", single: "OPENROUTER_API_KEY", header: "authorization", bearer: true },
	nvidia: { list: "NVIDIA_API_KEYS", single: "NVIDIA_API_KEY", header: "authorization", bearer: true },
};

export class KeyPool {
	readonly provider: string;
	private keys: string[];
	private state: KeyState[];
	private backoff: number[];
	private active = 0;

	constructor(provider: string, keys: string[], backoffSeconds: number[]) {
		this.provider = provider;
		this.keys = keys.filter(Boolean);
		this.state = this.keys.map((_, slot) => ({ slot, cooldownUntil: 0, strikes429: 0, consecutive503: 0 }));
		this.backoff = backoffSeconds.length ? backoffSeconds : [5, 15, 45];
	}

	static fromEnv(provider: string, backoffSeconds: number[], env = process.env): KeyPool {
		const spec = PROVIDER_ENV[provider];
		const raw = spec ? env[spec.list] ?? env[spec.single] ?? "" : "";
		return new KeyPool(provider, raw.split(",").map((k) => k.trim()), backoffSeconds);
	}

	get size(): number {
		return this.keys.length;
	}

	label(slot = this.active): string {
		return `${this.provider}#${slot + 1}`;
	}

	/** The key to use now: the active one if it is not cooling down, else the next one that is free. */
	pick(now: number): { slot: number; key: string } | null {
		if (!this.keys.length) return null;
		for (let i = 0; i < this.keys.length; i++) {
			const slot = (this.active + i) % this.keys.length;
			if (this.state[slot].cooldownUntil <= now) {
				this.active = slot;
				return { slot, key: this.keys[slot] };
			}
		}
		return null;
	}

	allCoolingDown(now: number): boolean {
		return this.keys.length > 0 && this.state.every((s) => s.cooldownUntil > now);
	}

	/** Seconds until the first key is free again. */
	secondsUntilFree(now: number): number {
		if (!this.keys.length) return 0;
		return Math.max(0, (Math.min(...this.state.map((s) => s.cooldownUntil)) - now) / 1000);
	}

	onStatus(status: number, now: number, retryAfterSeconds?: number): string | null {
		const s = this.state[this.active];
		if (!s) return null;
		if (status === 429) {
			const wait = retryAfterSeconds ?? this.backoff[Math.min(s.strikes429, this.backoff.length - 1)];
			s.strikes429++;
			// Never shorten a longer cooldown already set (e.g. an hour for a per-day limit).
			const until = Math.max(s.cooldownUntil, now + wait * 1000);
			s.cooldownUntil = until;
			const from = this.label();
			this.active = (this.active + 1) % this.keys.length;
			const secs = Math.round((until - now) / 1000);
			return `429 on ${from}: cooling down ${secs}s${secs !== wait ? ` (kept the longer cooldown; this 429 alone would be ${wait}s)` : ""}, next key ${this.label()}`;
		}
		if (status === 503) {
			s.consecutive503++;
			if (s.consecutive503 >= 2) {
				s.consecutive503 = 0;
				s.cooldownUntil = now + this.backoff[0] * 1000;
				const from = this.label();
				this.active = (this.active + 1) % this.keys.length;
				return `503 twice on ${from}: next key ${this.label()}`;
			}
			return `503 on ${this.label()}: retrying same key`;
		}
		if (status >= 200 && status < 300) {
			s.consecutive503 = 0;
			s.strikes429 = 0;
		}
		return null;
	}
}
