/**
 * What Admin › Private access says about one device key. A key reaches the listener only when it
 * is allowed AND its account may use private access, so "Allowed" alone would be untrue for a
 * banned member's or a guest's key. A state this client does not know reads as unknown.
 */
export type TailcatKeyReason = 'guest' | 'bot' | 'no_account' | 'banned' | 'inactive';
export type TailcatKeyAccess = {
	state: 'allowed' | 'blocked' | 'not_accepted' | 'unknown';
	reason: TailcatKeyReason | null;
};

const REASONS: readonly string[] = ['guest', 'bot', 'no_account', 'banned', 'inactive'] satisfies TailcatKeyReason[];

export function tailcatKeyAccess(key: { allowed?: boolean; ownerAccess?: string | null }): TailcatKeyAccess {
	const owner = key.ownerAccess;
	const reason = owner != null && REASONS.includes(owner) ? (owner as TailcatKeyReason) : null;
	if (key.allowed === false) return { state: 'blocked', reason };
	if (reason) return { state: 'not_accepted', reason };
	// A server from before this field sends none.
	if (owner == null || owner === 'member') return { state: 'allowed', reason: null };
	return { state: 'unknown', reason: null };
}

/** The locale key of each reason's sentence. */
export const TAILCAT_REASON_KEYS = {
	guest: 'tailcat.not_accepted_guest',
	bot: 'tailcat.not_accepted_bot',
	no_account: 'tailcat.not_accepted_no_account',
	banned: 'tailcat.not_accepted_banned',
	inactive: 'tailcat.not_accepted_inactive'
} as const satisfies Record<TailcatKeyReason, string>;
