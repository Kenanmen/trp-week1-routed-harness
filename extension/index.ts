// Copperline router: Pi extension entry point. Connects the router (src/) to Pi's hooks.
//
//   --model copperline/auto     every LLM request goes through route() below
//   /route                      explain the latest decisions in plain words
//   /route off | /route on      switch routing off (pins Pi to model A) or back on
//   subtask tool                second routing level: fresh context with a written spec
//
// Environment (keys are never written anywhere by this plugin):
//   GEMINI_API_KEYS / GEMINI_API_KEY, NVIDIA_API_KEYS / NVIDIA_API_KEY, OPENROUTER_API_KEYS / OPENROUTER_API_KEY
//   COPPERLINE_ENGINE=rules|logistic   COPPERLINE_ROUTING=off   COPPERLINE_PIN=A|B
//   COPPERLINE_POLICY=path             COPPERLINE_TRACE_DIR=dir (default ./traces)

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { makeEngine } from "../src/engines/index.ts";
import { addGeminiSkipSignatures } from "../src/gemini-compat.ts";
import { PROVIDER_ENV } from "../src/keys.ts";
import { makeRetryingFetch } from "../src/rate-limit.ts";
import { isAllowedModel, loadPolicy } from "../src/policy.ts";
import { formatReceipt } from "../src/receipt.ts";
import { Router } from "../src/router.ts";
import { buildSpec, runChild, STOP_MARKER, subtaskStopReason } from "../src/subtask.ts";
import type { RequestReason, Tier } from "../src/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");

interface RouterState {
	tier: Tier;
}

