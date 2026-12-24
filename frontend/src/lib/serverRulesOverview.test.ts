import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSettingsRequest } from './components/settings/settingsFrame';
import { fileFixKeys, parseServerRules, ruleWordKeys } from './serverRulesView';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const words = Object.fromEntries(['en', 'es', 'th'].map((code) => [code, JSON.parse(read(`i18n/locales/${code}.json`))]));
const say = (code: string, key: string): string | undefined => key.split('.').reduce((at: any, part) => at?.[part], words[code]);
const example = parseServerRules(JSON.parse(read('../../../core/crates/wabi-server/tests/fixtures/server_rules_fresh.json')))!;

/** Fails when the server can say something the app has no words for: add them to `rules_overview`. */
test('everything the server can say has words in every language', () => {
	const missing = ruleWordKeys(example).flatMap((keys) =>
		Object.keys(words).filter((code) => !keys.some((key) => say(code, key)?.trim())).map((code) => `${code}: ${keys.join(' or ')}`));
	expect([...new Set(missing)]).toEqual([]);
});

test('the page’s own words are translated', () => {
	// The same in every language: names, and a number.
	const same = new Set(['value_bots_paused_running', 'group_ai', 'home_admin_roles', 'home_admin_ai', 'rule_bots_paused', 'other_lore_roles']);
	for (const [name, text] of Object.entries<string>(words.en.rules_overview)) {
		for (const code of ['es', 'th']) {
			const translated = words[code].rules_overview[name];
			expect(translated?.trim(), `${code} ${name}`).toBeTruthy();
			if (!same.has(name)) expect(translated, `${code} ${name}`).not.toBe(text);
		}
		expect(text).not.toMatch(/\b(secure|verified)\b/i);
	}
	expect(say('en', 'rules_overview.intro')).toContain('whoever runs the server');
	expect(say('en', 'rules_overview.rule_office_tools')).toContain('PREVIEW');
	expect(say('en', 'rules_overview.value_desk_before_sign_in_before_sign_in')).toContain('Visible to anyone');
});

test('a file that cannot be read gets its own advice, and an unknown one the general advice', () => {
	for (const file of ['admin_policies.json', 'server_center.json', 'ai_spaces.json']) expect(say('en', fileFixKeys(file)[0]), file).toBeTruthy();
	expect(say('en', fileFixKeys('other.json')[1])).toBeTruthy();
	for (const key of ['state_malformed', 'state_unreadable', 'state_malformed_unknown', 'state_unreadable_unknown']) expect(say('en', `rules_overview.${key}`)).toBeTruthy();
});

test('the page only reads', () => {
	const page = read('components/admin/ServerRulesOverview.svelte');
	for (const part of ["from '$lib/serverRulesView'", "from '$lib/api/serverRules'", 'wabi:open-settings', 'w-srow', 'LoadLine', 'Notice']) expect(page).toContain(part);
	for (const part of ['<Switch', '<input', '<select', 'saveAdminPolicy', 'requestStepupToken', "'POST'", "'PUT'"]) expect(page).not.toContain(part);
	expect(page.slice(page.indexOf('<style>'))).not.toMatch(/#[0-9a-f]{3,8}\b/i);
	expect(read('api/serverRules.ts')).not.toContain('method:');
});

test('the page is in the Admin area, and two doors lead to it', () => {
	const stage = read('components/AdminCenterStage.svelte');
	expect(stage).toContain("section === 'rules'");
	expect(stage).toContain('<ServerRulesOverview');
	expect(read('components/admin/OverviewSection.svelte')).toContain("section: 'rules'");
	expect(read('components/settings/AdminSettingsTab.svelte')).toContain("section: 'rules'");
	// Any page can be asked for by name; Settings decides which names it knows.
	expect(read('components/MainLayout.svelte')).toContain('if (tab) requestedSettingsTab = tab;');
	for (const tab of ['admin', 'addons'] as const) expect(resolveSettingsRequest(tab)).toBe(tab);
});
