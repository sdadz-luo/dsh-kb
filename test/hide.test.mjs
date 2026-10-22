/**
 * Unit tests for MCP write-tool name matching (`lib/hide.js`).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { isMcpWriteTool, mcpWriteToolDeny } from "../lib/hide.js";

test("matches write/edit/delete/move/create tools of the configured server", () => {
	const names = [
		"mcp__basic-memory__write_note",
		"mcp__basic-memory__edit_note",
		"mcp__basic-memory__delete_note",
		"mcp__basic-memory__move_note",
		"mcp__basic-memory__create_memory_project",
		"mcp__basic-memory__delete_project"
	];
	for (const name of names) assert.equal(isMcpWriteTool(name, "basic-memory"), true, name);
});

test("keeps read-only tools visible", () => {
	const names = [
		"mcp__basic-memory__read_note",
		"mcp__basic-memory__search_notes",
		"mcp__basic-memory__list_directory",
		"mcp__basic-memory__fetch",
		"mcp__basic-memory__build_context",
		"mcp__basic-memory__recent_activity",
		"mcp__basic-memory__schema_validate",
		"mcp__basic-memory__view_note"
	];
	for (const name of names) assert.equal(isMcpWriteTool(name, "basic-memory"), false, name);
});

test("ignores other servers and non-MCP tool names", () => {
	assert.equal(isMcpWriteTool("mcp__github__create_issue", "basic-memory"), false);
	assert.equal(isMcpWriteTool("write", "basic-memory"), false);
	assert.equal(isMcpWriteTool("mcp__basic-memory-extra__write_note", "basic-memory"), false);
});

test("respects a custom server name", () => {
	assert.equal(isMcpWriteTool("mcp__kb__write_note", "kb"), true);
	assert.equal(isMcpWriteTool("mcp__basic-memory__write_note", "kb"), false);
});

test("rejects malformed input", () => {
	assert.equal(isMcpWriteTool(undefined, "basic-memory"), false);
	assert.equal(isMcpWriteTool("mcp__basic-memory__write_note", ""), false);
	assert.equal(isMcpWriteTool("mcp__basic-memory__write_note", undefined), false);
});

test("deny list keeps only visible write tools, preserving order", () => {
	const visible = [
		"read",
		"mcp__basic-memory__write_note",
		"mcp__basic-memory__search_notes",
		"mcp__basic-memory__delete_note",
		"mcp__github__create_issue"
	];
	assert.deepEqual(mcpWriteToolDeny(visible, "basic-memory"), [
		"mcp__basic-memory__write_note",
		"mcp__basic-memory__delete_note"
	]);
});

test("deny list is empty when nothing write-like is visible", () => {
	assert.deepEqual(mcpWriteToolDeny(["read", "mcp__basic-memory__read_note"], "basic-memory"), []);
	assert.deepEqual(mcpWriteToolDeny([], "basic-memory"), []);
});
