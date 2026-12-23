import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServerRulesLoader, fileFixKeys, homeKeys, parseServerRules, ruleLink, ruleWordKeys, serverRuleGroups, serverRuleRow, type ServerRulesPage } from './serverRulesView';

/** The owner's answer on a fresh server, written by the server's own test. */
const example = JSON.parse(readFileSync(join(import.meta.dir, '../../../core/crates/wabi-server/tests/fixtures/server_rules_fresh.json'), 'utf8'));

const rule = (changes: Record<string, unknown> = {}) => ({
	id: 'a_rule', group: 'staff', state: 'ok', value: 'off', default: 'off', values: ['on', 'off'],
	whoMayChange: 'owner', youMayChange: true, home: 'admin:roles', ...changes
});
const answer = (rules: unknown[], more: Record<string, unknown> = {}) => ({ rules, elsewhere: [], blockedByCodes: [], unreadableFiles: [], ...more });
const only = (changes: Record<string, unknown>, role = 'owner') => serverRuleRow(parseServerRules(answer([rule(changes)]))!.rules[0], role);

describe('reading the answer', () => {
	test('every row of the committed example is understood', () => {
		const parsed = parseServerRules(example)!;
		expect(parsed.dropped).toBe(0);
		expect(parsed.rules.length).toBe(example.rules.length);
		expect(parsed.elsewhere.length).toBe(example.elsewhere.length);
		expect(serverRuleGroups(parsed, 'owner').flatMap((group) => group.rows).every((row) => !row.changed && !row.stateKey)).toBe(true);
	});

	test('a row that makes no sense is dropped and counted', () => {
		const bad = [
			rule({ id: 'Bad Id' }), rule({ id: '<b>x</b>' }), rule({ id: undefined }), rule({ group: 7 }), rule({ state: 'fine' }),
			rule({ whoMayChange: 'anyone' }), rule({ value: 'A sentence with a name' }), rule({ default: {} }), rule({ value: 1.5 }), null, 'row', []
		];
		const parsed = parseServerRules(answer([rule(), ...bad]))!;
		expect([parsed.rules.length, parsed.dropped]).toEqual([1, bad.length]);
	});

	test('codes, files, places and times that make no sense are left out of a good row', () => {
		const parsed = parseServerRules(answer([rule({ values: ['on', 'NOT', 3], blockedBy: ['raid_mode', 'x y'], home: 'javascript:alert(1)', until: 'soon', count: '4' })], {
			unreadableFiles: ['admin_policies.json', '../secret.json', '/etc/passwd', 'a/b.json', 5], blockedByCodes: ['raid_mode', 'NO']
		}))!;
		expect(parsed.rules[0]).toMatchObject({ values: ['on'], blockedBy: ['raid_mode'], home: 'none', until: null, count: null });
		expect(parsed.unreadableFiles).toEqual(['admin_policies.json']);
		expect(parsed.startAgainFiles).toEqual([]);
		expect(parsed.blockedByCodes).toEqual(['raid_mode']);
	});

	test('only a file that cannot be read can be started again, and the one with a folder is named', () => {
		const parsed = parseServerRules(answer([rule()], { unreadableFiles: ['blacklist.txt', 'tailcat/keys.json'], startAgainFiles: ['blacklist.txt', 'admin_policies.json', '../x.json'] }))!;
		expect(parsed.unreadableFiles).toEqual(['blacklist.txt', 'tailcat/keys.json']);
		expect(parsed.startAgainFiles).toEqual(['blacklist.txt']);
		expect(fileFixKeys('bots.json')[1]).toBe('rules_overview.file_fix_other');
		expect(fileFixKeys('server_center.json')[1]).toBe('rules_overview.file_fix');
	});

	test('something else than a list is not a list', () => {
		for (const payload of [undefined, null, 'x', [], {}, { rules: {} }]) expect(parseServerRules(payload)).toBeNull();
	});
});

describe('what a row says', () => {
	test('it has no default of its own', () => {
		expect(only({ default: 'on', value: 'on' })).toMatchObject({ changed: false, default: { keys: ['rules_overview.value_a_rule_on', 'rules_overview.value_on'] } });
		expect(only({ default: 'on', value: 'off' }).changed).toBe(true);
		expect(only({ default: 10, value: 3 })).toMatchObject({ value: { number: 3 }, default: { number: 10 }, changed: true });
	});

	test('whether you may change it is the server’s word, never the role’s', () => {
		expect(only({ youMayChange: true }, 'admin').youKey).toBeNull();
		for (const no of [false, 'true', 1, null, undefined]) expect(only({ youMayChange: no }, 'owner').youKey).toBe('rules_overview.you_owner_only');
		expect(only({ youMayChange: false, blockedBy: ['set_on_server_machine'] }).youKey).toBe('rules_overview.you_fixed');
	});

	test('a setting that was not read says so and is not called changed', () => {
		for (const state of ['malformed', 'unreadable']) {
			expect(only({ state, default: 'on', value: 'off' })).toMatchObject({ stateKey: `rules_overview.state_${state}`, changed: false });
		}
		expect(only({ state: 'malformed', value: null }).stateKey).toBe('rules_overview.state_malformed_unknown');
		expect(only({ state: 'unreadable', value: null }).value).toEqual({ keys: ['rules_overview.value_unknown'] });
		expect(only({ blockedBy: ['raid_mode'] }).blockedByKeys).toEqual([['rules_overview.blocked_a_rule_raid_mode', 'rules_overview.blocked_raid_mode']]);
	});

	test('a rule the app does not know keeps its place', () => {
		const rows = serverRuleGroups(parseServerRules(answer([rule(), rule({ id: 'brand_new' }), rule({ id: 'last' })]))!, 'owner')[0].rows;
		expect(rows.map((row) => row.id)).toEqual(['a_rule', 'brand_new', 'last']);
		expect(rows[1].labelKeys.at(-1)).toBe('rules_overview.rule_unknown');
	});

	test('a link leads only where this person can go', () => {
		for (const role of ['owner', 'admin']) {
			expect(ruleLink('admin:roles', role)).toEqual({ to: 'admin', section: 'roles' });
			expect(ruleLink('settings:addons', role)).toEqual({ to: 'settings', tab: 'addons' });
			for (const nowhere of ['lore', 'none', 'admin:nowhere', 'settings:profile', '']) expect(ruleLink(nowhere, role)).toBeNull();
		}
		for (const role of ['mod', 'member', 'guest', null]) {
			for (const home of ['admin:roles', 'settings:admin', 'settings:addons']) expect(ruleLink(home, role)).toBeNull();
		}
		expect(homeKeys('admin:roles')[0]).toBe('rules_overview.home_admin_roles');
	});

	test('the word list covers every value, not only the present one', () => {
		const keys = ruleWordKeys(parseServerRules(answer([rule({ values: ['on', 'off', 'refusing'] })], { blockedByCodes: ['raid_mode'] }))!).map((choice) => choice[0]);
		for (const code of ['on', 'off', 'refusing']) expect(keys).toContain(`rules_overview.value_a_rule_${code}`);
		expect(keys).toContain('rules_overview.blocked_raid_mode');
	});
});

