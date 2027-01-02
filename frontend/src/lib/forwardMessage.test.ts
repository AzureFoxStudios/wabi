import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Message } from './socket-types';

// What becomes of it on the way is in test/message-store-e2ee-boundary.fixture.test.ts.
const sent: unknown[][] = [];
/** Rooms that were entered before something was written there. */
const entered: string[] = [];
let opens = true;
mock.module('./writeElsewhere', () => ({ enterToWrite: async (id: string) => { entered.push(`${id} after ${sent.length}`); return opens; }, keepsNoFiles: (id: string) => id === 'tonight' }));
mock.module('./messageStore', () => ({
	sendMessage: async (...what: unknown[]) => { sent.push(what); return { ok: true, clientMessageId: 'c' }; },
	carriesFiles: ({ fileUrl, files }: Partial<Message>) => Boolean(fileUrl || files?.length)
}));
const { forwardedContent, forwardMessage } = await import('./forwardMessage');
const { setChatFilterSettings } = await import('./chatEnhancements');

const said = (fields: Partial<Message>): Message => ({ id: 'msg_1', user: 'Mira', userId: 'user-1', text: '', type: 'text', timestamp: 1, ...fields } as Message);

test('a forwarded message takes its content along, and nothing of where it was', () => {
	const entities = [{ type: 'post', offset: 0, length: 4 }] as unknown as Message['entities'];
	expect(forwardedContent(said({
		text: ':soup:', type: 'emoji', emojiUrl: '/uploads/soup.webp', emojiName: 'soup', isSpoiler: true, entities,
		clientMessageId: 'optimistic:general:1:a', replyTo: 'msg_0', encrypted: true, iv: 'x', isPinned: true, isEdited: true, reactions: { soup: ['user-2'] }, deliveryState: 'failed'
	}))).toEqual({ text: ':soup:', type: 'emoji', options: { emojiUrl: '/uploads/soup.webp', emojiName: 'soup', isSpoiler: true, entities } });
});

test('every file goes along with its small copy, without the key it was sealed with', () => {
	const file = { fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 3 };
	const smallCopy = { width: 10, height: 10 } as unknown as Message['smallCopy'];
	const attachmentEncryption = { key: 'k' } as unknown as Message['attachmentEncryption'];
	expect(forwardedContent(said({ text: 'two', type: 'file', ...file, files: [file, { ...file, attachmentEncryption }], smallCopy, attachmentEncryption })))
		.toEqual({ text: 'two', type: 'file', options: { ...file, files: [file, file], smallCopy } });
});

test('a note about roles is forwarded as the words it shows', () => {
	expect(forwardedContent(said({ text: 'Pick your role', type: 'role_gate' })).type).toBe('text');
});

test('a word you blocked goes along covered, and no mark is left on other words', async () => {
	const entities = [{ type: 'post', offset: 8, length: 4 }] as unknown as Message['entities'];
	setChatFilterSettings({ enabled: true, mode: 'censor', terms: ['rumor'], replacement: '***', applyToOutgoing: true });
	try {
		await forwardMessage('hall', said({ text: 'a rumor soup', entities }));
		await forwardMessage('hall', said({ text: 'only the soup', entities }));
	} finally { setChatFilterSettings({ enabled: false, terms: [] }); }
	expect(sent).toEqual([
		['hall', 'a ••• soup', 'text', {}, { filesFromElsewhere: true }],
		['hall', 'only the soup', 'text', { entities }, { filesFromElsewhere: true }]
	]);
});

test('what its room covers stays covered in the next one', async () => {
	sent.length = 0;
	await forwardMessage('hall', said({ text: 'the butler did it' }), true);
	expect(sent).toEqual([['hall', 'the butler did it', 'text', { isSpoiler: true }, { filesFromElsewhere: true }]]);
});

test('the room is entered before anything is written there, and nothing is sent into one that stays shut', async () => {
	sent.length = entered.length = 0;
	expect(await forwardMessage('hall', said({ text: 'soup' }))).toMatchObject({ ok: true });
	expect(entered).toEqual(['hall after 0']);
	opens = false;
	expect(await forwardMessage('attic', said({ text: 'soup' }))).toEqual({ ok: false, reason: 'closed' });
	expect(sent).toHaveLength(1);
	opens = true;
});

test('no file goes into a live room, where the server would keep it. Words do', async () => {
	sent.length = entered.length = 0;
	const file = { fileUrl: '/uploads/a.png', fileName: 'a.png' };
	for (const carries of [file, { files: [file] }] as Partial<Message>[]) {
		expect(await forwardMessage('tonight', said({ type: 'file', ...carries }))).toEqual({ ok: false, reason: 'live' });
	}
	expect([sent, entered]).toEqual([[], []]);
	expect(await forwardMessage('tonight', said({ text: 'soup' }))).toMatchObject({ ok: true });
	expect(await forwardMessage('hall', said({ type: 'file', ...file }))).toMatchObject({ ok: true });
});

// It once wrote into the waiting queue and onto the line by itself, past everything that seals, numbers and follows a message.
test('the dialog sends the way every other message is sent', () => {
	const dialog = readFileSync(new URL('./components/ForwardDialog.svelte', import.meta.url), 'utf8');
	expect(dialog).not.toMatch(/enqueue\(|\.emit\(/);
});

test('a poll is forwarded as a quote: people vote where it was asked', () => {
	const text = '```poll\nWhat do we eat?\n- Soup\n- Bread\n```\nAsk @Mira';
	const entities = [{ kind: 'user', start: text.indexOf('@Mira'), end: text.length }] as unknown as Message['entities'];
	const { text: words, options } = forwardedContent(said({ text, entities, reactions: { '0031-FE0F-20E3': ['user-2'] } }));
	expect(words).toBe('> What do we eat?\n> - Soup\n> - Bread\n\nAsk @Mira');
	const [chip] = options.entities as { start: number; end: number }[];
	expect(words.slice(chip.start, chip.end)).toBe('@Mira');
	expect(options).not.toHaveProperty('reactions');
});
