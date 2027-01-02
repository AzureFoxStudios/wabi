import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { addMessages } from 'svelte-i18n';
import { initI18n } from './i18n';
import { copyOrSay, copyToClipboard } from './clipboard';
import { toasts } from './toast';
import en from './i18n/locales/en.json';

const before = { navigator: globalThis.navigator, document: globalThis.document };
const put = (name: 'navigator' | 'document', value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
const copied: string[] = [];
let old = true;
/** A page whose older way of copying takes what is selected, as browsers do. */
function page(where: Record<string, unknown>) {
	let field: any = null;
	const place = (name: string) => ({ name, append(element: any) { field = element; element.at = name; } });
	const body = place('body');
	const active = { closest: () => where.dialog ? place('dialog') : null, focus() { copied.push('focus is back'); } };
	put('document', {
		activeElement: active, body,
		createElement: () => ({ style: {}, value: '', focus() {}, setSelectionRange(_from: number, to: number) { this.chosen = this.value.slice(0, to); }, remove() { field = null; }, chosen: '' }),
		execCommand: (what: string) => { if (what === 'copy' && old && field) copied.push(`${field.at}: ${field.chosen}`); return old; }
	});
}

beforeAll(() => { initI18n(); addMessages('en', en); });
beforeEach(() => { copied.length = 0; old = true; toasts.clear(); });
afterEach(() => { put('navigator', before.navigator); put('document', before.document); });

test('copying uses the browser’s clipboard where there is one', async () => {
	put('navigator', { clipboard: { writeText: async (text: string) => { copied.push(text); } } });
	await copyToClipboard('soup');
	expect(copied).toEqual(['soup']);
});

test('on plain http it copies the older way, also inside a dialog, and gives the focus back', async () => {
	put('navigator', {});
	page({});
	expect(await copyOrSay('soup')).toBe(true);
	page({ dialog: true });
	await copyToClipboard('bread');
	expect(copied).toEqual(['body: soup', 'focus is back', 'dialog: bread', 'focus is back']);
	expect(toasts.snapshot().current).toBeNull();
});

test('nothing copied is said, not passed off as copied', async () => {
	put('navigator', { clipboard: { writeText: async () => { throw new Error('denied'); } } });
	page({});
	old = false;
	await expect(copyToClipboard('soup')).rejects.toThrow('denied');
	expect(await copyOrSay('soup')).toBe(false);
	expect(toasts.snapshot().current?.message).toBe(en.image_viewer.copy_failed);
});
