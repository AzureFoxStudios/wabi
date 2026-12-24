import { expect, test } from 'bun:test';
import { nextLivekitRejoinDelayMs } from './callingLivekitTokenRefresh';

const NOW = 1_800_000_000_000;
const BUFFER = 60_000;

test('a token with no more than the buffer left plans no rejoin, so the call stays connected', () => {
	expect(nextLivekitRejoinDelayMs(NOW + 60_000, NOW, BUFFER)).toBeNull();
	expect(nextLivekitRejoinDelayMs(NOW + 58_000, NOW, BUFFER)).toBeNull();
	expect(nextLivekitRejoinDelayMs(NOW - 1, NOW, BUFFER)).toBeNull();
});

test('a longer token still gets its rejoin one buffer before it ends', () => {
	expect(nextLivekitRejoinDelayMs(NOW + 600_000, NOW, BUFFER)).toBe(540_000);
	expect(nextLivekitRejoinDelayMs(NOW + 60_001, NOW, BUFFER)).toBe(1);
});
