import { beforeEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

let server = 'https://one.example';
let account = '1';
let generation = 0;
let token = 'one';
const heard = new Map<string, (payload: any) => void>();
const fakeSocket = { on(name: string, handler: (payload: any) => void) { heard.set(name, handler); }, off() {}, emit() {} };
const socketStore = writable<any>(fakeSocket);
mock.module('./socketConnection', () => ({ socket: socketStore, connected: writable(true), getSocket: () => fakeSocket }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
mock.module('./authSession', () => ({
  getAuthToken: () => token, getStoredDbUserId: () => account, getStoredUsername: () => account,
  authSessionGeneration: () => generation, onAuthSessionCleared: () => () => {}
}));
const addresses = await import('./serverUrl');
mock.module('./serverUrl', () => ({ ...addresses, getServerUrl: () => server, resolveServerUrl: () => ({ url: server }) }));
mock.module('./openingSurfacePreference', () => ({ accountPreferenceKey: (...parts: string[]) => parts.join('|') }));
mock.module('./toast', () => ({ showToast: () => {} }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: () => true } }));
const { channels, fetchVoicePolicy, persistLastChannel, readLastChannel } = await import('./channelStore');
const originalFetch = globalThis.fetch;
beforeEach(() => {
  server = 'https://one.example'; account = '1'; generation += 1; token = 'one';
  // A text fixture avoids the automatic voice hydration subscription: each
  // test controls the one in-flight policy request explicitly.
  channels.set([{ id: 'voice', name: 'fixture', createdAt: 0, type: 'text' }]);
});

for (const change of ['server', 'account', 'session'] as const) {
  test(`delayed voice policy cannot cross a ${change} boundary`, async () => {
    let complete!: (response: Response) => void;
    globalThis.fetch = (() => new Promise<Response>(resolve => { complete = resolve; })) as unknown as typeof fetch;
    try {
      const pending = fetchVoicePolicy('voice');
      if (change === 'server') server = 'https://two.example';
      if (change === 'account') account = '2';
      if (change === 'session') generation += 1;
      complete(new Response(JSON.stringify({ voiceSettings: { entryMode: 'listen_only' } })));
      await pending;
      expect(get(channels)[0].voiceSettings).toBeUndefined();
    } finally { globalThis.fetch = originalFetch; }
  });
}

test('current session hydrates the Authority policy', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ voiceSettings: { entryMode: 'muted' } }))) as unknown as typeof fetch;
  try {
    await fetchVoicePolicy('voice');
    expect(get(channels)[0].voiceSettings?.entryMode).toBe('muted');
  } finally { globalThis.fetch = originalFetch; }
});

test('somebody else signs in in another window of this browser: what this window hears about a voice room still counts, and its last room stays its own', () => {
  token = `h.${btoa(JSON.stringify({ sub: '1' }))}.s`;
  socketStore.set({ ...fakeSocket });
  account = '2';
  heard.get('channel-updated')!({ channelId: 'voice', voiceSettings: { userLimit: 4 } });
  expect(get(channels)[0].voiceSettings?.userLimit).toBe(4);
  const kept = new Map<string, string>();
  Object.assign(globalThis, { localStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) } });
  try {
    persistLastChannel('voice');
    token = token.replace(btoa(JSON.stringify({ sub: '1' })), btoa(JSON.stringify({ sub: '2' })));
    expect(readLastChannel()).toBeNull();
  } finally { delete (globalThis as { localStorage?: unknown }).localStorage; }
});

test('the rules of a voice room are asked for once it is joined, and a refusal is not repeated', async () => {
  const asked: string[] = [];
  let joined = false;
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url).split('/').pop()!);
    return joined ? new Response(JSON.stringify({ voiceSettings: { userLimit: 3 } })) : new Response('{}', { status: 403 });
  }) as unknown as typeof fetch;
  const settle = () => new Promise((done) => setTimeout(done, 0));
  try {
    // A new connection, as at sign-in. One server says what is joined, an older one does not.
    socketStore.set({ ...fakeSocket });
    channels.set([{ id: 'closed', name: 'A', createdAt: 0, type: 'voice', joined: false }, { id: 'old', name: 'B', createdAt: 0, type: 'voice' }]);
    await settle();
    for (let n = 0; n < 5; n++) channels.update((list) => [...list]);
    await settle();
    expect(asked).toEqual(['old']);
    joined = true;
    for (const id of ['closed', 'old']) heard.get('voice-channel-admitted')!({ channelId: id });
    await settle();
    expect(asked).toEqual(['old', 'closed', 'old']);
    expect(get(channels).map((channel) => channel.voiceSettings?.userLimit)).toEqual([3, 3]);
    channels.update((list) => [...list]);
    await settle();
    expect(asked).toHaveLength(3);
  } finally { globalThis.fetch = originalFetch; }
});

