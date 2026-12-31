import { expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';
import { addMessages } from 'svelte-i18n';
import { initI18n } from '$lib/i18n';
import { setConfirmMount, type ConfirmDialogProps } from './confirm';
import en from './i18n/locales/en.json';

mock.module('$lib/savedServers', () => ({ currentSavedServer: writable({ effectiveName: 'Teahouse' }) }));
const { confirmSignOut } = await import('./signOut');

test('the question opens on Cancel, so a second Enter after "/logout" does not sign out', async () => {
	initI18n(); addMessages('en', en);
	const shown: ConfirmDialogProps[] = [];
	setConfirmMount((props) => { shown.push(props); return { destroy() {} }; });
	const answer = confirmSignOut();
	// With "danger" the dialog gives its first focus to Cancel.
	expect(shown[0]).toMatchObject({ variant: 'danger', cancelText: 'Cancel', title: expect.stringContaining('Teahouse') });
	shown[0].onCancel();
	expect(await answer).toBe(false);
	setConfirmMount(null);
});
