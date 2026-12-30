import { afterEach, beforeAll, expect, test } from 'bun:test';
import { addMessages } from 'svelte-i18n';
import { setChatFilterSettings } from '$lib/chatEnhancements';
import { initI18n } from '$lib/i18n';
import en from '$lib/i18n/locales/en.json';
import { outgoingWords } from './outgoingWords';

beforeAll(() => { initI18n(); addMessages('en', en); });
afterEach(() => setChatFilterSettings({ enabled: false, terms: [] }));

test('typed words go out the same from every field', () => {
	expect(outgoingWords('  Soup at seven? ')).toMatchObject({ text: 'Soup at seven?', spoiler: false });
	expect(outgoingWords('/me waves')).toMatchObject({ words: 'waves', text: '*waves*', spoiler: false });
	expect(outgoingWords('/spoiler the butler')).toMatchObject({ text: '||the butler||', spoiler: true });
});

test('the chat filter sees the words before they are dressed, and can keep them back', () => {
	setChatFilterSettings({ enabled: true, mode: 'censor', terms: ['butler'], applyToOutgoing: true });
	expect(outgoingWords('/spoiler the butler')).toMatchObject({ text: '||the •••||', spoiler: true });
	setChatFilterSettings({ mode: 'hide' });
	expect(outgoingWords('/spoiler the butler')).toBeNull();
});
