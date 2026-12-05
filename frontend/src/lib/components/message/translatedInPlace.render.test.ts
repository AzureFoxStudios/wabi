/**
 * Translator Assist renders a translation in place of the body (X-style): only one copy of the
 * text shows, as plain text, with a quiet "Translated from … · Show original" line.
 */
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
const { translatorLanguageName } = await import('./translatorLanguageName');

const noop = () => {};
const TEXT = { id: 'general', type: 'text', name: 'general' };

function renderMessage(text: string, extra: Record<string, unknown> = {}): string {
	const message = { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text };
	return render(MessageContent as any, {
		props: {
			message,
			messageText: text,
			albumAnnouncementUploadName: null,
			translatedText: undefined,
			translationLoading: false,
			gifCaptionStyleClass: '',
			displayEnhancementSettingsStore: {},
			currentChannel: TEXT.id,
			channels: [TEXT],
			onOpenMapPanel: noop, onOpenFullMapTab: noop, onOpenPreferredMapSurface: noop, onOpenDirectionsExternal: noop,
			onHandleAlbumActivate: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
			onEnlargeImage: noop, onEnlargeVideo: noop, onImageContextMenu: noop, onDownloadAttachment: noop,
			onOpenBlendImportSettings: noop, onOpenModelInDedicatedTab: noop, onHandleMarkdownContentClick: noop,
			LinkPreviewComponent: LinkPreviewMarker, ensureLinkPreviewLoaded: noop, onHandleAlbumAnnouncementKeydown: noop,
			...extra
		}
	}).body;
}

beforeAll(async () => {
	const { waitLocale } = await import('svelte-i18n');
	await waitLocale();
});

describe('translation in place', () => {
	test('shows only the translation, as plain text, with a Show original toggle', () => {
		const html = renderMessage('สวัสดีครับ', { translatedText: 'Hello **@everyone** <b>x</b>', translationSourceLang: 'th' });
		expect(html).not.toContain('สวัสดีครับ');
		expect(html).toContain('class="translated-text"');
		expect(html).toContain('Hello **@everyone** &lt;b>x&lt;/b>');
		expect(html).not.toContain('class="md"');
		expect(html).toContain('Translated from Thai');
		expect(html).toMatch(/<button[^>]*class="translation-toggle"[^>]*aria-pressed="false"[^>]*>\s*Show original/);
	});

	test('without a translation the original renders and no attribution shows', () => {
		const html = renderMessage('hello there');
		expect(html).toContain('<p class="md">hello there</p>');
		expect(html).not.toContain('translation-attribution');
	});

	test('unknown source language falls back to the plain label', () => {
		const html = renderMessage('hola', { translatedText: 'hello' });
		expect(html).toContain('Translated');
		expect(html).not.toContain('Translated from');
	});

	test('a manual request in flight keeps the original and shows a quiet hint', () => {
		const html = renderMessage('hola', { translationLoading: true });
		expect(html).toContain('<p class="md">hola</p>');
		expect(html).toContain('translation-attribution is-loading');
	});

	test('a manual error shows under the original', () => {
		const html = renderMessage('hola', { translationError: 'Translator failed (500)' });
		expect(html).toContain('<p class="md">hola</p>');
		expect(html).toContain('Translation failed: Translator failed (500)');
	});
});

describe('translatorLanguageName', () => {
	test('localizes and falls back to the code', () => {
		expect(translatorLanguageName('th', 'en')).toBe('Thai');
		expect(translatorLanguageName('th', 'es').toLowerCase()).toBe('tailandés');
		expect(translatorLanguageName('xx', 'en')).toBe('xx');
		expect(translatorLanguageName(undefined, 'en')).toBe('');
		expect(translatorLanguageName('not a code!', 'en')).toBe('');
	});
});
