/**
 * How a message looks, on the real components (server-rendered): what a spoiler covers, what a quote
 * may show, files of every kind, and the words of the card in the reader's own language.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
mock.module('$lib/markdown', () => ({ parseMessage: (text: string) => `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>` }));
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));

(await import('$lib/i18n')).initI18n();
const { addMessages, locale } = await import('svelte-i18n');
addMessages('es', (await import('$lib/i18n/locales/es.json')).default);
const { render } = await import('svelte/server');
const { default: MessageContent } = await import('./MessageContent.svelte');
const { default: MessageHeader } = await import('./MessageHeader.svelte');
const { default: MessageReplyPreview } = await import('./MessageReplyPreview.svelte');
const { default: LinkPreviewMarker } = await import('../../../../test/fixtures/LinkPreviewMarker.svelte');

const noop = () => {};
type Room = { id: string; type: string; name: string; forceSpoiler?: boolean };
const ROOM: Room = { id: 'general', type: 'text', name: 'general' };
const SPOILER_ROOM: Room = { ...ROOM, forceSpoiler: true };

afterEach(() => locale.set('en'));

function row(message: Record<string, unknown>, room: Room = ROOM, props: Record<string, unknown> = {}): string {
	const full = { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text: '', ...message };
	return render(MessageContent as any, {
		props: {
			message: full, messageText: String(full.text), albumAnnouncementUploadName: null, translatedText: undefined, translationLoading: false,
			gifCaptionStyleClass: '', displayEnhancementSettingsStore: {}, currentChannel: room.id, channels: [room],
			onOpenMapPanel: noop, onOpenFullMapTab: noop, onOpenPreferredMapSurface: noop, onOpenDirectionsExternal: noop,
			onHandleAlbumActivate: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
			onEnlargeImage: noop, onEnlargeVideo: noop, onImageContextMenu: noop, onDownloadAttachment: noop, onHandleMarkdownContentClick: noop,
			LinkPreviewComponent: LinkPreviewMarker, ensureLinkPreviewLoaded: noop, onHandleAlbumAnnouncementKeydown: noop, ...props
		}
	}).body;
}
/** The opening tag of the element that holds these words. */
const holder = (html: string, words: string) => html.slice(0, html.indexOf(words)).match(/<div[^>]*class="markdown-content[^>]*>(?!.*<div)/s)?.[0] ?? '';

describe('a .blend file is a file like any other', () => {
	const blend = { fileUrl: '/uploads/scene.blend', fileName: 'scene.blend', fileSize: 3 };

	test('alone and among others it can be downloaded, and nothing offers an import', () => {
		const alone = row({ type: 'file', text: 'Shared: scene.blend', ...blend });
		const among = row({ type: 'file', files: [blend, { fileUrl: '/uploads/b.pdf', fileName: 'b.pdf', fileSize: 3 }] });
		for (const html of [alone, among]) {
			expect(html).toContain('download="scene.blend"');
			expect(html).not.toContain('Import settings');
		}
	});
});
