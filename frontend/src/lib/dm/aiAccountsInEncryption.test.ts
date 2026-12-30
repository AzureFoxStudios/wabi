import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addMessages, init } from 'svelte-i18n';
import { albumsAgreementView } from '../components/media-albums/albumsAgreementView';
import { aiAccountsToLeaveOut, aiAccountsWithoutKey, peopleWaitedFor } from './aiAccountsInEncryption';
import en from '../i18n/locales/en.json';
import { dmSendGate } from './dmConversationCopy';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });

const source = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');
/** Two people (1, 2) and an AI account (9), as the server describes them. */
const status = (over: Record<string, unknown> = {}) => ({
	enabled: false, pendingDefault: true, serverReadableSelected: false, epoch: 0, membershipRevision: 'r1', currentMembershipRevision: 'r1', needsRekey: false,
	devices: [], keyEnvelopes: [], downgradeAllowed: false as const, memberUserIds: [1, 2, 9], missingUserIds: [9], aiAccountUserIds: [9], ...over
});
const words = { before: 'AI accounts here: helper.', choose: 'It cannot be turned off again.', turnOn: 'Turn on', turningOn: 'Turning on' };

describe('a conversation with an AI account in it', () => {
	test('a person is asked once only the AI is without a device', () => {
		expect(aiAccountsToLeaveOut(status())).toEqual([9]);
		expect(aiAccountsToLeaveOut(status({ missingUserIds: [2, 9] }))).toEqual([]);
		expect(peopleWaitedFor(status({ missingUserIds: [2, 9] }))).toEqual([2]);
		// One person and an AI: nothing to encrypt for. An older server names no AI accounts.
		expect(aiAccountsToLeaveOut(status({ memberUserIds: [1, 9] }))).toEqual([]);
		expect(peopleWaitedFor(status({ memberUserIds: [1, 9] }))).toEqual([9]);
		expect(aiAccountsToLeaveOut(status({ aiAccountUserIds: undefined }))).toEqual([]);
		for (const none of [null, undefined]) expect([aiAccountsToLeaveOut(none), aiAccountsWithoutKey(none), peopleWaitedFor(none)]).toEqual([[], [], []]);
	});

	test('the paused row says what happens to the AI and offers both ways on', () => {
		const gate = dmSendGate(status(), 'helper', words);
		expect([gate?.kind, gate?.text, gate?.detail]).toEqual(['without-ai', words.before, words.choose]);
		expect(gate?.actions.map((action) => action.id)).toEqual(['enable', 'server-readable']);
		expect(dmSendGate(status(), 'helper')?.kind).toBe('pending');
	});

	test('once it is on, the AI is named as the one without a key', () => {
		const on = status({ enabled: true, pendingDefault: false, missingUserIds: [] });
		expect(aiAccountsWithoutKey(on)).toEqual([9]);
		expect(aiAccountsToLeaveOut(on)).toEqual([]);
		expect(aiAccountsWithoutKey(status())).toEqual([]);
	});

	test('albums stay closed while an AI account is there, and nobody is asked to agree', () => {
		const view = albumsAgreementView(status({ enabled: true, albumsAgreedUserIds: [2] }));
		expect([view.closedByAi, view.askedByOthers, view.open]).toEqual([true, false, false]);
		expect(albumsAgreementView(status({ aiAccountUserIds: [], albumsAgreedUserIds: [2] })).askedByOthers).toBe(true);
	});

	test('both conversation views say it before and after, and send only the accounts they named', () => {
		for (const file of ['DmConversationView', 'DMMessageView']) {
			const view = source(`components/${file}.svelte`);
			expect(view).toContain("$_('dmconv.ai_before'");
			expect(view).toContain("$_('dmconv.ai_after'");
			expect(view).toContain('void enableE2ee(aiToLeaveOut)');
			expect(view).toMatch(/const \[told, words, targetChannelId\] = \[aiToLeaveOut, aiWords, channelId\];/);
			expect(view).not.toMatch(/(on:click|onSelect)[^\n]*void enableE2ee\(\)/);
		}
		// What turns on by itself names nobody to leave out: that stays a person's choice.
		expect(source('dm/dmE2eeState.ts')).toContain('return await turnOnE2ee(channelId, [], { byItself: true });');
	});

	test('the words claim no more than experimental encryption, in every language', () => {
		const keys = ['ai_before', 'ai_choose', 'ai_after', 'ai_confirm_title'];
		const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(source(`i18n/locales/${locale}.json`)).dmconv);
		for (const key of keys) expect(new Set(texts.map((entry) => entry[key])).size).toBe(3);
		expect(keys.map((key) => texts[0][key]).join(' ')).not.toMatch(/end-to-end|secure|verified|private/i);
		for (const entry of texts) for (const key of ['ai_before', 'ai_after']) expect(entry[key]).toContain('{names}');
	});
});
