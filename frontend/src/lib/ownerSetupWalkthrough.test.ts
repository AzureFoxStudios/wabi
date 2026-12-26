import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import { changesOf, choiceKeys, nextPartIndex, partStatus, savePart, setupParts, STEPS, STRICTER, type SaveDeps, type SetupPart } from './ownerSetupWalkthrough';
import { RULE_CONTROLS } from './serverRulesControls';
import { parseServerRules, type ServerRules } from './serverRulesView';

const fixtures = join(import.meta.dir, '../../../core/crates/wabi-server/tests/fixtures');
const json = (name: string) => JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
const recipes = json('owner_setup_recipes.json') as { steps: Array<{ ruleId: string; policyKey?: string; route?: { method: string; path: string }; bodies: Record<string, unknown>; stepupFor: string[] }>; noStep: Record<string, string> };

/** The rules of a new server, with some values changed. */
function rules(values: Record<string, string> = {}, state = 'ok'): ServerRules {
	const list = json('server_rules_fresh.json');
	for (const rule of list.rules) if (rule.id in values) Object.assign(rule, { value: values[rule.id], state });
	return parseServerRules(list)!;
}
const part = (id: string, from = rules()): SetupPart => setupParts(from, 'owner').find((candidate) => candidate.id === id)!;
const ALL = [
	['community', []],
	['admins', ['staff_peer_actions', 'channel_deletion', 'word_filters_for_admins', 'call_helper_machines']],
	['moderators', ['report_handling']],
	['guests', ['guest_access_opening', 'look_alike_names', 'guest_profile_images']],
	['bots', ['ai_spaces_default', 'ai_space_marking', 'bot_blob_downloads']],
	['rules', []],
	['roles', []],
	['recovery', []]
];

describe('which parts there are', () => {
	test('the owner of a new server gets eight; nobody else gets any', () => {
		expect(setupParts(rules(), 'owner').map((shown) => [shown.id, shown.rules.map((rule) => rule.id)])).toEqual(ALL as never);
		for (const role of ['admin', 'mod', 'moderator', 'member', 'guest', '', 'Owner']) expect(setupParts(rules(), role)).toEqual([]);
	});

	test('a rule this server does not offer is left out, and an empty part with it', () => {
		const older = rules();
		older.rules = older.rules.filter((rule) => !['ai_spaces_default', 'ai_space_marking', 'bot_blob_downloads', 'guest_access_opening'].includes(rule.id));
		const shown = setupParts(older, 'owner');
		expect(shown.map((candidate) => candidate.id)).toEqual(['community', 'admins', 'moderators', 'guests', 'rules', 'roles', 'recovery']);
		expect(shown[3].rules.map((rule) => rule.id)).toEqual(['look_alike_names', 'guest_profile_images']);
		const fixed = rules();
		fixed.rules.find((rule) => rule.id === 'report_handling')!.youMayChange = false;
		expect(setupParts(fixed, 'owner').some((candidate) => candidate.id === 'moderators')).toBe(false);
	});

	test('the steps are those of the committed table, and every rule has a step or a reason', () => {
		expect(Object.entries(STEPS).map(([ruleId, { policyKey, route, bodies, stepupFor }]) => ({ ruleId, ...(policyKey ? { policyKey } : { route }), bodies, stepupFor })) as unknown).toEqual(recipes.steps);
		const offered = setupParts(rules(), 'owner').flatMap((shown) => shown.rules.map((rule) => rule.id));
		expect(offered.sort()).toEqual(Object.keys(STEPS).sort());
		for (const { id } of rules().rules) expect([id, id in STEPS !== id in recipes.noStep]).toEqual([id, true]);
		// Each has its everyday control as well, saving the same setting.
		for (const { ruleId, policyKey, route } of recipes.steps) {
			expect(RULE_CONTROLS[ruleId].policyKey).toBe(policyKey);
			expect([ruleId, Boolean(policyKey) !== Boolean(route)]).toEqual([ruleId, true]);
			if (route) expect([route.method, route.path.endsWith(RULE_CONTROLS[ruleId].sends![0].text)]).toEqual([RULE_CONTROLS[ruleId].sends![0].method ?? 'PUT', true]);
		}
	});
});

