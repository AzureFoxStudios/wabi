import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { backupTargetsFor, resumeTargetsFor, usableBot } from './projectAssistantTargets';

const computer = (workerId: string, botUserId: number, model = 'm') => ({ workerId, botUserId, harness: 'h', provider: 'p', model });
const workers = [computer('a1', 1), computer('a2', 1), computer('b1', 2), computer('c1', 3), computer('old', 1, 'other')];
const bot = (id: number, usableByYou?: unknown) => ({ id, name: `bot-${id}`, isBot: true, usableByYou: usableByYou as boolean });
const members = [bot(1, true), bot(2, true), bot(3, false), { id: 9, name: 'person', isBot: false }];
const run = (viewerMayMove?: unknown, provider = 'p') => ({ botUserId: 1, provider, model: 'm', viewerMayMove: viewerMayMove as boolean });
const ids = (found: { workerId: string }[]) => found.map(({ workerId }) => workerId);

describe('where a request can go on', () => {
	test('whoever may move it sees every computer that fits, others only those of its bot', () => {
		expect(ids(resumeTargetsFor(run(true), workers, members))).toEqual(['a1', 'a2', 'b1']);
		for (const no of [false, undefined, 'true', 1]) expect(ids(resumeTargetsFor(run(no), workers, members))).toEqual(['a1', 'a2']);
		expect(ids(resumeTargetsFor(run(true, ''), workers, members))).toEqual(['a1', 'a2', 'b1', 'old']);
	});
	test('a bot that is not shared here is offered nowhere, also when the server did not say', () => {
		expect(usableBot(members, 3)).toBe(false);
		expect(usableBot([bot(1), bot(2, 'yes')], 1)).toBe(false);
		expect(usableBot([bot(1), bot(2, 'yes')], 2)).toBe(false);
		expect(usableBot(members, 9)).toBe(false);
		expect(ids(backupTargetsFor(workers[0], workers, members))).toEqual(['a2', 'b1']);
		expect(backupTargetsFor(undefined, workers, members)).toEqual([]);
	});
});

describe('the screen', () => {
	const source = readFileSync(join(import.meta.dir, 'ProjectAssistant.svelte'), 'utf8');
	const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(readFileSync(join(import.meta.dir, `../i18n/locales/${locale}.json`), 'utf8')).project_assistant);
	test('uses these answers for the list, the note, the bots and Send', () => {
		expect(source).toContain('...resumeTargetsFor(run, workers, members).map(computerOption)');
		expect(source).toContain("{#if !mayMoveRun(run)}");
		expect(source).toContain('disabled: !usableBot(members, member.id) }))');
		expect(source).toMatch(/type="submit"[^>]*disabled=\{[^}]*!botUsable/);
	});
	test('says why, in three languages, without naming the member', () => {
		for (const key of ['move_requester_only', 'bot_sponsored']) {
			expect(new Set(texts.map((text) => text[key])).size).toBe(3);
			for (const text of texts) expect(text[key]).toBeTruthy();
		}
		expect(texts[0].bot_sponsored).toStartWith('marked as paid for by');
	});
});
