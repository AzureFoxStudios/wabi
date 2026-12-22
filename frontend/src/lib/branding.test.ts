import { expect, test } from 'bun:test';
import { smallBrandLogo } from './branding';

test('a small spot uses the small copy of the Wabi logo and never swaps a community logo', () => {
	expect(smallBrandLogo('/wabi-logo.png')).toBe('/wabi-logo-small.webp');
	expect(smallBrandLogo('/wabi-logo.webp?v=2')).toBe('/wabi-logo-small.webp');
	expect(smallBrandLogo('/icon.png')).toBe('/wabi-logo-small.webp');
	expect(smallBrandLogo('/uploads/wabi-logo.png')).toBe('/uploads/wabi-logo.png');
	expect(smallBrandLogo('https://pictures.example.com/wabi-logo.png')).toBe('https://pictures.example.com/wabi-logo.png');
	expect(smallBrandLogo(undefined)).toBe('');
});
