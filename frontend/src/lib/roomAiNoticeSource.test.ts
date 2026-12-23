import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { composerAiSpaceWords } from './components/chat/composerPrivacy';

const read = (path: string) => readFileSync(join(import.meta.dir, 'components', path), 'utf8');

test('the composer says it only where the masthead has no room, and only about its own room', () => {
	const notice = { channelId: 'chat', words: 'Human space', onScreen: false };
	expect(composerAiSpaceWords(notice, 'chat')).toBe('Human space');
	expect(composerAiSpaceWords({ ...notice, onScreen: true }, 'chat')).toBeNull();
	expect(composerAiSpaceWords(notice, 'other')).toBeNull();
	expect(composerAiSpaceWords(null, 'chat')).toBeNull();
	expect(read('chat/ChatComposer.svelte')).toContain('composerAiSpaceWords($stageAiNotice, effectiveChannel)');
});
test('a message asks for whose AI it is, for the room it stands in', () => {
	const item = read('MessageItemContent.svelte');
	expect(item).toContain('accountOf($roomAiListOf(currentChannel), message.userId)');
	expect(item).toContain('{aiWhose}');
	// Also for an older message, and while the AI is not connected.
	expect(item).toContain('$: writtenByAi = $isAiAuthor(message, author);');
	expect(read('message/MessageHeader.svelte')).toContain('export let aiWhose: string | null = null;');
});
