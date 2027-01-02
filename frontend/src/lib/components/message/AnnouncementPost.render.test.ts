/** Which messages an announcement room draws as a post (design contract §7.19), and what is on it. */
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();

mock.module('$lib/markdown', () => ({
	parseMessage: (text: string) => `<p class="md">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`
}));
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));

(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: MessageContent } = await import('./MessageContent.svelte');
const { default: LinkPreviewMarker } = await import('../../../../test/fixtures/LinkPreviewMarker.svelte');

const noop = () => {};
const news = { id: 'news', type: 'announcement', name: 'garden-news' };
const file = (fileName: string, more = {}) => ({ fileUrl: `/uploads/${fileName}`, fileName, fileSize: 10, ...more });

/** The HTML without the marks Svelte leaves in it. */
function draw(text: string, message: Record<string, unknown> = {}, props: Record<string, unknown> = {}): string {
	return render(MessageContent as any, {
		props: {
			message: { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1, type: message.files ? 'file' : 'text', text, ...message },
			messageText: text, albumAnnouncementUploadName: null, translatedText: undefined, translationLoading: false, gifCaptionStyleClass: '',
			displayEnhancementSettingsStore: {}, currentChannel: 'news', channels: [news],
			onOpenMapPanel: noop, onOpenFullMapTab: noop, onOpenPreferredMapSurface: noop, onOpenDirectionsExternal: noop,
			onHandleAlbumActivate: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
			onEnlargeImage: noop, onEnlargeVideo: noop, onImageContextMenu: noop, onDownloadAttachment: noop,
			onHandleMarkdownContentClick: noop,
			LinkPreviewComponent: LinkPreviewMarker, ensureLinkPreviewLoaded: noop, onHandleAlbumAnnouncementKeydown: noop,
			...props
		}
	}).body.split(/<!--[^>]*>/).join('');
}
const isPost = (html: string) => /<article class="post/.test(html);
const LONG = `# The garden in winter\n\nWhat we did.\n\n## Beds\n\n- **North**: ${'Dug over. '.repeat(250)}\n- **South**: Covered.`;
const pictures = [file('garden.png'), file('north-bed.png')];

beforeAll(async () => { await (await import('svelte-i18n')).waitLocale(); });

describe('a post in an announcement room', () => {
	test('a message with pictures, and a long one', () => {
		expect(isPost(draw('Look', { files: pictures }))).toBe(true);
		expect(isPost(draw(LONG))).toBe(true);
		expect(isPost(draw('We open at nine.'))).toBe(false);
	});

	test('not in another room, and not what is hidden, translated or another kind of file', () => {
		expect(isPost(draw('Look', { files: pictures }, { channels: [{ ...news, type: 'text' }] }))).toBe(false);
		expect(isPost(draw('Look', { files: pictures, isSpoiler: true }))).toBe(false);
		expect(isPost(draw('Look', { files: pictures }, { translatedText: 'Mira', translationSourceLang: 'es' }))).toBe(false);
		expect(isPost(draw('Look', { files: [...pictures, file('plan.pdf')] }))).toBe(false);
	});

	test('the title, the picture on top, the line with its picture, and the way to the rest', () => {
		const html = draw('**Winter**\n\nCold.\n\n- **North bed**: Dug over.\n- **Shed**: New roof.\n\n## Fixed\n\n- **Tap**: Shut.\n- **Gate**: Hung.', { files: pictures });
		expect(html).toMatch(/<h3[^>]*>Winter<\/h3>/);
		expect(html).toMatch(/class="cover[^>]*>\s*<img src="[^"]*garden\.png[^"]*" alt="garden"/);
		expect(html).toMatch(/<li[^>]*><button[^>]*class="tile[^>]*>\s*<img src="[^"]*north-bed\.png[^"]*" alt="North bed"/);
		expect(html).toMatch(/<dt[^>]*>Shed<\/dt>/);
		expect(html).toMatch(/Fixed\s*<b[^>]*>2<\/b>/);
		expect(html).toContain('Read it all');
		expect(html).not.toContain('Tap');
	});

	test('nothing to open when everything is on the card', () => {
		expect(draw('**Winter**\n\nCold.', { files: [file('garden.png')] })).not.toContain('Read it all');
		// What an upload without words says by itself is not a title or a line.
		expect(draw('Shared 2 files', { files: pictures })).not.toContain('Shared 2 files');
	});
});

describe('a poll that the card of a message does not show', () => {
	const poll = '```poll\nWhat do we plant?\n- Beans\n- Peas\n```';
	const alone = /<div class="poll-under[^>]*>\s*<pre class="language-poll"><code>What do we plant\?/;
	test('under a later heading of a post it stands below the words', () => {
		expect(draw(`**Winter**\n\nCold.\n\n## Vote\n\n${poll}`, { files: pictures })).toMatch(alone);
		expect(draw(`**Winter**\n\n${poll}`, { files: pictures })).not.toMatch(alone);
	});
	test('in a post that is cut short, the card takes the place of its words', () => {
		const html = draw(`${poll}\n\n${'Dug over. '.repeat(250)}`);
		expect(isPost(html)).toBe(true);
		expect(html).toMatch(alone);
		expect(html).not.toContain('Poll: What do we plant?');
	});
	test('and in any message that only opens in the Reader, unless it is hidden', () => {
		const talk = { channels: [{ ...news, type: 'text' }] };
		const html = draw(`${'Dug over. '.repeat(250)}\n\n${poll}`, {}, talk);
		expect(html).toMatch(alone);
		expect(html).not.toContain('Poll: What do we plant?');
		expect(draw(`${'Dug over. '.repeat(250)}\n\n${poll}`, { isSpoiler: true }, talk)).not.toContain('What do we plant?');
		expect(draw(`${'Dug over. '.repeat(250)}\n\n||\n${poll}\n||`, {}, talk)).not.toContain('What do we plant?');
	});
});
