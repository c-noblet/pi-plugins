import { test } from "node:test";
import assert from "node:assert/strict";
import { bufferToFloat32, computeRmsInt16, createDcBlocker } from "../adapters/desktop/pcm.ts";

const buf = (f: (i: number) => number, n = 1600) => {
	const b = Buffer.alloc(n * 2);
	for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(f(i)), i * 2);
	return b;
};

test("bufferToFloat32 scales Int16 to [-1, 1)", () => {
	const f = bufferToFloat32(buf((i) => [0, 16384, -32768][i]!, 3));
	assert.deepEqual([...f], [0, 0.5, -1]);
});

test("DC blocker removes a constant offset within a few ms and keeps a 440 Hz tone", () => {
	const dc = createDcBlocker();
	const out = dc(buf(() => 20000, 3200));
	assert.ok(computeRmsInt16(out.subarray(out.length / 2)) < 0.001, "DC gone in the second half");
	const tone = (i: number) => 8000 * Math.sin((2 * Math.PI * 440 * i) / 16000);
	const t = createDcBlocker()(buf(tone, 3200));
	const ratio = computeRmsInt16(t.subarray(t.length / 2)) / computeRmsInt16(buf(tone, 3200));
	assert.ok(ratio > 0.97 && ratio < 1.03, `tone preserved (ratio ${ratio})`);
});

test("DC blocker keeps state across chunks (no click at the boundary)", () => {
	const dc = createDcBlocker();
	dc(buf(() => 20000));
	const second = dc(buf(() => 20000));
	assert.ok(computeRmsInt16(second) < 0.001);
});
