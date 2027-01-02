import { describe, expect, test } from 'bun:test';
import type { LockState, LockView } from './callLock/callLock';
import { callLockWords } from './callLockWords';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

const text = (language: object, key: string): unknown => key.split('.').reduce<any>((at, name) => at?.[name], language);
const WHY = ['older-app', 'no-key-there', 'no-key-here', 'older-server', 'livekit'] as const;
const views: LockView[] = [
	{ state: 'asking' }, { state: 'waiting' }, { state: 'missing' }, { state: 'new-device' }, { state: 'left-out' }, { state: 'locked' }, { state: 'locked', twice: 'user-2' },
	...WHY.flatMap((why): LockView[] => [{ state: 'open', why }, { state: 'ask', why }])
];
const keysOf = (view: LockView, group: boolean) => { const words = callLockWords(view, group)!; return [words.state, words.sentence, words.more, words.answer?.label].filter((key) => key !== undefined); };
const inEnglish = (view: LockView, group: boolean) => keysOf(view, group).map((key) => text(en, key)).join(' ');

describe('what a call says about its lock', () => {
	test('every word of it is there in every language, and names the same things as in English', () => {
		const names = (one: unknown) => [...new Set(String(one).match(/\{\w+\}/g))].sort();
		for (const view of views) for (const group of [false, true]) for (const key of keysOf(view, group)) for (const language of [en, es, th]) {
			expect(text(language, key), key).toBeString();
			expect(names(text(language, key)), key).toEqual(names(text(en, key)));
		}
	});

	test('nothing is said where there is no call, where one is alone in it, and where it is over', () => {
		for (const view of [undefined, { state: 'alone' }, { state: 'wrong', why: 'signature' }] as (LockView | undefined)[]) expect([callLockWords(view), callLockWords(view, true)]).toEqual([null, null]);
	});

	test('in a group it is about one of them, and not about the whole call', () => {
		for (const state of ['missing', 'new-device', 'left-out'] as LockState[]) {
			expect(inEnglish({ state }, true)).toContain('{name}');
			expect(inEnglish({ state }, true)).not.toContain('nobody hears');
		}
		expect(inEnglish({ state: 'ask', why: 'older-app' }, true)).toContain('This group');
		expect(inEnglish({ state: 'locked', twice: 'user-2' }, true)).toContain('{name}');
		expect(inEnglish({ state: 'locked' }, true)).not.toContain('{name}');
	});

	test('only who can change something gets a button, and an open call says that the server can read it', () => {
		expect(views.map((view) => `${view.state} ${callLockWords(view, true)!.answer?.what ?? '-'}`).filter((one, at, all) => all.indexOf(one) === at)).toEqual([
			'asking -', 'waiting -', 'missing tryAgain', 'new-device accept', 'left-out -', 'locked -', 'open -', 'ask talkAnyway'
		]);
		for (const why of WHY) expect(inEnglish({ state: 'open', why }, true)).toStartWith(en.privacy.state.server_readable);
		expect(inEnglish({ state: 'locked' }, true)).toStartWith(en.privacy.state.experimental_encryption);
	});
});
