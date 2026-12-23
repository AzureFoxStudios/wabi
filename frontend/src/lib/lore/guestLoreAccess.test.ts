import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guestMayChangeLoreFiles, loreOffers } from './guestLoreAccess';

const source = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');

describe('guests and Lore files', () => {
	test('a guest may change files only after a clear yes; nobody else is asked', () => {
		for (const allowed of [null, false]) {
			expect(guestMayChangeLoreFiles({ isRegistered: false }, allowed)).toBe(false);
			expect(guestMayChangeLoreFiles({ highestRole: 'guest' }, allowed)).toBe(false);
			expect(guestMayChangeLoreFiles({ isRegistered: true, highestRole: 'member' }, allowed)).toBe(true);
		}
		expect(guestMayChangeLoreFiles({ isRegistered: false }, true)).toBe(true);
	});

	test('the project page offers a guest with a role nothing the server refuses', () => {
		const nothing = { canManage: false, canEdit: false, canWrite: false };
		for (const role of ['developer', 'artist', 'admin', 'guest', '']) {
			expect(loreOffers(role, { preview: false, mirror: false, mayChange: false })).toEqual(nothing);
			expect(loreOffers(role, { preview: true, mirror: false, mayChange: true })).toEqual(nothing);
		}
		const open = { preview: false, mirror: false, mayChange: true };
		expect(loreOffers('Owner', open)).toEqual({ canManage: true, canEdit: true, canWrite: true });
		expect(loreOffers('developer', open)).toEqual({ canManage: false, canEdit: true, canWrite: true });
		expect(loreOffers('artist', open)).toEqual({ canManage: false, canEdit: false, canWrite: true });
		expect(loreOffers('member', open)).toEqual(nothing);
		expect(loreOffers('admin', { ...open, mirror: true })).toEqual({ canManage: true, canEdit: true, canWrite: false });
		const page = source('components/lore/LoreProjectWorkspace.svelte');
		expect(page).toContain('loreOffers(roleName, { preview, mirror: readOnly, mayChange })');
		expect(page).toContain('mayPublish={mayChange}');
		expect(page).toContain("{#if !isGuestAccount($currentUser)}<button class=\"lw-side-item\" disabled={!repo} onclick={() => showTokens = true}>");
		expect(source('components/lore/LoreCodePanel.svelte')).toContain('canEdit={guestMayChangeLoreFiles($currentUser, guestFiles)}');
	});

	test('the admin pane saves the switch, and the file and recording code ask first', () => {
		expect(source('components/lore/LoreRolesAdmin.svelte')).toContain('setLoreGuestFileChanges(token(), guestFilesDraft)');
		expect(source('components/FilesWorkspace.svelte')).toContain('guestMayChangeLoreFiles($currentUser, guestFiles)');
		expect(source('loreRecording.ts')).toContain('guestMayChangeLoreFiles(viewer, false)');
	});

	test('the words exist in every language', () => {
		const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(source(`i18n/locales/${locale}.json`)).lore_roles);
		for (const key of ['guest_files', 'guest_files_hint']) expect(new Set(texts.map((entry) => entry[key])).size).toBe(3);
	});
});
