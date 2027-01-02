import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const fakeSocket = { on() {}, off() {}, emit() {} };
mock.module('./socketConnection', () => ({ socket: writable<any>(fakeSocket), connected: writable(true), getSocket: () => fakeSocket }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
mock.module('./authSession', () => ({
  getAuthToken: () => 'one', getStoredDbUserId: () => '1', getStoredUsername: () => '1',
  authSessionGeneration: () => 0, onAuthSessionCleared: () => () => {}
}));
const addresses = await import('./serverUrl');
mock.module('./serverUrl', () => ({ ...addresses, getServerUrl: () => 'https://one.example', resolveServerUrl: () => ({ url: 'https://one.example' }) }));
mock.module('./openingSurfacePreference', () => ({ accountPreferenceKey: (...parts: string[]) => parts.join('|') }));
mock.module('./toast', () => ({ showToast: () => {} }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: () => true } }));
const { channels, deleteChannel } = await import('./channelStore');

test('keeping a folder\'s rooms moves only its direct children to the top level', async () => {
  // The server unlinks only the deleted folder's direct children; deeper
  // rooms (a breakout under its voice room, a room in a nested folder)
  // keep their parent, and the sidebar must show the same.
  channels.set([
    { id: 'general', name: 'general', createdAt: 0, type: 'text' },
    { id: 'folder', name: 'folder', createdAt: 0, type: 'category' },
    { id: 'voice', name: 'voice', createdAt: 0, type: 'voice', parentId: 'folder' },
    { id: 'breakout', name: 'breakout', createdAt: 0, type: 'voice', parentId: 'voice' },
    { id: 'inner', name: 'inner', createdAt: 0, type: 'category', parentId: 'folder' },
    { id: 'text', name: 'text', createdAt: 0, type: 'text', parentId: 'inner' }
  ] as any);
  await deleteChannel('folder', { preserveChildren: true });
  const byId = new Map(get(channels).map((channel) => [channel.id, channel]));
  expect(byId.has('folder')).toBe(false);
  expect(byId.get('voice')?.parentId).toBeUndefined();
  expect(byId.get('inner')?.parentId).toBeUndefined();
  expect(byId.get('breakout')?.parentId).toBe('voice');
  expect(byId.get('text')?.parentId).toBe('inner');
});

test('deleting a folder without keeping its rooms still removes every descendant', async () => {
  channels.set([
    { id: 'general', name: 'general', createdAt: 0, type: 'text' },
    { id: 'folder', name: 'folder', createdAt: 0, type: 'category' },
    { id: 'voice', name: 'voice', createdAt: 0, type: 'voice', parentId: 'folder' },
    { id: 'breakout', name: 'breakout', createdAt: 0, type: 'voice', parentId: 'voice' }
  ] as any);
  await deleteChannel('folder');
  expect(get(channels).map((channel) => channel.id)).toEqual(['general']);
});
