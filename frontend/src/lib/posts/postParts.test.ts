import { describe, expect, test } from 'bun:test';
import { countEntries, groupEntries, pictureWords, placePictures, readEntry, readPost } from './postParts';

const UPDATE = `**What's new, 28 December 2026**

**New**
- **AI**: Connect your own AI.
- **Chat**: Tables in chat.
- **Chat**: Change settings: \`/font 16\` and more.
- **Wiki**:
  - **Search** puts the best match first
  - **History** shows who changed what

**Fixed**
- **Channels**: A room stays in its folder.`;

describe('the parts of a post', () => {
	test('bold lines are the title and the sections', () => {
		const post = readPost(UPDATE);
		expect(post.title).toBe("What's new, 28 December 2026");
		expect(post.lead).toEqual([]);
		expect(post.sections.map((section) => [section.title, section.level, countEntries(section)])).toEqual([['New', 2, 4], ['Fixed', 2, 1]]);
		const [block] = post.sections[0].blocks;
		expect(block.kind === 'entries' && block.entries.map((entry) => entry.label)).toEqual(['AI', 'Chat', 'Chat', 'Wiki']);
		expect(block.kind === 'entries' && block.entries[3].text).toBe('- **Search** puts the best match first\n- **History** shows who changed what');
	});

	test('real headings work the same, and what comes before the first section is the opening', () => {
		const post = readPost('# Six new themes\n27 & 28 December\n\n- **Profile pages**: Your theme.\n- **Reader**: Opens EPUB.\n\n## New\nText.\n\n### Small print\nMore.');
		expect(post.title).toBe('Six new themes');
		expect(post.lead).toEqual([
			{ kind: 'text', text: '27 & 28 December' },
			{ kind: 'entries', entries: [{ label: 'Profile pages', text: 'Your theme.' }, { label: 'Reader', text: 'Opens EPUB.' }] }
		]);
		expect(post.sections).toEqual([
			{ title: 'New', level: 2, blocks: [{ kind: 'text', text: 'Text.' }] },
			{ title: 'Small print', level: 3, blocks: [{ kind: 'text', text: 'More.' }] }
		]);
	});

	test('a post without a title has none, and its line breaks stay', () => {
		const post = readPost('Six new themes.\nTables in chat.\n\nAnd **Wabi** reconnects.');
		expect(post).toEqual({ title: '', lead: [{ kind: 'text', text: 'Six new themes.\nTables in chat.\n\nAnd **Wabi** reconnects.' }], sections: [] });
	});

	test('a title with text right under it keeps the text', () => {
		expect(readPost('**The shed is up**\nCome and see.')).toEqual({ title: 'The shed is up', lead: [{ kind: 'text', text: 'Come and see.' }], sections: [] });
	});

	test('nothing gets lost: code, tables, quotes and mixed lists stay text', () => {
		const text = '- **One**: a\n- two\n\n```js\n**not a title**\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> said';
		expect(readPost(`# T\n\n${text}`).lead).toEqual([{ kind: 'text', text }]);
		expect(readPost('- [x] **Done**: a').lead).toEqual([{ kind: 'text', text: '- [x] **Done**: a' }]);
		expect(readPost('')).toEqual({ title: '', lead: [], sections: [] });
	});

	test('a title or a label never ends in the middle of hidden words', () => {
		const text = '- **||Rose**: her sister||\n- **Lamp**: here';
		expect(readPost(text).lead).toEqual([{ kind: 'text', text }]);
		expect(readPost('# The end ||```js\nboat || 1\n```||\nIt was late.')).toEqual({
			title: 'The end ||```js\nboat || 1\n```||', lead: [{ kind: 'text', text: 'It was late.' }], sections: []
		});
		expect(readPost('- **||Rose||**: ||her *sister*||\n- **Lamp**: ||```js\nboat || 1\n```||\n\n**More ||of it||**\n<wabi-hidden 7>')).toEqual({
			title: '',
			lead: [{ kind: 'entries', entries: [{ label: '||Rose||', text: '||her *sister*||' }, { label: 'Lamp', text: '||```js\nboat || 1\n```||' }] }],
			sections: [{ title: 'More ||of it||', level: 2, blocks: [{ kind: 'text', text: '<wabi-hidden 7>' }] }]
		});
	});

	test('a part that reads otherwise on its own never shows what the whole post hides', () => {
		// The code in a title loses its `, and the end of a block of code has nothing to end without the title.
		expect(readPost('# `a || b` and ||Rose||\nIt was late.').title).toBe('a || b and •••');
		expect(readPost('# Lamp ```\na\n\nb ``` c\n\n||Rose|| ``` d').lead).toEqual([{ kind: 'text', text: 'a\n\nb ``` c\n\n••• ``` d' }]);
	});

	test('a label is bold and set off from its text', () => {
		expect(readEntry('**Chat**: tables')).toEqual({ label: 'Chat', text: 'tables' });
		expect(readEntry('**Chat:** tables')).toEqual({ label: 'Chat', text: 'tables' });
		expect(readEntry('**Chat** - tables')).toEqual({ label: 'Chat', text: 'tables' });
		expect(readEntry('__แชต__: ตาราง')).toEqual({ label: 'แชต', text: 'ตาราง' });
		expect(readEntry('**Interface size** makes everything larger')).toBeNull();
		expect(readEntry('**a** and **b**: both')).toBeNull();
		expect(readEntry('plain')).toBeNull();
		expect(readEntry('**Chat**:')).toBeNull();
	});
});

