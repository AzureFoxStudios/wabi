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
