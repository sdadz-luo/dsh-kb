/**
 * Position the one-shot `<kb-context>` message inside one step's message list.
 *
 * The block has to land after the last message this step claimed from the
 * session inbox. Everything up to that point has already been sent to the model
 * (the session prefix), so appending there keeps the prefix byte-identical and
 * the prompt cache reusable; inserting before claimed messages would rewrite
 * the prefix and invalidate every token after the edit.
 *
 * Pure logic: no DSH imports, so `node --test` covers it without a host.
 */

/**
 * Insert one message right after the last claimed message.
 * @param {object[]} decisionMessages - messages assembled for the step.
 * @param {object[]} claimedMessages - messages this step claimed from the session.
 * @param {object} message - the message to insert.
 * @returns {object[]} new list with the message after the last claimed one.
 */
export function insertAfterClaimed(decisionMessages, claimedMessages, message) {
	const lastClaimed = decisionMessages.findLastIndex((item) => claimedMessages.includes(item));
	return decisionMessages.toSpliced(lastClaimed + 1, 0, message);
}
