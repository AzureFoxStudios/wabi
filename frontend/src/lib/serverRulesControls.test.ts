import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ADMIN_SECTIONS, resolveAdminSection } from './adminNavigation';
import { STEPS } from './ownerSetupWalkthrough';
import { RULE_CONTROLS, SECOND_MOUNTS, SECOND_WRITERS } from './serverRulesControls';

const lib = import.meta.dir;
const read = (path: string) => readFileSync(join(lib, path), 'utf8');
const fresh = JSON.parse(read('../../../core/crates/wabi-server/tests/fixtures/server_rules_fresh.json')) as { rules: Array<{ id: string }> };

const files = readdirSync(lib, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(svelte|ts)$/.test(path) && !path.includes('.test.'));
const components = files.filter((path) => path.startsWith('components/') && path.endsWith('.svelte')).map((path) => path.slice('components/'.length));

/** Where a person starts: the shell draws the Admin pages and Settings, a Lore project its own. */
const ROOTS = ['AdminCenterStage.svelte', 'Settings.svelte', 'lore/LoreProjectWorkspace.svelte'];
/** The Admin pages AdminCenterStage hands to AdminWorkspace. */
const HANDED_ON = ['users', 'roles', 'channels', 'ai', 'branding', 'payments'];

/** The text without every stretch from `start` up to and with `end`; one that never ends (`image/*`) stays. */
function without(text: string, start: string, end: string): string {
	let kept = '';
	let from = 0;
	for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, from)) {
		const stop = text.indexOf(end, at + start.length);
		if (stop < 0) break;
		kept += text.slice(from, at);
		from = stop + end.length;
	}
	return kept + text.slice(from);
}

const withoutComments = (text: string) => without(without(text, '<!--', '-->'), '/*', '*/').replace(/^\s*\/\/.*$/gm, '');

