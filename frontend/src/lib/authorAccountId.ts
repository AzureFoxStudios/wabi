/** The account behind a message author's id: "user-7", or "7" from an older client. */
export function authorAccountId(userId: string | null | undefined): number | null {
	const id = Number(/^(?:user-)?(\d+)$/.exec(userId ?? '')?.[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}
