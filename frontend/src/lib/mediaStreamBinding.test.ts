import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aMoment, inBrowser, LinuxAppVideo, MadeUpStream } from '../../test/linuxAppVideo';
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
	const bind = (video: LinuxAppVideo, what: MadeUpStream) => {
		const action = bindMediaStream(video as unknown as HTMLMediaElement, what as unknown as MediaStream);
		return (next: MadeUpStream) => action.update(next as unknown as MediaStream);
	};

	test('shows the pictures of a stream, and nobody hears its sound', () => inBrowser('the Linux app', async () => {
		const video = muted();
		bind(video, new MadeUpStream('camera', 'microphone'));
		await aMoment();
		expect([video.players.map(({ awake }) => awake), video.heard]).toEqual([[true], false]);
	}));

	test('begins anew with another stream or another camera, never with a redraw', () => inBrowser('the Linux app', async () => {
		const video = muted(), own = new MadeUpStream('front camera', 'microphone'), show = bind(video, own);
		await aMoment();
		show(own);
		show(own);
		await aMoment();
		own.swap('back camera');
		show(own);
		await aMoment();
		show(new MadeUpStream('somebody else'));
		await aMoment();
		expect(video.players.map(({ stream, awake }) => [stream.getTracks().map(({ id }) => id), awake])).toEqual([[['front camera'], true], [['back camera'], true], [['somebody else'], true]]);
		expect(video.heard).toBe(false);
	}));

	test('one with sound keeps its sound, and one for sound alone stays as quiet as it was', () => inBrowser('the Linux app', async () => {
		const video = new LinuxAppVideo(), deafened = Object.assign(muted(), { nodeName: 'AUDIO' });
		bind(video, new MadeUpStream('film', 'microphone'));
		bind(deafened as LinuxAppVideo, new MadeUpStream('microphone'));
		await aMoment();
		expect([video.heard, deafened.muted]).toEqual([true, true]);
	}));

	test('everywhere else it is muted all along: a browser may refuse to play one with sound', () => inBrowser('Chrome', async () => {
		const video = muted(), own = new MadeUpStream('camera', 'microphone');
		bind(video, own);
		await aMoment();
		expect([video.muted, video.srcObject === own]).toEqual([true, true]);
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
		const behindItsBack = /\.(srcObject|muted)\s*=[^=]/; // muted by hand it would sleep in the Linux app again
		for (const name of ['CallModal.svelte', 'CallParticipantTile.svelte', 'CallTiles.svelte', 'VoiceLiveStrip.svelte']) {
			const source = readFileSync(join(dir, name), 'utf8');
			expect(source).toContain("import { bindMediaStream } from '$lib/mediaStreamBinding'");
			expect(source).not.toMatch(behindItsBack);
		}
		// Every other surface with an update path compares, too.
		for (const name of readdirSync(dir).filter((file) => file.endsWith('.svelte'))) {
			const source = readFileSync(join(dir, name), 'utf8');
			for (const [body] of source.matchAll(/update\([^)]*\)\s*\{[^}]*srcObject[^}]*\}/g)) expect(body).toContain('srcObject !==');
		}
		const sink = readFileSync(join(dir, 'VideoSink.svelte'), 'utf8');
		expect(sink).toContain('putStream(el, stream)');
		expect(sink).not.toMatch(behindItsBack);
	});
});
