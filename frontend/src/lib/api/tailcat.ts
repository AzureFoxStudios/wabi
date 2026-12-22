/**
 * Tailcat private-access addon API client.
 * Contract: docs/plans/2026-09-01-tailcat-private-access.md
 * The pipe is transport-only; Wabi auth always gates membership.
 */

import { getApiBase, fetchWithTimeout, safeJsonParse } from './utils';

export interface TailcatMemberKey {
	allowed: boolean;
	id: string;
	userId: number;
	publicKey: string;
	label: string | null;
	createdAt: string;
	/** Whether the key's holder may use private access; only "member" keys reach the listener. Older servers send none. */
	ownerAccess?: TailcatKeyOwnerAccess;
}

export type TailcatKeyOwnerAccess = 'member' | 'guest' | 'bot' | 'no_account' | 'banned' | 'inactive' | 'unknown';

export interface TailcatStatus {
	enabled: boolean;
	running: boolean;
	address: string | null;
	pipePort: number;
	serverPort: number;
	binaryPath: string;
	binaryVersion: string | null;
	keys: TailcatMemberKey[];
	/** The saved keys could not be read, so an empty list means nothing. */
	keysUnreadable?: boolean;
	lastError: string | null;
	startedAt: string | null;
}

export interface TailcatAuditEntry {
	ts: string;
	actor: number;
	action: string;
	details: string | null;
}

export interface TailcatConnectInfo {
	enabled: boolean;
	registered: boolean;
	address: string | null;
	/** Port clients dial through the pipe (forwarder port, not the public port). */
	pipePort: number;
}

/** A refused request; `status` is the HTTP status. */
export class TailcatApiError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
		this.name = 'TailcatApiError';
	}
}

async function request<T>(
	token: string | null | undefined,
	path: string,
	init?: RequestInit
): Promise<T> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/addons/tailcat${path}`, {
		...init,
		headers: {
			...(init?.headers ?? {}),
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(init?.body ? { 'Content-Type': 'application/json' } : {})
		}
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new TailcatApiError(error.error || `Tailcat API ${path} failed (${res.status})`, res.status);
	}
	return (await res.json()) as T;
}

export function getTailcatStatus(token: string | null | undefined): Promise<TailcatStatus> {
	return request<TailcatStatus>(token, '/status');
}

export function getTailcatAudit(
	token: string | null | undefined,
	limit = 50
): Promise<{ entries: TailcatAuditEntry[] }> {
	return request<{ entries: TailcatAuditEntry[] }>(token, `/audit?limit=${limit}`);
}

/** Enable requires explicit confirmation (cognitive-friction contract). */
export function enableTailcat(token: string | null | undefined): Promise<Pick<TailcatStatus, 'enabled' | 'running' | 'address' | 'lastError'>> {
	return request(token, '/enable', {
		method: 'POST',
		body: JSON.stringify({ confirm: true })
	});
}

/** Disable is the instant kill-switch — no ceremony. */
export function disableTailcat(token: string | null | undefined): Promise<Pick<TailcatStatus, 'enabled' | 'running'>> {
	return request(token, '/disable', { method: 'POST' });
}

export function listTailcatKeys(
	token: string | null | undefined
): Promise<{ keys: TailcatMemberKey[] }> {
	return request<{ keys: TailcatMemberKey[] }>(token, '/keys');
}

/** A member registers their own client key (self-service). */
export function registerTailcatKey(
	token: string | null | undefined,
	publicKey: string,
	label?: string
): Promise<TailcatMemberKey> {
	return request<TailcatMemberKey>(token, '/keys', {
		method: 'POST',
		body: JSON.stringify({ publicKey, label })
	});
}

export function revokeTailcatKey(
	token: string | null | undefined,
	keyId: string
): Promise<{ revoked: string }> {
	return request<{ revoked: string }>(token, `/keys/${encodeURIComponent(keyId)}`, {
		method: 'DELETE'
	});
}

export function getTailcatConnectInfo(
	token: string | null | undefined
): Promise<TailcatConnectInfo> {
	return request<TailcatConnectInfo>(token, '/connect');
}

export function setTailcatPort(token: string | null | undefined, pipePort: number): Promise<{ pipePort: number; serverPort: number }> {
    return request(token, '/port', { method: 'PUT', body: JSON.stringify({ pipePort }) });
}
export function setTailcatKeyAccess(token: string | null | undefined, id: string, allowed: boolean): Promise<{ allowed: boolean }> {
    return request(token, `/keys/${encodeURIComponent(id)}/access`, { method: 'PUT', body: JSON.stringify({ allowed }) });
}
