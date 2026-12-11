// Fake sub-task process for tests: prints one assistant message_end per tick, forever, like a
// sub-task that never finishes. With argv[2] === "marker" it asks to stop (stderr) after 3 calls.
let n = 0;
const tick = () => {
	n++;
	const message = { role: "assistant", provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b", stopReason: "toolUse",
		usage: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 }, content: [{ type: "text", text: `working ${n}` }] };
	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\n");
	if (process.argv[2] === "marker" && n === 3) process.stderr.write("COPPERLINE_SUBTASK_STOP no progress for a while\n");
};
setInterval(tick, 5);
process.stdin.resume();
