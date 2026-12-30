import { expect, test } from 'bun:test';
// Without a browser the Reader's renderer has no cleaner and gives plain words, so what is checked
// here is what postHtml puts around them. scripts/announcement-ai-browser-smoke.mjs sees the rest.
import { renderPost } from './postHtml';

const picture = (name: string, more = {}) => ({ name, url: `/uploads/${name}`, shown: `/uploads/${name}`, alt: name.replace(/\.\w+$/, '').replace(/-/g, ' '), ...more });
const POST = `# Six new themes

33 changes

- **Profile pages**: Up to **12** blocks.
- **Reader**: Opens PDF.

## New

- **Chat**: Tables.
- **Chat**: \`/mute\` and more.
- **Forum**: Labels.

## Fixed

- **Connection**: It reconnects.`;

test('the title is left to the page, sections count their lines and one label is said once', () => {
	const { cover, body } = renderPost(POST, [], 'Open');
	expect(cover).toBe('');
	expect(body).not.toContain('Six new themes');
	expect(body).toContain('<h2 data-count="3">New</h2>');
	expect(body).toContain('<h2>Fixed</h2>'); // "1" says nothing
	expect(body.match(/<dt>Chat<\/dt>/g)).toHaveLength(1);
	expect(body).toContain('<p>Tables.</p><p>`/mute` and more.</p>');
});

test('a picture stands at the line it is named after, the first other one on top, the rest at the end', () => {
	const pictures = [picture('garden.png'), picture('profile-pages.png', { width: 800, height: 600 }), picture('shed.png')];
	const { cover, body } = renderPost(POST, pictures, 'Open');
	expect(cover).toContain('data-post-picture="0"');
	expect(body).toMatch(/<section class="post-story"><button[^>]*data-post-picture="1"[^>]*><img[^>]*alt="Profile pages" width="800" height="600"/);
	expect(body).not.toContain('<dt>Profile pages</dt>');
	expect(body).toMatch(/<div class="post-strip"><button[^>]*data-post-picture="2"/);
});

test('nothing in a post gets out of its place: titles, labels, words, names and addresses', () => {
	const bad = '<img src=x onerror=alert(1)>', quote = '" onload="alert(1)';
	const { cover, body } = renderPost(
		`# A\n\n${bad}\n\n- **${bad}**: ${bad} <script>alert(1)</script>\n\n## ${bad}\n\nwords [x](javascript:alert(1))`,
		[{ name: 'a.png', url: `/uploads/a.png${quote}`, shown: `/uploads/a.png${quote}`, alt: quote, width: quote as unknown as number, height: 1 }],
		quote
	);
	for (const html of [cover, body]) {
		// Only tags written here; what people wrote is there as words, and no quote ends an attribute.
		for (const tag of html.match(/<[^>]*>/g) ?? []) {
			expect(tag).toMatch(/^<\/?(p|dl|dt|dd|div|h2|button|img)\b/);
			expect(tag.replace(/"[^"]*"/g, '""')).not.toMatch(/\son\w+\s*=/i);
		}
	}
	expect(cover).toContain('width="NaN"');
});

test('hidden words are under a cover wherever they stand, and in no tag', () => {
	const { body } = renderPost(
		'# A\n\nIt was ||the butler||, 2*3 ||is 6 and 2*4 is butler||.\n\n- **||Butler||**: ||the butler||\n\n## ||The butler||\n\nhis code:||```js\nbutler || 1\n```||\n\nand the rest',
		[], 'Open');
	expect(body.split('<span class="spoiler" data-spoiler="true">')).toHaveLength(7);
	const left = body.replace(/<span class="spoiler".*?<\/span>/gs, '');
	expect(left).not.toMatch(/butler|wabi-hidden|\|\|/i);
	for (const tag of ['<h2></h2>', '<dt></dt>', '<dd><p></p></dd>', '<p>and the rest</p>']) expect(left).toContain(tag);
	expect(body).not.toMatch(/<p><span class="spoiler" data-spoiler="true"><p/);
});
