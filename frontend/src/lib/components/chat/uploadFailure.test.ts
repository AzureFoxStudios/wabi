import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { addMessages, init } from 'svelte-i18n';
import en from '../../i18n/locales/en.json';

// The breaks between two tries go by a hundred times faster here.
const clock = globalThis.setTimeout;
(globalThis as { setTimeout: unknown }).setTimeout = (call: () => void, ms = 0) => clock(call, ms / 100);

// A photo that does not get through stays in the box. The reader has to learn why: "Please try again"
// helps nobody who is muted, or whose conversation still waits for encryption.

mock.module('$lib/authSession', () => ({ getAuthToken: () => 'test-token', getGuestSessionId: () => null, getStoredDbUserId: () => 1, sameSignIn: (a: string, b: string) => a === b }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'realm' }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
class MediaAlbumApiError extends Error { constructor(words: string, readonly status: number) { super(words); } }
const unused = async () => { throw new Error('not here'); };
mock.module('$lib/api', () => ({
	MediaAlbumApiError, createMediaAlbum: unused, listMediaAlbums: unused, addMediaAlbumItem: unused, deleteMediaAlbumItem: unused,
	checkMediaAlbum: unused, listMediaAlbumItems: unused, setMediaAlbumItemSpoiler: unused, setMediaAlbumItemWords: unused
}));
mock.module('./smallCopy', () => ({ addSmallCopy: async () => undefined, makeSmallCopy: async () => null }));
/** Why a file cannot be encrypted, if it cannot. */
let sealing: () => Error | null = () => null;
mock.module('$lib/e2ee', () => ({ encryptAttachmentForChannel: async () => { asked.push('how it stands'); const why = sealing(); if (why) throw why; return null; }, getE2eeRoomStatus: unused, storedE2eeRoomStatus: () => null }));
addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });
(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

let asked: string[] = [];
/** What the server answers: the first init, a piece, and every later init. */
let answers: { init?: Response; piece?: Response; again?: Response } = {};
const refusal = (error: string, more = {}) => Response.json({ error, type: 'Forbidden', ...more }, { status: 403 });
(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL) => {
	const what = new URL(String(input)).pathname.split('/').pop()!;
	const first = !asked.includes('init');
	asked.push(what);
	const given = what === 'init' ? (first ? answers.init : answers.again) : what === 'chunk' ? answers.piece : undefined;
	return given?.clone() ?? Response.json({ uploadId: 'u', uploadToken: 't', uploadedBytes: what === 'init' ? 0 : 5, fileUrl: '/uploads/u' });
};

const { E2eeUnansweredError } = await import('$lib/e2eeSendFailure');
const { orchestrateUpload } = await import('./uploadOrchestrator');
const { NoAlbumHereError, uploadFailureText } = await import('./uploadFailure');
const { RequestTimeoutError } = await import('$lib/apiRequest');

/** What the toast says after a photo was sent into such a conversation. */
const said = (channelType: string, signal?: AbortSignal) => orchestrateUpload({
	files: [new File(['photo'], 'photo.png', { type: 'image/png' })], channelId: 'hall', channelType, dmChannelId: undefined, dmOtherDbUserId: null,
	authToken: null, messageInput: '', replyToId: undefined, markAsSpoiler: false, captionEntities: [], createAlbum: false, albumName: '', albumNameSuggested: false,
	albumScopeType: null, albumScopeId: null, targetAlbum: null, getCompressionMetadata: () => undefined, onProgress: () => {}, signal
}).then(() => 'sent', uploadFailureText);

const MUTED = 'You are muted in this channel.';
const CHANGED = 'Couldn’t check who can read this conversation. Nothing was sent. Try again.';

describe('a photo that did not get through says why', () => {
	beforeEach(() => { asked = []; answers = {}; sealing = () => null; });

	test('the server refuses it: its reason, in the reader’s language where Wabi knows it, also between two pieces, and nobody asks again', async () => {
		answers = { init: refusal(MUTED, { code: 'muted', until: null }) };
		expect(await said('text')).toBe(en.delivery.why_muted);
		asked = [];
		answers = { piece: refusal('Invalid upload token'), again: refusal(MUTED) };
		expect(await said('text')).toBe(MUTED);
		expect(asked).toEqual(['init', 'chunk', 'init']);
	});

	test('a limit of the server says what to do about it, in the language of the app', async () => {
		for (const [code, status] of [['file_name_too_long', 400], ['too_many_uploads', 400], ['server_full', 507]] as const) {
			asked = [];
			answers = { init: Response.json({ code, error: 'The English of the server.' }, { status }) };
			expect(await said('text')).toBe(en.limit_refusal[code]);
			expect(asked).toEqual(['init']);
		}
		// One this version has no words for yet.
		asked = [];
		answers = { init: Response.json({ code: 'one_day', error: 'The English of the server.' }, { status: 400 }) };
		expect(await said('text')).toBe('The English of the server.');
	});

	test('any other failure keeps its number to itself', async () => {
		answers = { init: Response.json({ error: 'disk /var/wabi is full' }, { status: 500 }) };
		expect(await said('text')).toBe(en.chat_composer.upload_failed);
	});

	test('nobody answered, or something in front of Wabi did: that the files wait, and what for', () => {
		const status = (status: number) => Object.assign(new Error(`Chunk upload failed (${status})`), { status });
		for (const why of [new TypeError('Failed to fetch'), new RequestTimeoutError(), status(502), status(503), status(504)])
			expect(uploadFailureText(why)).toBe(en.chat_composer.upload_no_answer);
		// It did answer.
		for (const why of [status(500), status(401), new Error('?')]) expect(uploadFailureText(why)).toBe(en.chat_composer.upload_failed);
		expect(uploadFailureText(new MediaAlbumApiError('Album not found', 404))).toBe(en.chat_composer.album_gone);
	});

	const PENDING = new Error('Encryption is pending. The file was not uploaded. Wait for participants or choose server-readable messages.');
	const HOW = 'how it stands';
	const nobody = (status?: number) => new E2eeUnansweredError(new TypeError('Failed to fetch'), status);

	test('a hole in the line: how the conversation stands is asked again like anything else, and nothing of the file goes up before', async () => {
		const holes = [nobody(), nobody(503), nobody(429)];
		sealing = () => holes.shift() ?? null;
		expect(await said('dm')).toBe('sent');
		expect(asked).toEqual([HOW, HOW, HOW, HOW, 'init', 'chunk', 'complete']);
	});

	test('Stop ends that at once', async () => {
		const stop = new AbortController();
		sealing = () => { if (asked.length === 2) stop.abort(); return nobody(); };
		await said('dm', stop.signal);
		expect(asked).toEqual([HOW, HOW]);
	});

	test('it could not be encrypted, or nobody knew whether it has to be: the words a message gets', async () => {
		sealing = () => nobody();
		expect(await said('dm')).toBe(CHANGED);
		expect(new Set(asked)).toEqual(new Set([HOW]));
		// The server did answer: asking again brings nothing.
		for (const [why, words] of [[nobody(500), CHANGED], [PENDING, 'Encryption pending']] as const) {
			asked = [];
			sealing = () => why;
			expect(await said('group')).toStartWith(words);
			expect(asked).toEqual([HOW]);
		}
	});

	test('encrypted meanwhile: it is asked once more how things stand, and the server’s advice for old apps is not for this one', async () => {
		const readable = refusal('Plaintext files cannot be attached to this conversation: it uses experimental encryption or is waiting for it. Send the file from an updated Wabi client, which encrypts it first.');
		answers = { init: readable };
		expect(await said('dm')).toBe('sent');
		answers = { init: readable, again: readable }; asked = [];
		expect(await said('dm')).toBe(CHANGED);
		expect(asked).toEqual([HOW, 'init', HOW, 'init']);
		// It waits for its encryption again, and by now this device knows that.
		asked = [];
		answers = { get init() { sealing = () => PENDING; return readable; } };
		expect(await said('group')).toStartWith('Encryption pending');
		expect(asked).toEqual([HOW, 'init', HOW]);
		// On their way into an album, and an encrypted chat has none: sending them again is enough.
		expect(uploadFailureText(new NoAlbumHereError())).toBe(en.chat_composer.encrypted_meanwhile);
		// Some of them could not be taken out of it again: which album that is.
		expect(uploadFailureText(new NoAlbumHereError('By the lake'))).toBe(en.chat_composer.album_still_open.replace('{album}', 'By the lake'));
	});
});