describe('pictures of a post', () => {
	const named = (...names: string[]) => names.map((name) => ({ name }));
	const placed = (text: string, ...names: string[]) => {
		const { cover, of, rest } = placePictures(readPost(text), named(...names));
		return { cover: cover?.name ?? null, of: Object.fromEntries([...of].map(([entry, picture]) => [entry.label, picture.name])), rest: rest.map((one) => one.name) };
	};
	const LINES = '- **Profile pages**: a\n- **Search**: b\n- **AI**: c';

	test('a picture goes to the line it is named after, the first other one is the cover', () => {
		expect(placed(LINES, 'six-themes.png', 'Profile_Pages.webp', 'wiki-search.png', 'phone.png')).toEqual({
			cover: 'six-themes.png', of: { 'Profile pages': 'Profile_Pages.webp', Search: 'wiki-search.png' }, rest: ['phone.png']
		});
	});

	test('only whole words count, the closest name wins, and no picture is shown twice', () => {
		expect(placed(LINES, 'email.png', 'research.png')).toEqual({ cover: 'email.png', of: {}, rest: ['research.png'] });
		expect(placed('- **Wiki**: a\n- **Wiki**: b', 'wiki-history.png', 'wiki.png')).toEqual({ cover: null, of: { Wiki: 'wiki-history.png' }, rest: [] });
	});

	test('no cover when the first picture belongs to a line, and none without pictures', () => {
		expect(placed(LINES, 'search.png', 'other.png')).toEqual({ cover: null, of: { Search: 'search.png' }, rest: ['other.png'] });
		expect(placed(LINES)).toEqual({ cover: null, of: {}, rest: [] });
	});

	test('the file name in words', () => {
		expect(pictureWords('new-settings_page.png')).toBe('new settings page');
		expect(pictureWords('2026.12 plan.jpeg')).toBe('2026.12 plan');
	});
});

test('lines under the same label are one group, only when they follow each other', () => {
	const entry = (label: string, text: string) => ({ label, text });
	expect(groupEntries([entry('Chat', '1'), entry('Chat', '2'), entry('AI', '3'), entry('Chat', '4')]).map((group) => [group.label, group.entries.length])).toEqual([['Chat', 2], ['AI', 1], ['Chat', 1]]);
});
