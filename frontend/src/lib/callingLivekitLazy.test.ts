import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Track } from 'livekit-client';
import { TRACK_SOURCE } from './callingTrackSources';

const source = readFileSync(new URL('./callingLivekit.ts', import.meta.url), 'utf8');

describe('the call library downloads when a call needs it', () => {
	test('nothing imports it up front except its types', () => {
		const imports = [...source.matchAll(/import\s+(type\s+)?\{[^}]*\}\s+from\s+'livekit-client'/g)];
		expect(imports.length).toBeGreaterThan(0);
		expect(imports.every((match) => Boolean(match[1]))).toBe(true);
	});

	test('it arrives with the call token, before the check that the call is still wanted', () => {
		const connect = source.slice(source.indexOf('export async function connectLivekitSfu'));
		const together = connect.search(/Promise\.all\(\[\s*createLivekitAccessToken\([^)]*\),\s*import\('livekit-client'\)\s*\]\)/);
		expect(together).toBeGreaterThan(-1);
		expect(connect.indexOf('\n\tcheck();', together)).toBeLessThan(connect.indexOf('new Room('));
	});

	test('the names used before it arrives are the library’s own', () => {
		expect(TRACK_SOURCE).toEqual({
			Camera: Track.Source.Camera,
			Microphone: Track.Source.Microphone,
			ScreenShare: Track.Source.ScreenShare,
			ScreenShareAudio: Track.Source.ScreenShareAudio
		});
	});
});
