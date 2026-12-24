/**
 * The server closes to guests and gives them notice first ("guest-access-closing"): when they are
 * signed out, and whether they can make an account instead. No usable time means there is no
 * notice, or the server took it back because guests are welcome again.
 */
export type GuestClosing = { signOutAt: number; nextStep: string; canRegister: boolean };

export function readGuestClosing(payload: unknown): GuestClosing | null {
	const value = (payload && typeof payload === 'object' ? payload : {}) as { signOutAt?: unknown; registration?: unknown };
	const signOutAt = typeof value.signOutAt === 'string' ? Date.parse(value.signOutAt) : NaN;
	if (!Number.isFinite(signOutAt)) return null;
	const registration = value.registration === 'open' || value.registration === 'invite' ? value.registration : 'closed';
	return { signOutAt, nextStep: `guest_closing.next_${registration}`, canRegister: registration === 'open' };
}

const REGISTER_REQUEST = 'wabi:open-register';

/** The next sign-in screen opens on its register form. A blocked browser store only loses that step. */
export function requestRegister(): void {
	try { sessionStorage.setItem(REGISTER_REQUEST, '1'); } catch { /* the sign-in form opens instead */ }
}

export function takeRegisterRequest(): boolean {
	try {
		const wanted = sessionStorage.getItem(REGISTER_REQUEST) === '1';
		sessionStorage.removeItem(REGISTER_REQUEST);
		return wanted;
	} catch {
		return false;
	}
}
