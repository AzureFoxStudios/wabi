import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from 'svelte/store';
import type { Translate } from './i18n/translate';

const emitted: [string, unknown][] = [];
mock.module('./socketConnection', () => ({ getSocket: () => ({ emit: (name: string, data: unknown) => emitted.push([name, data]) }) }));
mock.module('./authSession', () => ({ getAuthToken: () => 'token', getStoredUsername: () => null }));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://one.example' }));

const { isDeafened, isMuted } = await import('./callingStateStores');
const state = await import('./voiceAdmissionState');
const { requestVoiceAdmission } = await import('./voiceAdmission');
const { voiceRestrictionText } = await import('./voiceRestrictionText');
const { loadVoiceRestrictions, sendVoiceStaffAction, voiceStaffItems } = await import('./voiceStaffActions');

const locales = Object.fromEntries(['en', 'es', 'th'].map((name) => [name, JSON.parse(readFileSync(join(import.meta.dir, `i18n/locales/${name}.json`), 'utf8'))]));
const t: Translate = ((id: string, options?: { values?: Record<string, string> }) => {
	const text = id.split('.').reduce<any>((value, key) => value?.[key], locales.en) ?? id;
	return String(text).replace(/\{(\w+)\}/g, (_all, key) => options?.values?.[key] ?? '');
}) as Translate;

const corrections: Record<string, unknown>[] = [];

/** Joins (or joins again) and lets the server answer with `reply`; returns what was asked. */
async function admit(room: string, reply: Record<string, unknown>, staying: boolean, during: { membership?: () => void; reply?: () => void } = {}): Promise<Record<string, unknown>> {
	const handlers = new Map<string, (value: unknown) => void>();
	let asked: Record<string, unknown> = {};
	const socket = {
		id: 's', connected: true,
		on: (name: string, fn: (value: unknown) => void) => handlers.set(name, fn),
		off: () => undefined,
		emit: (_name: string, data: Record<string, unknown>) => {
			if (_name === 'voice-self-state') { corrections.push(data); return; }
			asked = data;
			during.reply?.();
			queueMicrotask(() => handlers.get('voice-channel-admitted')?.({ channelId: room, requestId: data.requestId, ...reply }));
		}
	};
	await requestVoiceAdmission(socket as never, room, false, async () => during.membership?.(), undefined, undefined, staying);
	return asked;
}

beforeEach(() => { isMuted.set(false); isDeafened.set(false); state.setMutedByRoom(false); state.clearVoiceAdmissions(); emitted.length = 0; corrections.length = 0; });

describe('your own mute moves along, the room\'s does not', () => {
	test('a mute you chose goes with the request and stays on', async () => {
		isMuted.set(true); isDeafened.set(true);
		expect(await admit('breakout', {}, true)).toMatchObject({ muted: true, deafened: true });
		expect(get(isMuted)).toBe(true);
	});

	test('a mute or unmute pressed while the server is being asked is kept', async () => {
		const mute = () => isMuted.set(true);
		expect(await admit('breakout', {}, true, { membership: mute })).toMatchObject({ muted: true });
		expect(get(isMuted)).toBe(true);
		expect(corrections).toEqual([]);
		for (const staying of [true, false]) {
			isMuted.set(false); corrections.length = 0;
			await admit('breakout', {}, staying, { reply: () => { mute(); isDeafened.set(true); } });
			expect(get(isMuted)).toBe(true);
			expect(corrections).toEqual([{ muted: true, deafened: true }]);
			isDeafened.set(false);
		}
		await admit('breakout', {}, true, { reply: () => isMuted.set(false) });
		expect(get(isMuted)).toBe(false);
	});

	test('a fresh join does not take over a mute from an earlier call', async () => {
		isMuted.set(true);
		expect(await admit('main', {}, false)).toMatchObject({ muted: false });
		expect(get(isMuted)).toBe(false);
	});

	test('a mute the room caused is left behind', async () => {
		await admit('main', { mutedOnEntry: true }, false);
		expect(get(isMuted)).toBe(true);
		expect(await admit('breakout', {}, true)).toMatchObject({ muted: false });
		expect(get(isMuted)).toBe(false);
	});

	test('a staff mute and a listen-only room switch the microphone off on every join', async () => {
		for (const reply of [{ serverMuted: true }, { listeningOnly: true, listenOnlyReason: 'room', listenOnlySpeakers: 'admins' }]) {
			isMuted.set(false);
			await admit('main', reply, false);
			expect(get(isMuted)).toBe(true);
			expect(state.voiceAdmissionBlocksMicrophone('main')).toBe(true);
		}
		const core = readFileSync(join(import.meta.dir, 'calling_impl_core.ts'), 'utf8');
		// A join used to switch the microphone back on after the server had said no.
		expect(core).not.toMatch(/isInCall\.set\(true\);\s*isMuted\.set\(false\);\s*isVideoOff\.set\(true\);\s*startLocalSpeakingMonitor/);
	});
});

