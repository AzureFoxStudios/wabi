import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
		for (const name of ['CallModal.svelte', 'CallParticipantTile.svelte']) {
			const source = readFileSync(join(dir, name), 'utf8');
			expect(source).toContain("import { bindMediaStream } from '$lib/mediaStreamBinding'");
			expect(source).not.toMatch(/\.srcObject\s*=[^=]/);
		}
		// Every other surface with an update path compares, too.
		for (const name of readdirSync(dir).filter((file) => file.endsWith('.svelte'))) {
			const source = readFileSync(join(dir, name), 'utf8');
			for (const [body] of source.matchAll(/update\([^)]*\)\s*\{[^}]*srcObject[^}]*\}/g)) expect(body).toContain('srcObject !==');
		}
		expect(readFileSync(join(dir, 'VideoSink.svelte'), 'utf8')).toContain('el.srcObject !== stream');
	});
});
