import { expect, test } from 'bun:test';
import { neverChosen } from './themeApi';

const serverDefault = { theme_id: 'dark', custom_theme: null, uniform_font_enabled: 0, uniform_font_family: null, uniform_font_size: null, uniform_font_weight: null, uniform_font_style: null };

test('an account with no saved theme gets the app default, not the server\'s old one', () => {
	expect(neverChosen(serverDefault)).toBe(true);
	expect(neverChosen({ ...serverDefault, background_image: { url: '/x.png' } })).toBe(true);
});

test('a theme someone picked is kept, "dark" included', () => {
	// Saved from this app: the appearance page always sends the ambient setting with it.
	expect(neverChosen({ ...serverDefault, theme_ambient: null })).toBe(false);
	// Saved through the profile: only the id.
	expect(neverChosen({ theme_id: 'dark' })).toBe(false);
	expect(neverChosen({ ...serverDefault, theme_id: 'light' })).toBe(false);
	expect(neverChosen({ ...serverDefault, uniform_font_enabled: 1 })).toBe(false);
	expect(neverChosen({ ...serverDefault, custom_theme: { name: 'mine' } })).toBe(false);
});