export default function (pi: ExtensionAPI) {
	const policy = loadPolicy(process.env.COPPERLINE_POLICY ?? join(ROOT, "policy", "policy.yaml"));
	const engine = makeEngine(process.env.COPPERLINE_ENGINE);
	const traceDir = process.env.COPPERLINE_TRACE_DIR ?? join(process.cwd(), "traces");
	const pin = (process.env.COPPERLINE_PIN as Tier | undefined) ?? null;
	const level = process.env.COPPERLINE_LEVEL === "subtask" ? "subtask" : "call";
	let router: Router | null = null;
	let pendingProvider: string | null = null;
	let pendingRouteKey: string | null = null;
	let pendingKey: string | null = null;
	const startedAt = Date.now();
	let skipNextStatus = false;
	let stopSignalled = false;
	let finalWritten = false;

	// The receipt is rewritten after every call, so a run that is killed (Harbor's agent timeout, a
	// parent stopping a sub-task) still leaves an up-to-date receipt. `final` also adds it to the trace.
	function writeReceipt(final: boolean): string | null {
		if (!router) return null;
		if (!final && finalWritten) return null; // keep the finished receipt
		finalWritten = final;
		try {
			const receipt = final ? router.receipt() : router.snapshot();
			const text = formatReceipt(receipt) + (final ? "" : "\n  (written during the run; the run had not finished when this was saved)");
			mkdirSync(traceDir, { recursive: true });
			writeFileSync(join(traceDir, `${receipt.session}.receipt.txt`), text + "\n");
			writeFileSync(join(traceDir, `${receipt.session}.receipt.json`), JSON.stringify(receipt, null, 2) + "\n");
			return text;
		} catch {
			return null;
		}
	}
	const onTerm = (sig: NodeJS.Signals) => {
		router?.event("terminated", `received ${sig}; receipt written before exit`);
		writeReceipt(false);
		process.removeListener("SIGTERM", onTerm);
		process.removeListener("SIGINT", onTerm);
		// If nothing else (Pi) handles the signal, keep the default behaviour: exit.
		if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
	};
	process.on("SIGTERM", onTerm);
	process.on("SIGINT", onTerm);
	process.on("exit", () => writeReceipt(false));

	function getRouter(ctx: ExtensionContext): Router {
		if (!router) {
			const session = ctx.sessionManager.getSessionId?.() ?? `session-${Date.now()}`;
			router = new Router(policy, engine, {
				session,
				traceDir,
				routingOff: process.env.COPPERLINE_ROUTING === "off",
				pinTier: pin === "A" || pin === "B" ? pin : null,
				level,
				parentSession: process.env.COPPERLINE_PARENT_SESSION,
			});
			if (level === "subtask") {
				router.seedFromParent(Number(process.env.COPPERLINE_PARENT_SPENT_USD ?? 0), Number(process.env.COPPERLINE_PARENT_STRONG_CALLS ?? 0));
			}
		}
		return router;
	}

	// Per-minute 429s: wait the provider's retry delay and resend the same request (same model, same
	// key). Pi itself would stop on Gemini's "quota exceeded" wording. Pi's providers read
	// globalThis.fetch per request, so wrapping it here covers them. Active in A, B and Best.
	const rlw = policy.rateLimitWait;
	if ((rlw.maxWaits > 0 || rlw.bareWaitSeconds.length > 0) && !(globalThis.fetch as any).__copperline) {
		const wrapped = makeRetryingFetch(globalThis.fetch.bind(globalThis), rlw, (e) => {
			const host = (() => { try { return new URL(e.url).host; } catch { return "provider"; } })();
			const ids = e.quotaIds.length ? ` (${e.quotaIds.join(", ")})` : "";
			const label = e.bare ? "short-window rate limit (bare 429, no delay given)" : `${e.kind} rate limit`;
			if (e.action === "wait") router?.event("http-429-wait", `${label} on ${host}${ids}: waiting ${e.waitSeconds}s, then resending the same request to the same model (wait ${e.attempt} of ${e.maxWaits})`);
			else {
				const why = e.kind === "day" ? "per-day limit" : e.bare ? `all ${e.maxWaits} waits used` : "delay too long or waits used up";
				router?.event("http-429-pass", `${label} on ${host}${ids}: not waiting (${why})`);
				if (e.kind === "day" && pendingRouteKey) {
					router?.onDailyLimit(pendingRouteKey);
					skipNextStatus = true; // the same 429 also reaches after_provider_response; counted once here
				}
			}
		}, undefined, (info) => {
			if (!router || !pendingRouteKey) return null;
			const to = router.canMoveOffDailyLimit(pendingRouteKey);
			if (!to) return null;
			router.event("http-429-daily-move", `per-day limit on ${pendingRouteKey} (${info.quotaIds.join(", ") || "no quota id"}); passing Pi a retryable error so the retry goes to ${to}`);
			return `Rate limit: per-day limit reached on ${pendingRouteKey} (${info.quotaIds.join(", ") || "no quota id"}). The router will send the retry to tier ${to}. (copperline)`;
		});
		(wrapped as any).__copperline = true;
		globalThis.fetch = wrapped;
	}

	pi.registerVirtualModel<RouterState>({
		provider: "copperline",
		id: "auto",
		name: "Copperline router (auto)",
		thinkingLevels: ["low", "medium", "high"],
		contextWindow: policy.models.B.contextWindow,
		async route(request, ctx) {
			const r = getRouter(ctx);
			if (request.reason === "direct") {
				// Compaction summaries and other out-of-loop calls: use the model whose cache is warm.
				const tier: Tier = r.mem.lastTier ?? policy.start.tier;
				const spec = policy.models[tier];
				// Reuse the route of the last call so its cache is hit; fall back to the tier's first allowed route.
				const [lp, ...rest] = (r.mem.lastRouteKey ?? "").split(":");
				const lastId = rest.join(":");
				const useLast = r.mem.lastRouteKey !== null && isAllowedModel(policy, lp, lastId);
				const provider = useLast ? lp : spec.provider;
				const id = useLast ? lastId : spec.id;
				r.event("direct-request", `out-of-loop request (e.g. compaction summary) sent to ${provider}/${id} to reuse its cache`);
				return { model: ctx.modelRegistry.find(provider, id)!, thinkingLevel: "low" };
			}
			skipNextStatus = false;
			const reason: RequestReason = level === "subtask" && r.mem.callIndex === 0 ? "subtask" : (request.reason as RequestReason);
			const res = r.route(request.messages as any, reason, request.failed?.message.errorMessage, Date.now(), request.thinkingLevel);
			// A sub-task ends itself when it stops making progress or hits its caps: it tells the parent
			// (which stops the process and returns the last message) via a marker on stderr.
			if (level === "subtask" && !stopSignalled && r.lastFeatures) {
				const why = subtaskStopReason(policy.subtasks, r.lastFeatures, r.mem.callIndex, (Date.now() - startedAt) / 1000);
				if (why) {
					stopSignalled = true;
					r.event("subtask-stop", why);
					writeReceipt(false);
					process.stderr.write(`${STOP_MARKER} ${why}\n`);
				}
			}
			// Allowed-models rule: refuse anything the policy does not list.
			if (!isAllowedModel(policy, res.provider, res.model)) throw new Error(`copperline: ${res.provider}/${res.model} is not an allowed model in policy ${policy.version}`);
			const model = ctx.modelRegistry.find(res.provider, res.model);
			if (!model) throw new Error(`copperline: ${res.provider}/${res.model} is not in Pi's model catalog`);
			pendingProvider = res.provider;
			pendingRouteKey = res.routeKey;
			pendingKey = res.key;
			// Make Pi's own key lookup see the chosen key too (belt and braces with the header hook).
			const envName = PROVIDER_ENV[res.provider]?.single;
			if (envName && res.key) process.env[envName] = res.key;
			const state = request.state?.tier === res.tier ? undefined : { tier: res.tier };
			return { model, thinkingLevel: res.effort, state };
		},
	});

	// Harbor's Pi adapter always passes a physical --model. COPPERLINE_AUTOSELECT=1 switches the
	// session to the router before the first request, so Harbor's command line stays unchanged.
	pi.on("session_start", async (_event, ctx) => {
		if (process.env.COPPERLINE_AUTOSELECT !== "1") return;
		const auto = ctx.modelRegistry.find("copperline", "auto");
		const ok = auto ? await pi.setModel(auto) : false;
		getRouter(ctx).event("autoselect", ok ? "session switched to copperline/auto at startup" : "could not select copperline/auto");
	});

	// Put the chosen key on the request. Headers only: the request body (and so the cache) is untouched.
	pi.on("before_provider_headers", (event) => {
		if (!pendingProvider || !pendingKey) return;
		const spec = PROVIDER_ENV[pendingProvider];
		if (!spec) return;
		for (const k of Object.keys(event.headers)) if (k.toLowerCase() === spec.header) event.headers[k] = null;
		event.headers[spec.header] = spec.bearer ? `Bearer ${pendingKey}` : pendingKey;
	});

	// Provider-format fix: Gemini rejects earlier tool calls that carry no thought signature (they came
	// from Nemotron before a B -> A switch). Add Google's documented skip value to those calls only.
	pi.on("before_provider_request", (event, ctx) => {
		// Only Gemini-format payloads (a `contents` array) are touched; OpenAI-format payloads pass through.
		const { payload, patched } = addGeminiSkipSignatures(event.payload);
		if (!patched) return;
		getRouter(ctx).event("gemini-skip-signature", `added the skip thought-signature value to ${patched} earlier tool-call step(s) from another model`);
		return payload;
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (!router || !pendingRouteKey) return;
		if (skipNextStatus) {
			skipNextStatus = false;
			return;
		}
		const ra = (event.headers as Record<string, string | undefined>)?.["retry-after"];
		router.onProviderStatus(pendingRouteKey, event.status, ra);
	});

	pi.on("message_end", (event, ctx) => {
		const m = event.message as any;
		if (router && m?.role === "assistant") {
			router.onAssistantMessage(m);
			finalWritten = false;
			writeReceipt(false);
		}
	});

	pi.on("session_compact", (event, ctx) => {
		getRouter(ctx).onCompaction(String(event.reason));
	});

	// Pi can send extra requests to keep a cache warm. On free tiers that spends quota, so stop it.
	pi.on("cache_warming_decision", (event, ctx) => {
		getRouter(ctx).event("cache-warming-stopped", "Pi wanted to refresh the prompt cache; stopped to save free-tier quota");
		return { action: "stop" };
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!router) return;
		const text = writeReceipt(true);
		if (text && ctx.hasUI) ctx.ui.notify(text, "info");
	});

	pi.registerCommand("route", {
		description: "Explain recent routing decisions. `/route off` pins model A; `/route on` turns routing back on.",
		handler: async (args, ctx) => {
			const r = getRouter(ctx);
			const arg = String(args ?? "").trim();
			if (arg === "off") {
				r.setRoutingOff(true);
				const a = policy.models[policy.offSwitchPins];
				const model = ctx.modelRegistry.find(a.provider, a.id);
				const ok = model ? await pi.setModel(model) : false;
				ctx.ui.notify(ok ? `Routing is off. Pi is pinned to ${a.id}.` : `Routing is off (router pins ${a.id}), but Pi could not select it directly.`, "info");
				return;
			}
			if (arg === "on") {
				r.setRoutingOff(false);
				const auto = ctx.modelRegistry.find("copperline", "auto");
				if (auto) await pi.setModel(auto);
				ctx.ui.notify("Routing is on (copperline/auto).", "info");
				return;
			}
			if (arg === "receipt") {
				ctx.ui.notify(r.receiptText(), "info");
				return;
			}
			ctx.ui.notify(r.explain(5), "info");
		},
	});

	pi.registerTool({
		name: "subtask",
		label: "Sub-task",
		description:
			"Hand a self-contained piece of work to a fresh agent that does not see this conversation. Give it a written spec: the goal, what you already found, the files involved and when it is done. The router picks its model.",
		promptSnippet: "Delegate a self-contained piece of work to a fresh agent with a written spec",
		promptGuidelines: [
			"Use subtask for self-contained work such as writing a test or searching a large codebase, and put everything the sub-task needs in known_facts and files.",
		],
		parameters: Type.Object({
			goal: Type.String({ description: "What the sub-task must achieve" }),
			known_facts: Type.Optional(Type.String({ description: "What you already found, so it is not rediscovered" })),
			files: Type.Optional(Type.Array(Type.String(), { description: "Files involved" })),
			done_when: Type.Optional(Type.String({ description: "How the sub-task knows it is finished" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const r = getRouter(ctx);
			const spec = buildSpec(params, policy.subtasks.maxSpecTokens);
			r.event("subtask-spec", spec);
			const env = {
				...process.env,
				COPPERLINE_LEVEL: "subtask",
				COPPERLINE_PARENT_SESSION: ctx.sessionManager.getSessionId?.() ?? "",
				COPPERLINE_TRACE_DIR: traceDir,
				// The task-wide cost ceiling and strong-call budget include what the parent already used.
				COPPERLINE_PARENT_SPENT_USD: String(r.mem.spentUsd),
				COPPERLINE_PARENT_STRONG_CALLS: String(r.mem.strongCalls),
			};
			// Parent-side backstop, a little above the child's own checks, in case the child cannot stop itself.
			const limits = { maxCalls: policy.subtasks.maxCalls + 5, maxSeconds: policy.subtasks.maxSeconds + 60 };
			const result = await runChild(spec, join(here, "index.ts"), env, ctx.cwd, signal, limits);
			const used = r.addSubtaskUsage(result.calls, result.stoppedReason);
			r.event(
				"subtask-end",
				`exit ${result.exitCode}; ${used.calls} calls (${used.strongCalls} on A), reference $${used.referenceUsd.toFixed(4)} added to this task's spend${result.stoppedReason ? `; stopped: ${result.stoppedReason}` : ""}`,
			);
			writeReceipt(false);
			return {
				content: [{ type: "text", text: result.text }],
				details: { ok: result.ok, exitCode: result.exitCode, calls: used.calls, stoppedReason: result.stoppedReason },
			};
		},
	});
}
