/**
 * How a message looks, on the real components (server-rendered): what a spoiler covers, what a quote
 * may show, files of every kind, and the words of the card in the reader's own language.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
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
const { default: EditReplyStatus } = await import('../chat/EditReplyStatus.svelte');
const { channels } = await import('$lib/channelStore');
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

test('a message brings no style sheet of its own into the page', () => {
	expect(row({ text: 'the lake' })).toContain('the lake');
	expect(row({ text: 'the lake' })).not.toContain('<style');
});

describe('a covered picture', () => {
	const sealed = { fileUrl: '/uploads/9.bin', fileName: 'who-did-it.png', fileSize: 1, attachmentEncryption: { scheme: 'dm-e2ee-v1', iv: 'x', epoch: 1, mimeType: 'image/png' } };
	const picture = { fileUrl: '/uploads/1.png', fileName: 'who-did-it.png', fileSize: 1 }, other = { fileUrl: '/uploads/2.png', fileName: 'lake.png', fileSize: 1 };
	const film = { fileUrl: '/uploads/3.mp4', fileName: 'who-did-it.mp4', fileSize: 1 };

	test('is not in the page until somebody opens it, no name of it either, and then only that one', async () => {
		const { uncover } = await import('$lib/spoilers');
		const messages = [{ ...picture }, { files: [picture, other] }, { ...film }, { files: [film, other] }, { ...sealed }];
		for (const [at, files] of messages.entries()) {
			const message = { id: `covered-${at}`, type: 'file', isSpoiler: true, ...files };
			const closed = row(message);
			expect({ at, name: /who-did-it|lake/.exec(closed)?.[0] }).toEqual({ at, name: undefined });
			// Nothing that could load: no picture, no film, and no encrypted one on its way.
			expect(closed).not.toMatch(/<img|<video|<source|e2ee-loading/);
			expect(closed).toContain('aria-label="Spoiler. Click to show it"');
			uncover(/data-covers="([^"]*)"/.exec(closed)![1]);
			const open = row(message);
			if (at === 4) { expect(open).toContain('e2ee-loading'); continue; }
			expect(open.match(/<(?:img|video)/g)?.length).toBe(1);
			expect(open).toContain('spoiler revealed');
			expect(open.includes('lake')).toBe(false);
			if (at !== 3) expect(open).toContain('who-did-it');
			expect(row({ ...message, isSpoiler: false })).toContain(at === 3 ? 'lake' : 'who-did-it');
		}
	});

	test('an emoji that is a message waits with its name too', () => {
		const emoji = { type: 'emoji', emojiName: 'butler', emojiUrl: '/uploads/b.png' };
		expect(row(emoji)).toContain('alt="butler"');
		expect(row(emoji, SPOILER_ROOM)).not.toContain('butler');
		expect(row(emoji, SPOILER_ROOM)).not.toContain('<img');
	});

	test('one on another server, in a message that stays on the device, does not show its address either', async () => {
		const { uncover } = await import('$lib/spoilers');
		const { markE2eeObserved } = await import('$lib/e2eeEnvelope');
		const far = { ...markE2eeObserved({ encrypted: true, e2ee: true, e2eeVerified: true }), id: 'far', type: 'file', isSpoiler: true, fileUrl: 'https://pictures.example/butler.png', fileName: 'butler.png', fileSize: 1 };
		expect(row(far)).not.toMatch(/>[^<]*butler|(?:href|src)="[^"]*butler/);
		expect(row(far)).not.toContain('remote-media-gate');
		uncover(`far/${far.fileUrl}`);
		expect(row(far)).toContain('remote-media-gate');
	});

	test('no mixture of fields and covers brings a picture from another server past the question', async () => {
		const { coverOfAll, uncover } = await import('$lib/spoilers');
		const { markE2eeObserved } = await import('$lib/e2eeEnvelope');
		const kept = { ...markE2eeObserved({ encrypted: true, e2ee: true, e2eeVerified: true }), type: 'file' };
		const far = { fileUrl: 'https://pictures.example/a.png', fileName: 'a.png', fileSize: 1 };
		const loads = (html: string) => /<(?:img|video|source)[^>]*pictures\.example/.test(html);
		// Both the file of the message and a list, of which only one is drawn.
		const both = row({ ...kept, id: 'both', ...far, files: [picture] });
		expect([loads(both), both.includes('remote-media-gate')]).toEqual([false, true]);
		// Its own file is no picture: it says its name, so the cover takes the place of all of it.
		const paper = { fileUrl: 'https://pictures.example/plan.pdf', fileName: 'the plan.pdf', fileSize: 1 };
		for (const message of [{ ...paper, files: [picture] }, { ...paper, files: [picture, { ...picture, fileUrl: '/uploads/two.png' }] }, { ...picture, files: [paper] }, { ...paper, files: [{ ...paper, fileName: 'a.png' }] }])
			expect(row({ ...kept, id: 'paper', isSpoiler: true, ...message })).not.toMatch(/the plan|pictures\.example/);
		// An opened album draws its files without covers of their own.
		const album = { ...kept, id: 'album', isSpoiler: true, text: 'Shared 2 photos in album "Trip"', files: [far, { ...far, fileUrl: 'https://pictures.example/b.png' }] };
		expect(row(album)).not.toContain('pictures.example');
		uncover(coverOfAll(album));
		expect([loads(row(album)), row(album).includes('remote-media-gate')]).toEqual([false, true]);
	});

	test('no card of a link tells what a cover holds that was typed as HTML', () => {
		const text = (typed: string) => row({ id: 'typed', type: 'text', text: typed });
		const lake = 'https://pictures.example/lake.png';
		expect(text(lake)).toContain('embedded-image');
		for (const tag of ['<span class="spoiler">', '<span title="a > b < c" class="spoiler">'])
			expect(text(`who was it: ${tag}![x](${lake})</span>`)).not.toContain('embedded-image');
	});

	test('a GIF, here or on another server, waits without its address', async () => {
		const { uncover } = await import('$lib/spoilers');
		const gif = { id: 'gif', type: 'gif', gifUrl: '/uploads/butler.gif', isSpoiler: true };
		expect(row(gif)).not.toMatch(/butler|<img/);
		uncover('gif/gif');
		expect(row(gif)).toMatch(/<img[^>]* src="[^"]*\/uploads\/butler\.gif/);
	});
});

describe('a spoiler room covers every message', () => {
	const covered = (tag: string) => tag.includes('data-spoiler="true"') && tag.includes('spoiler');

	test('plain words, and the words under a picture or a GIF', () => {
		const messages = [
			{ text: 'the butler did it' },
			{ type: 'gif', gifUrl: '/uploads/a.gif', text: 'the butler did it' },
			{ type: 'file', fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 1, text: 'the butler did it' }
		];
		for (const message of messages) {
			expect(covered(holder(row(message, SPOILER_ROOM), 'the butler'))).toBe(true);
			expect(covered(holder(row(message), 'the butler'))).toBe(false);
		}
	});

	test('a cover is a button with a name, for the keyboard and for a screen reader', () => {
		const tag = holder(row({ text: 'the butler did it' }, SPOILER_ROOM), 'the butler');
		expect(tag).toContain('role="button"');
		expect(tag).toContain('tabindex="0"');
		expect(tag).toContain('aria-label="Spoiler. Click to show it"');
	});

	test('nothing hangs below a covered message: no link card, no card of a linked page', () => {
		const entities = [{ kind: 'wiki_page', targetId: 'p1', label: 'Who did it', previewTitle: 'Who did it', start: 0, end: 3 }];
		const message = { text: 'see https://news.example/who', entities };
		expect(row(message)).toContain('data-link-preview');
		expect(row(message)).toContain('class="unfurl');
		const html = row(message, SPOILER_ROOM);
		expect(html).not.toContain('data-link-preview');
		expect(html).not.toContain('class="unfurl');
	});

	test('a file that is no picture and a shared album do not even say their name', () => {
		const pdf = { fileUrl: '/uploads/butler.pdf', fileName: 'butler.pdf', fileSize: 1 };
		const photo = { fileUrl: '/uploads/butler.png', fileName: 'butler.png', fileSize: 1 };
		const messages = [
			{ type: 'file', text: 'Shared: butler.pdf', ...pdf },
			{ type: 'file', text: 'the butler did it', files: [photo, pdf] },
			{ type: 'file', text: 'Shared 2 photos in album "butler"', files: [photo, photo] },
			{ type: 'text', text: 'Opened album "butler"' }
		];
		for (const message of messages) {
			const html = row(message, SPOILER_ROOM);
			expect(html).not.toContain('butler');
			expect(html).toContain('data-spoiler="true"');
			expect(row(message)).toContain('butler');
			expect(row(message)).not.toContain('data-spoiler="true"');
		}
	});

	test('once opened it is open, and somebody who shows everything sees it at once', async () => {
		const { coverOfAll, uncover } = await import('$lib/spoilers');
		const message = { id: 'opened', text: 'see https://news.example/who' };
		expect(row(message, SPOILER_ROOM)).toContain(`data-covers="${coverOfAll(message)}"`);
		uncover(coverOfAll(message));
		const html = row(message, SPOILER_ROOM);
		expect(html).toContain('data-link-preview');
		expect(html).not.toContain('data-spoiler');
		// Its writer changes it: what stands there now was not opened by anybody.
		const edited = row({ ...message, text: 'it was https://news.example/butler' }, SPOILER_ROOM);
		expect(edited).toContain('data-spoiler="true"');
		expect(edited).not.toContain('data-link-preview');
	});
});

describe('a quote, above a reply and above the field', () => {
	beforeAll(() => channels.set([ROOM, { ...SPOILER_ROOM, id: 'finale' }] as never));
	afterAll(() => channels.set([]));
	const quoted = (message: Record<string, unknown>) => ({ id: 'q', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', ...message });
	const above = (message: Record<string, unknown>, inSpoilerRoom = false): string[] => [
		render(MessageReplyPreview as any, { props: { replyToMsg: quoted(message), channelId: inSpoilerRoom ? 'finale' : ROOM.id, onJumpToMessage: noop } }).body,
		render(EditReplyStatus as any, { props: { replyingTo: quoted(message), roomCovered: inSpoilerRoom, onCancelEdit: noop, onCancelReply: noop } }).body
	];

	test('of a covered message it says only that', () => {
		for (const html of [...above({ text: 'the butler did it', isSpoiler: true }), ...above({ text: 'the butler did it' }, true)]) {
			expect(html).not.toContain('butler');
			expect(html).toContain('Spoiler');
		}
	});

	test('hidden words in the middle stay hidden', () => {
		for (const html of above({ text: 'it was ||the butler||' })) {
			expect(html).toContain('it was •••');
			expect(html).not.toContain('butler');
		}
	});

	test('files, GIFs and stickers say what they are, in your language', () => {
		locale.set('es');
		const picture = { fileUrl: '/uploads/table.png', fileName: 'table.png' };
		for (const [message, words] of [
			[{ type: 'file', text: 'Shared: table.png', ...picture }, 'Imagen'],
			[{ type: 'file', text: 'Shared 2 files', files: [picture, { fileUrl: '/uploads/menu.pdf', fileName: 'menu.pdf' }] }, '2 archivos'],
			[{ type: 'file', text: 'our table', ...picture }, 'our table'],
			[{ type: 'gif', text: 'Shared a GIF' }, 'GIF']
		] as const) for (const html of above(message)) {
			expect(html).toContain(words);
			expect(html).not.toContain('Shared');
		}
	});
});

describe('words in the reader\'s language', () => {
	test('the role after a name', () => {
		locale.set('es');
		const header = (tone: string) => render(MessageHeader as any, {
			props: {
				author: { id: 'user-2', dbUserId: 2, username: 'iris' }, displayUsername: 'iris', message: { id: 'm', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text: '' },
				deletionLabel: null, isPersonalPinned: false, groupedWithPrevious: false, displayEnhancementSettingsStore: {},
				onUsernameClick: noop, getUserColor: () => '#888888', getTopRoleBadgeLabel: () => null, getTopRoleBadgeTone: () => tone,
				shouldShowStaffTag: () => true, formatTime: () => '10:00', formatTimeTooltip: () => ''
			}
		}).body;
		expect(header('mod')).toContain('title="Moderador"');
		expect(header('admin')).toContain('title="Administrador de la comunidad"');
		expect(header('owner')).toMatch(/title="Propietario de la comunidad"[^>]*>\s*Propietario\s*</);
	});

	test('the card of a shared album', () => {
		locale.set('es');
		const files = [{ fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 1 }, { fileUrl: '/uploads/b.png', fileName: 'b.png', fileSize: 1 }];
		const message = { type: 'file', text: 'Shared 2 photos in album "Trip"', files };
		const html = row(message);
		for (const word of ['Álbum compartido', '2 elementos', 'Añadir medios', 'Abrir álbumes', 'Vista previa']) expect(html).toContain(word);
		for (const word of ['Shared album', 'items', 'Add Media', 'Open Album', 'Preview<']) expect(html).not.toContain(word);
		expect(row(message, ROOM, { albumAnnouncementUploadName: 'Trip' })).toContain('Subiendo...');
	});
});
