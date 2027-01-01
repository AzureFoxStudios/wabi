import { writable, type Readable } from 'svelte/store';

/** A new lifetime somebody picked for a private chat, until the server has answered. */
export interface RetentionPick {
	id: string;
	value: string;
	/** It takes longer than a blink, so the control says "Saving…". */
	slow: boolean;
}

/**
 * Keeps the pick apart from what the server says. A time that is not saved must not look saved: people
 * write on believing it. So the control shows the server's time until the new one holds.
 */
export function createRetentionPick(
	save: (id: string, value: string) => Promise<unknown>,
	blinkMs = 400
): Readable<RetentionPick | null> & { pick: (id: string, value: string) => Promise<void> } {
	const { subscribe, set } = writable<RetentionPick | null>(null);
	let latest: RetentionPick | null = null;
	return {
		subscribe,
		async pick(id, value) {
			const mine = (latest = { id, value, slow: false });
			set(mine);
			const blink = setTimeout(() => {
				if (latest === mine) set({ ...mine, slow: true });
			}, blinkMs);
			try {
				await save(id, value);
			} finally {
				clearTimeout(blink);
				if (latest === mine) {
					latest = null;
					set(null);
				}
			}
		}
	};
}
