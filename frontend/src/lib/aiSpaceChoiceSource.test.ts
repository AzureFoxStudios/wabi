import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RULE_CONTROLS } from './serverRulesControls';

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
		expect(read('components/AdminWorkspace.svelte').match(/<AiSpacesServerRow/g)).toHaveLength(1);
	});
	test('the owner row changes only for the owner; an admin reads the same two settings', () => {
		const row = read('components/admin/AiSpacesServerRow.svelte');
		const shown = row.slice(row.indexOf("spaces?.state === 'ready'"), row.indexOf('{:else if loadFailed}'));
		for (const control of ['<Select', '<Switch']) {
			const before = shown.slice(0, shown.indexOf(control));
			expect(before.lastIndexOf('{#if isOwner}'), control).toBeGreaterThan(before.lastIndexOf('{:else}'));
		}
		expect(shown.match(/\{:else\}<span class="ai-fact">/g)).toHaveLength(2);
		expect(row).toContain('if (!isOwner || saving) return;');
		expect(read('components/admin/ChannelAccessPanel.svelte')).not.toContain('AiSpacesServerRow');
		for (const rule of ['ai_space_marking', 'ai_spaces_default']) expect(RULE_CONTROLS[rule].control).toBe('admin/AiSpacesServerRow.svelte');
	});
	test('the settings dialog asks before it sends anything', () => {
		const modal = read('components/sidebar/ChannelSettingsModal.svelte');
		const save = modal.slice(modal.indexOf('async function handleSave'));
		const asked = save.indexOf('planSave(');
		expect(asked).toBeGreaterThan(0);
		expect(asked).toBeLessThan(save.indexOf('gateRequest('));
		expect(asked).toBeLessThan(save.indexOf('saveRoomAiSpace('));
	});
});
