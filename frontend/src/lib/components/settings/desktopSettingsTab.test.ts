/** Until the app has said what its settings are, the page must not show values for them. */
import { expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { desktopShell } = await import('$lib/desktopShell');
const { default: DesktopSettingsTab } = await import('./DesktopSettingsTab.svelte');

const page = (state: object): string => {
	desktopShell.update((shell) => ({ ...shell, ...state }));
	return render(DesktopSettingsTab as never, { props: {} } as never).body;
};

test('a value is only shown once it is known', () => {
	const values = /Closing the window|>100%<|aria-labelledby="desktop-(quit|dev)"/;
	expect(page({ ready: false })).not.toMatch(values);
	expect(page({ ready: false, error: 'The app did not answer.' })).not.toMatch(values);
	const known = page({ ready: true, error: '', quitOnClose: false, zoom: 1.25 });
	expect(known).toMatch(/Closing the window keeps/);
	expect(known).toContain('125%');
	expect(known).toMatch(/aria-labelledby="desktop-quit"/);
	expect(known).toMatch(/aria-labelledby="desktop-dev"/);
});
