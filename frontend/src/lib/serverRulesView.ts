/**
 * Admin › Rules overview: turns the server's answer (GET /api/admin/server-rules) into rows for the
 * screen. It knows no rule, no value and no default of its own, and changes nothing.
 *
 * The server sends code words; the sentences are in `rules_overview` of the language files. Where a
 * word can be said in two ways the list of keys goes from the exact one to the general one.
 */
import { adminSectionsFor, type AdminSection } from './adminNavigation';

const CODE = /^[a-z0-9_]{1,48}$/;
const FILE = /^(tailcat\/keys\.json|[a-z0-9_-]{1,60}\.(json|txt))$/i;
/** Damaged, these leave rules on the page unknown; the others hold what people or programs did. */
const RULE_FILES = ['admin_policies', 'server_center', 'ai_spaces', 'upload_links', 'addons', 'lore_roles'].map((name) => `${name}.json`);
const STATES = ['ok', 'malformed', 'unreadable'] as const;

type RuleState = (typeof STATES)[number];
type RuleValue = string | number | null;

export type ServerRule = {
	id: string;
	group: string;
	state: RuleState;
	value: RuleValue;
	default: RuleValue;
	values: string[];
	range: [number, number] | null;
	whoMayChange: 'owner' | 'owner_admins';
	youMayChange: boolean;
	home: string;
	count: number | null;
	until: string | null;
	blockedBy: string[];
};

export type ServerRules = {
	rules: ServerRule[];
	elsewhere: Array<{ id: string; reason: string; home: string }>;
	blockedByCodes: string[];
	unreadableFiles: string[];
	/** Of those, the ones the owner can start again from this page. */
	startAgainFiles: string[];
	/** Rows that made no sense and are not shown. */
	dropped: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCode = (value: unknown): value is string => typeof value === 'string' && CODE.test(value);
const isValue = (value: unknown): value is RuleValue => value === null || isCode(value) || (typeof value === 'number' && Number.isSafeInteger(value));
const codes = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isCode) : []);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const isHome = (value: unknown): value is string => typeof value === 'string' && /^[a-z]+(:[a-z]+)?$/.test(value);

function parseRule(raw: unknown): ServerRule | null {
	if (!isRecord(raw) || !isCode(raw.id) || !isCode(raw.group)) return null;
	if (!STATES.includes(raw.state as RuleState) || !isValue(raw.value ?? null) || !isValue(raw.default ?? null)) return null;
	if (raw.whoMayChange !== 'owner' && raw.whoMayChange !== 'owner_admins') return null;
	const range = listOf(raw.range);
	return {
		id: raw.id,
		group: raw.group,
		state: raw.state as RuleState,
		value: (raw.value ?? null) as RuleValue,
		default: (raw.default ?? null) as RuleValue,
		values: codes(raw.values),
		range: range.length === 2 && range.every(Number.isSafeInteger) ? (range as [number, number]) : null,
		whoMayChange: raw.whoMayChange,
		youMayChange: raw.youMayChange === true,
		home: isHome(raw.home) ? raw.home : 'none',
		count: Number.isSafeInteger(raw.count) ? (raw.count as number) : null,
		until: typeof raw.until === 'string' && Number.isFinite(Date.parse(raw.until)) ? raw.until : null,
		blockedBy: codes(raw.blockedBy)
	};
}

/** `null` when the answer is not a rules list at all. */
export function parseServerRules(payload: unknown): ServerRules | null {
	if (!isRecord(payload) || !Array.isArray(payload.rules)) return null;
	const rules = payload.rules.map(parseRule).filter((rule): rule is ServerRule => rule !== null);
	const files = (value: unknown) => listOf(value).filter((name): name is string => typeof name === 'string' && FILE.test(name));
	const unreadableFiles = files(payload.unreadableFiles);
	return {
		rules,
		elsewhere: listOf(payload.elsewhere).flatMap((item) =>
			isRecord(item) && isCode(item.id) && isCode(item.reason) ? [{ id: item.id, reason: item.reason, home: isHome(item.home) ? item.home : 'none' }] : []),
		blockedByCodes: codes(payload.blockedByCodes),
		unreadableFiles,
		startAgainFiles: files(payload.startAgainFiles).filter((name) => unreadableFiles.includes(name)),
		dropped: payload.rules.length - rules.length
	};
}

