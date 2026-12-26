/**
 * The owner's first-time set-up, without its screen (`OwnerSetupWalkthrough.svelte`): which parts there
 * are, what each choice sends, what is saved in which order, and what the keyboard does.
 *
 * `STEPS` is the app's copy of `core/crates/wabi-server/tests/fixtures/owner_setup_recipes.json`, and
 * `STRICTER` of `server_rules_owner_strict.json` beside it, which server tests hold against the real
 * routes. A new rule needs a step here and there, or a reason in `noStep` there.
 */
import type { AdminPolicyKey } from './api/admin';
import { passwordWaitOf } from './passwordWait';
import type { ServerRule, ServerRules } from './serverRulesView';

type Step = {
	/** Its key at `/api/admin/policies/<key>`. */
	policyKey?: AdminPolicyKey;
	/** For a rule with a route of its own instead. */
	route?: { method: 'PUT'; path: '/server-center/ai-spaces-default' };
	/** The exact body for each choice, in the order the choices are shown. */
	bodies: Record<string, Record<string, unknown>>;
	/** The choices the server takes only with the owner's password. */
	stepupFor: string[];
	/** The full explanation, in the words of the rule's own page. */
	moreKeys: string[];
	/** Shown in full while this choice is picked. */
	warnings?: Record<string, string>;
};

const yesNo = (field: string, yes: string, no: string) => ({ [no]: { [field]: false }, [yes]: { [field]: true } });

export const STEPS: Record<string, Step> = {
	staff_peer_actions: {
		policyKey: 'staff_peer_actions', bodies: yesNo('adminsOnAdmins', 'on', 'off'), stepupFor: ['on'],
		moreKeys: ['rnp.peer_hint'], warnings: { on: 'rnp.peer_warning' }
	},
	channel_deletion: {
		policyKey: 'channel_deletion', bodies: yesNo('adminsMayDelete', 'owner_admins', 'owner_only'), stepupFor: [],
		moreKeys: ['channel_access.admins_delete_hint']
	},
	word_filters_for_admins: {
		policyKey: 'safety_rules_for_admins', bodies: { skip: { mode: 'skip' }, block: { mode: 'block' }, full: { mode: 'full' } }, stepupFor: [],
		moreKeys: ['safety.admins_mode_hint'], warnings: { full: 'safety.admins_mode_full_desc' }
	},
	call_helper_machines: {
		policyKey: 'call_helper_machines', bodies: yesNo('adminsMayAdd', 'owner_admins', 'owner_only'), stepupFor: [],
		moreKeys: ['infra.call_helper_hint', 'infra.call_helper_warning', 'infra.call_helper_how']
	},
	report_handling: {
		policyKey: 'report_handling', bodies: yesNo('moderatorsHandle', 'mods_and_admins', 'admins_only'), stepupFor: [],
		moreKeys: ['mod.handling_desc']
	},
	guest_access_opening: {
		policyKey: 'guest_access_opening', bodies: yesNo('adminsMayOpen', 'owner_admins', 'owner_only'), stepupFor: [],
		moreKeys: ['ast.guest_opening_hint']
	},
	look_alike_names: {
		policyKey: 'account_names', bodies: yesNo('refuseLookAlikes', 'on', 'off'), stepupFor: [],
		moreKeys: ['acn.hint', 'acn.hint_relaxed']
	},
	guest_profile_images: {
		policyKey: 'guest_profile_images', bodies: yesNo('guestImagesAllowed', 'on', 'off'), stepupFor: [],
		moreKeys: ['ast.guest_images_hint']
	},
	ai_spaces_default: {
		route: { method: 'PUT', path: '/server-center/ai-spaces-default' }, bodies: { ai: { mode: 'ai' }, human: { mode: 'human' } }, stepupFor: [],
		moreKeys: ['ai_space.row_default_hint', 'owner_setup.more_ai_spaces'],
		warnings: { human: 'owner_setup.warn_ai_spaces_human', ai: 'owner_setup.warn_ai_spaces_ai' }
	},
	ai_space_marking: {
		policyKey: 'ai_space_marking', bodies: yesNo('adminsMayMark', 'owner_admins', 'owner_only'), stepupFor: [],
		moreKeys: ['owner_setup.more_ai_marking']
	},
	bot_blob_downloads: {
		policyKey: 'bot_blob_downloads', bodies: yesNo('botsMayDownload', 'on', 'off'), stepupFor: ['on'],
		moreKeys: ['bot_blob.hint', 'bot_blob.warning']
	}
};

