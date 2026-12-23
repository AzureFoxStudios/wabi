import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askChoice, askText, setAskMount, type AskDialogProps } from './ask';
import { splitQuestion } from './confirm';

let shown: AskDialogProps[] = [];
let removed = 0;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	shown = [];
	removed = 0;
	setAskMount((props) => { shown.push(props); return { destroy: () => { removed += 1; } }; });
});
afterEach(() => setAskMount(null));

const line = { title: 'Rename layout', confirm: 'Save', cancel: 'Cancel' };

describe('askText', () => {
	test('gives the trimmed answer and removes the dialog', async () => {
		const answer = askText({ ...line, value: 'desk' });
		await settle();
		expect(shown[0].text?.value).toBe('desk');
		shown[0].onanswer('  studio ');
		expect(await answer).toBe('studio');
		expect(removed).toBe(1);
	});

	test('cancel and an empty line are both no answer, unless empty means something', async () => {
		const cancelled = askText(line);
		await settle();
		shown[0].onanswer(null);
		expect(await cancelled).toBeNull();
		const empty = askText(line);
		await settle();
		shown[1].onanswer('   ');
		expect(await empty).toBeNull();
		const cleared = askText({ ...line, allowEmpty: true });
		await settle();
		shown[2].onanswer('');
		expect(await cleared).toBe('');
	});

	test('a second question replaces the first, which resolves with nothing', async () => {
		const first = askText(line);
		await settle();
		const second = askChoice({ title: 'Choose an album', cancel: 'Cancel', choices: [{ value: '7', label: 'Kiln' }] });
		expect(await first).toBeNull();
		await settle();
		shown[1].onanswer('7');
		expect(await second).toBe('7');
		expect(removed).toBe(2);
	});

	test('a dialog that cannot be shown is no answer', async () => {
		const log = console.error;
		console.error = () => {};
		setAskMount(() => { throw new Error('no document'); });
		try { expect(await askText(line)).toBeNull(); } finally { console.error = log; }
	});
});

describe('splitQuestion', () => {
	test('makes the question the title and the rest the consequence', () => {
		expect(splitQuestion('Delete Kiln? This removes the place.')).toEqual({ title: 'Delete Kiln?', body: 'This removes the place.' });
		expect(splitQuestion('Discard unsaved changes to this note?')).toEqual({ title: 'Discard unsaved changes to this note?' });
	});
});

/** The text without every stretch from `start` up to and with `end`; one that never ends (`image/*`) stays. */
function without(text: string, start: string, end: string): string {
	let kept = '';
	let from = 0;
	for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, from)) {
		const stop = text.indexOf(end, at + start.length);
		if (stop < 0) break;
		kept += text.slice(from, at);
		from = stop + end.length;
	}
	return kept + text.slice(from);
}

/**
 * The desktop app's dialog plugin replaces window.confirm with an async function: its promise is
 * always truthy, so `if (!window.confirm(...)) return` lets a ban or a delete straight through.
 */
describe('nothing asks with a browser box', () => {
	/** No route reaches these files; they leave this list when they are deleted or rewritten. */
	const UNREACHABLE = new Set([
		'components/LoreChannel.svelte', 'components/map/mapDraftHelpers.ts', 'addons/server-map/map/mapDraftHelpers.ts',
		'components/settings/admin/AdminSettingsCommunityNodes.svelte', 'components/settings/admin/AdminSettingsPayments.svelte'
	]);
	const code = (text: string) => without(without(text, '<!--', '-->'), '/*', '*/').replace(/^\s*\/\/.*$/gm, '');

	test('no window.confirm, alert or prompt in the app', () => {
		const root = import.meta.dir;
		const found: string[] = [];
		for (const file of new Glob('**/*.{svelte,ts}').scanSync(root)) {
			if (file.includes('.test.') || UNREACHABLE.has(file)) continue;
			const text = code(readFileSync(join(root, file), 'utf8'));
			for (const hit of text.matchAll(/(?<![\w$.'"])(?:(?:window|globalThis)\.)?(?:confirm|alert|prompt)\(/g)) found.push(`${file}: ${hit[0]}`);
		}
		expect(found).toEqual([]);
	});
});