/** AdminWorkspace without the pages the Admin list never opens. */
function reachableWorkspace(text: string): string {
	const marks = [...text.matchAll(/\{(?:#if|:else if) section === '(\w+)'\}/g)];
	const end = text.indexOf('\n{/if}', marks.at(-1)!.index);
	let kept = text.slice(0, marks[0].index) + text.slice(end);
	marks.forEach((mark, index) => {
		if (HANDED_ON.includes(mark[1])) kept += text.slice(mark.index, marks[index + 1]?.index ?? end);
	});
	return kept;
}

const markup = new Map(components.map((path) => {
	const text = without(withoutComments(read(`components/${path}`)), '<script', '</script>');
	return [path, path === 'AdminWorkspace.svelte' ? reachableWorkspace(text) : text];
}));

/** Every way from a page a person can open down to this component. */
function waysTo(path: string, below: string[] = []): string[][] {
	const way = [path, ...below];
	if (ROOTS.includes(path)) return [way];
	if (below.includes(path)) return [];
	const tag = new RegExp(`<${basename(path, '.svelte')}[\\s/>]`, 'g');
	return [...markup].flatMap(([parent, text]) => Array.from(text.matchAll(tag), (match) => {
		const second = SECOND_MOUNTS.find((mount) => mount.control === path && mount.in === parent);
		const written = text.slice(match.index, text.indexOf('/>', match.index));
		return second && written.includes(second.with) ? [] : waysTo(parent, way);
	}).flat());
}

describe('one control for each rule', () => {
	test('the Admin list opens the pages this test takes for reachable, and no other', () => {
		const stage = read('components/AdminCenterStage.svelte');
		const drawnThere = [...stage.matchAll(/section === '(\w+)'\}/g)].map(([, id]) => id);
		const listed = ADMIN_SECTIONS.map((section) => section.id as string);
		expect(listed.filter((id) => !drawnThere.includes(id)).sort()).toEqual([...HANDED_ON].sort());
		const known = stage.match(/knownAdminSections = new Set\(\[([^\]]*)\]/)![1];
		for (const id of HANDED_ON) expect(known).toContain(`'${id}'`);
		for (const id of ['all', 'gates']) expect(listed).not.toContain(id);
		expect(resolveAdminSection('gates', 'owner')).toBe('roles');
		expect(waysTo('AdminWorkspace.svelte')).toEqual([['AdminCenterStage.svelte', 'AdminWorkspace.svelte']]);
	});

	test('every rule has a control, and the table names no rule that is gone', () => {
		expect(Object.keys(RULE_CONTROLS).sort()).toEqual(fresh.rules.map((rule) => rule.id).sort());
	});

	test('each control is shown in exactly one place a person can reach', () => {
		for (const [id, { control }] of Object.entries(RULE_CONTROLS)) {
			expect(components, id).toContain(control);
			expect(waysTo(control).map((way) => way.join(' > ')), `${id}: ${control}`).toHaveLength(1);
		}
	});

	test('the Rules overview holds none of them', () => {
		const page = markup.get('admin/ServerRulesOverview.svelte')!;
		for (const { control } of Object.values(RULE_CONTROLS)) expect(page).not.toMatch(new RegExp(`<${basename(control, '.svelte')}[\\s/>]`));
		expect(read('components/admin/ServerRulesOverview.svelte')).not.toMatch(/<Switch|<input|<select|saveAdminPolicy|requestStepupToken|method:/);
	});

	test('the set-up shows two editors a second time, and never the switch between admins', () => {
		expect(SECOND_MOUNTS.map((mount) => mount.control)).toEqual(['admin/CommunityRulesPanel.svelte', 'admin/CommunityRolesPanel.svelte']);
		const setup = markup.get('admin/OwnerSetupWalkthrough.svelte')!;
		for (const mount of SECOND_MOUNTS) expect(setup.split(`<${basename(mount.control, '.svelte')} `)).toHaveLength(2);
		expect(waysTo('admin/StaffPeerActionsRow.svelte')).toHaveLength(1);
		expect(markup.get('admin/CommunityRolesPanel.svelte')).toContain('{#if showStaffPeerRow}<StaffPeerActionsRow />{/if}');
		expect(waysTo('admin/OwnerSetupWalkthrough.svelte')).toHaveLength(1);
	});

	test('nothing else saves the same setting', () => {
		const writers = files.filter((path) => !/^(api|i18n)\//.test(path) && path !== 'serverRulesControls.ts')
			.map((path) => [path, withoutComments(read(path))] as const)
			.filter(([, text]) => /\b(saveAdminPolicy(<\w+>)?|closeToGuests(<\w+>)?|wired)\(|api\/admin\/policies\//.test(text));
		for (const [id, { control, policyKey, savedBy }] of Object.entries(RULE_CONTROLS)) {
			if (!policyKey) continue;
			const expected = [savedBy ?? `components/${control}`, ...SECOND_WRITERS.filter((writer) => writer.policyKeys.includes(policyKey)).map((writer) => `components/${writer.file}`)];
			const found = writers.filter(([path, text]) => new RegExp(`['"\`/]${policyKey}['"\`?/]`).test(text)
				|| (path === 'components/admin/OwnerSetupWalkthrough.svelte' && Object.values(STEPS).some((step) => step.policyKey === policyKey))).map(([path]) => path);
			expect(found.sort(), id).toEqual(expected.sort());
		}
		// A key that is not written out hides what is saved: only the set-up does that, from its own table.
		const hidden = writers.filter(([, text]) => /saveAdminPolicy(<\w+>)?\(\s*\w+(\.\w+)?,\s*[^'\s]/.test(text)).map(([path]) => path);
		expect(hidden.sort()).toEqual(['components/admin/AiTalkRow.svelte', 'components/admin/OwnerSetupWalkthrough.svelte', 'policySwitches.ts']);
		// Helpers under api/ may name the keys they are for, and none of them is a rule's.
		const inApi = files.filter((path) => path.startsWith('api/')).flatMap((path) => [...withoutComments(read(path)).matchAll(/saveAdminPolicy(?:<\w+>)?\(\s*\w+,\s*'(\w+)'/g)].map(([, key]) => [path, key]));
		const ruleKeys = Object.values(RULE_CONTROLS).map((rule) => rule.policyKey);
		// `closeToGuests` is one of the names looked for above.
		expect(inApi.filter(([, key]) => ruleKeys.includes(key))).toEqual([['api/admin.ts', 'auth_policy']]);
		for (const { reason, policyKeys } of SECOND_WRITERS) expect([reason.length > 10, policyKeys.length > 0]).toEqual([true, true]);
	});

	test('a shared switch is given to its own row and to no other', () => {
		const switches = [...read('policySwitches.ts').matchAll(/export const (\w+) = wired\('(\w+)'/g)];
		expect(switches.length).toBeGreaterThan(3);
		for (const [, name, key] of switches) {
			const [rule] = Object.values(RULE_CONTROLS).filter((entry) => entry.policyKey === key);
			const users = files.filter((path) => new RegExp(`store=\\{${name}\\}|\\b${name}\\.save\\b|\\b${name} as\\b`).test(withoutComments(read(path))));
			expect(users, name).toEqual([`components/${rule.control}`]);
		}
	});

	test('a rule that is not saved as a policy has one sender too', () => {
		const texts = files.filter((path) => path !== 'serverRulesControls.ts' && !path.startsWith('i18n/')).map((path) => [path, withoutComments(read(path))] as const);
		for (const [id, { control, policyKey, sends }] of Object.entries(RULE_CONTROLS)) {
			expect(Boolean(policyKey) !== Boolean(sends?.length), id).toBe(true);
			for (const { text, method = 'PUT', in: sender, helper } of sends ?? []) {
				const saves = new RegExp(text.endsWith('(') ? '' : `['"]${method}['"]`);
				const found = texts.filter(([path, source]) => path !== helper && source.includes(text) && saves.test(source)).map(([path]) => path);
				// The set-up's table names the route; who sends to it is held by aiSpaceChoiceSource.test.ts.
				const named = STEPS[id]?.route ? ['ownerSetupWalkthrough.ts'] : [];
				expect(found.sort(), `${id}: ${text}`).toEqual([sender ?? `components/${control}`, ...named].sort());
				if (helper) expect(read(helper), `${id}: ${text}`).toMatch(new RegExp(`(function|const) ${text.slice(0, -1)}\\b`));
			}
		}
		// The payments page of an older Settings still has its own save. Nobody can open it.
		const old = 'settings/admin/AdminSettingsPayments.svelte';
		expect(texts.filter(([, source]) => /\bsavePaymentAccess\((?!\s*token: )/.test(source)).map(([path]) => path)).toEqual([`components/${old}`]);
		expect(waysTo(old)).toEqual([]);
	});
});
