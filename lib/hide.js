/**
 * MCP write-tool name matching for the plugin and its unit tests.
 *
 * The contract rule is that knowledge-base writes go through Markdown files,
 * never through the MCP server's write tools, so those tools are hidden from
 * every agent. Keeping the matching rules here makes them testable without a
 * live tool registry.
 * @module dsh-kb/hide
 */

/** MCP tool-name suffixes that write (or move) knowledge-base notes. */
export const MCP_WRITE_SUFFIX_RE = /(write|edit|delete|move|create|append|replace|update)/i;

/**
 * Whether one global tool name is a write tool of the configured MCP server.
 * @param {string} toolName - global tool name (`mcp__<server>__<tool>`).
 * @param {string} serverName - configured MCP server name.
 * @returns {boolean} true when the tool writes through that MCP server.
 */
export function isMcpWriteTool(toolName, serverName) {
	if (typeof toolName !== "string" || typeof serverName !== "string" || serverName.length === 0) return false;
	const prefix = `mcp__${serverName}__`;
	if (!toolName.startsWith(prefix)) return false;
	return MCP_WRITE_SUFFIX_RE.test(toolName.slice(prefix.length));
}

/**
 * The subset of currently visible tool names that must be hidden.
 *
 * Callers pass the agent's visible names, so a name only appears here while it
 * is actually visible: an empty result means there is nothing left to restrict
 * (already hidden, or the MCP server has not registered its tools yet).
 * @param {Iterable<string>} toolNames - tool names currently visible to the agent.
 * @param {string} serverName - configured MCP server name.
 * @returns {string[]} tool names to deny.
 */
export function mcpWriteToolDeny(toolNames, serverName) {
	const deny = [];
	for (const name of toolNames) if (isMcpWriteTool(name, serverName)) deny.push(name);
	return deny;
}
