import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { privacyStateFor, privacyWords, resolvePrivacySubject } from '../../privacy/privacyState';
import { get } from 'svelte/store';
import {
	composerChannelType,
	composerColophons,
	composerFieldLabel,
	composerPrivacyInput,
	composerReadsRoomStatus,
	composerRetention,
	composerRoomFact,
	holdComposerColophon
} from './composerPrivacy';

// Contract: design spec §7.20 (composer and colophon), §8.10 (DMs), §9.2 (privacy words) and
// critiques chat#2, chat#7, chat#8, chat#9, beta-sweep#9, mobile#9, foundation#18.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Remove every match, repeating until none remain (one pattern per call). */
function stripAll(text: string, pattern: RegExp): string {
	let previous;
	do {
		previous = text;
		text = text.replace(pattern, '');
	} while (text !== previous);
	return text;
}

/** Code without comments, so a comment can never satisfy or break an assertion. */
function code(source: string): string {
	let out = stripAll(source, /<!--[\s\S]*?-->/g);
	out = stripAll(out, /\/\*[\s\S]*?\*\//g);
	out = stripAll(out, /^\s*\/\/.*$/gm);
	return out;
}

const composer = code(read('./ChatComposer.svelte'));
const chat = code(read('../Chat.svelte'));
const messageStore = code(read('../../messageStore.ts'));
const e2ee = code(read('../../e2ee.ts'));

/** What the colophon would say for these composer facts. */
function colophonState(options: Parameters<typeof composerPrivacyInput>[0]) {
	return privacyStateFor(composerPrivacyInput(options));
}

describe('the room kind the colophon words', () => {
	test('the host wins, then the channel store, then "dm" for a DM host; never "text" by default', () => {
		expect(composerChannelType('group', 'dm', false)).toBe('group');
		expect(composerChannelType(null, 'text', false)).toBeNull();
		expect(composerChannelType(undefined, 'forum', false)).toBe('forum');
		expect(composerChannelType(undefined, undefined, true)).toBe('dm');
		expect(composerChannelType(undefined, undefined, false)).toBeNull();
	});

	test('an unknown kind never reads as a community channel: it is Checking', () => {
		expect(colophonState({ channelType: null, hostGaveStatus: false })).toBe('checking');
	});
});

describe('the colophon never claims encryption that is not happening', () => {
	test('community channels are Server-readable whatever a flag or status says', () => {
		for (const channelType of ['text', 'public', 'announcement', 'forum', 'wiki']) {
			expect(colophonState({ channelType, encryptSend: true, hostGaveStatus: true, hostStatus: { enabled: true } })).toBe('server-readable');
			expect(colophonState({ channelType, hostGaveStatus: false, ownStatus: { enabled: true } })).toBe('server-readable');
		}
	});

	test('a DM opened in the channel stream reads its own room status, and is Checking until it arrives', () => {
		expect(composerReadsRoomStatus('dm', false)).toBe(true);
		expect(composerReadsRoomStatus('group', false)).toBe(true);
		expect(composerReadsRoomStatus('text', false)).toBe(false);
		expect(composerReadsRoomStatus('dm', true)).toBe(false);
		expect(colophonState({ channelType: 'dm', hostGaveStatus: false, ownStatus: null })).toBe('checking');
		expect(colophonState({ channelType: 'dm', hostGaveStatus: false, ownStatus: { enabled: false, pendingDefault: true } })).toBe('encryption-pending');
		expect(colophonState({ channelType: 'dm', hostGaveStatus: false, ownStatus: { enabled: true } })).toBe('experimental-encryption');
		expect(colophonState({ channelType: 'group', hostGaveStatus: false, ownStatus: { enabled: false, pendingDefault: false, serverReadableSelected: false } })).toBe('server-readable');
		expect(colophonState({ channelType: 'dm', hostGaveStatus: false, ownStatus: { enabled: false, serverReadableSelected: true, serverReadableAllowedByMe: false } })).toBe('server-readable');
		expect(colophonState({ channelType: 'dm', hostGaveStatus: false, ownStatus: { enabled: false, serverReadableSelected: true, serverReadableAllowedByMe: true } })).toBe('server-readable-by-choice');
	});

	test('the room status outranks a stale encryptSend flag in both directions', () => {
		// A host that still says "encrypt" while the room is pending: pending, never encrypted.
		expect(colophonState({ channelType: 'dm', encryptSend: true, hostGaveStatus: true, hostStatus: { enabled: false, pendingDefault: true } })).toBe('encryption-pending');
		expect(colophonState({ channelType: 'dm', encryptSend: true, hostGaveStatus: true, hostStatus: { enabled: false, serverReadableSelected: false, pendingDefault: false } })).toBe('server-readable');
		// An encrypted room always encrypts on send; a default `false` flag is not a choice.
		expect(colophonState({ channelType: 'group', encryptSend: false, hostGaveStatus: true, hostStatus: { enabled: true } })).toBe('experimental-encryption');
	});

	test('a host status that is still loading (null) is Checking: the composer does not guess from its own read', () => {
		expect(colophonState({ channelType: 'dm', hostGaveStatus: true, hostStatus: null, ownStatus: { enabled: true } })).toBe('checking');
	});

	test('a DM is worded as a conversation, a channel as a channel', () => {
		const dm = resolvePrivacySubject({ input: composerPrivacyInput({ channelType: 'dm', hostGaveStatus: false, ownStatus: { enabled: false, pendingDefault: false, serverReadableSelected: false } }) });
		expect(privacyWords(dm.state, { conversation: dm.conversation }).sentence).toBe('Whoever runs this server can read the messages in this conversation.');
		const channel = resolvePrivacySubject({ input: composerPrivacyInput({ channelType: 'text', hostGaveStatus: false }) });
		expect(privacyWords(channel.state, { conversation: channel.conversation }).sentence).toBe('Whoever runs this server can read the messages in this channel.');
		expect(privacyWords(channel.state, { surface: 'phone', conversation: channel.conversation }).sentence).toBe('Whoever runs this server can read it all.');
	});

	test('the send path never reads the composer flag: encryption is decided from the server room status per send', () => {
		// ChatComposer: `encryptSend` is declared, defaulted and handed to the colophon only.
		const uses = composer.split('\n').filter((line) => /\bencryptSend\b/.test(line)).map((line) => line.trim());
		expect(uses).toEqual([
			'encryptSend?: boolean;',
			'encryptSend = false,',
			'const privacyInput = $derived(composerPrivacyInput({ channelType: roomType, encryptSend, hostStatus: e2eeStatus, ownStatus, hostGaveStatus }));'
		]);
		for (const call of ['sendChatMessage(draftChannel', 'orchestrateUpload(']) {
			for (const line of composer.split('\n').filter((l) => l.includes(call))) expect(line).not.toMatch(/encrypt|e2ee|ownStatus|privacyInput/i);
		}
		// The channel stream passes no flag of its own (the composer reads DM status itself).
		expect(chat).not.toMatch(/\bencryptSend\b|\be2eeStatus\b/);
		expect(chat).toContain('channelType={currentChannelData?.type ?? null}');
		// messageStore.sendMessage asks the room, every time, and stops instead of sending plaintext
		// into a pending room (encryptMessageForChannel throws) — no options flag can skip it.
		const send = messageStore.slice(messageStore.indexOf('export async function sendMessage('), messageStore.indexOf('const clientMessageId = createClientMessageId(channelId);'));
		expect(send).toContain('if (await _shouldAttemptE2ee(channelId)) {');
		expect(send).toContain('const encrypted = await encryptMessageForChannel(channelId, trimmed, type, options, canWait);');
		expect(send).toContain("return { ok: false, reason: 'queue_failed', told };");
		// Without an answer nothing goes out. Only words for a conversation known to be readable may wait here for one.
		expect(send).toContain('waits = canWait && error instanceof E2eeUnansweredError && knownReadable(channelId);');
		expect(send).toContain("const unsaid = stands && !waits && wayOf(channelId, wireText) !== 'go';");
		expect(send).toContain('const online = stands && !waits && !unsaid;');
		expect(send).not.toMatch(/encryptSend|options\.encrypt/);
		const encryptAt = e2ee.indexOf('export async function encryptMessageForChannel(');
		const encrypt = e2ee.slice(encryptAt, e2ee.indexOf('const identity = await identityIn(status);', encryptAt));
		expect(encrypt).toContain('let status = await roomStatusForSealing(channelId, canWait);');
		// What this device remembers may only stand in for the answer where it says "encrypted", with a connection or without.
		expect(e2ee).toContain("return known?.enabled || readable ? roomStatusWithin(channelId, sealing.patience, 'sealed') : getE2eeRoomStatus(channelId, 'sealed');");
		expect(e2ee).toContain("if (known?.enabled) return known;\n\t\tif (readable) throw new E2eeUnansweredError(new Error('There is no connection.'));\n\t}\n");
		expect(encrypt).toContain('if (status.pendingDefault) throw');
	});

	test('files go up for the kind of room the field is open for, and a kind nobody knows is never taken for a shared channel', () => {
		const upload = composer.split('\n').find((line) => line.includes('await orchestrateUpload('))!;
		expect(upload).toContain('channelType: roomType,');
		// A private chat that is missing in the list of rooms is still one, and an unknown room is asked about.
		expect([undefined, null].map((stored) => composerChannelType(undefined, stored, true))).toEqual(['dm', 'dm']);
		expect(composerChannelType(null, null, false)).toBeNull();
	});

	test('files that went up before the chat was encrypted stay in the card, and the toast says what happened', () => {
		expect(composer).toContain("showToast($_(result.reason === 'files_stay' ? 'chat_composer.encrypted_meanwhile' : 'chat_composer.uploaded_not_sent'), 'error');");
	});

	test('what may still be in an album is said as well: an earlier copy, and files of a chat that is encrypted by now, also after Stop', () => {
		expect(composer).toContain("onEarlierCopyStays: (file, album) => showToast($_('chat_composer.earlier_copy_stays', { values: { file, album } }), 'warning', 12000)");
		expect(composer).toContain('else if (!(error instanceof NoAlbumHereError) && (stop.signal.aborted || error instanceof NotSent))');
		// What it says is about the last try: it goes when the files are on their way again.
		expect(composer).toContain('uploadNotice = toast(uploadFailureText(error), {');
		expect(composer).toMatch(/isUploading = true;\s+uploadNotice\?\.dismiss\(\);/);
	});

	test('the composer reads DM status display-only: no enable, rekey or server-readable choice from here', () => {
		expect(composer).toContain("import { cachedE2eeStatus, refreshE2eeStatus } from '$lib/dm/dmE2eeState';");
		expect(composer).not.toMatch(/prepareNewConversationEncryption|turnOnE2ee|rekeyE2ee|chooseServerReadable|enableE2eeRoom|allowServerReadableRoom/);
		expect(composer).toContain('if (!id || !composerReadsRoomStatus(roomType, hostGaveStatus)) {');
	});
});

describe('retention: its own chip, from the masthead summary for this channel only', () => {
	test('a host value wins; a summary for another channel is never shown', () => {
		expect(composerRetention('24h', { channelId: 'general', retention: 'live' }, 'general')).toBe('24h');
		expect(composerRetention(undefined, { channelId: 'general', retention: 'live' }, 'general')).toBe('live');
		expect(composerRetention(undefined, { channelId: 'introductions', retention: 'live' }, 'general')).toBeNull();
		expect(composerRetention(undefined, null, 'general')).toBeNull();
		expect(composerRetention(undefined, { channelId: 'general', retention: null }, 'general')).toBeNull();
		expect(composerRetention(null, { channelId: 'general', retention: 'live' }, 'general')).toBeNull();
	});

	test('a DM in the desktop channel stream leaves retention to the masthead seal chip (said once)', () => {
		const summary = { channelId: 'dm-1', retention: '24h' };
		expect(composerRetention(undefined, summary, 'dm-1', { mastheadSaysIt: true })).toBeNull();
		expect(composerRetention(undefined, summary, 'dm-1', { mastheadSaysIt: false })).toBe('24h');
		// A host's own value is its statement and always shows.
		expect(composerRetention('live', summary, 'dm-1', { mastheadSaysIt: true })).toBe('live');
		// The masthead shows the DM seal chip with retention only on desktop (ChatHeader `!phone`),
		// and only for the stage's own conversation (no host-given status).
	});

	test('each mounted colophon holds its channel once, so the masthead chip steps aside only while one is shown', () => {
		const first = holdComposerColophon('general');
		const second = holdComposerColophon('general');
		expect(get(composerColophons).general).toBe(2);
		first();
		first();
		expect(get(composerColophons).general).toBe(1);
		second();
		expect(get(composerColophons).general).toBeUndefined();
	});

	test('retention is never folded into the privacy state', () => {
		for (const retention of ['live', '24h', 'forever']) {
			expect(privacyStateFor({ channelType: 'text', policy: { retention } })).toBe('server-readable');
		}
	});
});

describe('the field names its room (chat#9)', () => {
	const t = (key: string, options?: { values?: Record<string, string> }) => {
		const templates: Record<string, string> = {
			'chat.compose.placeholder': 'Write a message',
			'chat.compose.placeholder_channel': 'Message #{channel}',
			'chat.compose.placeholder_dm': 'Message {name}'
		};
		return (templates[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => options?.values?.[name] ?? '');
	};

	test('"Message #general", "Message Theo Park"; no keyboard manual, no "..."', () => {
		expect(composerFieldLabel(t, { name: 'general', conversation: false })).toBe('Message #general');
		expect(composerFieldLabel(t, { name: '#general', conversation: false })).toBe('Message #general');
		expect(composerFieldLabel(t, { name: 'Theo Park', conversation: true })).toBe('Message Theo Park');
		expect(composerFieldLabel(t, { name: null, conversation: false })).toBe('Write a message');
	});

	test('the popover Room fact: "#general · Common Ground", or the conversation name', () => {
		expect(composerRoomFact({ name: 'general', conversation: false, community: 'Common Ground' })).toBe('#general · Common Ground');
		expect(composerRoomFact({ name: 'general', conversation: false })).toBe('#general');
		expect(composerRoomFact({ name: 'Theo Park', conversation: true, community: 'Common Ground' })).toBe('Theo Park');
		expect(composerRoomFact({ name: '', conversation: false })).toBeNull();
	});
});

describe('ChatComposer markup (§7.20)', () => {
	test('the colophon is the PrivacyBadge, with the newline hint after it; no privacy copy of its own', () => {
		expect(composer).toContain('<PrivacyBadge variant="colophon" input={privacyInput} room={roomFact} retention={keptSource} aside={aiSpaceWords} />');
		expect(composer).toContain("{$_('chat.compose.newline_hint')}");
		expect(composer).toContain('const newlineHintShown = $derived(isTextareaFocused && messageInput.length === 0);');
		for (const retired of ['End-to-end encrypted', 'Encrypted · experimental', "'Server-readable'", 'composer-e2ee', '◇', '◆', '🔒', '⚠']) {
			expect(composer).not.toContain(retired);
		}
	});
});

describe('composer CSS (roles only, no override layers)', () => {
	const skin = read('../../../styles/surfaces/composer.css');
	const upload = read('../../../styles/components/chat-upload.css');
	const compression = read('../../../styles/components/chat-compression.css');
	const rulesOf = (css: string) => stripAll(css, /\/\*[\s\S]*?\*\//g);

	test('no !important, no raw colors, no legacy tokens', () => {
		for (const css of [skin, upload, compression]) {
			const body = rulesOf(css);
			expect(body).not.toContain('!important');
			expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|(?<![-\w])(?:white|black)(?![-\w])/i);
			expect(body).not.toMatch(/var\(--(surface|text|accent-primary|accent-secondary|border|color|shadow)-|var\(--accent-rgb|var\(--radius-full/);
			expect(body).not.toMatch(/transition:\s*all/);
		}
	});
});
