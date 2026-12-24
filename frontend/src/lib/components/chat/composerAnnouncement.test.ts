import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { announcementMenuLimits, composerPostingBlocked } from './composerPrivacy';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const locale = (name: string) => JSON.parse(read(`../../i18n/locales/${name}.json`));

describe('an Announcement channel for somebody who cannot post there', () => {
	test('only staff get the field', () => {
		for (const role of ['member', '', undefined, null, 'guest', 'Owner']) expect(composerPostingBlocked('announcement', role)).toBe(true);
		for (const role of ['mod', 'admin', 'owner']) expect(composerPostingBlocked('announcement', role)).toBe(false);
		for (const kind of ['text', 'dm', null, undefined]) expect(composerPostingBlocked(kind, 'member')).toBe(false);
	});

	test('the message menu follows the same rule', () => {
		const closed = { canEdit: false, canRespond: false, canPromote: false };
		const open = { canEdit: true, canRespond: true, canPromote: true };
		expect(announcementMenuLimits('announcement', 'member')).toEqual(closed);
		expect(announcementMenuLimits('announcement', undefined)).toEqual(closed);
		expect(announcementMenuLimits('announcement', 'mod')).toEqual(open);
		expect(announcementMenuLimits('text', 'member')).toEqual(open);
		expect(announcementMenuLimits(undefined, undefined)).toEqual(open);
	});

	test('the screens use it', () => {
		const composer = read('./ChatComposer.svelte');
		expect(composer).toContain('composerPostingBlocked(roomType, $currentUser?.highestRole)');
		expect(composer).toContain("$_('chat.compose.announcement_staff_only')");
		// The sentence stands in place of the field, not beside it.
		expect(composer.indexOf('{#if postingBlocked}')).toBeLessThan(composer.indexOf('<textarea class="composer__input"'));
		const list = read('../MessageList.svelte');
		expect(list).toContain('announcementMenuLimits(activeMessageChannel?.type, $currentUser?.highestRole)');
		expect(list.match(/canEdit=\{roomLimits\.canEdit\}/g)).toHaveLength(2);
		expect(list.match(/canRespond=\{roomLimits\.canRespond\}/g)).toHaveLength(2);
		expect(read('../MessageItemContent.svelte')).toContain('{canRespond}');
		expect(read('../message/MessageListOverlays.svelte')).toContain('{canRespond}');
	});

	test('the sentence is there in every language', () => {
		const text = (name: string) => locale(name).chat.compose.announcement_staff_only as string;
		expect(text('en')).toContain('Only moderators and above post');
		for (const name of ['es', 'th']) {
			expect(text(name)?.length).toBeGreaterThan(10);
			expect(text(name)).not.toBe(text('en'));
		}
	});
});
