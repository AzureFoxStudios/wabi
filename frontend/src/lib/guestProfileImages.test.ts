import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guestMediaUrlProblem, readGuestImagesAllowed, readGuestMedia } from './guestProfileImages';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

describe('guest pictures: what the admin screen shows', () => {
	test('only a literal true from the server reads as allowed', () => {
		expect(readGuestImagesAllowed({ guestImagesAllowed: true })).toBe(true);
		for (const value of [{ guestImagesAllowed: false }, { guestImagesAllowed: 'true' }, {}, null, undefined, 'yes']) {
			expect(readGuestImagesAllowed(value)).toBe(false);
		}
	});

	test('the generic picture and banner read as text, or empty', () => {
		expect(readGuestMedia({ avatarUrl: '/uploads/a.png', bannerUrl: 5 })).toEqual({ avatarUrl: '/uploads/a.png', bannerUrl: '' });
		expect(readGuestMedia(null)).toEqual({ avatarUrl: '', bannerUrl: '' });
	});

	test('the same addresses are accepted as on the server', () => {
		for (const ok of ['', '  ', 'https://pictures.example/a.png', '/uploads/a.png', '/api/files/a.png']) expect(guestMediaUrlProblem(ok)).toBe(false);
		for (const bad of ['http://pictures.example/a.png', 'javascript:alert(1)', 'a.png', 'https://', `https://x.example/${'a'.repeat(2050)}`]) {
			expect(guestMediaUrlProblem(bad)).toBe(true);
		}
	});

	test('the switch is mounted with guest access and only the owner can move it', () => {
		expect(read('components/settings/AdminSettingsTab.svelte')).toContain('<GuestProfileImages');
		expect(read('components/settings/GuestProfileImages.svelte')).toContain('disabled={!isOwner || saving}');
	});
});
