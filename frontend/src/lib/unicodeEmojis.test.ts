import { expect, test } from 'bun:test';
import { getUnicodeEmojiSettings, setUnicodeEmojiConversionEnabled, setUnicodeEmojiOpenmojiSourceEnabled } from './unicodeEmojis';

test('the main switch leaves the switches below it as they are', () => {
	setUnicodeEmojiConversionEnabled(true);
	setUnicodeEmojiOpenmojiSourceEnabled(false);
	setUnicodeEmojiConversionEnabled(false);
	setUnicodeEmojiConversionEnabled(true);
	expect(getUnicodeEmojiSettings()).toMatchObject({ enabled: true, convertDefault: true, convertOpenmoji: false });
});
