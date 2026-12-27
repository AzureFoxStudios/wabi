import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LIB = import.meta.dir;
const read = (path: string) => readFileSync(join(LIB, path), 'utf8');
function files(dir: string): string[] {
	return readdirSync(join(LIB, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return files(path);
		return /\.(svelte|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
	});
}

/** One control changes a room; one row, and the owner's first-time set-up, change the server-wide choice; every other view only reads. */
describe('human space controls', () => {
	const all = files('.');
	const users = (name: string) => all.filter((path) => path !== 'aiSpaceChoice.ts' && read(path).includes(name)).sort();
	test('a room is marked only in its own settings', () => {
		expect(users('saveRoomAiSpace')).toEqual(['components/sidebar/ChannelSettingsModal.svelte']);
	});
	test('the server-wide choice lives in the owner row and the first-time set-up, the reset in the row alone', () => {
		expect(users('saveServerAiSpaceDefault')).toEqual(['components/admin/AiSpacesServerRow.svelte', 'components/admin/OwnerSetupWalkthrough.svelte']);
		expect(users('resetAiSpaces')).toEqual(['components/admin/AiSpacesServerRow.svelte']);
	});
});
