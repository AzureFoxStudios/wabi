import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	connectionWords,
	dockBarControls,
	dockMoreItems,
	followPlaceUnderCall,
	minimizedCallLabel,
	peopleCountLabel,
	recordingReadout,
	recordingResultWords,
	recordingUploadWords,
	sessionConnectionState,
	shownConnectionState,
	stampColumns,
	visibleStamps,
	voiceStateWord,
	type DockMenuState
} from './callShell';
import { inEnglish } from './i18n/sourceEnglish';

const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => inEnglish(readFileSync(join(here, path), 'utf8'));

const noop = () => {};
const actions = {
	onToggleVideo: noop,
	onToggleScreenShare: noop,
	onTogglePresenterOverlay: noop,
	onCaptureToWhiteboard: noop,
	onOpenWhiteboard: noop,
	onToggleRecording: noop,
	onOpenDevices: noop
};
const base: DockMenuState = {
	compact: false,
	isVideoOff: true,
	isSharing: false,
	canScreenShare: true,
	presenterOverlayVisible: false,
	presenterOverlayAvailable: false,
	captureAvailable: false,
	captureBusy: false,
	callRecordingStatus: 'idle'
};

describe('call header words', () => {
	test('counts people in words', () => {
		expect(peopleCountLabel(1)).toBe('1 person');
		expect(peopleCountLabel(8)).toBe('8 people');
		expect(peopleCountLabel(0)).toBe('0 people');
		expect(peopleCountLabel(Number.NaN)).toBe('0 people');
	});

	test('says connection trouble in plain words, never the lifecycle enum', () => {
		expect(connectionWords('connected')).toBeNull();
		expect(connectionWords('idle')).toBeNull();
		expect(connectionWords(null)).toBeNull();
		expect(connectionWords('connecting')).toBe('Connecting…');
		expect(connectionWords('signaling')).toBe('Connecting…');
		expect(connectionWords('reconnecting')).toBe('Reconnecting…');
		expect(connectionWords('failed')).toBe('Connection failed');
		for (const state of ['connecting', 'signaling', 'reconnecting', 'failed', 'disconnected'] as const) {
			expect(connectionWords(state)).not.toBe(state);
		}
	});

	test('a channel session lifecycle uses the same words', () => {
		expect(connectionWords(sessionConnectionState('joining'))).toBe('Connecting…');
		expect(connectionWords(sessionConnectionState('reconnecting'))).toBe('Reconnecting…');
		expect(connectionWords(sessionConnectionState('failed'))).toBe('Connection failed');
		expect(connectionWords(sessionConnectionState('connected'))).toBeNull();
		expect(connectionWords(sessionConnectionState(null))).toBeNull();
	});

	test('a group over the server says how that goes, whatever becomes of the direct connections in it', () => {
		const group = (lifecycle: 'joining' | 'connected' | 'reconnecting', transport: 'wabidb' | 'sfu' | 'p2p' | null) =>
			({ kind: 'group', lifecycle, transport }) as const;
		for (const direct of ['signaling', 'connecting', 'failed', 'disconnected'] as const) {
			expect(shownConnectionState(group('connected', 'wabidb'), direct, true)).toBe('connected');
			expect(shownConnectionState(group('connected', 'sfu'), direct, true)).toBe('connected');
			// Direct connections only, or no way yet: then theirs is the state of the call.
			expect(shownConnectionState(group('connected', 'p2p'), direct, true)).toBe(direct);
			expect(shownConnectionState(group('joining', null), direct, true)).toBe(direct);
		}
		// One that stands doesn't hide that the way through the server is gone.
		expect(shownConnectionState(group('reconnecting', 'wabidb'), 'connected', true)).toBe('reconnecting');
	});

	test('a private call, and a room one speaks in, go by the shared state; a room one only hears by its own', () => {
		expect(shownConnectionState({ kind: 'direct', lifecycle: 'connected', transport: 'wabidb' }, 'reconnecting', true)).toBe('reconnecting');
		expect(shownConnectionState({ kind: 'channel', lifecycle: 'connected', transport: 'wabidb' }, 'reconnecting', true)).toBe('reconnecting');
		expect(shownConnectionState({ kind: 'channel', lifecycle: 'joining', transport: null }, 'idle', false)).toBe('connecting');
		expect(shownConnectionState(null, 'connecting', true)).toBe('connecting');
	});

	test('recording readout is the same words for everyone, with the time for the recorder', () => {
		expect(recordingReadout('recording', '02:14', 0)).toBe('Recording 02:14');
		expect(recordingReadout('idle', '00:00', 2)).toBe('Recording');
		expect(recordingReadout('saving', '00:00', 0)).toBe('Saving recording…');
		expect(recordingReadout('idle', '00:00', 0)).toBe('');
	});

	test('after a recording: plain words, never the file path or the raw error', () => {
		const path = '/home/mira/Recordings/call-2026-10-30.webm';
		expect(recordingResultWords({ status: 'idle', savedFileCount: 1, savedPath: path })).toBe('Recording saved on this device');
		expect(recordingResultWords({ status: 'idle', savedFileCount: 0, savedPath: path })).toBe('Recording saved on this device');
		expect(recordingResultWords({ status: 'idle', savedFileCount: 3, savedPath: path })).toBe('Recording saved on this device · 3 files');
		const failed = recordingResultWords({ status: 'error', lastError: 'NotAllowedError: Permission denied', savedPath: path });
		expect(failed).toBe('Recording failed. Nothing was saved.');
		for (const words of [failed, recordingResultWords({ status: 'idle', savedFileCount: 1, savedPath: path })]) {
			expect(words).not.toContain(path);
			expect(words).not.toMatch(/Error|Permission/);
		}
		expect(recordingResultWords({ status: 'saving', savedFileCount: 0 })).toBe('Saving recording…');
		expect(recordingResultWords({ status: 'recording', savedFileCount: 0 })).toBe('');
		expect(recordingResultWords({ status: 'idle', savedFileCount: 0 })).toBe('');
	});

	test('the minimized call is named without saying "Call" twice', () => {
		expect(minimizedCallLabel('Call with Theo Park')).toBe('Call with Theo Park');
		expect(minimizedCallLabel('Group call')).toBe('Group call');
		expect(minimizedCallLabel('Book club')).toBe('Call: Book club');
	});
});

