import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { addMessages } from 'svelte-i18n';
import { initI18n } from '$lib/i18n';
import { setChatFilterSettings } from './chatEnhancements';
import { filterOutgoing } from './outgoingFilter';
import { toasts } from './toast';
import en from './i18n/locales/en.json';

const said = () => toasts.snapshot().current?.message ?? null;
beforeAll(() => { initI18n(); addMessages('en', en); });
beforeEach(() => { toasts.clear(); setChatFilterSettings({ enabled: true, mode: 'censor', terms: ['rumor'], replacement: '***', applyToOutgoing: true }); });
afterAll(() => { toasts.clear(); setChatFilterSettings({ enabled: false, terms: [] }); });

test('a word you blocked does not leave this device', () => {
	expect(filterOutgoing('A Rumor about soup')).toBe('A *** about soup');
	expect(said()).toBeNull();
});

test('a filter that hides whole messages keeps yours back and says which word it was', () => {
	setChatFilterSettings({ mode: 'hide' });
	expect(filterOutgoing('a rumor')).toBeNull();
	expect(said()).toContain('rumor');
	expect(filterOutgoing('soup')).toBe('soup');
});

test('"Messages you send" can be switched off', () => {
	setChatFilterSettings({ mode: 'hide', applyToOutgoing: false });
	expect(filterOutgoing('a rumor')).toBe('a rumor');
});

// The filter was cut out of the sending once, and nobody noticed for half a year.
test('every field that sends words asks the filter', () => {
	const part = (file: string, from: string) => {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		expect(source).toContain(from);
		const rest = source.slice(source.indexOf(from) + from.length);
		return rest.slice(0, rest.search(/\n\t(async )?function /));
	};
	const composer = './components/chat/ChatComposer.svelte';
	expect(part(composer, 'function outgoing(')).toContain('filterOutgoing(');
	expect(part(composer, 'async function handleSubmit(')).toMatch(/filterOutgoing\([^]*editMessage\([^]*outgoing\(typed\)/);
	for (const sends of ['async function handleGifSelect(', 'async function uploadSelectedFiles(']) expect(part(composer, sends)).toContain('outgoing(');
	expect(part('./components/MessageList.svelte', 'function saveEdit(')).toMatch(/filterOutgoing\([^]*editMessage\(/);
	expect(part('./components/QuickResourcesPanel.svelte', 'async function sendMicroDm(')).toMatch(/filterOutgoing\([^]*sendMessage\(/);
});
