/**
 * The way back from Steam. Its sign-in ends on a page of this server in another tab, which calls out the code;
 * the window that started it takes the code when the ticket is its own. The page is `callback_page` in
 * `api/steam.rs`. When Wabi runs somewhere else, say in the desktop app, nobody hears it and the code is pasted.
 */
const CHANNEL = 'wabi-steam';

/** `finish` says whether the account is connected now; the page tells it to whoever is looking there. */
export function awaitSteam(ticket: string, finish: (code: string) => Promise<boolean>): () => void {
	if (typeof BroadcastChannel === 'undefined') return () => {};
	const calls = new BroadcastChannel(CHANNEL);
	calls.onmessage = async ({ data }: MessageEvent<{ ticket?: unknown; receipt?: unknown } | null>) => {
		if (data?.ticket !== ticket || typeof data.receipt !== 'string') return;
		const done = await finish(data.receipt);
		// The channel above may be closed by now.
		const answer = new BroadcastChannel(CHANNEL);
		answer.postMessage({ ticket, done });
		answer.close();
	};
	return () => calls.close();
}
