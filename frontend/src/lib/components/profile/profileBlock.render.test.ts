/** A page is words, links and pictures of this server. Whatever somebody types, a visitor gets nothing else. */
import { expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { newBlock, readPage } = await import('$lib/profilePage/model');
const { default: Block } = await import('./ProfileBlock.svelte');
type Block = ReturnType<typeof newBlock>;
const html = (type: Block['type'], more: Partial<Block>) => render(Block as never, { props: { block: { ...newBlock(type), ...more } } } as never).body;

test('markup stays text', () => {
	const shown = html('about', { title: '<b>hi</b>', text: '<script>alert(1)</script><img src=x onerror=alert(1)>' });
	for (const tag of ['<script', '<img', '<b>']) expect(shown.toLowerCase()).not.toContain(tag);
	expect(shown).toContain('&lt;script>');
});

test('a link shows where it goes, and says nothing about the visitor', () => {
	const shown = html('links', { links: [{ label: 'My bank', url: 'https://www.example.org/login' }, { label: '', url: 'https://example.com/a' }] });
	expect(shown).toContain('My bank');
	expect(shown).toContain('<small>example.org</small>');
	expect(shown.match(/rel="noopener noreferrer nofollow"/g)).toHaveLength(2);
});

test('addresses that run something or carry a password are not links', () => {
	const urls = ['javascript:alert(1)', 'data:text/html,x', 'https://me:secret@example.org', 'file:///etc/passwd', 'nonsense'];
	expect(html('links', { links: urls.map((url) => ({ label: 'x', url })) })).not.toContain('<a');
	const page = readPage({ v: 1, rev: 'a', blocks: [{ type: 'links', links: urls.map((url) => ({ label: 'x', url })) }, { type: 'pictures', pictures: [{ url: 'https://tracker.example/x.png' }, { url: '/uploads/ok.png' }] }] });
	expect(page?.blocks[0].links).toEqual([]);
	expect(page?.blocks[1].pictures).toEqual([{ url: '/uploads/ok.png', alt: '' }]);
});

test('lists leave out what is empty', () => {
	expect(html('top', { items: ['Rain', ' ', 'Tea'] }).match(/<li/g)).toHaveLength(2);
	expect(html('now', { rows: [{ doing: 'reading', text: '' }, { doing: 'making', text: 'Soup' }] }).match(/<li/g)).toHaveLength(1);
});
