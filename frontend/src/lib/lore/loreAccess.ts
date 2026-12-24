import { isGuestAccount } from '$lib/guestAccount';

/**
 * What a person may do in Lore. The server decides every action; this only keeps the buttons
 * honest, so a person is not offered what would be refused, nor left without what they may do.
 */
export type MyLoreAccess =
	/** Not answered yet: nothing is offered for that moment. */
	| { state: 'loading' }
	/** What the server enforces for this person now. */
	| { state: 'known'; rights: readonly string[] }
	/** An older server, or no answer at all: the roles as they are when nobody edited them. */
	| { state: 'unknown' };

type Viewer = { highestRole?: string | null; isRegistered?: boolean } | null | undefined;

const ALL = ['lore.stage', 'lore.commit', 'lore.approve', 'lore.lock', 'lore.manage-binding', 'lore.admin'];
const BY_ROLE: Record<string, readonly string[]> = {
	owner: ALL,
	admin: ALL,
	developer: ['lore.stage', 'lore.commit', 'lore.approve', 'lore.lock'],
	artist: ['lore.stage', 'lore.lock']
};

function rightsOf(access: MyLoreAccess, viewer: Viewer): readonly string[] {
	if (access.state === 'known') return access.rights;
	// The server lets a guest change nothing unless an admin allowed it, so not knowing is a no.
	if (access.state === 'loading' || isGuestAccount(viewer)) return [];
	return BY_ROLE[(viewer?.highestRole ?? '').toLowerCase()] ?? [];
}

/** One answer per button of a project. `mirror`: a project that only shows files kept elsewhere. */
export function loreControls(access: MyLoreAccess, viewer: Viewer, { preview = false, mirror = false } = {}) {
	const rights = preview ? [] : rightsOf(access, viewer);
	const has = (right: string) => rights.includes(right);
	const edit = has('lore.commit') || has('lore.manage-binding');
	const manage = has('lore.admin');
	return {
		/** Add, edit and delete files. */
		canStage: has('lore.stage') && !mirror,
		canLock: has('lore.lock') && !mirror,
		canBranch: edit && !mirror,
		/** Create, link or import a repository, and save a version of what was published. */
		canCommit: edit,
		canApprove: has('lore.approve') && !mirror,
		/** Review policy, detach and delete. */
		canManage: manage,
		/** The Lore roles belong to the owner and admins, also where a role lists every right. */
		canManageRoles: manage && !isGuestAccount(viewer) && ['owner', 'admin'].includes((viewer?.highestRole ?? '').toLowerCase()),
		/** A key for the command line; guests get none. */
		canMakeKey: has('lore.stage') && !isGuestAccount(viewer),
		canPromote: has('lore.stage') || has('lore.commit')
	};
}
