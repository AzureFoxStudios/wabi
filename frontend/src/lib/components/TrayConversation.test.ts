/** The small conversation in the tray keeps a draft for each person, and a message that did not go out stays in sight. */
import { beforeAll, expect, mock, test } from 'bun:test';
import { channelMessages, mine, openPage } from '../../../test/lineFixture';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';
import en from '$lib/i18n/locales/en.json';

registerSvelteServerPlugin();
const READY = { enabled: false, pendingDefault: false, needsRekey: false, serverReadableSelected: false };
const known: Record<string, object> = {
	'dm-kai': READY,
	'dm-mira': READY,
	'dm-waits': { ...READY, pendingDefault: true },
	'dm-new-keys': { ...READY, enabled: true, needsRekey: true },
	'dm-no-key': { ...READY, enabled: true },
	// What a full browser keeps of it: that it is encrypted, and no list of devices.
	'dm-sealed': { ...READY, enabled: true, devices: [] },
	'dm-they-chose': { ...READY, serverReadableSelected: true, serverReadableAllowedByMe: false }
};
const e2ee = await import('$lib/e2ee');
mock.module('$lib/e2ee', () => ({ ...e2ee, e2eeClientRealmKey: () => 'here', storedE2eeRoomStatus: (id: string) => known[id] ?? null, hasRoomKey: (id: string) => id === 'dm-sealed' }));
const { render } = await import('svelte/server');
const { composerDrafts, draftOf } = await import('$lib/composerDraftState');
const { default: TrayConversation } = await import('./TrayConversation.svelte');

const tray = (channelId: string): string => render(TrayConversation as never, { props: { channelId, other: { username: 'kai' }, onopen() {} } } as never).body;
const field = (channelId: string) => /<input[^>]*>/.exec(tray(channelId))?.[0] ?? null;
beforeAll(async () => { await openPage(); });

test('sending waits while nobody can say who reads it, and where the conversation is not ready', () => {
	for (const shut of ['dm-unknown', 'dm-waits', 'dm-new-keys', 'dm-no-key', 'dm-they-chose']) {
		expect(field(shut)).toBeNull();
		expect(tray(shut)).toContain(en.qrp.paused);
	}
	expect(field('dm-kai')).toContain('maxlength="20000"');
	expect(tray('dm-kai')).not.toContain(en.qrp.paused);
	// Encrypted, and this device holds its key: open, also without a line.
	expect(field('dm-sealed')).not.toBeNull();
});

test('what was typed for one person does not stand there for the next', () => {
	composerDrafts.open('dm-kai', () => true, 'tray').save(draftOf('Only for you'));
	expect(field('dm-kai')).toContain('value="Only for you"');
	expect(tray('dm-mira')).not.toContain('Only for you');
});

test('a message that did not go out says so, with what can be done about it', () => {
	const unsent = { ...mine('optimistic:1', 'Soup at seven?'), deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: 'Not sent: You are muted here.' };
	channelMessages.set({ 'dm-kai': [mine('m1', 'Hello'), unsent] });
	const shown = tray('dm-kai');
	expect(shown).toContain('Not sent: You are muted here.');
	for (const act of [en.delivery.try_again, en.delivery.edit, en.delivery.copy, en.delivery.remove]) expect(shown).toContain(`>${act}</button>`);
	channelMessages.set({ 'dm-kai': [mine('m1', 'Hello')] });
	expect(tray('dm-kai')).not.toContain('message-delivery');
});

test('a GIF says what it is, hidden words stay hidden, and what its writer still has to send stands as it was typed', () => {
	channelMessages.set({ 'dm-kai': [
		{ ...mine('m1', 'Shared a GIF'), type: 'gif' },
		mine('m2', 'It was ||the cook||'),
		{ ...mine('optimistic:2', 'Ask ||the cook||'), deliveryState: 'failed', deliveryOutcome: 'rejected' }
	] as never });
	const shown = tray('dm-kai');
	expect(shown).toContain('>GIF</span>');
	expect(shown).toContain('It was •••');
	expect(shown).toContain('Ask ||the cook||');
});

test('a poll is the card, with the other words of the message above it', () => {
	const poll = '```poll\nWhat do we eat?\n- Soup\n- Bread\n```';
	const shown = (text: string, more = {}) => { channelMessages.set({ 'dm-kai': [mine('m1', text, more)] }); return tray('dm-kai'); };
	expect(shown(poll)).toContain('<pre class="language-poll">');
	expect(shown(poll)).not.toContain('Poll:');
	expect(shown(`Hey, vote:\n${poll}`)).toMatch(/>Hey, vote:\s*<\/span>[^]*<pre class="language-poll">/);
	// Nothing can be uncovered here, so a covered one tells nothing.
	for (const covered of [shown(poll, { isSpoiler: true }), shown(`Look ||\n${poll}\n||`)]) {
		expect(covered).not.toContain('language-poll');
		expect(covered).not.toContain('What do we eat?');
	}
});
