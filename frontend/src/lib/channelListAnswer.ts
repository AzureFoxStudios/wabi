/**
 * The room list after a slow answer from the server. The answer describes the moment it was built:
 * a room that appeared here since the question stays, and one that was removed here does not come back.
 *
 * `known` holds the ids listed when the question was asked, `current` the list now.
 */
export function roomsAfterAnswer<T extends { id: string }>(known: ReadonlySet<string>, current: readonly T[], answer: readonly T[]): T[] {
	const listed = new Set(current.map((room) => room.id));
	const answered = new Set(answer.map((room) => room.id));
	return [
		...answer.filter((room) => listed.has(room.id) || !known.has(room.id)),
		...current.filter((room) => !known.has(room.id) && !answered.has(room.id))
	];
}

/**
 * A room as the answer has it, over what is known of it here. Only how long it keeps its messages
 * stays as it is known: a change of that is told at once, and may have overtaken the answer.
 */
export function roomOverKnown<T extends { autoDeleteAfter?: unknown }>(known: T | undefined, answered: T): T {
	return { ...known, ...answered, ...(known?.autoDeleteAfter !== undefined ? { autoDeleteAfter: known.autoDeleteAfter } : {}) };
}
