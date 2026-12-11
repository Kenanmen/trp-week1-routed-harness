// Provider-format fix for switching INTO Gemini mid-task.
//
// Gemini 3 models require the first functionCall part of each model step in the current turn to
// carry a thought signature; otherwise the request fails with HTTP 400 ("Function call is missing a
// thought_signature"). Tool calls made earlier by another provider (here: Nemotron via NVIDIA or
// OpenRouter) have no Gemini signature, and Pi 1.8.0 rightly drops foreign signatures
// (google-shared.js resolveThoughtSignature), so a B -> A step-up fails on its first call.
//
// Google's documented escape hatch for history from another model is a dummy signature value:
// "skip_thought_signature_validator" (ai.google.dev/gemini-api/docs/generate-content/thought-signatures,
// FAQ on injecting function calls; read 2026-12-11). We add it only to model steps whose function
// calls carry no signature at all. Message text, the system prompt and the tool list are untouched,
// and the value is the same on every call, so the cached prefix stays stable.

export const GEMINI_SKIP_SIGNATURE = "skip_thought_signature_validator";

export function addGeminiSkipSignatures(payload: any): { payload: any; patched: number } {
	const contents = payload?.contents;
	if (!Array.isArray(contents)) return { payload, patched: 0 };
	let patched = 0;
	const next = contents.map((c: any) => {
		if (c?.role !== "model" || !Array.isArray(c.parts)) return c;
		const calls = c.parts.filter((p: any) => p && p.functionCall);
		if (!calls.length || calls.some((p: any) => p.thoughtSignature || p.thought_signature)) return c;
		let done = false;
		const parts = c.parts.map((p: any) => {
			if (!done && p && p.functionCall) {
				done = true;
				patched++;
				return { ...p, thoughtSignature: GEMINI_SKIP_SIGNATURE };
			}
			return p;
		});
		return { ...c, parts };
	});
	return patched ? { payload: { ...payload, contents: next }, patched } : { payload, patched: 0 };
}