/** What the server does for each rule when its file cannot be read. */
export const STRICTER: Record<string, string> = {
	staff_peer_actions: 'off',
	channel_deletion: 'owner_only',
	word_filters_for_admins: 'block',
	call_helper_machines: 'owner_only',
	report_handling: 'admins_only',
	guest_access_opening: 'owner_only',
	look_alike_names: 'on',
	guest_profile_images: 'off',
	ai_spaces_default: 'human',
	ai_space_marking: 'owner_only',
	bot_blob_downloads: 'off'
};

/** The parts in their order. Each can be taken out alone. `community`, `rules`, `roles` and `recovery` show the existing editors. */
const PARTS: Array<{ id: string; rules?: string[] }> = [
	{ id: 'community' },
	{ id: 'admins', rules: ['staff_peer_actions', 'channel_deletion', 'word_filters_for_admins', 'call_helper_machines'] },
	{ id: 'moderators', rules: ['report_handling'] },
	{ id: 'guests', rules: ['guest_access_opening', 'look_alike_names', 'guest_profile_images'] },
	{ id: 'bots', rules: ['ai_spaces_default', 'ai_space_marking', 'bot_blob_downloads'] },
	{ id: 'rules' },
	{ id: 'roles' },
	{ id: 'recovery' }
];

export type SetupRule = {
	id: string;
	state: ServerRule['state'];
	/** What holds now. */
	current: string;
	default: string;
	choices: string[];
	/** The stricter choice, when the default is not the strictest. */
	stricter: string | null;
};
export type SetupPart = { id: string; kind: 'choices' | 'editor'; rules: SetupRule[] };

/** What the owner picked and did not save, by rule. */
export type Picks = Record<string, string>;

/**
 * The parts for this person: none unless they are the owner. A rule this server does not have, or that
 * the owner cannot change here, is left out, and so is a part without rules.
 */
export function setupParts(rules: ServerRules, role: string): SetupPart[] {
	if (role !== 'owner') return [];
	return PARTS.flatMap(({ id, rules: ids }): SetupPart[] => {
		if (!ids) return [{ id, kind: 'editor', rules: [] }];
		const shown = ids.flatMap((ruleId): SetupRule[] => {
			const row = rules.rules.find((rule) => rule.id === ruleId);
			const choices = Object.keys(STEPS[ruleId].bodies);
			if (!row || row.whoMayChange !== 'owner' || !row.youMayChange || !choices.includes(String(row.value))) return [];
			const usual = String(row.default);
			return [{ id: ruleId, state: row.state, current: String(row.value), default: usual, choices, stricter: usual === STRICTER[ruleId] ? null : STRICTER[ruleId] }];
		});
		return shown.length ? [{ id, kind: 'choices', rules: shown }] : [];
	});
}

/** The words for a choice: those of the Rules overview, the exact ones first. */
export const choiceKeys = (rule: string, choice: string): string[] => [`rules_overview.value_${rule}_${choice}`, `rules_overview.value_${choice}`];

/** The picks of one part that differ from what holds now. A saved value that was not understood is
 *  written again even when the picked choice is what the server does meanwhile. */
export function changesOf(part: SetupPart, picks: Picks): Array<{ rule: string; choice: string; needsPassword: boolean }> {
	return part.rules.flatMap((rule) => {
		const choice = picks[rule.id];
		if (choice === undefined || !rule.choices.includes(choice) || (choice === rule.current && rule.state === 'ok')) return [];
		return [{ rule: rule.id, choice, needsPassword: STEPS[rule.id].stepupFor.includes(choice) }];
	});
}