export type RuleLink = { to: 'admin'; section: AdminSection } | { to: 'settings'; tab: 'admin' | 'addons' } | null;

/** Where a rule is changed, if this person can open that page. */
export function ruleLink(home: string, role: string | null | undefined): RuleLink {
	const [area, place] = home.split(':');
	const sections = adminSectionsFor(role);
	if (area === 'admin') {
		const section = sections.find((candidate) => candidate.id === place);
		return section ? { to: 'admin', section: section.id } : null;
	}
	const manages = sections.some((section) => section.id === 'rules');
	if (area === 'settings' && manages && (place === 'admin' || place === 'addons')) return { to: 'settings', tab: place };
	return null;
}

/** How a settings file that cannot be read is put right. */
export function fileFixKeys(file: string): string[] {
	return [`rules_overview.file_fix_${file.replace(/\W/g, '_')}`, RULE_FILES.includes(file) ? 'rules_overview.file_fix' : 'rules_overview.file_fix_other'];
}

/** The words for where a rule is changed. */
export function homeKeys(home: string): string[] {
	return [`rules_overview.home_${home.replace(':', '_')}`, 'rules_overview.home_none'];
}

function valueKeys(id: string, value: RuleValue): string[] {
	if (value === null) return ['rules_overview.value_unknown'];
	return [`rules_overview.value_${id}_${value}`, `rules_overview.value_${value}`];
}

export type ServerRuleRow = {
	id: string;
	/** Tried in order; `rule_unknown` says the rule's id. */
	labelKeys: string[];
	/** A number is shown as it is; otherwise one of the keys. */
	value: { number: number } | { keys: string[] };
	default: { number: number } | { keys: string[] };
	changed: boolean;
	whoKey: string;
	/** Only when this person cannot change it: why. */
	youKey: string | null;
	stateKey: string | null;
	/** For each code the keys to try. */
	blockedByKeys: string[][];
	home: string;
	link: RuleLink;
	count: number | null;
	until: string | null;
};

const shown = (id: string, value: RuleValue) => (typeof value === 'number' ? { number: value } : { keys: valueKeys(id, value) });

export function serverRuleRow(rule: ServerRule, role: string | null | undefined): ServerRuleRow {
	return {
		id: rule.id,
		labelKeys: [`rules_overview.rule_${rule.id}`, 'rules_overview.rule_unknown'],
		value: shown(rule.id, rule.value),
		default: shown(rule.id, rule.default),
		changed: rule.state === 'ok' && rule.value !== rule.default,
		whoKey: `rules_overview.who_${rule.whoMayChange}`,
		youKey: rule.youMayChange ? null : rule.blockedBy.includes('set_on_server_machine') ? 'rules_overview.you_fixed' : 'rules_overview.you_owner_only',
		stateKey: rule.state === 'ok' ? null : `rules_overview.state_${rule.state}${rule.value === null ? '_unknown' : ''}`,
		blockedByKeys: rule.blockedBy.map((code) => [`rules_overview.blocked_${rule.id}_${code}`, `rules_overview.blocked_${code}`]),
		home: rule.home,
		link: ruleLink(rule.home, role),
		count: rule.count,
		until: rule.until
	};
}

/** The rows in the server's order, one block per group. */
export function serverRuleGroups(parsed: ServerRules, role: string | null | undefined): Array<{ id: string; titleKey: string; rows: ServerRuleRow[] }> {
	const groups: Array<{ id: string; titleKey: string; rows: ServerRuleRow[] }> = [];
	for (const rule of parsed.rules) {
		let group = groups.find((candidate) => candidate.id === rule.group);
		if (!group) groups.push((group = { id: rule.group, titleKey: `rules_overview.group_${rule.group}`, rows: [] }));
		group.rows.push(serverRuleRow(rule, role));
	}
	return groups;
}

