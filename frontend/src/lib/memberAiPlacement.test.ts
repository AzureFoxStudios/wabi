import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');

test('the owner has one switch for members who let their AI into rooms, and it says what it does not do', () => {
	const admin = read('lib/components/AdminWorkspace.svelte');
	expect(admin.split('<MemberAiPlacementRow').length).toBe(2);
	expect(admin.slice(admin.indexOf("section === 'ai'"), admin.indexOf("section === 'gates'"))).toContain('<MemberAiPlacementRow />');
	const row = read('lib/components/admin/MemberAiPlacementRow.svelte');
	expect(row).toContain('askPassword');
	expect(row).toMatch(/canChange=\{[^}]*=== 'owner'\}/);
	expect(read('lib/policySwitches.ts')).toContain("wired('member_ai_placement', 'membersMayPlace', 'member-ai-placement-updated')");
	expect(JSON.parse(read('lib/i18n/locales/en.json')).member_ai_placement.hint).toContain('stay until');
});

test('Allow for your own AI asks for the password and sends its proof; other invites do not', () => {
	const page = read('routes/connect-ai/[id]/+page.svelte');
	expect(page).toContain("call('allow', review?.ownAi ? ownPassword : undefined)");
	expect(page).toMatch(/withPassword \? \{ 'X-Stepup-Token': await requestStepupToken\(server, token, withPassword\) \} : \{\}/);
	expect(page).toMatch(/\{#if review\.ownAi\}<label class="w-label" for="own-password">/);
	// Never kept: not after a try, and not for another account.
	expect(page).toContain("finally { ownPassword = ''; busy = false; }");
	expect(page).toContain('window.top !== window');
});