describe('what each choice says', () => {
	test('the stricter side is what the server does when it cannot read the rule', () => {
		expect(STRICTER).toEqual(json('server_rules_owner_strict.json'));
		const noted = setupParts(rules(), 'owner').flatMap((shown) => shown.rules).filter((rule) => rule.stricter);
		expect(noted.map((rule) => [rule.id, rule.stricter])).toEqual([
			['word_filters_for_admins', 'block'], ['call_helper_machines', 'owner_only'], ['report_handling', 'admins_only'],
			['guest_profile_images', 'off'], ['ai_spaces_default', 'human'], ['ai_space_marking', 'owner_only'], ['bot_blob_downloads', 'off']
		]);
	});

	test('every rule, choice and explanation has words in every language', () => {
		for (const [language, words] of Object.entries({ en, es, th })) {
			const has = (key: string) => key.split('.').reduce<unknown>((at, name) => (at as Record<string, unknown> | undefined)?.[name], words) !== undefined;
			for (const [rule, step] of Object.entries(STEPS)) {
				const keys = [`rules_overview.rule_${rule}`, `owner_setup.about_${rule}`, ...step.moreKeys, ...Object.values(step.warnings ?? {})];
				expect(keys.filter((key) => !has(key)), `${language} ${rule}`).toEqual([]);
				for (const choice of Object.keys(step.bodies)) expect([language, rule, choice, choiceKeys(rule, choice).some(has)]).toEqual([language, rule, choice, true]);
			}
			for (const [id] of ALL) expect([language, id, has(`owner_setup.part_${id}`)]).toEqual([language, id, true]);
			for (const status of ['not_opened', 'looked_at', 'unsaved', 'saved', 'kept']) expect([language, status, has(`owner_setup.status_${status}`)]).toEqual([language, status, true]);
			expect(Object.keys((words as typeof en).owner_setup).sort()).toEqual(Object.keys(en.owner_setup).sort());
		}
	});

	test('the words promise nothing they cannot keep', () => {
		for (const text of Object.values(en.owner_setup)) {
			expect(text).not.toMatch(/recommend|every rule|all rules|private|encrypted|secure/i);
			if (/strict/i.test(text)) expect([en.owner_setup.not_strictest, en.owner_setup.summary_not_strictest, en.owner_setup.summary_line]).toContain(text);
		}
		expect(en.owner_setup.rules_public).toContain('whoever runs the server machine');
		expect(en.owner_setup.roles_ranks).toContain('settings file');
	});
});

describe('changes', () => {
	test('start on what holds now, so going through changes nothing', () => {
		const altered = part('admins', rules({ channel_deletion: 'owner_admins', word_filters_for_admins: 'full' }));
		expect(altered.rules.map((rule) => rule.current)).toEqual(['off', 'owner_admins', 'full', 'owner_admins']);
		expect(changesOf(altered, {})).toEqual([]);
		expect(changesOf(altered, { channel_deletion: 'owner_admins', word_filters_for_admins: 'nonsense', bot_wake: 'off' })).toEqual([]);
		expect(changesOf(altered, { channel_deletion: 'owner_only', staff_peer_actions: 'on' })).toEqual([
			{ rule: 'staff_peer_actions', choice: 'on', needsPassword: true }, { rule: 'channel_deletion', choice: 'owner_only', needsPassword: false }
		]);
	});

	test('a saved value that was not understood is written again', () => {
		const damaged = part('moderators', rules({ report_handling: 'admins_only' }, 'malformed'));
		expect(changesOf(damaged, { report_handling: 'admins_only' })).toHaveLength(1);
	});
});

