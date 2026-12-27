import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const locale = (name: string) => JSON.parse(read(`../i18n/locales/${name}.json`)).member_timeout as Record<string, string>;

test('the profile shows the card after its actions, never on your own profile', () => {
	const popout = read('UserPopoutImpl.svelte');
	expect(popout).toMatch(/\{#snippet personal\(\)\}\s*\{#if !isOwnProfile && liveUser\}<MemberTimeoutCard user=\{liveUser\} \/>\{\/if\}/);
	expect(popout.indexOf('{@render personal()}')).toBeGreaterThan(popout.indexOf('{@render actions()}'));
});

test('the card never shows the words of the server', () => {
	const card = read('MemberTimeoutCard.svelte');
	expect(card).toContain('canSeeMemberTimeouts');
	expect(card).toContain('confirmAction');
	expect(card).not.toContain('.error');
	expect(card).not.toContain('{@html');
});

test('every text exists in the three languages and says what is not touched', () => {
	const [en, es, th] = ['en', 'es', 'th'].map(locale);
	for (const key of Object.keys(en)) for (const other of [es, th]) {
		expect(other[key]?.length).toBeGreaterThan(0);
		expect(other[key], key).not.toBe(en[key]);
	}
	for (const part of ["all of this member's", 'ban', 'channel mute', 'private chats']) expect(en.scope).toContain(part);
	expect(en.source_no_report).toContain('safety rule, or');
	for (const text of [en.cannot_lift, en.refused]) {
		expect(text).toContain('owner placed');
		expect(text).toContain('no record');
	}
	expect(Object.values(en).join(' ')).not.toContain('word filter');
	expect(en.not_told).not.toMatch(/straight away|speak again/);
});
