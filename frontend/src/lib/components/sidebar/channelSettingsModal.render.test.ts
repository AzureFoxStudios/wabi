/** The settings of a room, server-rendered as its owner sees them. */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));
const i18n = await import('$lib/i18n');
i18n.initI18n();
await i18n.loadAllMessages();
const { render } = await import('svelte/server');
const { currentUser } = await import('$lib/socket');
const { default: ChannelSettingsModal } = await import('./ChannelSettingsModal.svelte');

beforeAll(() => currentUser.set({ id: 'user-1', dbUserId: 1, username: 'mira', color: '#3366aa', status: 'active', highestRole: 'owner' } as any));
afterAll(() => currentUser.set(null));

test('they offer no shared YouTube queue: no server answers it', () => {
	const channel = { id: 'room', name: 'kitchen', type: 'text', createdAt: 1 };
	const { body } = render(ChannelSettingsModal as any, { props: { channel, canTogglePersistMessages: true, canManageVoiceSettings: true } });
	expect([body.includes('Spoiler'), body.includes('YouTube')]).toEqual([true, false]);
});