describe('the loader', () => {
	type Reply = { status: number; payload: unknown } | null | Error;
	function setup(replies: Array<Reply | Promise<Reply>>, refreshes = true) {
		const pages: ServerRulesPage[] = [];
		const seen = { reads: 0, refreshes: 0, current: true };
		const loader = createServerRulesLoader({
			read: async () => {
				const reply = await replies[Math.min(seen.reads++, replies.length - 1)];
				if (reply instanceof Error) throw reply;
				return reply;
			},
			refreshSignIn: async () => { seen.refreshes += 1; return refreshes; },
			isCurrentSession: () => seen.current,
			onChange: (page) => pages.push(page),
			now: () => 1000
		});
		return { loader, seen, pages, last: () => pages.at(-1)! };
	}
	const good = { status: 200, payload: answer([rule()]) };

	test('a sign-in that ran out is renewed once', async () => {
		const once = setup([{ status: 401, payload: {} }, good]);
		await once.loader.refresh();
		expect(once.last()).toMatchObject({ state: 'ready', readAt: 1000, busy: false });
		expect([once.seen.reads, once.seen.refreshes]).toEqual([2, 1]);

		const twice = setup([{ status: 401, payload: {} }]);
		await twice.loader.refresh();
		expect(twice.last()).toMatchObject({ state: 'access_lost', rules: null });
		expect(twice.seen.reads).toBe(2);
	});

	test('losing access takes the rows away', async () => {
		for (const reply of [{ status: 403, payload: {} }, null]) {
			const page = setup([good, reply]);
			await page.loader.refresh();
			await page.loader.refresh();
			expect(page.last()).toMatchObject({ state: 'access_lost', rules: null });
		}
	});

	test('an answer for a sign-in that ended or a page that closed shows nothing', async () => {
		let release!: (reply: Reply) => void;
		const ended = setup([new Promise<Reply>((resolve) => (release = resolve))]);
		const reading = ended.loader.refresh();
		ended.seen.current = false;
		release(good);
		await reading;
		expect(ended.last().rules).toBeNull();

		const closed = setup([new Promise<Reply>((resolve) => (release = resolve))]);
		const other = closed.loader.refresh();
		closed.loader.dispose();
		release(good);
		await other;
		expect(closed.pages.every((page) => page.state === 'loading')).toBe(true);
	});

	test('a failed read keeps the last rows and says they are old', async () => {
		const page = setup([good, new Error('offline'), { status: 500, payload: {} }, { status: 200, payload: answer([rule({ id: 'NO' })]) }]);
		for (const state of ['ready', 'stale', 'stale', 'stale']) {
			await page.loader.refresh();
			expect(page.last().state).toBe(state as ServerRulesPage['state']);
			expect(page.last().rules?.rules.length).toBe(1);
		}
		const first = setup([new Error('offline')]);
		await first.loader.refresh();
		expect(first.last()).toMatchObject({ state: 'error', rules: null });
	});

	test('an older server and an answer nobody understands are told apart', async () => {
		for (const reply of [{ status: 404, payload: { error: 'x' } }, { status: 200, payload: undefined }, { status: 200, payload: { hello: 1 } }]) {
			const page = setup([reply]);
			await page.loader.refresh();
			expect(page.last().state).toBe('unsupported');
		}
		const odd = setup([{ status: 200, payload: answer([rule({ id: 'NO' }), 5]) }]);
		await odd.loader.refresh();
		expect(odd.last()).toMatchObject({ state: 'error', dropped: 2 });
	});

	test('two requests at once are one read', async () => {
		const page = setup([good]);
		await Promise.all([page.loader.refresh(), page.loader.refresh()]);
		expect(page.seen.reads).toBe(1);
	});
});

test('the helper asks and saves nothing itself', () => {
	const source = readFileSync(join(import.meta.dir, 'serverRulesView.ts'), 'utf8');
	for (const word of ['getAdminPolicy', 'saveAdminPolicy', 'fetch(']) expect(source).not.toContain(word);
});
