import { afterEach, beforeAll, expect, test } from 'bun:test';
import { addMessages } from 'svelte-i18n';
import { setChatFilterSettings } from '$lib/chatEnhancements';
import { splitMessageForSending } from '$lib/composerEnhancements';
import { veiled, wholePlaces } from '$lib/hiddenWords';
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

test('a long message is never cut in the middle of something hidden', () => {
	const words = (count: number) => 'word '.repeat(count), parts = (text: string) => splitMessageForSending(text, 250, wholePlaces);
	const secret = '||the butler did it with the lamp||', code = (lines: number) => `\`\`\`\n${'go(a || b);\n'.repeat(lines)}\`\`\``;
	for (const text of [`${words(46)}${secret} ${words(60)}`, `${words(49)}\`the lamp\` ${secret} \`x\``, `${code(25)}\n${secret}\n${code(4)}`, `||${words(80)}butler|| ${words(60)}`, `${words(30)}||${code(24)}||\n${words(30)}`]) {
		const sent = parts(text);
		expect(sent.length).toBeGreaterThan(1);
		expect(sent.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
		expect(sent.map(veiled).join('').replace(/\s/g, '')).toBe(veiled(text).replace(/\s/g, ''));
	}
	expect(parts(`${words(46)}${secret} ${words(60)}`)[1].startsWith(secret)).toBe(true);
	// With nothing hidden it is cut where it always was.
	for (const text of [words(200), `${words(40)}${'go(a, b);\n'.repeat(60)}`]) expect(parts(text)).toEqual(splitMessageForSending(text, 250));
});

test('the chat filter sees the words before they are dressed, and can keep them back', () => {
	setChatFilterSettings({ enabled: true, mode: 'censor', terms: ['butler'], applyToOutgoing: true });
	expect(outgoingWords('/spoiler the butler')).toMatchObject({ text: '||the •••||', spoiler: true });
	setChatFilterSettings({ mode: 'hide' });
	expect(outgoingWords('/spoiler the butler')).toBeNull();
});
