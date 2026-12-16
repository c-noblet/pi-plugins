import { test } from "node:test";
import assert from "node:assert/strict";
import { combineSurfaces } from "../core/combine-surfaces.ts";
import { FakeSurface } from "./fakes.ts";
import type { PromptDescriptor, PromptSurfaceEvent } from "../core/types.ts";

const p = (id: string): PromptDescriptor => ({ id, kind: "permission", text: "x", options: [] });

test("events from every surface arrive; submit and release go to the opener", async () => {
	const a = new FakeSurface();
	const b = new FakeSurface();
	const c = combineSurfaces([a, b]);
	const seen: PromptSurfaceEvent[] = [];
	c.subscribe((e) => seen.push(e));
	a.emit({ type: "open", prompt: p("a1") });
	b.emit({ type: "open", prompt: p("b1") });
	assert.equal(seen.length, 2);
	await c.submit("b1", { kind: "yes" });
	await c.submit("a1", { kind: "no" });
	assert.deepEqual(b.submitted, [{ id: "b1", answer: { kind: "yes" } }]);
	assert.deepEqual(a.submitted, [{ id: "a1", answer: { kind: "no" } }]);
	c.release("b1");
	assert.deepEqual(b.released, ["b1"]);
	assert.deepEqual(a.released, []);
});

test("after closed the id is unknown: submit rejects, release is a no-op", async () => {
	const a = new FakeSurface();
	const c = combineSurfaces([a]);
	a.emit({ type: "open", prompt: p("a1") });
	a.emit({ type: "closed", id: "a1" });
	await assert.rejects(() => c.submit("a1", { kind: "yes" }), /no longer open/);
	c.release("a1");
	assert.deepEqual(a.released, []);
	await assert.rejects(() => c.submit("zzz", { kind: "yes" }));
});
