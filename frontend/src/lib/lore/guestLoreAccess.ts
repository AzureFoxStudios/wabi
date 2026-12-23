import { isGuestAccount } from '$lib/guestAccount';

/**
 * Whether this viewer may be offered changes to Lore files. The server decides; for a guest it says
 * no unless an admin turned "Guests may change files" on, so not knowing (null) counts as no.
 */
export function guestMayChangeLoreFiles(
	viewer: { highestRole?: string | null; isRegistered?: boolean } | null | undefined,
	allowed: boolean | null
): boolean {
	return !isGuestAccount(viewer) || allowed === true;
}

/** What the project page offers: the settings and the danger zone, branches and reviews, and files. */
export function loreOffers(roleName: string, open: { preview: boolean; mirror: boolean; mayChange: boolean }) {
	const role = roleName.toLowerCase();
	const free = !open.preview && open.mayChange;
	const canManage = free && ['owner', 'admin'].includes(role);
	const canEdit = free && (canManage || role === 'developer');
	return { canManage, canEdit, canWrite: free && !open.mirror && (canEdit || role === 'artist') };
}

/** Whether a message's menu offers "Promote to Lore": the roles the server lets do it, and for a guest also the switch. */
export function mayPromoteToLore(
	viewer: { highestRole?: string | null; isRegistered?: boolean } | null | undefined,
	allowed: boolean | null
): boolean {
	const role = (viewer?.highestRole ?? '').toLowerCase();
	return ['owner', 'admin', 'developer', 'artist'].includes(role) && guestMayChangeLoreFiles(viewer, allowed);
}