describe('center stage owns the selected workspace', () => {
	test('the place the call opened over is remembered while it covers the stage', () => {
		expect(followPlaceUnderCall(null, 'voice|general|', true)).toEqual({ remembered: 'voice|general|', dock: false });
		expect(followPlaceUnderCall('voice|general|', 'voice|general|', true)).toEqual({ remembered: 'voice|general|', dock: false });
	});

	test('choosing another workspace, channel or DM docks the call', () => {
		// Folio "Chat" while the call covers Calls, "My Planner", a sidebar channel, a DM in center stage.
		for (const next of ['messages|general|', 'planner|general|', 'voice|random|', 'voice|general|dm-1']) {
			expect(followPlaceUnderCall('voice|general|', next, true)).toEqual({ remembered: null, dock: true });
		}
	});

	test('a docked or closed call forgets the place, so reopening it over any workspace keeps it open', () => {
		expect(followPlaceUnderCall('voice|general|', 'planner|general|', false)).toEqual({ remembered: null, dock: false });
		// Reopened (sidebar voice room, second click) while My Planner is on stage: it stays.
		const reopened = followPlaceUnderCall(null, 'planner|general|', true);
		expect(reopened).toEqual({ remembered: 'planner|general|', dock: false });
		expect(followPlaceUnderCall(reopened.remembered, 'planner|general|', true).dock).toBe(false);
	});
});

describe('audio stage', () => {
	test('a stamp under a ring always carries a word', () => {
		expect(voiceStateWord({ isSpeaking: true })).toBe('Speaking');
		expect(voiceStateWord({ isMuted: true, isSpeaking: true })).toBe('Muted');
		expect(voiceStateWord({ isListenOnly: true })).toBe('Listening');
		expect(voiceStateWord({})).toBeNull();
	});

	test('columns follow the stage width, never below one', () => {
		expect(stampColumns(0)).toBe(1);
		expect(stampColumns(100)).toBe(1);
		expect(stampColumns(120)).toBe(1);
		expect(stampColumns(264)).toBe(2);
		expect(stampColumns(1150)).toBe(8);
	});

	test('four rows at most, then the last cell says how many more', () => {
		const people = Array.from({ length: 9 }, (_, i) => i);
		expect(visibleStamps(people, 8)).toEqual({ shown: people, more: 0 });
		const crowd = Array.from({ length: 40 }, (_, i) => i);
		const { shown, more } = visibleStamps(crowd, 8);
		expect(shown).toHaveLength(31);
		expect(more).toBe(9);
		expect(visibleStamps(crowd, 1)).toEqual({ shown: [0, 1, 2], more: 37 });
	});
});

