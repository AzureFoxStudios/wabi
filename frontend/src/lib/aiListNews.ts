/** News about this server's AIs, for the lists in Server Center › AI and bots that are open. */
const listening = new Set<() => void>();

/** The server says so (`ai-list-changed`), or it may have while the connection was away. */
export const aiListChanged = (): void => listening.forEach((hear) => hear());

/** Every piece of news from now on. The answer ends it. */
export function onAiListNews(hear: () => void): () => void {
	listening.add(hear);
	return () => { listening.delete(hear); };
}

/**
 * Reads one list, asked (`now`) and on news (`hear`). News does not take the place of an answer that
 * somebody waits for, and news that comes during a reading gets one more. So `read` has to end, also
 * when no answer comes.
 */
export function listReader(read: (quiet: boolean) => Promise<void>) {
	let asked: Promise<void> = Promise.resolve(), hearing = false, again = false;
	return {
		now: (): Promise<void> => (asked = read(false)),
		async hear(): Promise<void> {
			again = true;
			if (hearing) return;
			hearing = true;
			try {
				while (again) {
					again = false;
					for (let before: Promise<void> | null = null; before !== asked; ) await (before = asked);
					await read(true);
				}
			} finally { hearing = false; }
		}
	};
}
