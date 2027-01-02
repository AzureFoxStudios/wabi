import { expect, mock, test } from 'bun:test';

const asked: { url: string; method: string; timeoutMs?: number }[] = [];
let answer: (() => Response) | null = null;
const utils = {
	getApiBase: () => 'https://wabi.example.org',
	fetchWithTimeout: async (url: string, init: { method: string; timeoutMs?: number }) => {
		if (answer) return answer();
		asked.push({ url, method: init.method, timeoutMs: init.timeoutMs });
		return Response.json({ channel_id: 7, repo_name: 'harvest', files: [], branches: [] });
	}
};
mock.module('./utils', () => utils);
mock.module('$lib/socketConnection', () => ({ getSocket: () => null }));
mock.module('$lib/i18n', () => ({ _: { subscribe: (run: (words: (key: string) => string) => void) => { run((key) => key); return () => {}; } } }));
const { RequestTimeoutError } = await import('$lib/apiRequest');
const lore = await import('./lore');

// Caught: the page gave up after 15 seconds on a change that waited behind somebody else's or ran long.
test('whatever changes a project has the time a Lore program may take', async () => {
	await lore.createLoreRepo('t', 7, 'harvest');
	await lore.linkLoreRepo('t', 7, 'harvest');
	await lore.updateLoreRepoSettings('t', 7, { auto_branch_on_upload: true });
	await lore.linkLoreExternalRepo('t', 7, 'https://git.example.org/a.git', 'a');
	await lore.importLoreRepo('t', 7, 'https://git.example.org/a.git', 'a');
	await lore.reviewLoreBranch('t', 7, 'side', 'approve');
	await lore.deleteLoreFile('t', 7, 'a.txt');
	await lore.lockLoreFile('t', 7, 'a.txt');
	await lore.unlockLoreFile('t', 7, 'a.txt');
	await lore.createLoreBranch('t', 7, 'side');
	await lore.mergeLoreBranch('t', 7, 'side');
	await lore.createLoreSnapshot('t', 7, 'words');
	await lore.promoteLoreFromMessage('t', { messageId: '1', fileUrl: '/a' } as never);
	await lore.deleteLoreRepo('t', 7);
	expect(asked).toHaveLength(14);
	for (const one of asked) expect(one, `${one.method} ${one.url}`).toMatchObject({ timeoutMs: lore.LORE_CHANGE_TIMEOUT_MS });
	expect(lore.LORE_CHANGE_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
	asked.length = 0;
	await lore.getLoreRepo('t', 7);
	expect(asked[0].timeoutMs).toBeUndefined();
});

test('no answer in time says that the change may still come, a refusal says why', async () => {
	for (const late of [() => { throw new RequestTimeoutError(); }, ...[408, 504, 524].map((status) => () => new Response('', { status }))]) {
		answer = late;
		await expect(lore.deleteLoreFile('t', 7, 'a.txt')).rejects.toThrow('lore_project.change_takes_long');
	}
	answer = () => Response.json({ error: 'Not yours' }, { status: 403 });
	await expect(lore.deleteLoreFile('t', 7, 'a.txt')).rejects.toThrow('Not yours');
	answer = () => { throw new TypeError('offline'); };
	await expect(lore.deleteLoreFile('t', 7, 'a.txt')).rejects.toThrow('offline');
});