describe('call dock', () => {
	test('phones keep Mic and Sound on the bar and move Camera and Share screen into More', () => {
		expect(dockBarControls(true, true)).toEqual(['mic', 'sound']);
		expect(dockBarControls(false, true)).toEqual(['mic', 'sound', 'camera', 'screen']);
		expect(dockBarControls(false, false)).toEqual(['mic', 'sound', 'camera']);
		const phone = dockMoreItems({ ...base, compact: true }, actions).map((item) => item.id);
		expect(phone.slice(0, 2)).toEqual(['camera', 'screen']);
		const desktop = dockMoreItems(base, actions).map((item) => item.id);
		expect(desktop).not.toContain('camera');
		expect(desktop).not.toContain('screen');
	});

	test('More keeps every capability, in one order, with toggles reporting their state', () => {
		const items = dockMoreItems({ ...base, presenterOverlayAvailable: true, captureAvailable: true }, actions);
		expect(items.filter((item) => item.type !== 'separator').map((item) => item.id)).toEqual([
			'draw',
			'capture',
			'whiteboard',
			'record',
			'devices'
		]);
		const record = items.find((item) => item.id === 'record');
		expect(record?.role).toBe('menuitemcheckbox');
		expect(record?.checked).toBe(false);
		// Start recording has its own glyph (a static dot), so its 16px slot is not empty.
		expect(record?.icon).toBe('record');
		// One meaning per glyph (§6): drawing on the screen and the whiteboard do not share a glyph.
		const glyphs = items.filter((item) => item.icon).map((item) => item.icon);
		expect(new Set(glyphs).size).toBe(glyphs.length);
	});

	test('unavailable tools stay listed, disabled, with the reason', () => {
		const items = dockMoreItems(base, actions);
		const draw = items.find((item) => item.id === 'draw');
		expect(draw?.disabled).toBe(true);
		expect(draw?.hint).toBe('Needs a shared screen');
		expect(items.find((item) => item.id === 'capture')?.disabled).toBe(true);
		// The drawing is a local overlay: the menu says so instead of implying others see it.
		const drawable = dockMoreItems({ ...base, presenterOverlayAvailable: true }, actions).find((item) => item.id === 'draw');
		expect(drawable?.disabled).toBe(false);
		expect(drawable?.hint).toBe('Only on your screen');
		const recording = dockMoreItems({ ...base, callRecordingStatus: 'recording' }, actions).find((item) => item.id === 'record');
		expect(recording?.label).toBe('Stop recording');
		expect(recording?.checked).toBe(true);
		const saving = dockMoreItems({ ...base, callRecordingStatus: 'saving' }, actions).find((item) => item.id === 'record');
		expect(saving?.disabled).toBe(true);
		expect(dockMoreItems({ ...base, canScreenShare: false }, actions).some((item) => item.id === 'capture')).toBe(false);
	});
});

describe('call shell markup (member UI)', () => {
	const controls = read('components/CallControls.svelte');

	test('the audio smoke harness finds the real Leave control', () => {
		const harness = read('../../test/call-panel-browser-harness.ts');
		if (harness.includes('.call-controls button.end')) {
			// Back-compat hooks until the harness clicks [data-call-leave].
			expect(controls).toMatch(/class="call-dock call-controls"/);
			expect(controls).toMatch(/class="w-btn w-btn--danger call-dock__leave end"/);
		}
	});

	test('one recording readout, plain-word results, no raw errors or paths', () => {
		expect(recordingUploadWords({ loreUploadStatus: 'error' })).toBe("Couldn't save to Lore");
		expect(recordingUploadWords({ loreUploadStatus: 'none' })).toBe('');
	});
});

describe('call CSS is on roles', () => {
	const files = [
		'../styles/components/call-modal-part1.css',
		'../styles/components/call-modal-part2.css',
		'../styles/components/call-stage.css'
	];
	for (const file of files) {
		const css = read(file);
		test(`${file.split('/').pop()} has no raw colors or legacy tokens`, () => {
			expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
			expect(css).not.toMatch(/\brgba?\(/);
			expect(css).not.toMatch(/var\(--(text-inverse|surface-|accent-primary|bg-primary|bg-secondary|border-subtle|text-heading|text-body|color-danger|status-online|shadow-lg)/);
			expect(css).not.toMatch(/transition:\s*all/);
			expect(css).not.toMatch(/backdrop-filter/);
		});
	}
});
