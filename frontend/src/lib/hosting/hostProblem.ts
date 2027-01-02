/** What the app's own part answers when somebody hosts, and the words for it. Not in `plainProblem.ts`: a friend's page needs none of it. */
import { KNOWN, PlainProblem, plainProblem, type KnownAnswers, type Problem } from './plainProblem';

/** The test looks each of them up in the source it comes from (src-tauri/src/hosting, hostInvites.ts, invites.rs). */
export const HOST_KNOWN: KnownAnswers = [
	['Another Wabi app is managing this community', 'host_page.problem_other_window'],
	['Start the community first', 'host_page.problem_stopped'],
	['The community stopped', 'host_page.problem_stopped'],
	['Start the community before finding its network address', 'host_page.problem_stopped'],
	['Stopped while it was starting', 'host_page.problem_start'],
	['Authority stopped during startup', 'host_page.problem_start'],
	['Authority exited before becoming ready', 'host_page.problem_start'],
	['Authority did not become ready', 'host_page.problem_start'],
	['The server process is running but is not ready', 'host_page.problem_start'],
	["Wabi could not read this computer's network addresses", 'host_page.problem_no_network'],
	['Network address discovery was interrupted', 'host_page.problem_no_network'],
	['No way out of this house right now', 'host_page.problem_no_way_out'],
	['Owner setup is allowed only for an unclaimed local community', 'host_page.problem_owned'],
	['No answer to a question about invitations', 'invitations.problem_signal'],
	['Owner access required to manage invitations', 'host_page.owner_text'],
	['This address cannot identify your computer to a guest', 'host_page.problem_own_address']
];

/** Somebody pressed Stop while it was starting: that is no problem to tell them about. */
export const wasStopped = (cause: unknown) => /^(Error: )?Stopped while it was starting/.test(String(cause));

export function hostProblem(cause: unknown): Problem {
	const problem = plainProblem(cause, 'join_page.problem_unknown', [...HOST_KNOWN, ...KNOWN]);
	// Why it did not start (a taken port, a full disk) is worth passing on to whoever helps.
	return problem.text === 'host_page.problem_start' && !(cause instanceof PlainProblem) ? { ...problem, detail: String(cause).replace(/^Error: /, '') } : problem;
}