describe('why you cannot speak', () => {
	const none = { serverMuted: false, serverDeafened: false, mutedIn: [], deafenedIn: [], listenOnlyReason: null, listenOnlySpeakers: null };
	const at = (channelId: string | null, name: string | null) => ({ channelId, name });
	test('names the room where it was put, and never one you cannot open', () => {
		expect(voiceRestrictionText('here', none, t)).toBe('');
		expect(voiceRestrictionText('here', null, t)).toBe('');
		expect(voiceRestrictionText('here', { ...none, serverMuted: true, mutedIn: [at('here', 'Den')] }, t)).toContain('in this room');
		expect(voiceRestrictionText('here', { ...none, serverMuted: true, mutedIn: [at('here', 'Den'), at('main', 'Main hall')] }, t)).toContain('in Main hall');
		expect(voiceRestrictionText('here', { ...none, serverMuted: true, mutedIn: [at(null, null)] }, t)).toContain('a voice room above this one');
		expect(voiceRestrictionText('here', { ...none, serverDeafened: true, deafenedIn: [at('main', 'Main hall')] }, t)).toContain('deafened you in Main hall');
	});
	test('says who may speak in a listen-only room, and tells a timeout apart', () => {
		expect(voiceRestrictionText('here', { ...none, listenOnlyReason: 'room', listenOnlySpeakers: 'owner' }, t)).toContain('Only the owner');
		expect(voiceRestrictionText('here', { ...none, listenOnlyReason: 'room', listenOnlySpeakers: 'moderators' }, t)).toContain('moderators');
		expect(voiceRestrictionText('here', { ...none, listenOnlyReason: 'timeout' }, t)).toContain('timed out');
	});
	test('a change by staff replaces what was known, and only for a room you are in', () => {
		expect(state.updateVoiceRestrictions('elsewhere', { serverMuted: true })).toBeNull();
		state.rememberVoiceAdmission('here', { listeningOnly: false });
		expect(state.updateVoiceRestrictions('here', { serverMuted: true, mutedIn: [at('main', 'Main hall')] })?.serverMuted).toBe(false);
		expect(state.getVoiceAdmission('here')).toMatchObject({ serverMuted: true, mutedIn: [at('main', 'Main hall')] });
	});
});

describe('staff menu', () => {
	const rows = (answer: Parameters<typeof voiceStaffItems>[0]['answer'], canMute = true) => {
		const acts: [string, string][] = [];
		const items = voiceStaffItems({ t, here: 'here', answer, canMute, act: (action, room) => acts.push([action, room]) }).filter((item) => item.type !== 'separator');
		return { items, acts };
	};
	test('offers mute and deafen here when nothing is in force', () => {
		const { items, acts } = rows({ mutedIn: [], deafenedIn: [] });
		expect(items.map((item) => item.label)).toEqual(['Mute in this room', 'Deafen in this room']);
		items.forEach((item) => item.onSelect?.());
		expect(acts).toEqual([['voice-mute', 'here'], ['voice-deafen', 'here']]);
	});
	test('lifts a mute in the room where it was put', () => {
		const { items, acts } = rows({ mutedIn: [{ channelId: 'here', name: 'Den' }, { channelId: 'main', name: 'Main hall' }], deafenedIn: [] });
		// Lifting the one here would change nothing while the one above holds.
		expect(items.slice(0, 2).map((item) => [item.label, item.disabled])).toEqual([['Muted by staff in this room', true], ['Lift the mute put in Main hall', false]]);
		items[1].onSelect?.();
		expect(acts).toEqual([['voice-unmute', 'main']]);
	});
	test('a moderator sees where, without actions, and a hidden room is not named', () => {
		const { items } = rows({ mutedIn: [{ channelId: null, name: null }], deafenedIn: [] }, false);
		expect(items.map((item) => [item.label, item.disabled])).toEqual([['Muted by staff in a room you cannot open', true], ['Not deafened by staff', true]]);
		expect(rows({ mutedIn: [{ channelId: null, name: null }], deafenedIn: [] }).items[0].disabled).toBe(true);
	});
	test('says so while it loads and when it could not be read', () => {
		expect(rows(null).items).toHaveLength(1);
		expect(rows('failed').items[0].label).toContain('Could not check');
	});
	test('asks the server, and refuses an unclear answer', async () => {
		const original = globalThis.fetch;
		try {
			globalThis.fetch = (async (url: string) => { expect(url).toBe('https://one.example/api/voice-policy/a%2Fb/restrictions/7'); return new Response(JSON.stringify({ mutedIn: [], deafenedIn: [] })); }) as never;
			expect(await loadVoiceRestrictions('a/b', 7)).toEqual({ mutedIn: [], deafenedIn: [] });
			globalThis.fetch = (async () => new Response('{}')) as never;
			await expect(loadVoiceRestrictions('a', 7)).rejects.toThrow('unclear');
			globalThis.fetch = (async () => new Response('{}', { status: 403 })) as never;
			await expect(loadVoiceRestrictions('a', 7)).rejects.toThrow('403');
		} finally { globalThis.fetch = original; }
		sendVoiceStaffAction('voice-mute', 'room', 7);
		expect(emitted).toEqual([['voice-mute', { channelId: 'room', targetUserId: 7 }]]);
	});
});

test('every language has every voice rule text, with the same blanks', () => {
	const blanks = (text: string) => [...text.matchAll(/\{\w+\}/g)].map(String).sort();
	for (const [group, keys] of [
		['voice_rules', Object.keys(locales.en.voice_rules)],
		['chset', ['entry_mode_label', 'entry_mode_hint', 'listen_only_speakers_label', 'listen_only_speakers_hint', 'listen_only_owner_hint']],
		['chset_model', ['entry_open', 'entry_muted', 'entry_listen_only', 'speakers_owner', 'speakers_admins', 'speakers_moderators']]
	] as const) {
		for (const key of keys) for (const name of ['es', 'th']) {
			expect(typeof locales[name][group][key]).toBe('string');
			expect(locales[name][group][key]).not.toBe(locales.en[group][key]);
			expect(blanks(locales[name][group][key])).toEqual(blanks(locales.en[group][key]));
		}
	}
});
