import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Glob } from 'bun';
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
	expect(filterOutgoing('A Rumor about soup')).toBe('A ••• about soup');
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
test('every place that sends words asks the filter, or says here why not', () => {
	const places: Record<string, 'asks' | `no: ${string}`> = {
		'components/chat/ChatComposer.svelte': 'asks',
		'components/DirectDmDialog.svelte': 'asks',
		'components/MessageList.svelte': 'asks',
		'components/ShareToChannelModal.svelte': 'asks',
		'components/TrayConversation.svelte': 'asks',
		'components/media-albums/MediaAlbumsTabImpl.svelte': 'no: the line that tells the chat about a new album is Wabi’s own',
		'directDm/directDmSession.ts': 'no: DirectDmDialog hands it words that were asked about',
		'flow/FlowSend.svelte': 'asks',
		'forwardMessage.ts': 'asks',
		'messageEdits.ts': 'no: both places an edit is written in have asked',
		'messageStore.ts': 'no: what comes in here has been asked about, and may be a message that waited',
		'polls/PollForm.svelte': 'asks',
		'unsentMessages.ts': 'no: it sends again what was asked about the first time'
	};
	const root = new URL('.', import.meta.url).pathname;
	const found: Record<string, string> = {};
	for (const file of new Glob('**/*.{ts,svelte}').scanSync(root)) {
		if (/\.test\.ts$/.test(file)) continue;
		const source = readFileSync(root + file, 'utf8');
		if (/\b(sendMessage|sendChatMessage|sendDirectMessage|editMessage)\(|emit\('message'/.test(source)) found[file] = /\b(filterOutgoing|outgoingWords)\(/.test(source) ? 'asks' : 'no';
	}
	expect(found).toEqual(Object.fromEntries(Object.entries(places).map(([file, answer]) => [file, answer.split(':')[0]])));
});

test('and where words leave in several ways, each of them asks', () => {
	const part = (file: string, from: string) => {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		expect(source).toContain(from);
		const rest = source.slice(source.indexOf(from) + from.length);
		return rest.slice(0, rest.search(/\n\t(async )?function /));
	};
	const composer = './components/chat/ChatComposer.svelte';
	expect(part('./components/chat/outgoingWords.ts', 'export function outgoingWords(')).toContain('filterOutgoing(');
	expect(part(composer, 'async function handleSubmit(')).toMatch(/filterOutgoing\([^]*editMessage\([^]*outgoingWords\(typed\)/);
	for (const sends of ['async function handleGifSelect(', 'async function uploadDraft(']) expect(part(composer, sends)).toContain('outgoingWords(');
	expect(part('./components/MessageList.svelte', 'async function saveEdit(')).toMatch(/filterOutgoing\([^]*editMessage\(/);
});
