import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aMoment, inBrowser, LinuxAppVideo } from '../../test/linuxAppVideo';
import { bindMediaStream } from './mediaStreamBinding';

function player() {
	let current: unknown = null;
	const sets: unknown[] = [];
	return {
		sets,
		node: {
			get srcObject() { return current; },
			set srcObject(value: unknown) { current = value; sets.push(value); }
		} as unknown as HTMLMediaElement
	};
}
const stream = (id: string) => ({ id }) as unknown as MediaStream;

describe('a muted video in the Linux app', () => {
	const muted = () => Object.assign(new LinuxAppVideo(), { muted: true });

	test('shows its pictures, and is muted as soon as it plays', () => inBrowser('the Linux app', async () => {
		const video = muted();
		bindMediaStream(video as unknown as HTMLMediaElement, stream('camera'));
		await aMoment();
		expect(video.players.map(({ awake }) => awake)).toEqual([true]);
		expect(video.muted).toBe(true);
	}));

	test('shows the next stream too, also when it comes before the first one began', () => inBrowser('the Linux app', async () => {
		const video = muted(), action = bindMediaStream(video as unknown as HTMLMediaElement, stream('a'));
		action.update(stream('b'));
		await aMoment();
		action.update(stream('c'));
		await aMoment();
		expect(video.players).toEqual([{ stream: stream('b'), awake: true }, { stream: stream('c'), awake: true }]);
		expect(video.muted).toBe(true);
	}));

	test('one with sound keeps its sound', () => inBrowser('the Linux app', async () => {
		const video = new LinuxAppVideo();
		bindMediaStream(video as unknown as HTMLMediaElement, stream('voice'));
		await aMoment();
		expect(video.muted).toBe(false);
	}));

	test('everywhere else it is muted all along: a browser may refuse to play one with sound', () => inBrowser('Chrome', async () => {
		const video = muted();
		bindMediaStream(video as unknown as HTMLMediaElement, stream('camera'));
		expect(video.muted).toBe(true);
		await aMoment();
		expect(video.muted).toBe(true);
	}));
});

describe('putting a call stream on a player', () => {
	test('a redraw with the same stream never restarts playback', () => {
		const { node, sets } = player();
		const camera = stream('camera');
		const action = bindMediaStream(node, camera);
		for (let i = 0; i < 20; i += 1) action.update(camera);
		expect(sets).toEqual([camera]);
	});

	test('a different stream, no stream and leaving are each set once', () => {
		const { node, sets } = player();
		const first = stream('a');
		const second = stream('b');
		const action = bindMediaStream(node, first);
		action.update(second);
		action.update(second);
		action.update(null);
		action.update(null);
		action.update(first);
		action.destroy();
		expect(sets).toEqual([first, second, null, first, null]);
	});

	test('no call surface sets a player without comparing first', () => {
		const dir = join(import.meta.dir, 'components');
		for (const name of ['CallModal.svelte', 'CallParticipantTile.svelte', 'VoiceLiveStrip.svelte']) {
			const source = readFileSync(join(dir, name), 'utf8');
			expect(source).toContain("import { bindMediaStream } from '$lib/mediaStreamBinding'");
			expect(source).not.toMatch(/\.srcObject\s*=[^=]/);
		}
		// Every other surface with an update path compares, too.
		for (const name of readdirSync(dir).filter((file) => file.endsWith('.svelte'))) {
			const source = readFileSync(join(dir, name), 'utf8');
			for (const [body] of source.matchAll(/update\([^)]*\)\s*\{[^}]*srcObject[^}]*\}/g)) expect(body).toContain('srcObject !==');
		}
		expect(readFileSync(join(dir, 'VideoSink.svelte'), 'utf8')).toContain('putStream(el, stream)');
	});
});
