import { describe, expect, test } from 'bun:test';
import { englishFor } from './sourceEnglish';

const KEY = 'locality.scope_device';
const WORDS = englishFor(KEY)!;

describe('inEnglish', () => {
	test('the catalog has the string the other cases rely on', () => {
		expect(WORDS).toBe('Saved on this device · not shared');
	});
});