describe('saving one part', () => {
	const picks = { staff_peer_actions: 'on', channel_deletion: 'owner_admins', word_filters_for_admins: 'block' };
	/** A server that keeps what it is sent; `fail` makes one setting fail. */
	function server(options: { fail?: Record<string, unknown>; stepup?: unknown; values?: Record<string, string>; unreadableAfter?: number } = {}) {
		const values: Record<string, string> = { ...options.values };
		const calls: unknown[] = [];
		let reads = 0;
		const deps: SaveDeps = {
			read: async () => (++reads > (options.unreadableAfter ?? Infinity) ? null : rules(values)),
			stepup: async () => { calls.push('password'); if (options.stepup) throw options.stepup; return 'proof'; },
			save: async ({ policyKey, route }, body, stepup) => {
				const key = policyKey ?? route!.path;
				calls.push([key, body, stepup]);
				if (options.fail?.[key]) throw options.fail[key];
				const [rule, step] = Object.entries(STEPS).find(([, candidate]) => (candidate.policyKey ?? candidate.route?.path) === key)!;
				values[rule] = Object.keys(step.bodies).find((choice) => JSON.stringify(step.bodies[choice]) === JSON.stringify(body))!;
			}
		};
		return { deps, calls, values };
	}
	const status = (code: number, more = {}) => Object.assign(new Error('no'), { status: code, ...more });

	test('one password for the part, given only to the rule that needs it', async () => {
		const { deps, calls } = server();
		expect(await savePart(part('admins'), picks, deps)).toEqual({ kind: 'saved', saved: ['staff_peer_actions', 'channel_deletion', 'word_filters_for_admins'] });
		expect(calls).toEqual(['password', ['staff_peer_actions', { adminsOnAdmins: true }, 'proof'], ['channel_deletion', { adminsMayDelete: true }, undefined], ['safety_rules_for_admins', { mode: 'block' }, undefined]]);
		const plain = server();
		await savePart(part('admins'), { channel_deletion: 'owner_admins' }, plain.deps);
		expect(plain.calls).not.toContain('password');
	});

	test('what rooms without a mark are goes to its own route, who may mark one to the policies', async () => {
		const { deps, calls } = server();
		expect(await savePart(part('bots'), { ai_space_marking: 'owner_only', ai_spaces_default: 'human' }, deps)).toEqual({ kind: 'saved', saved: ['ai_spaces_default', 'ai_space_marking'] });
		expect(calls).toEqual([['/server-center/ai-spaces-default', { mode: 'human' }, undefined], ['ai_space_marking', { adminsMayMark: false }, undefined]]);
		// Both stay as they are unless the owner picks something else.
		expect(part('bots').rules.map((rule) => [rule.id, rule.current, rule.default])).toEqual([['ai_spaces_default', 'ai', 'ai'], ['ai_space_marking', 'owner_admins', 'owner_admins'], ['bot_blob_downloads', 'on', 'on']]);
		expect(changesOf(part('bots'), {})).toEqual([]);
	});

	test('a wrong password means nothing was saved', async () => {
		const { deps, calls, values } = server({ stepup: status(401, { stage: 'stepup' }) });
		expect(await savePart(part('admins'), picks, deps)).toEqual({ kind: 'wrong_password', wait: null });
		expect([calls, values]).toEqual([['password'], {}]);
		const waiting = server({ stepup: Object.assign(new Error('Wait 30 seconds.'), { status: 429, passwordWait: true }) });
		expect(await savePart(part('admins'), picks, waiting.deps)).toEqual({ kind: 'wrong_password', wait: 'Wait 30 seconds.' });
		expect(await savePart(part('admins'), picks, server({ stepup: new Error('offline') }).deps)).toEqual({ kind: 'not_started' });
	});

	test('a failure in the middle stops there and says which were saved', async () => {
		const { deps, calls } = server({ fail: { channel_deletion: status(503) } });
		expect(await savePart(part('admins'), picks, deps)).toEqual({
			kind: 'stopped', saved: ['staff_peer_actions'], notSaved: ['channel_deletion', 'word_filters_for_admins'], unclear: [], passwordExpired: false
		});
		expect(calls).toHaveLength(3);
		const expired = await savePart(part('admins'), picks, server({ fail: { staff_peer_actions: status(401) } }).deps);
		expect(expired).toMatchObject({ kind: 'stopped', saved: [], passwordExpired: true });
	});

	test('when the answer got lost the server is asked what holds', async () => {
		const lost = server();
		const save = lost.deps.save;
		lost.deps.save = async (step, body, stepup) => { await save(step, body, stepup); if (step.policyKey === 'channel_deletion') throw new Error('timeout'); };
		expect(await savePart(part('admins'), picks, lost.deps)).toMatchObject({ saved: ['staff_peer_actions', 'channel_deletion'], notSaved: ['word_filters_for_admins'], unclear: [] });
		const dark = server({ fail: { channel_deletion: new Error('timeout') }, unreadableAfter: 1 });
		expect(await savePart(part('admins'), picks, dark.deps)).toMatchObject({ saved: ['staff_peer_actions'], notSaved: ['word_filters_for_admins'], unclear: ['channel_deletion'] });
	});

	test('a choice another device changed meanwhile is shown first, not overwritten', async () => {
		const { deps, calls } = server({ values: { word_filters_for_admins: 'full' } });
		expect(await savePart(part('admins'), picks, deps)).toEqual({ kind: 'changed_elsewhere', rules: ['word_filters_for_admins'] });
		expect(calls).toEqual([]);
		expect(await savePart(part('admins'), picks, server({ unreadableAfter: 0 }).deps)).toEqual({ kind: 'not_started' });
	});
});

test('what is written beside a part', () => {
	const none = { opened: false, unsaved: false, saved: false, kept: false };
	expect(partStatus(none)).toBe('not_opened');
	expect(partStatus({ ...none, opened: true })).toBe('looked_at');
	expect(partStatus({ ...none, opened: true, kept: true })).toBe('kept');
	expect(partStatus({ opened: true, unsaved: false, saved: true, kept: true })).toBe('saved');
	expect(partStatus({ opened: true, unsaved: true, saved: true, kept: true })).toBe('unsaved');
});

test('the keyboard goes round the parts', () => {
	expect(['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End', 'a', 'Escape', 'Enter'].map((key) => nextPartIndex(key, 5, 6))).toEqual([0, 0, 4, 4, 0, 5, -1, -1, -1]);
	expect(nextPartIndex('ArrowUp', 0, 6)).toBe(5);
});
