import { expect, test } from 'bun:test';
import { dateLocaleFor } from './index';

test('dates are written in the language of Wabi, the way the region of this device writes it', () => {
	expect(dateLocaleFor('en', ['de-DE', 'en-GB', 'en-US'])).toBe('en-GB');
	expect(dateLocaleFor('th', ['en-GB'])).toBe('th');
	expect(dateLocaleFor('es', ['est-EE', 'es'])).toBe('es');
	expect(dateLocaleFor('en', [])).toBe('en');
});
