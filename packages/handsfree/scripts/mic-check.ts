// One-command hardware check for the desktop Listener (needs a human speaking):
//   node ~/.pi/agent/extensions/handsfree/scripts/mic-check.ts [seconds-to-wait=12]
// Opens the real mic, waits for you to speak, ends on VAD silence (or Enter), runs real Whisper and prints
// the transcript, detected language and timings. Does not touch pi or ~/.config/handsfree.
import { createDesktopAdapters } from "../adapters/desktop/index.ts";
import { defaultConfig, routerSettings } from "../config.ts";
import { systemClock } from "../core/types.ts";

const waitS = Number(process.argv[2] ?? 12);
const d = createDesktopAdapters({
	clock: systemClock,
	getKey: () => "f9",
	getKeyLib: () => undefined,
	cancellable: () => false,
	language: () => "auto",
	numThreads: 4,
	routing: () => routerSettings(defaultConfig()),
	speed: () => 1,
	numSteps: () => 8,
});
let peak = 0;
const t0 = Date.now();
const stamp = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
d.listener.subscribe((e) => {
	if (e.type === "level") {
		peak = Math.max(peak, e.level);
	} else if (e.type === "utterance-end") {
		stamp("VAD: end of speech, transcribing...");
	} else if (e.type === "transcript") {
		const t = e.transcript;
		stamp(t.text ? `TRANSCRIPT [${t.language}]: ${t.text}` : "EMPTY transcript (silence/noise/hallucination filtered)");
		stamp(`peak level ${peak.toFixed(3)} (speech is typically 0.05-0.5)`);
		finish(t.text ? 0 : 2);
	} else if (e.type === "error") {
		stamp(`ERROR: ${e.message}`);
		finish(1);
	}
});
function finish(code: number): void {
	d.dispose();
	setTimeout(() => process.exit(code), 100);
}
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (b) => {
	if (b[0] === 3) finish(1); // ctrl+c
	d.listener.stop(); // any other key = stop now
});
try {
	stamp(`opening mic... speak a sentence, then pause (or press Enter). Waiting up to ${waitS}s.`);
	await d.listener.start();
	stamp("LISTENING - speak now");
	setTimeout(() => d.listener.stop(), waitS * 1000);
} catch (e) {
	stamp(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
	finish(1);
}
