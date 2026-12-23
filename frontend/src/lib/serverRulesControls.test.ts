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

const withoutComments = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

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
	const text = withoutComments(read(`components/${path}`)).replace(/<script[\s\S]*?<\/script>/g, '');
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
			const found = writers.filter(([path, text]) => new RegExp(`['"/]${policyKey}['"]`).test(text)
				|| (path === 'components/admin/OwnerSetupWalkthrough.svelte' && Object.values(STEPS).some((step) => step.policyKey === policyKey))).map(([path]) => path);
			expect(found.sort(), id).toEqual(expected.sort());
		}
		// A key that is not written out hides what is saved: only the set-up does that, from its own table.
		const hidden = writers.filter(([, text]) => /saveAdminPolicy(<\w+>)?\(\s*\w+(\.\w+)?,\s*[^'\s]/.test(text)).map(([path]) => path);
		expect(hidden.sort()).toEqual(['components/admin/AiTalkRow.svelte', 'components/admin/OwnerSetupWalkthrough.svelte', 'policySwitches.ts']);
		for (const { reason, policyKeys } of SECOND_WRITERS) expect([reason.length > 10, policyKeys.length > 0]).toEqual([true, true]);
	});
});
