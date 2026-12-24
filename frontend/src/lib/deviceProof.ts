import { getServerUrl, normalizeServerUrl } from './serverUrl';

/**
 * The server's signed note that this device has signed in before. It opens nothing: sent with
 * the next sign-in, it lets the server count this device's wrong passwords on their own, so a
 * stranger guessing at the same name cannot make this device wait. Kept after signing out, the
 * newest five accounts for each server. docs/plans/2026-12-22-password-guessing.md, section 4.
 */
const PREFIX = 'wabi_device_proof:';
const HEADER = 'X-Wabi-Device-Proof';

function key(server?: string | null): string | null {
	const base = normalizeServerUrl(server || getServerUrl());
	return base ? `${PREFIX}${encodeURIComponent(base)}` : null;
}

/** The server reads at most five. */
const MOST = 5;

function kept(at: string): string[] {
	return (localStorage.getItem(at) ?? '').split(',').filter(Boolean);
}

/** `1.<account>.<sign-in>.<time>.<signature>`: a newer proof replaces that account's older one. */
const accountOf = (proof: string) => proof.split('.')[1];

/** Older servers send none; then the ones we have stay. */
export function keepDeviceProof(answer: unknown, server?: string | null): void {
	const proof = (answer as { deviceProof?: unknown } | null)?.deviceProof;
	const at = key(server);
	if (typeof proof !== 'string' || !proof || !at) return;
	try {
		const others = kept(at).filter((other) => accountOf(other) !== accountOf(proof));
		localStorage.setItem(at, [proof, ...others].slice(0, MOST).join(','));
	} catch { /* storage unavailable: the device just stays unknown */ }
}

export function deviceProofHeader(server?: string | null): Record<string, string> {
	const at = key(server);
	try {
		const proofs = at ? kept(at) : [];
		return proofs.length ? { [HEADER]: proofs.join(',') } : {};
	} catch { return {}; }
}

/**
 * Send a sign-in with this device's proof. A server put back to an older version refuses the
 * header from another origin before the request is even sent, so then it goes without.
 */
export async function signInRequest(
	server: string | null | undefined,
	send: (proof: Record<string, string>) => Promise<Response>
): Promise<Response> {
	const proof = deviceProofHeader(server);
	try { return await send(proof); }
	catch (error) {
		if (!Object.keys(proof).length || !(error instanceof TypeError)) throw error;
		return send({});
	}
}
