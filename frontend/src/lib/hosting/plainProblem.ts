/** Something went wrong, in the app's own words: `text` names one, `detail` is what the computer said. */
export interface Problem { text: string; detail?: string }

/** Thrown where the reason is already known. */
export class PlainProblem extends Error {
	readonly text: string;
	readonly detail?: string;

	constructor(text: string, detail?: string) {
		super(detail ?? text);
		this.text = text;
		this.detail = detail;
	}
}

export type KnownAnswers = ReadonlyArray<readonly [said: string, text: string]>;

/**
 * What the server and the invitation reader answer, and the words for it. The test looks each of them
 * up in the source it comes from, so a reworded answer does not go unnoticed.
 */
export const KNOWN: KnownAnswers = [
	// A new account (core/crates/wabi-server/src/api/auth.rs, user.rs, invites.rs)
	['Invitation is invalid, expired, revoked or already used', 'join_page.problem_used_up'],
	['Username already taken', 'join_page.problem_name_taken'],
	["Username looks too much like another account's name", 'join_page.problem_name_taken'],
	['Account changed or username is already in use', 'join_page.problem_name_taken'],
	['Handle already taken', 'join_page.problem_handle_taken'],
	["Handle looks too much like another account's name", 'join_page.problem_handle_taken'],
	['Username must be 1-32 visible characters', 'join_page.problem_name'],
	['Username contains a hidden character; type it again without it', 'join_page.problem_name'],
	['Username cannot start with @', 'join_page.problem_name'],
	['Handle must be 2-32 lowercase letters, digits or _', 'join_page.problem_handle'],
	['Password must be at least 6 characters', 'join_page.problem_password_short'],
	['Password must be at most 72 UTF-8 bytes', 'join_page.problem_password_long'],
	['Too many registration attempts. Try again later', 'join_page.problem_too_many'],
	['Registration is busy; try again later', 'join_page.problem_busy'],
	['The server is checking a lot of passwords right now.', 'join_page.problem_busy'],
	['Registration is closed on this server', 'join_page.problem_closed'],
	['Nobody can join right now', 'join_page.problem_closed'],
	["This address is blocked by this server's operator", 'join_page.problem_blocked'],
	['Invalid username or password', 'join_page.problem_password_wrong'],
	['Too many wrong passwords were tried here.', 'password_wait.moment'],
	// The way from another house (core/addons/tailcat/backend/src/lib.rs)
	["This computer's key is already registered to another account", 'join_page.problem_other_account'],
	// An invitation or an address (hostInvites.ts)
	['Internet invitations require HTTPS', 'join_page.problem_needs_https'],
	['This address cannot identify your computer to a guest', 'join_page.problem_own_address'],
	['Enter a Wabi invitation or server address', 'join_page.problem_link'],
	['Use the server origin only', 'join_page.problem_link'],
	['Invitation is too long', 'join_page.problem_link'],
	['Invitation links must not contain embedded credentials', 'join_page.problem_link'],
	['Use the complete Wabi /join invitation', 'join_page.problem_link'],
	['The invitation is missing or invalid', 'join_page.problem_link']
];

/** What to say about this, or `otherwise` with what the computer said. */
export function plainProblem(cause: unknown, otherwise: string, known: KnownAnswers = KNOWN): Problem {
	if (cause instanceof PlainProblem) return { text: cause.text, detail: cause.detail };
	const said = (cause instanceof Error ? cause.message : String(cause)).replace(/^Error: /, '').trim();
	const found = known.find(([part]) => said.includes(part));
	return found ? { text: found[1] } : { text: otherwise, detail: said || undefined };
}
