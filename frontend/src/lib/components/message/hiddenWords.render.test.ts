/** Words hidden between ||marks|| in a message: what shows before and after they are opened. On the real components, server-rendered. */
import { afterEach, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// The sanitizer needs a browser, so it steps aside here.
mock.module('dompurify', () => ({ default: { sanitize: (html: string) => html, addHook: () => {} } }));
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));

(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { uncover, coverAgain, coverOfAll } = await import('$lib/spoilers');
const { setServerSpoilAll, setServerUnspoilAll } = await import('$lib/serverSettings');
const { default: MessageContent } = await import('./MessageContent.svelte');
const { default: WikiChanges } = await import('../WikiChanges.svelte');
const { applyChatFilter } = await import('$lib/chatEnhancements');
const { default: LinkPreviewMarker } = await import('../../../../test/fixtures/LinkPreviewMarker.svelte');

const noop = () => {};
const ROOM = { id: 'general', type: 'text', name: 'general' };
const LINK = 'https://news.example/who';
let count = 0;

/** A message with an id of its own, because what was opened stays open. */
function message(text: string, more: Record<string, unknown> = {}) {
	const own = { id: `m-${++count}`, user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text, ...more };
	return {
		whole: coverOfAll(own),
		draw: (room: Record<string, unknown> = ROOM, props: Record<string, unknown> = {}): string => render(MessageContent as any, {
			props: {
				message: own, messageText: text, albumAnnouncementUploadName: null, translatedText: undefined, translationLoading: false,
				gifCaptionStyleClass: '', displayEnhancementSettingsStore: {}, currentChannel: room.id, channels: [room],
				onOpenMapPanel: noop, onOpenFullMapTab: noop, onOpenPreferredMapSurface: noop, onOpenDirectionsExternal: noop,
				onHandleAlbumActivate: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
				onEnlargeImage: noop, onEnlargeVideo: noop, onImageContextMenu: noop, onDownloadAttachment: noop, onHandleMarkdownContentClick: noop,
				LinkPreviewComponent: LinkPreviewMarker, ensureLinkPreviewLoaded: noop, onHandleAlbumAnnouncementKeydown: noop, ...props
			}
		}).body
	};
}
const cards = (html: string) => html.split('data-link-preview').length - 1;
/** The name of a cover, as a press on it hands it over. */
const keyOf = (html: string, piece = 0): string => [...html.matchAll(/data-covers="([^"]*)"/g)][piece][1];
/** Covers that can be pressed. */
const buttons = (html: string) => (html.match(/data-covers="[^>]*role="button"/g) ?? []).length;

afterEach(() => { setServerUnspoilAll(false); setServerSpoilAll(false); });

test('a link in hidden words shows its card once they are open, and not before', () => {
	for (const more of [{}, { type: 'gif', gifUrl: '/uploads/a.gif' }, { type: 'file', fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 1 }]) {
		const { draw } = message(`it ends ||like ${LINK} says||`, more);
		const key = keyOf(draw());
		expect(cards(draw())).toBe(0);
		expect(buttons(draw())).toBe(1);
		uncover(key);
		expect(cards(draw())).toBe(1);
		expect(draw()).toContain('class="spoiler revealed"');
		coverAgain(key);
		expect(cards(draw())).toBe(0);
	}
});

test('a picture in hidden words is loaded once they are open, and one beside them at once', () => {
	const { draw } = message('||one ![](/uploads/1.png)|| and ![](/uploads/2.png) and ||three ![](/uploads/3.png)||');
	const loads = () => [...draw().matchAll(/ src="[^"]*\/uploads\/(\d)\.png/g)].map(([, name]) => name).join('');
	expect(loads()).toBe('2');
	uncover(keyOf(draw(), 1));
	expect(loads()).toBe('23');
	// The writer or the room covers all of it: then none.
	const whole = message('||one ![](/uploads/1.png)|| and ![](/uploads/2.png)', { isSpoiler: true });
	expect(whole.draw()).not.toContain(' src=');
	uncover(whole.whole);
	expect(whole.draw().match(/ src="/g)?.length).toBe(2);
});

test('each piece opens on its own, and a link beside them keeps its card', () => {
	const { draw } = message(`||one ${LINK}/1|| and ${LINK}/2 and ||three ${LINK}/3||`);
	expect(cards(draw())).toBe(1);
	uncover(keyOf(draw(), 1));
	expect(cards(draw())).toBe(2);
	expect(draw()).not.toContain(`data-link-preview="${LINK}/1"`);
});

test('the card of a linked page and of code waits too', () => {
	const entities = [{ kind: 'wiki_page', targetId: 'p1', label: 'Who did it', previewTitle: 'Who did it', start: 9, end: 12 }];
	const page = message('it was ||who|| there', { entities });
	expect(page.draw()).not.toContain('class="unfurl');
	uncover(keyOf(page.draw()));
	expect(page.draw()).toContain('class="unfurl');
	const project = { id: 'pro', type: 'lore', name: 'pro' };
	const code = message('see ||^c/src/app.ts||');
	expect(code.draw(project)).not.toContain('class="chat-citation-list');
	uncover(keyOf(code.draw(project)));
	expect(code.draw(project)).toContain('class="chat-citation-list');
});

test('one press: a message covered as a whole, by its writer or its room, has one button and is open after it', () => {
	for (const [more, room] of [[{ isSpoiler: true }, ROOM], [{}, { ...ROOM, forceSpoiler: true }]]) {
		const { whole, draw } = message(`||like ${LINK} says||`, more);
		expect(buttons(draw(room))).toBe(1);
		expect(cards(draw(room))).toBe(0);
		uncover(whole);
		expect(buttons(draw(room))).toBe(0);
		expect(draw(room)).not.toContain('data-spoiler="true"');
		expect(cards(draw(room))).toBe(1);
	}
});

test('a hidden block of code is one cover, wherever it begins, and keeps the card of a link in it', () => {
	const code = `\`\`\`\nthe butler, see ${LINK}\n\`\`\``;
	const texts = [`- **Rose**: ||${code}||\n- **Lamp**: walked on`, `> Rose: ||${code}||\n\nwalked on`, `| a | b |\n|---|---|\n| ||${code}|| | walked on |`, `<p>||${code}||</p>\n\nwalked on`, `||${code.slice(0, -4)}||\nwalked on`];
	for (const text of texts) {
		const { draw } = message(text);
		const readable = draw().replace(/<span class="spoiler".*?<\/span>/gs, '');
		expect({ text, covers: buttons(draw()), cards: cards(draw()), left: /butler|\|\||```|wabi-hidden/.exec(readable)?.[0], rest: readable.includes('walked on') }).toEqual({ text, covers: 1, cards: 0, left: undefined, rest: true });
		uncover(keyOf(draw()));
		expect({ text, covers: buttons(draw()), open: draw().includes('class="spoiler revealed"') }).toEqual({ text, covers: 0, open: true });
	}
});

test('somebody who hides everything for themselves still opens hidden words one by one', () => {
	setServerSpoilAll(true);
	const { whole, draw } = message(`it ends ||like ${LINK} says||`);
	uncover(whole);
	expect(buttons(draw())).toBe(1);
	expect(cards(draw())).toBe(0);
	uncover(keyOf(draw()));
	expect(cards(draw())).toBe(1);
});

test('somebody who shows everything sees hidden words at once', () => {
	const { draw } = message(`it ends ||like ${LINK} says||`);
	setServerUnspoilAll(true);
	expect(draw()).not.toContain('data-spoiler="true"');
	expect(cards(draw())).toBe(1);
});

test('a translation and the start of a long message keep hidden words to themselves', () => {
	const text = 'it was ||the butler||';
	const { draw } = message(text);
	expect(draw(ROOM, { translatedText: 'fue ||el mayordomo||', translationSourceLang: 'es' }).replace(/<span class="spoiler".*?<\/span>/gs, '')).not.toContain('mayordomo');
	const long = message(`# ||The butler|| did it\n\n||The butler|| came in.\n\n${'He walked on. '.repeat(200)}`);
	for (const room of [ROOM, { ...ROOM, type: 'announcement' }]) {
		const html = long.draw(room).replace(/<span class="spoiler".*?<\/span>/gs, '');
		expect(html).toContain('walked on');
		expect(html).not.toContain('butler');
	}
});

const NEWS = { id: 'news', type: 'announcement', name: 'news' };
const soup = { type: 'file', fileUrl: '/uploads/soup.png', fileName: 'soup.png', fileSize: 1 };

test('in a post, hidden words are a cover like any other', () => {
	const { draw } = message('**Soup**\n\nIt is ||pumpkin|| again.\n\n- **Bread**: ||none left||', soup);
	expect(draw(NEWS)).toContain('<article class="post');
	expect(buttons(draw(NEWS))).toBe(2);
	uncover(keyOf(draw(NEWS)));
	expect(buttons(draw(NEWS))).toBe(1);
	expect(draw(NEWS)).toContain('class="spoiler revealed"');
	setServerUnspoilAll(true);
	expect(buttons(draw(NEWS))).toBe(0);
});

test('in a post and at the start of a long message, hidden words are not cut in two', () => {
	const readable = (html: string) => html.replace(/<span class="spoiler".*?<\/span>/gs, '');
	const block = '||```\nthe butler\n```||';
	const later = 'He walked on. '.repeat(200);
	const posts = [
		'**Soup**\n\n- **||Rose**: the butler||\n- **Lamp**: walked on', `**Soup**\n\n- **Rose**: ${block}\n- **Lamp**: walked on`,
		`# Soup ${block}\nwalked on`, `**Soup**\n\n## Rose ${block}\n- **Lamp**: walked on`
	].map((text) => [text, message(text, soup).draw(NEWS)]);
	const long = message(`# Soup ${block}\n${later}`);
	for (const [text, html] of [...posts, ['long', long.draw()], ['long, in a post', long.draw(NEWS)]]) {
		expect({ text, covered: /the butler|•••/.test(html), left: /butler|\|\|/.exec(readable(html))?.[0] }).toEqual({ text, covered: true, left: undefined });
		expect(html).toContain(text.startsWith('**Soup**\n\n##') ? 'Rose •••' : 'walked on');
	}
});

test('in a post, a picked name stands where it was picked', () => {
	const entities = [{ kind: 'user', targetId: 'mira', label: 'mira', displayText: '@mira', start: 14, end: 19 }];
	const { draw } = message('**Soup**\n\nAsk @mira first, then everybody who likes soup can come.', { ...soup, entities });
	expect(draw(NEWS).replace(/<[^>]+>/g, '')).toContain('Ask @mira first, then everybody who likes soup can come.');
	expect(draw(NEWS)).toContain('data-ref-id="mira"');
});

test('the list of what changed on a wiki page covers hidden words too', () => {
	const before = { title: 'Lamp', body: 'It was ||Rose||.\n||```\nthe butler\n```||' }, after = { title: 'Lamp', body: 'It was ||the butler||, `a || b`.\nend' };
	const html = render(WikiChanges as any, { props: { before, after, label: 'What changed' } }).body.replace(/<!--.*?-->/g, '');
	expect(html).toContain('It was <span class="spoiler" data-spoiler="true">||the butler||</span>, `a || b`.');
	expect(html.replace(/<span class="spoiler".*?<\/span>/gs, '')).not.toMatch(/Rose|butler/);
});

/** What nobody has to open first. */
const readable = (html: string) => html.replace(/<span class="spoiler" .*?<\/span>/gs, '');

test('a translation has covers of its own: another language may say it in another order', () => {
	const { draw } = message('||Rose|| was killed by ||Kai||');
	const same = { translatedText: '||Kai|| mató a ||Rosa||' };
	uncover(keyOf(draw(), 0));
	expect(buttons(draw(ROOM, same))).toBe(2);
	expect(readable(draw(ROOM, same))).not.toMatch(/Kai|Rosa/);
	uncover(keyOf(draw(ROOM, same), 1));
	expect(readable(draw(ROOM, same))).toContain('Rosa');
	expect(readable(draw(ROOM, same))).not.toContain('Kai');
	// The message itself is as open as it was.
	expect(readable(draw())).not.toContain('Kai');
});

test('a translation that lost the marks has one cover, until everything in the message is open', () => {
	const { draw } = message('it was ||the butler|| or ||Rose||');
	const lost = ['fue | | el mayordomo | | o ||Rosa||', 'fue el mayordomo o <Rosa>', '||fue|| ||el mayordomo|| o ||Rosa||'];
	for (const translatedText of lost) {
		const html = draw(ROOM, { translatedText });
		expect({ translatedText, covers: buttons(html), told: /mayordomo|Rosa/.exec(readable(html))?.[0] }).toEqual({ translatedText, covers: 1, told: undefined });
	}
	uncover(keyOf(draw(ROOM, { translatedText: lost[0] })));
	expect(readable(draw(ROOM, { translatedText: lost[0] }))).toContain('mayordomo');
	uncover(keyOf(draw(), 0));
	expect(buttons(draw(ROOM, { translatedText: lost[1] }))).toBe(1);
	uncover(keyOf(draw(), 1));
	for (const translatedText of lost.slice(1)) expect(buttons(draw(ROOM, { translatedText }))).toBe(0);
	expect(draw(ROOM, { translatedText: lost[1] })).toContain('fue el mayordomo o &lt;Rosa>');
	setServerUnspoilAll(true);
	expect(draw(ROOM, { translatedText: lost[2] })).toContain('fue el mayordomo o Rosa');
});

test('what was opened in one translation opens nothing in the next one', () => {
	const { draw } = message(`It was ||Rose|| or ||Kai||. ${'He walked on. '.repeat(200)}`);
	uncover(keyOf(draw(ROOM, { translatedText: 'fue ||Rosa|| o ||Kai||' }), 0));
	for (const translatedText of ['es war Rose oder Kai', 'es war ||Rose|| oder ||Kai||']) expect(readable(draw(ROOM, { translatedText }))).not.toMatch(/Rose|Kai/);
});

test('the word filter moves no cover: a picked name keeps its place, or is one no longer', () => {
	const words = 'banana @mira ||Rose|| and @kai banana';
	const pick = (name: string) => ({ kind: 'user', targetId: name, label: name, displayText: `@${name}`, start: words.indexOf(`@${name}`), end: words.indexOf(`@${name}`) + name.length + 1 });
	const { draw } = message(words, { entities: [pick('mira'), pick('kai')] });
	for (const [terms, names] of [[['banana'], ['mira', 'kai']], [['mira', 'n'], ['kai']]] as const) {
		const filtered = applyChatFilter(words, 'incoming', { enabled: true, mode: 'censor', terms: [...terms], replacement: '•••', applyToIncoming: true, applyToOutgoing: false });
		const html = draw(ROOM, { messageText: filtered.text, filtered: filtered.pieces });
		expect({ terms, left: /Rose|\|\|/.exec(readable(html))?.[0], covers: buttons(html) }).toEqual({ terms, left: undefined, covers: 1 });
		expect([...html.matchAll(/data-ref-id="([^"]*)"/g)].map((found) => found[1])).toEqual([...names]);
	}
});

test('the name of an album and the words of a role gate have their covers too, and each opens its own', () => {
	const picture = { type: 'file', files: [{ fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 1 }] };
	for (const { draw } of [message('Opened album "||Rose||"'), message('Shared 1 photos in album "||Rose||"', picture), message('||Rose||, pick one\nFor ||Rose|| only', { type: 'role_gate' })]) {
		const covers = buttons(draw());
		expect(covers).toBe(draw().includes('role-gate-card') ? 2 : 1);
		expect(readable(draw())).not.toMatch(/Rose|\|\|/);
		uncover(keyOf(draw()));
		expect(buttons(draw())).toBe(covers - 1);
		expect(readable(draw())).toContain('Rose');
	}
});

test('hidden words in a translation can be opened, where the message has no cover for them too', () => {
	const later = 'He walked on. '.repeat(200);
	const cases: Array<[text: string, more: Record<string, unknown>, room: Record<string, unknown>]> = [
		[`it was ||the butler||. ${later}`, {}, ROOM], [`it was ||the butler||. ${later}`, {}, NEWS], ['**Who**\n\nIt was ||the butler||.', soup, NEWS],
		['![||a lamp||](/uploads/lamp.png) it was ||the butler||', {}, ROOM]
	];
	for (const [text, more, room] of cases) for (const translatedText of ['fue ||el mayordomo||', 'fue el mayordomo']) {
		const { draw } = message(text, more);
		const props = { translatedText };
		for (const key of [...draw(room).matchAll(/data-covers="([^"]*)"/g)]) uncover(key[1]);
		expect({ text, translatedText, covers: buttons(draw(room, props)) }).toEqual({ text, translatedText, covers: 1 });
		expect(draw(room, props).replace(/<span class="spoiler" .*?<\/span>/gs, '')).not.toContain('mayordomo');
		uncover(keyOf(draw(room, props)));
		expect(buttons(draw(room, props))).toBe(0);
		expect(draw(room, props)).toContain('el mayordomo');
	}
	// A cover of the message opens no other words of the translation.
	const { draw } = message('![||a lamp||](/uploads/lamp.png) it was ||the butler||');
	uncover(keyOf(draw()));
	expect(draw(ROOM, { translatedText: '![||una vela||](/uploads/lamp.png) fue ||el mayordomo||' }).replace(/<span class="spoiler" .*?<\/span>/gs, '')).not.toMatch(/vela|mayordomo/);
});

test('an edit covers the hidden words of a message again', () => {
	const { draw } = message('||a boat|| ||a lamp||');
	uncover(keyOf(draw()));
	expect(buttons(draw())).toBe(1);
	expect(buttons(draw(ROOM, { messageText: '||the butler|| ||a boat||' }))).toBe(2);
	const post = message('**Soup**\n\nIt is ||pumpkin||.', soup);
	uncover(keyOf(post.draw(NEWS)));
	expect(buttons(post.draw(NEWS))).toBe(0);
	expect(buttons(post.draw(NEWS, { messageText: '**Soup**\n\nIt is ||the butler||.' }))).toBe(1);
});

test('in a post, two lines that say the same keep the page that was picked in each', () => {
	const text = '**Soup**\n\n- **Rose**: see the plan\n- **Lamp**: see the plan';
	const pick = (targetId: string, start: number) => ({ kind: 'user', targetId, label: 'the plan', displayText: 'the plan', start, end: start + 8 });
	const entities = [pick('first', text.indexOf('the plan')), pick('second', text.lastIndexOf('the plan'))];
	const html = message(text, { ...soup, entities }).draw(NEWS);
	expect([...html.matchAll(/data-ref-id="([^"]*)"/g)].map((found) => found[1])).toEqual(['first', 'second']);
});
