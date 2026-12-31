/**
 * The way back from Discord. Its sign-in ends on a page of this server in another tab, which calls out a short
 * code; the window that started takes the code when the ticket is its own. The page is `read_page` in
 * `api/discord.rs`. When Wabi runs somewhere else, in the desktop app or on another device, nobody hears it and
 * the code is typed. `games/steamReturn.ts` works the same way.
 */
const CHANNEL = 'wabi-discord';

export type DiscordReturn = { code: string } | { missed: 'gone' | 'refused' | 'trouble' };

/** `finish` says whether the account is connected now; the page tells it to whoever is looking there. */
export function awaitDiscord(ticket: string, finish: (back: DiscordReturn) => Promise<boolean>): () => void {
	if (typeof BroadcastChannel === 'undefined') return () => {};
	const calls = new BroadcastChannel(CHANNEL);
	calls.onmessage = async ({ data }: MessageEvent<{ ticket?: unknown; code?: unknown; missed?: unknown } | null>) => {
		if (data?.ticket !== ticket) return;
		if (data.missed === 'gone' || data.missed === 'refused' || data.missed === 'trouble') return void finish({ missed: data.missed });
		if (typeof data.code !== 'string') return;
		const done = await finish({ code: data.code });
		// The channel above may be closed by now.
		const answer = new BroadcastChannel(CHANNEL);
		answer.postMessage({ ticket, done });
		answer.close();
	};
	return () => calls.close();
}