/** Everything the answer can make the page say, each as "one of these keys must have words". */
export function ruleWordKeys(parsed: ServerRules): string[][] {
	const needed: string[][] = [];
	for (const rule of parsed.rules) {
		needed.push([`rules_overview.rule_${rule.id}`], [`rules_overview.group_${rule.group}`], [`rules_overview.home_${rule.home.replace(':', '_')}`], [`rules_overview.who_${rule.whoMayChange}`]);
		for (const value of new Set([...rule.values, rule.value, rule.default])) {
			if (typeof value !== 'number') needed.push(valueKeys(rule.id, value));
		}
	}
	for (const item of parsed.elsewhere) needed.push([`rules_overview.other_${item.id}`], [`rules_overview.reason_${item.reason}`], [`rules_overview.home_${item.home.replace(':', '_')}`]);
	for (const code of parsed.blockedByCodes) needed.push([`rules_overview.blocked_${code}`]);
	return needed;
}

export type ServerRulesPage = {
	state: 'loading' | 'ready' | 'stale' | 'error' | 'access_lost' | 'unsupported';
	/** The last good answer; kept when a later read fails. */
	rules: ServerRules | null;
	readAt: number | null;
	/** Rows that made no sense, when nothing usable was left. */
	dropped: number;
	busy: boolean;
};

export const EMPTY_SERVER_RULES: ServerRulesPage = { state: 'loading', rules: null, readAt: null, dropped: 0, busy: false };

/** One page of one server and sign-in. An answer that comes after `dispose`, or for a sign-in that
 *  ended, is dropped. */
export function createServerRulesLoader(options: {
	/** `null` when there is no sign-in to ask with. */
	read: (signal: AbortSignal) => Promise<{ status: number; payload: unknown } | null>;
	refreshSignIn: () => Promise<boolean>;
	isCurrentSession: () => boolean;
	onChange: (page: ServerRulesPage) => void;
	now?: () => number;
	timeoutMs?: number;
}) {
	let page = EMPTY_SERVER_RULES;
	let disposed = false;
	let running: Promise<void> | null = null;
	let abort: AbortController | null = null;
	const publish = (next: Partial<ServerRulesPage>) => {
		if (disposed) return;
		page = { ...page, ...next };
		options.onChange(page);
	};
	const lost = () => publish({ state: 'access_lost', rules: null, readAt: null });

	async function load(): Promise<void> {
		const request = (abort = new AbortController());
		const timer = setTimeout(() => request.abort(), options.timeoutMs ?? 15_000);
		publish({ busy: true });
		try {
			let answer = await options.read(request.signal);
			if (answer?.status === 401 && !disposed && options.isCurrentSession() && (await options.refreshSignIn())) {
				answer = await options.read(request.signal);
			}
			if (disposed) return;
			if (!options.isCurrentSession() || !answer || answer.status === 401 || answer.status === 403) return lost();
			if (answer.status === 404 || (answer.status === 200 && answer.payload === undefined)) {
				return publish({ state: 'unsupported', rules: null, readAt: null });
			}
			if (answer.status !== 200) throw new Error(`rules read failed (${answer.status})`);
			const parsed = parseServerRules(answer.payload);
			if (!parsed) return publish({ state: 'unsupported', rules: null, readAt: null });
			if (parsed.rules.length === 0) return publish({ state: page.rules ? 'stale' : 'error', dropped: parsed.dropped });
			publish({ state: 'ready', rules: parsed, readAt: (options.now ?? Date.now)(), dropped: parsed.dropped });
		} catch (error) {
			if (disposed) return;
			if (!options.isCurrentSession()) return lost();
			console.warn('[Admin] rules overview read failed:', error);
			publish({ state: page.rules ? 'stale' : 'error', dropped: 0 });
		} finally {
			clearTimeout(timer);
			publish({ busy: false });
		}
	}

	return {
		refresh(): Promise<void> {
			if (disposed) return Promise.resolve();
			return (running ??= load().finally(() => (running = null)));
		},
		dispose(): void {
			disposed = true;
			abort?.abort();
		}
	};
}