export type SaveOutcome =
	| { kind: 'saved'; saved: string[] }
	/** Another device changed one of these rules: nothing was sent, the list shows the new values. */
	| { kind: 'changed_elsewhere'; rules: string[] }
	/** Nothing was sent. `wait`: the sentence to show after too many wrong passwords. */
	| { kind: 'wrong_password'; wait: string | null }
	| { kind: 'not_started' }
	| { kind: 'stopped'; saved: string[]; notSaved: string[]; unclear: string[]; passwordExpired: boolean };

export type SaveDeps = {
	/** The rules now, or null when they cannot be read. Also what the screen shows from then on. */
	read: () => Promise<ServerRules | null>;
	/** Asked once for a part, before anything is saved. */
	stepup: () => Promise<string>;
	save: (step: Pick<Step, 'policyKey' | 'route'>, body: Record<string, unknown>, stepup?: string) => Promise<unknown>;
};

/**
 * Saves what was changed in one part: one request for each rule, in order, stopping at the first that
 * fails. Which ones were saved is then asked from the server, not guessed.
 */
export async function savePart(part: SetupPart, picks: Picks, deps: SaveDeps): Promise<SaveOutcome> {
	const changes = changesOf(part, picks);
	const valueIn = (rules: ServerRules, id: string) => rules.rules.find((rule) => rule.id === id)?.value;
	const before = await deps.read();
	if (!before) return { kind: 'not_started' };
	const moved = changes.map(({ rule }) => rule).filter((id) => valueIn(before, id) !== part.rules.find((rule) => rule.id === id)!.current);
	if (moved.length) return { kind: 'changed_elsewhere', rules: moved };

	let stepup: string | undefined;
	if (changes.some((change) => change.needsPassword)) {
		try {
			stepup = await deps.stepup();
		} catch (error) {
			const wait = passwordWaitOf(error);
			if (wait || (error as { status?: unknown } | null)?.status === 401) return { kind: 'wrong_password', wait };
			return { kind: 'not_started' };
		}
	}
	const accepted: string[] = [];
	for (const { rule, choice, needsPassword } of changes) {
		const step = STEPS[rule];
		try {
			await deps.save(step, step.bodies[choice], needsPassword ? stepup : undefined);
			accepted.push(rule);
		} catch (error) {
			const after = await deps.read();
			const holds = (id: string, wanted: string) => after !== null && valueIn(after, id) === wanted;
			const rest = changes.filter((change) => !accepted.includes(change.rule));
			return {
				kind: 'stopped',
				saved: [...accepted, ...rest.filter((change) => holds(change.rule, change.choice)).map((change) => change.rule)],
				notSaved: rest.filter((change) => (after !== null || change.rule !== rule) && !holds(change.rule, change.choice)).map((change) => change.rule),
				unclear: after === null ? [rule] : [],
				passwordExpired: needsPassword && (error as { status?: unknown } | null)?.status === 401
			};
		}
	}
	await deps.read();
	return { kind: 'saved', saved: accepted };
}

export type PartStatus = 'not_opened' | 'looked_at' | 'unsaved' | 'saved' | 'kept';

/** What to write beside a part. Only for this opening of the screen; nothing of it is stored. */
export function partStatus({ opened, unsaved, saved, kept }: { opened: boolean; unsaved: boolean; saved: boolean; kept: boolean }): PartStatus {
	if (unsaved) return 'unsaved';
	if (saved) return 'saved';
	if (kept) return 'kept';
	return opened ? 'looked_at' : 'not_opened';
}

/** Where an arrow, Home or End goes in the list of parts; -1 for any other key. */
export function nextPartIndex(key: string, index: number, total: number): number {
	if (key === 'ArrowDown' || key === 'ArrowRight') return (index + 1) % total;
	if (key === 'ArrowUp' || key === 'ArrowLeft') return (index - 1 + total) % total;
	if (key === 'Home') return 0;
	if (key === 'End') return total - 1;
	return -1;
}