test('what the live connection says of the rules meanwhile is newer than an answer on its way, and two saves end with the second', async () => {
  const { updateChannelSettings } = await import('./channelStore');
  const answers: ((response: Response) => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>((done) => { answers.push(done); })) as unknown as typeof fetch;
  const turn = () => new Promise((done) => setTimeout(done, 0));
  const limit = () => get(channels)[0].voiceSettings?.userLimit;
  const save = (userLimit: number) => updateChannelSettings('voice', { voiceSettings: { userLimit } });
  const rules = (userLimit: number) => new Response(JSON.stringify({ voiceSettings: { userLimit } }));
  try {
    socketStore.set({ ...fakeSocket });
    for (const ask of [() => fetchVoicePolicy('voice'), () => save(3)]) {
      const asked = ask();
      await turn();
      heard.get('channel-updated')!({ channelId: 'voice', voiceSettings: { userLimit: 9 } });
      answers.pop()!(rules(3));
      await asked;
      expect(limit()).toBe(9);
    }
    const saves = [save(4), save(5)];
    await turn();
    expect(answers).toHaveLength(1);
    answers.pop()!(rules(4));
    await turn();
    expect(limit()).toBe(4);
    // Saved, but the answer breaks off in the middle: the room has what was sent.
    answers.pop()!(new Response('{"voiceSet'));
    expect([await Promise.all(saves), limit()]).toEqual([[true, true], 5]);
  } finally { globalThis.fetch = originalFetch; }
});

test('voice kick and drag are offered only against a lower-ranked member', async () => {
  const { voiceModeratorOutranks, voiceMemberRole } = await import('./voiceModerationRank');
  expect(voiceModeratorOutranks('mod', 'member')).toBe(true);
  expect(voiceModeratorOutranks('mod', undefined)).toBe(true);
  expect(voiceModeratorOutranks('mod', 'mod')).toBe(false);
  expect(voiceModeratorOutranks('mod', 'admin')).toBe(false);
  expect(voiceModeratorOutranks('mod', 'owner')).toBe(false);
  expect(voiceModeratorOutranks('admin', 'mod')).toBe(true);
  expect(voiceModeratorOutranks('admin', 'admin')).toBe(false);
  expect(voiceModeratorOutranks('admin', 'owner')).toBe(false);
  expect(voiceModeratorOutranks('owner', 'admin')).toBe(true);
  expect(voiceModeratorOutranks('member', 'member')).toBe(false);
  expect(voiceMemberRole('user-7', [{ id: 'x', dbUserId: 7, highestRole: 'admin' }])).toBe('admin');
  expect(voiceMemberRole('user-8', [{ id: 'x', dbUserId: 7, highestRole: 'admin' }])).toBeUndefined();
});

test('staff message delete is offered only on authors of strictly lower rank', async () => {
  const { voiceModeratorOutranks, voiceMemberRole } = await import('./voiceModerationRank');
  const users = [
    { id: 'user-1', dbUserId: 1, highestRole: 'owner' },
    { id: 'user-2', dbUserId: 2, highestRole: 'admin' },
    { id: 'user-3', dbUserId: 3, highestRole: 'mod' },
    { id: 'user-4', dbUserId: 4, highestRole: 'mod' },
    { id: 'user-5', dbUserId: 5, highestRole: null },
  ];
  const canStaffDelete = (actorRole: string, authorId: string) =>
    voiceModeratorOutranks(actorRole, voiceMemberRole(authorId, users));
  // moderator: never owner, admin or a peer moderator; socket (`user-<id>`) and bare REST ids
  expect(canStaffDelete('mod', 'user-1')).toBe(false);
  expect(canStaffDelete('mod', 'user-2')).toBe(false);
  expect(canStaffDelete('mod', 'user-4')).toBe(false);
  expect(canStaffDelete('mod', '4')).toBe(false);
  expect(canStaffDelete('mod', '1')).toBe(false);
  expect(canStaffDelete('mod', 'user-5')).toBe(true);
  // admin: moderators and members, not the owner or a peer admin
  expect(canStaffDelete('admin', 'user-3')).toBe(true);
  expect(canStaffDelete('admin', 'user-1')).toBe(false);
  expect(canStaffDelete('admin', '2')).toBe(false);
  // owner reaches everyone else
  expect(canStaffDelete('owner', 'user-2')).toBe(true);
});

