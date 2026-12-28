import { expect, test } from 'bun:test';
import { composerAiSpaceWords } from './components/chat/composerPrivacy';

test('the composer says it only where the masthead has no room, and only about its own room', () => {
	const notice = { channelId: 'chat', words: 'Human space', onScreen: false };
	expect(composerAiSpaceWords(notice, 'chat')).toBe('Human space');
	expect(composerAiSpaceWords({ ...notice, onScreen: true }, 'chat')).toBeNull();
	expect(composerAiSpaceWords(notice, 'other')).toBeNull();
	expect(composerAiSpaceWords(null, 'chat')).toBeNull();
});
