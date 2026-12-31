import type { PaymentAccountLink } from '../../../../shared/adminPolicyContracts';
import { keyOfAccount, onAuthSessionCleared } from '../authSession';
import { getApiBase, fetchWithTimeout, safeJsonParse } from './utils';
import type { PaymentIntent, PaymentEvent } from './paymentCheckout';
import { mapIntent } from './paymentCheckout';

export interface PaymentHistoryResponse {
	success: boolean;
	count: number;
	intents: PaymentIntent[];
}

const ACCOUNT_LINKS_STORAGE_KEY = 'wabi.payment.account-links';

/**
 * Saved payment references live on the server (scoped per user). The localStorage copy is a
 * write-through cache so the sheet keeps working offline / against older servers. It belongs to one
 * account on one server and goes when that server's sign-in ends here.
 */
function forgetStoredAccountLinks(isOver: (key: string) => boolean): void {
	try {
		for (const key of Object.keys(localStorage)) if (isOver(key)) localStorage.removeItem(key);
	} catch {
		// Storage blocked: nothing is kept.
	}
}
forgetStoredAccountLinks((key) => key === ACCOUNT_LINKS_STORAGE_KEY);
onAuthSessionCleared((server) => forgetStoredAccountLinks((key) => key.startsWith(`${ACCOUNT_LINKS_STORAGE_KEY}:${server}|`)));

function readStoredAccountLinks(storageKey: string | null): PaymentAccountLink[] {
	if (!storageKey || typeof localStorage === 'undefined') return [];
	try {
		const raw = localStorage.getItem(storageKey);
		const parsed = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? (parsed as PaymentAccountLink[]) : [];
	} catch {
		return [];
	}
}

function writeStoredAccountLinks(storageKey: string | null, links: PaymentAccountLink[]): void {
	// Signed out, or somebody else signed in, while the server was answering.
	if (!storageKey || storageKey !== keyOfAccount(ACCOUNT_LINKS_STORAGE_KEY) || typeof localStorage === 'undefined') return;
	try {
		localStorage.setItem(storageKey, JSON.stringify(links));
	} catch {
		// Storage full/blocked — the server copy remains authoritative.
	}
}

export async function listPaymentAccountLinks(token: string | null | undefined): Promise<PaymentAccountLink[]> {
	if (!token) return [];
	const storageKey = keyOfAccount(ACCOUNT_LINKS_STORAGE_KEY, token);
	try {
		const res = await fetchWithTimeout(`${getApiBase()}/api/payments/account-links`, {
			method: 'GET',
			headers: { Authorization: `Bearer ${token}` }
		});
		const data = (await safeJsonParse(res)) as Record<string, any>;
		if (res.ok && Array.isArray(data.links)) {
			const links = (data.links as PaymentAccountLink[]).filter(
				(link) => Boolean(link.pluginId && link.providerAccountRef)
			);
			writeStoredAccountLinks(storageKey, links);
			return links;
		}
	} catch {
		// Offline / old server — fall back to the device cache.
	}
	return readStoredAccountLinks(storageKey).filter((link) => Boolean(link.pluginId && link.providerAccountRef));
}

export async function listPaymentHistory(
	token: string | null | undefined,
	limit = 200
): Promise<PaymentHistoryResponse> {
	void limit; // server returns the caller's intents; windowing lands with Phase 1
	const res = await fetchWithTimeout(`${getApiBase()}/api/payments/intents`, {
		method: 'GET',
		headers: token ? { Authorization: `Bearer ${token}` } : undefined
	});
	const data = (await safeJsonParse(res)) as Record<string, any>;
	if (!res.ok) {
		throw new Error(data.error || 'Failed to load payment history');
	}
	// The server returns Rust-shaped intents; reuse the canonical mapper from
	// paymentCheckout so all rails (promptpay/crypto/EPC/US) map identically.
	const intents: PaymentIntent[] = (Array.isArray(data.intents) ? data.intents : []).map(mapIntent);
	return { success: true, count: intents.length, intents };
}

export async function upsertPaymentAccountLink(
	token: string | null | undefined,
	payload: { pluginId: string; providerAccountRef: string; displayLabel?: string; metadata?: Record<string, any> }
): Promise<PaymentAccountLink> {
	const now = Date.now();
	const storageKey = keyOfAccount(ACCOUNT_LINKS_STORAGE_KEY, token);
	const stored = readStoredAccountLinks(storageKey);
	const existing = stored.find((link) => link.pluginId === payload.pluginId);
	const link: PaymentAccountLink = {
		userId: existing?.userId ?? 0,
		workspaceId: existing?.workspaceId ?? 'default-workspace',
		pluginId: payload.pluginId,
		providerAccountRef: payload.providerAccountRef,
		displayLabel: payload.displayLabel ?? null,
		metadata: payload.metadata ?? null,
		linkedAt: existing?.linkedAt ?? now,
		updatedAt: now
	};
	writeStoredAccountLinks(storageKey, [
		link,
		...stored.filter((item) => item.pluginId !== payload.pluginId)
	]);
	// Best-effort server mirror (no-op store today; real projection in Phase 1).
	if (token) {
		try {
			await fetchWithTimeout(`${getApiBase()}/api/payments/account-links`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify(payload)
			});
		} catch {
			// Local persistence already succeeded; server sync is opportunistic.
		}
	}
	return link;
}

export async function deletePaymentAccountLink(token: string | null | undefined, pluginId: string): Promise<boolean> {
	const storageKey = keyOfAccount(ACCOUNT_LINKS_STORAGE_KEY, token);
	writeStoredAccountLinks(storageKey, readStoredAccountLinks(storageKey).filter((link) => link.pluginId !== pluginId));
	if (token) {
		try {
			await fetchWithTimeout(`${getApiBase()}/api/payments/account-links/${encodeURIComponent(pluginId)}`, {
				method: 'DELETE',
				headers: { Authorization: `Bearer ${token}` }
			});
		} catch {
			// Local removal already succeeded; server sync is opportunistic.
		}
	}
	return true;
}

export type { PaymentEvent };
