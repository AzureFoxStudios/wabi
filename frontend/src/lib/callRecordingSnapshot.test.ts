import { afterEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { addMessages, init } from 'svelte-i18n';
import en from './i18n/locales/en.json';
import { activeCallSessionId, callMode, isInCall } from './callingStateStores';
import { setWabidbRemoteVideoStream } from './pictureStreams';
import { tellTrouble } from './pictureTrouble';

mock.module('./addonInventory', () => ({ hasAddonCapability: async () => false, capabilityToPluginRecord: () => null, fetchPluginInventory: async () => [], resetAddonCapabilityCache: () => {} })); // looks for the add-ons in the way of the build
const { getCurrentSnapshot, recordingSources } = await import('./callRecordingSnapshot');

addMessages('en', en as never);
await init({ fallbackLocale: 'en', initialLocale: 'en' });

const call = { viewSessionId: 'direct:user-2' }, elsewhere = { viewSessionId: 'direct:user-3' };
const picture = () => ({ getVideoTracks: () => [{}], getAudioTracks: () => [] }) as unknown as MediaStream;

afterEach(() => {
	for (const one of [call, elsewhere]) for (const key of ['user-2:camera', 'user-2:screen']) { setWabidbRemoteVideoStream(key, null, one, one.viewSessionId); tellTrouble(one, key, null); }
	isInCall.set(false); callMode.set(null); activeCallSessionId.set(null);
});

test('a recording takes along what stands at a picture in its own call, and hears when that changes', () => {
	isInCall.set(true); callMode.set('direct'); activeCallSessionId.set('direct:user-2');
	setWabidbRemoteVideoStream('user-2:camera', picture(), call, call.viewSessionId);
	setWabidbRemoteVideoStream('user-2:screen', picture(), call, call.viewSessionId);
	tellTrouble(elsewhere, 'user-2:camera', 'gone');
	expect(getCurrentSnapshot().pictureNotes.size).toBe(0);

	let changes = 0;
	const stop = recordingSources.map((store) => (store.subscribe as (run: () => void) => () => void)(() => { changes += 1; }));
	const before = changes;
	tellTrouble(call, 'user-2:camera', 'off');
	expect(changes).toBeGreaterThan(before);
	tellTrouble(call, 'user-2:screen', 'still');
	stop.forEach((one) => one());

	const now = getCurrentSnapshot();
	expect([...now.pictureNotes].map(([key, note]) => [key, note])).toEqual([
		['user-2:camera', { words: 'Weak connection: no picture', blank: true }], ['user-2:screen', { words: 'Weak connection: still picture', blank: false }]
	]);
	expect(now.remoteVideo.size).toBe(2);

	tellTrouble(call, 'user-2:camera', null);
	expect(getCurrentSnapshot().pictureNotes.has('user-2:camera')).toBe(false);
	expect(get(isInCall)).toBe(true);
});
