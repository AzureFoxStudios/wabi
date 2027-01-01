import type { LaunchPageConfig } from '../../../../shared/launchPageContracts';
import type { AuthPolicy, FrontendAppMetadataPolicy } from '../../../../shared/adminPolicyContracts';
import { getApiBaseFor, fetchWithTimeout, LAUNCH_PAGE_TIMEOUT_MS, PATIENT_TIMEOUT_MS } from './utils';

export interface PublicBackendEndpoint {
	instanceId: string;
	url: string;
	region: string;
	role: string;
	status: string;
	currentConnections: number;
	currentRegisteredUsers: number;
	currentGuestUsers: number;
	leaseExpiresAt: number;
}

export interface PublicBackendEndpointsResponse {
	success: boolean;
	currentUrl: string | null;
	endpoints: PublicBackendEndpoint[];
	generatedAt: number;
}

export interface SetupStatus {
	setupRequired: boolean;
	/** `/test` where the community has an address of its own; null or missing means `/`. */
	communityPath?: string | null;
}

import { getApiBase } from './utils';
import { getAuthToken } from '../authSession';
import { ensureFreshAccessToken } from './authRefresh';

// Same-page-load request dedupe for public config endpoints. Module state →
// per page-load only; no persistence, no cross-user leakage (responses are
// public). Only local (no-baseUrl) variants go through this, each under the
// server it asked: another one can be picked on the sign-in page. Cross-server
// probes in savedServerActions must never be deduped against the local one.
type SharedEntry = { expiresAt: number; promise: Promise<unknown> };
const sharedCache = new Map<string, SharedEntry>();

function sharedRequest<T>(key: string, ttlMs: number, run: () => Promise<T>): Promise<T> {
	const now = Date.now();
	const existing = sharedCache.get(key);
	if (existing && existing.expiresAt > now) {
		return existing.promise as Promise<T>;
	}
	const promise: Promise<T> = run().then(
		(value) => value,
		(err) => {
			// Evict on rejection so a failure is never cached.
			if (sharedCache.get(key)?.promise === promise) sharedCache.delete(key);
			throw err;
		}
	);
	sharedCache.set(key, { expiresAt: now + ttlMs, promise });
	return promise;
}

export async function getLaunchPageConfig(): Promise<LaunchPageConfig | null> {
	return sharedRequest(`launch-page ${getApiBase()}`, 15_000, () => getLaunchPageConfigFrom(null, PATIENT_TIMEOUT_MS));
}

export async function getLaunchPageConfigFrom(baseUrl?: string | null, timeoutMs = LAUNCH_PAGE_TIMEOUT_MS): Promise<LaunchPageConfig | null> {
	const res = await fetchWithTimeout(`${getApiBaseFor(baseUrl)}/api/public/launch-page`, {
		method: 'GET',
		timeoutMs,
		retries: 2
	});
	if (!res.ok) return null;
	try {
		return await res.json();
	} catch {
		return null;
	}
}

export async function getPublicFrontendAppMetadata(baseUrl?: string | null): Promise<FrontendAppMetadataPolicy | null> {
	// Anyone may ask; the Reference Desk can be for people signed in only, so say who asks.
	await ensureFreshAccessToken(baseUrl);
	const token = getAuthToken(baseUrl);
	const res = await fetchWithTimeout(`${getApiBaseFor(baseUrl)}/api/public/frontend-app-metadata`, {
		method: 'GET',
		headers: token ? { Authorization: `Bearer ${token}` } : undefined,
		timeoutMs: LAUNCH_PAGE_TIMEOUT_MS,
		retries: 2
	});
	if (!res.ok) return null;
	try {
		return await res.json();
	} catch {
		return null;
	}
}

/** Who may make an account here, or null while the server has not said: a slow line is not a closed door. */
export async function getPublicAuthPolicy(baseUrl?: string | null): Promise<AuthPolicy | null> {
	const fallback: AuthPolicy = { mode: 'closed', allowGuest: false, allowRegister: false, emailVerifyRequired: false };
	try {
		const res = await fetchWithTimeout(`${getApiBaseFor(baseUrl)}/api/public/auth-policy`, {
			method: 'GET', timeoutMs: PATIENT_TIMEOUT_MS, retries: 2
		});
		if (res.status === 404) return fallback; // a server from before this question
		if (!res.ok) return null;
		const data = (await res.json()) as Partial<AuthPolicy>;
		const mode = data.mode === 'open' || data.mode === 'invite' || data.mode === 'closed' || data.mode === 'verified' ? data.mode : 'closed';
		return {
			mode,
			allowGuest: data.allowGuest === true && mode === 'open' && data.emailVerifyRequired !== true,
			allowRegister: data.allowRegister !== false && mode !== 'closed' && mode !== 'verified' && data.emailVerifyRequired !== true,
			emailVerifyRequired: data.emailVerifyRequired === true
		};
	} catch {
		return null;
	}
}

export async function getPublicBackendEndpointsFrom(baseUrl?: string | null): Promise<PublicBackendEndpointsResponse | null> {
	const res = await fetchWithTimeout(`${getApiBaseFor(baseUrl)}/api/public/backend-endpoints`, {
		method: 'GET',
		timeoutMs: LAUNCH_PAGE_TIMEOUT_MS,
		retries: 2
	});
	if (!res.ok) return null;
	try {
		return await res.json();
	} catch {
		return null;
	}
}

export async function getSetupStatus(): Promise<SetupStatus> {
	return sharedRequest(`setup-status ${getApiBase()}`, 10_000, async () => {
		try {
			const res = await fetchWithTimeout(`${getApiBase()}/api/setup/status`, {
				timeoutMs: PATIENT_TIMEOUT_MS
			});
			if (!res.ok) return { setupRequired: false };
			return await res.json();
		} catch {
			return { setupRequired: false };
		}
	});
}
