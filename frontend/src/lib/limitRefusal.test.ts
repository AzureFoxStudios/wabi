import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { init, addMessages, locale } from 'svelte-i18n';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'fixture-token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://fixture.invalid' }));
let answer: Response;
mock.module('./api/channelAccess', () => ({ fetchChannel: async () => answer.clone() }));
mock.module('./fileLinks/uploadLinkStore', () => ({ signUploadUrl: (url: string) => url }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => {}, onContextChanged: () => () => {}, onRevoked: () => () => {} } }));
mock.module('$lib/socket', () => {
	const { writable } = require('svelte/store');
	return { users: writable([]), serverMembers: writable([]), currentUser: writable(null), channels: writable([]) };
});
const { editRefusalText, limitRefusalText, sendRefusalText } = await import('./limitRefusal');
const { createForumWorkspace } = await import('./forumStore');
const { createWikiWorkspace } = await import('./wikiStore');
const locales = {
	en: (await import('./i18n/locales/en.json')).default,
	es: (await import('./i18n/locales/es.json')).default,
	th: (await import('./i18n/locales/th.json')).default
};
for (const [code, words] of Object.entries(locales)) addMessages(code, words);
init({ fallbackLocale: 'en', initialLocale: 'en' });

/** What the server answers with (message_content.rs and writing_limits.rs). */
const CODES = ['message_too_long', 'encrypted_message_too_long', 'send_too_large', 'title_too_long', 'too_many_tags', 'body_too_long', 'too_much_written'];

test('each length and hourly limit has words of its own in every language', () => {
	const said = new Set<string>();
	for (const code of Object.keys(locales)) {
		locale.set(code);
		for (const refusal of CODES) said.add(limitRefusalText({ code: refusal, error: 'the server’s English' })!);
	}
	expect(said.size).toBe(CODES.length * 3);
	expect([...said].filter((words) => !words || words.includes('limit_refusal.') || words.includes('English'))).toEqual([]);
	locale.set('en');
	expect(limitRefusalText({ code: 'message_too_long' })).toContain('20,000');
});

test('any other refusal keeps the server’s words', () => {
	for (const other of [null, 'text', {}, { code: 'toString' }, { code: 'muted', error: 'You are muted' }, { error: 'A message can have at most 20,000 characters' }]) {
		expect([limitRefusalText(other), sendRefusalText(other), editRefusalText(other)]).toEqual([null, null, null]);
	}
});

test('a send and an edit say that nothing was sent or saved', () => {
	locale.set('es');
	const refused = { code: 'message_too_long', error: 'English' };
	expect(sendRefusalText(refused)).toBe('No enviado: Un mensaje puede tener como máximo 20.000 caracteres. Envía el resto en otro mensaje o como archivo.');
	expect(editRefusalText(refused)).toBe('No se guardó el cambio. Un mensaje puede tener como máximo 20.000 caracteres. Envía el resto en otro mensaje o como archivo.');
	locale.set('en');
});

test('a wiki page and a forum post are refused in the reader’s language', async () => {
	locale.set('th');
	const wiki = createWikiWorkspace(), forum = createForumWorkspace();
	answer = Response.json({ pages: [], threads: [] });
	await wiki.loadWiki('room');
	await forum.loadThreads('room');
	answer = Response.json({ code: 'body_too_long', error: 'English' }, { status: 400 });
	let refusal: { status: number; reason: string } | null = null;
	expect(await wiki.createWikiPage('room', { title: 't', body: 'b' }, (value) => { refusal = value; })).toBeNull();
	expect(refusal!).toEqual({ status: 400, reason: locales.th.limit_refusal.body_too_long });
	expect(await forum.createThread('room', 'body', 'title')).toBeNull();
	expect(get(forum.forumErrorStore)).toBe(locales.th.limit_refusal.body_too_long);
	answer = Response.json({ error: 'This room cannot be written to' }, { status: 403 });
	expect(await forum.createThread('room', 'body', 'title')).toBeNull();
	expect(get(forum.forumErrorStore)).toBe('This room cannot be written to');
	wiki.dispose(); forum.dispose();
	locale.set('en');
});
