import { afterEach, expect, mock, test } from 'bun:test';

const auth = await import('$lib/authSession');
mock.module('$lib/authSession', () => ({ ...auth, getAuthToken: () => 'token', authSessionGeneration: () => 1 }));
const { loadSharedGamesForMentions } = await import('./mentions');

const line = globalThis.fetch;
afterEach(() => { globalThis.fetch = line; });
const answers = (answer: () => Response) => { globalThis.fetch = (async () => answer()) as unknown as typeof fetch; };

test('a line that failed is not "no games": the next @game asks again', async () => {
	answers(() => { throw new TypeError('no line'); });
	await expect(loadSharedGamesForMentions()).rejects.toThrow();
	answers(() => new Response('<html>', { status: 502 }));
	await expect(loadSharedGamesForMentions()).rejects.toThrow();
	// The sign-in has run out and is being renewed.
	answers(() => Response.json({ error: 'Token expired' }, { status: 401 }));
	await expect(loadSharedGamesForMentions()).rejects.toThrow();
});

test('an account without games of its own gets an empty list', async () => {
	answers(() => Response.json({ error: 'No games for guests.' }, { status: 403 }));
	expect(await loadSharedGamesForMentions()).toEqual([]);
});
