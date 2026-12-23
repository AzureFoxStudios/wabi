import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from 'svelte/store';

const shown: string[] = [];
mock.module('./layoutStore', () => ({ layoutStore: { showAdminCenterStage: () => shown.push('admin') } }));
const { adminSection, openOwnerSetup, ownerSetup } = await import('./adminNavigationState');

const read = (path: string) => readFileSync(join(import.meta.dir, 'components', path), 'utf8');

test('opening it goes to the Admin area, over the Rules overview', () => {
	for (const why of ['first', 'again'] as const) {
		ownerSetup.set('closed');
		openOwnerSetup(why);
		expect([get(ownerSetup), get(adminSection), shown.pop()]).toEqual([why, 'rules', 'admin']);
	}
	ownerSetup.set('closed');
});

// What a real browser shows is in scripts/owner-setup-browser-smoke.mjs.
test('only the owner gets the screen and the button', () => {
	expect(read('AdminCenterStage.svelte')).toContain("$derived($ownerSetup !== 'closed' && role === 'owner')");
	expect(read('admin/ServerRulesOverview.svelte')).toContain("{#if role === 'owner' && onReviewSetup}");
	expect(read('MainLayout.svelte')).toContain('guide.ownerSetupPending === true && undisturbed');
});

test('the screen saves through the rule table and shows no control twice', () => {
	const screen = read('admin/OwnerSetupWalkthrough.svelte');
	expect(screen).not.toMatch(/<Switch|#[0-9a-f]{3,6}\b(?!\$)|'PUT'|server-center|api\/admin\/policies/i);
	expect(screen).toContain('getServerUrl() === server &&');
	for (const role of ['tablist', 'tab', 'tabpanel', 'alert', 'status']) expect(screen).toContain(`role="${role}"`);
});
