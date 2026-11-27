import assert from "node:assert/strict";
import { test } from "node:test";

import { insertAfterClaimed } from "../lib/inject.js";

const msg = (id) => ({ id });

test("inserts right after the last claimed message", () => {
	const a = msg("a");
	const b = msg("b");
	const runtimeContext = msg("ctx");
	const decision = [a, b, runtimeContext];
	const inserted = insertAfterClaimed(decision, [a, b], msg("kb"));
	assert.deepEqual(inserted.map((item) => item.id), ["a", "b", "kb", "ctx"]);
	assert.deepEqual(decision.map((item) => item.id), ["a", "b", "ctx"], "the input list must stay untouched");
});

test("places the block first when the step claimed nothing", () => {
	const inserted = insertAfterClaimed([msg("ctx")], [], msg("kb"));
	assert.deepEqual(inserted.map((item) => item.id), ["kb", "ctx"]);
});

test("an unclaimed message after the claimed ones does not move the block", () => {
	const a = msg("a");
	const pending = msg("pending");
	const inserted = insertAfterClaimed([a, pending], [a], msg("kb"));
	assert.deepEqual(inserted.map((item) => item.id), ["a", "kb", "pending"]);
});

test("an empty step accepts the block", () => {
	assert.deepEqual(insertAfterClaimed([], [], msg("kb")).map((item) => item.id), ["kb"]);
});
