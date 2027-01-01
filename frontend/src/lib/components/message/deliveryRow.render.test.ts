/** What stands under a message that did not get through. */
import { expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: MessageDeliveryRow } = await import('./MessageDeliveryRow.svelte');
const { connected } = await import('$lib/socketConnectionState');

const under = (props: object): string => render(MessageDeliveryRow as never, { props: { ownMessage: true, ...props } } as never)
	.body.split(/<[^>]*>/).join(' ').replace(/\s+/g, ' ').trim();

test('an edit that was not saved shows its own words: the message above still has the old ones', () => {
	const edit = { deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: 'The edit was not saved. You are muted here.', acts: { edit() {}, copy() {}, discard() {} } };
	expect(under({ ...edit, words: 'Dinner at nine <b>sharp</b>' })).toBe('The edit was not saved. You are muted here. Dinner at nine &lt;b>sharp&lt;/b> Edit Copy Discard');
	// Sealed ones that this device could not open.
	expect(under({ ...edit, words: null })).toBe('The edit was not saved. You are muted here. Edit Copy Discard');
	expect(under({ ...edit, words: 'Dinner at nine', ownMessage: false })).toBe('');
});

test('what waits says what for: a connection, or its turn while there is one', () => {
	expect(under({ deliveryState: 'queued' })).toBe('Queued — will send when online');
	connected.set(true);
	try { expect(under({ deliveryState: 'queued' })).toBe('Waiting — Wabi sends it as soon as it can'); }
	finally { connected.set(false); }
});
