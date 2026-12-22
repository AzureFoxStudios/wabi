/**
 * The Project AI connection's create sequence (question 11): one password step-up, then
 * create the bot and grant it the Project with that step-up; any failure after create
 * disables the new bot again. The password is spent once and never kept.
 */
import { projectBotHeaders } from '$lib/projectAIConnectionHeaders';

export type ProjectAISetupText = {
	/** The step-up refused the password (sent with a fresh sign-in token). */
	password: string;
	/** The sign-in token was refused (expired, revoked or changed) or could not be renewed. */
	signIn: string;
	owner: string;
	setup: string;
	changed: string;
};

export type ProjectAISetupDeps = {
	refresh: (origin: string) => Promise<boolean>;
	token: (origin: string) => string | null;
	stepup: (origin: string, accessToken: string, password: string) => Promise<string>;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
};

export type ProjectAISetupInput = {
	origin: string;
	project: string;
	username: string;
	password: string;
	/** Whether the setup (ticket, server, Project) and this sign-in token are still current. */
	isCurrent: (token: string | null) => boolean;
};

export type ProjectAICreated = { token: string; botUserId: number; botToken: string };

export type OwnerProofReason = 'signIn' | 'password' | 'changed';

/** Why the owner's password step-up was not made; nothing was changed. */
export class OwnerProofError extends Error {
	constructor(readonly reason: OwnerProofReason) { super(reason); }
}

/**
 * Renews the sign-in token, then spends the owner's password on one step-up. The server takes
 * that one step-up for any number of bot changes in the next two minutes. Shared by the Project
 * AI connection and Bot rooms.
 */
export async function proveOwner(
	input: { origin: string; password: string; isCurrent: (token: string | null) => boolean },
	deps: Pick<ProjectAISetupDeps, 'refresh' | 'token' | 'stepup'>
): Promise<{ token: string; stepupToken: string }> {
	const { origin, password } = input;
	// Renew an expired sign-in token first, then read it: the step-up is made with the
	// renewed token, and isCurrent compares against it.
	const refreshed = await deps.refresh(origin).catch(() => false);
	const token = deps.token(origin);
	if (!token) throw new OwnerProofError('signIn');
	if (!input.isCurrent(token)) throw new OwnerProofError('changed');
	// Only a 401 from the step-up sent with a fresh sign-in token means the password;
	// otherwise the sign-in itself was refused.
	const stepupToken = await deps.stepup(origin, token, password).catch((cause) => {
		if ((cause as { status?: unknown })?.status !== 401) throw cause;
		throw new OwnerProofError(refreshed ? 'password' : 'signIn');
	});
	return { token, stepupToken };
}

/** Returns null when the setup stopped being current after the bot was granted. */
export async function createProjectAIConnection(
	input: ProjectAISetupInput,
	deps: ProjectAISetupDeps,
	text: ProjectAISetupText
): Promise<ProjectAICreated | null> {
	const { origin, project } = input;
	// A refused password stops here: nothing was created.
	const { token, stepupToken } = await proveOwner(input, deps).catch((cause) => {
		throw cause instanceof OwnerProofError ? new Error(text[cause.reason]) : cause;
	});
	// Both bot calls use the renewed sign-in token, and isCurrent compares against it.
	const current = () => input.isCurrent(token);
	async function post(path: string, body: unknown, stepupToken?: string) {
		if (!current()) throw new Error(text.changed);
		const response = await deps.fetch(`${origin}/api/bot/${path}`, { method: 'POST', headers: projectBotHeaders(path, token, stepupToken), body: JSON.stringify(body) });
		const data = await response.json().catch(() => null);
		if (!response.ok) throw new Error(response.status === 403 ? text.owner : response.status === 401 ? text.signIn : data?.error ?? text.setup);
		return data;
	}
	let created: { botUserId: number; botToken: string } | undefined;
	try {
		created = await post('create', { username: input.username }, stepupToken);
		await post('project-access', { botUserId: created!.botUserId, channelId: project, allow: true }, stepupToken);
		if (!current()) return null;
		return { token, botUserId: created!.botUserId, botToken: created!.botToken };
	} catch (cause) {
		if (created && current()) await post('disable', { botUserId: created.botUserId }).catch(() => {});
		throw cause;
	}
}
