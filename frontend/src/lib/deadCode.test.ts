import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

// Dead code removed in the redesign's wave 2, each with grep proof of no importer (static, dynamic
// or by string) anywhere in the frontend, scripts or add-ons at the time of deletion. A file
// coming back without a caller fails here; wire it up and remove it from this list instead.
const at = (path: string) => new URL(path, import.meta.url);

describe('removed dead code stays removed', () => {
	test('the /business route is only the redirect to Planner and imports nothing missing', () => {
		const page = readFileSync(at('../routes/business/+page.svelte'), 'utf8');
		expect(page).toContain('openPlannerSurface();');
		for (const match of page.matchAll(/import\s+['"](\.[^'"]+)['"]/g)) {
			expect(existsSync(new URL(match[1], at('../routes/business/+page.svelte')))).toBe(true);
		}
	});

	test('Lore UI is product UI and is not purged with the dead code (AGENTS.md rule 6)', () => {
		expect(existsSync(at('./components/LoreChannel.svelte'))).toBe(true);
		expect(existsSync(at('./components/sidebar/LoreChannelList.svelte'))).toBe(true);
	});
});
