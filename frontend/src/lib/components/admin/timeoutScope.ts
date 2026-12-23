import type { CaseActionKind } from '$lib/moderationCase';
import type { SafetyRuleAction } from '../../../../../shared/adminPolicyContracts';

/** The line under the chosen case action that says how far a timeout, or ending one, reaches. */
export function caseActionScopeKey(kind: CaseActionKind | undefined): string | null {
	if (kind === 'channel_timeout') return 'mod.scope_timeout';
	return kind === 'lift_channel_timeout' ? 'mod.scope_lift_timeout' : null;
}

export function safetyActionScopeKey(action: SafetyRuleAction): string | null {
	return action === 'timeout' ? 'safety.scope_timeout' : null;
}

/** How many timeouts one lift ended; null when the answer carries no count (an older server). */
export function liftedMessage(count: unknown): { key: string; values: { count: number } } | null {
	return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
		? { key: count === 0 ? 'mod.timeouts_lifted_none' : 'mod.timeouts_lifted', values: { count } }
		: null;
}
