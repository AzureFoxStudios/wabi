import { afterEach, describe, expect, test } from 'bun:test';
import { paintBrowserBar } from './themeManager';

const saved = (globalThis as { document?: unknown }).document;
const page = (content: string) => {
	const meta = { content, getAttribute: () => meta.content, setAttribute: (_: string, value: string) => void (meta.content = value) };
	(globalThis as { document?: unknown }).document = { querySelector: () => meta };
	return meta;
};
afterEach(() => { (globalThis as { document?: unknown }).document = saved; });

describe('the browser bar follows the page', () => {
	test('from the boot colour to one theme and then the next', () => {
		const meta = page('#101315');
		paintBrowserBar('#1a1033');
		expect(meta.content).toBe('#1a1033');
		paintBrowserBar('#ffffff');
		expect(meta.content).toBe('#ffffff');
	});

	test("an operator's brand colour is left alone", () => {
		const meta = page('#ff0055');
		paintBrowserBar('#1a1033');
		expect(meta.content).toBe('#ff0055');
	});
});