test('the owner switch lets an admin reach a different admin, and nothing else', async () => {
  const { voiceModeratorOutranks } = await import('./voiceModerationRank');
  expect(voiceModeratorOutranks('admin', 'admin', true)).toBe(true);
  expect(voiceModeratorOutranks('admin', 'admin', false)).toBe(false);
  expect(voiceModeratorOutranks('admin', 'owner', true)).toBe(false);
  expect(voiceModeratorOutranks('mod', 'mod', true)).toBe(false);
  expect(voiceModeratorOutranks('mod', 'admin', true)).toBe(false);
  expect(voiceModeratorOutranks('member', 'member', true)).toBe(false);
});

test('voice relocation and kick refusals are surfaced as toasts', async () => {
  const { SURFACED_SOCKET_ERRORS } = await import('./surfacedSocketErrors');
  for (const evt of ['voice-channel-kick-error', 'move-user-to-voice-channel-error', 'breakout-rooms-error'] as const) {
    expect(SURFACED_SOCKET_ERRORS).toContain(evt);
  }
});

test('a refused reorder restores the breakout under its voice parent', async () => {
  const { reorderChannels, rejectPendingReorder } = await import('./channelStore');
  channels.set([
    { id: 'v', name: 'V', createdAt: 0, type: 'voice', position: 0 },
    { id: 'b', name: 'B', createdAt: 0, type: 'voice', parentId: 'v', position: 0 },
    { id: 'g', name: 'G', createdAt: 0, type: 'text', position: 1 }
  ] as any);
  reorderChannels([
    { id: 'v', position: 0, parentId: null },
    { id: 'b', position: 1, parentId: null },
    { id: 'g', position: 2, parentId: null }
  ]);
  expect(get(channels).find(c => c.id === 'b')?.parentId).toBeUndefined(); // optimistic
  // The server answered reorder-channels-error and wrote nothing.
  rejectPendingReorder();
  const b = get(channels).find(c => c.id === 'b');
  expect(b?.parentId).toBe('v');
  expect(b?.position).toBe(0);
  expect(get(channels).find(c => c.id === 'g')?.position).toBe(1);
});

test('an accepted reorder is not rolled back by a later refusal', async () => {
  const { reorderChannels, rejectPendingReorder, settlePendingReorder } = await import('./channelStore');
  channels.set([
    { id: 'a', name: 'A', createdAt: 0, type: 'text', position: 0 },
    { id: 'c', name: 'C', createdAt: 0, type: 'text', position: 1 }
  ] as any);
  const orders = [{ id: 'c', position: 0, parentId: null }, { id: 'a', position: 1, parentId: null }];
  reorderChannels(orders);
  // An unrelated broadcast does not settle this batch; the echo of this batch does.
  settlePendingReorder([{ id: 'z', position: 0, parentId: null }]);
  settlePendingReorder(orders);
  rejectPendingReorder();
  expect(get(channels).find(c => c.id === 'c')?.position).toBe(0);
  expect(get(channels).find(c => c.id === 'a')?.position).toBe(1);
});

test('a save carries who speaks in a listen-only room only when it was changed', async () => {
  const { updateChannelSettings } = await import('./channelStore');
  const sent: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).voiceSettings);
    return new Response(JSON.stringify({ voiceSettings: { entryMode: 'listen_only', listenOnlySpeakers: 'moderators' } }));
  }) as unknown as typeof fetch;
  try {
    await updateChannelSettings('voice', { voiceSettings: { listenOnlySpeakers: 'moderators' } });
    await updateChannelSettings('voice', { voiceSettings: { userLimit: 5 } });
    expect(sent).toEqual([{ listenOnlySpeakers: 'moderators' }, { userLimit: 5 }]);
    expect(get(channels)[0].voiceSettings?.listenOnlySpeakers).toBe('moderators');
  } finally { globalThis.fetch = originalFetch; }
});
