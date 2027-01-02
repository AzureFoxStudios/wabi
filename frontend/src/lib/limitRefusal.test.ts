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
const { editRefusalText, limitRefusalText, refusalReason, sendRefusalText } = await import('./limitRefusal');
const { createForumWorkspace } = await import('./forumStore');
const { createWikiWorkspace } = await import('./wikiStore');
const locales = {
	en: (await import('./i18n/locales/en.json')).default,
	es: (await import('./i18n/locales/es.json')).default,
	th: (await import('./i18n/locales/th.json')).default
};
for (const [code, words] of Object.entries(locales)) addMessages(code, words);
init({ fallbackLocale: 'en', initialLocale: 'en' });

/** What the server answers with (message_content.rs, writing_limits.rs, upload_limits.rs, socketio/messages.rs and socketio/poll_rules.rs). */
const CODES = ['poll_locked', 'poll_votes_there', 'poll_gone', 'poll_over', 'room_keeps_now', 'message_too_long', 'encrypted_message_too_long', 'send_too_large', 'title_too_long', 'too_many_tags', 'body_too_long', 'caption_too_long', 'link_too_long', 'settings_too_long', 'too_much_written', 'too_many_reviews', 'notes_full', 'file_name_too_long', 'too_many_uploads', 'server_full'];

test('each limit, a room that keeps its messages by now, and a poll with votes has words of its own in every language', () => {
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
	for (const other of [null, 'text', {}, { code: 'toString' }, { code: 'safety_rule', error: 'No links to shops here' }, { error: 'A message can have at most 20,000 characters' }]) {
		expect([limitRefusalText(other), sendRefusalText(other), editRefusalText(other)]).toEqual([null, null, null]);
	}
});

test('whoever may not write here reads why, in every language, and until when', () => {
	const until = new Date(Date.now() + 3 * 86_400_000).toISOString(), today = new Date(new Date().setHours(23, 59, 0, 0));
	for (const code of Object.keys(locales)) {
		locale.set(code);
		const words = locales[code as keyof typeof locales].delivery;
		expect(refusalReason({ code: 'muted', error: 'You are muted' })).toBe(words.why_muted);
		expect(sendRefusalText({ code: 'timed_out' })).toBe(words.not_sent.replace('{reason}', words.why_timed_out));
		expect(refusalReason({ code: 'timed_out', until })).toBe(words.why_timed_out_until.replace('{when}', new Date(until).toLocaleString(code, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })));
		expect(refusalReason({ code: 'timed_out', until: today.toISOString() })).toBe(words.why_timed_out_until.replace('{when}', today.toLocaleString(code, { hour: 'numeric', minute: '2-digit' })));
		// It was not decided whether the person may: that is said, and not that they may not.
		expect(refusalReason({ code: 'rules_unavailable' })).toBe(words.why_could_not_check);
	}
	locale.set('en');
});

test('every reason the app gives has its words', () => {
	const words = locales.en.delivery as Record<string, string>;
	for (const key of Object.keys(words).filter((name) => name.startsWith('why_') && !name.startsWith('why_timed_out_until'))) {
		const code = key.slice(4);
		if (code !== 'could_not_check') expect(refusalReason({ code })).toBe(words[key]);
	}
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
