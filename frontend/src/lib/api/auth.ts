import { clearUploadLinks } from '../fileLinks/uploadLinkStore';
import type { Message } from '../socket-types';
import type { AuthResponse, FollowedChannelPollChannelResult as SharedFollowedChannelPollChannelResult, FollowedChannelPollRequest, FollowedChannelPollResponse as SharedFollowedChannelPollResponse, UserSettingsPayload, UserSettingsResponse } from '../../../../shared/userContracts';
import type { AuthPolicy } from '../../../../shared/adminPolicyContracts';
import { authStore } from '../authStore';
import { getApiBase, getApiBaseFor, fetchWithTimeout, PATIENT_TIMEOUT_MS, RequestTimeoutError, safeJsonParse } from './utils';
import { requestStepupToken } from './stepup';
import { ensureFreshAccessToken, setRefreshToken, signInIsOver } from './authRefresh';
import { authSessionGeneration, getAuthToken, persistRememberedAuthAfterRefresh, setAuthToken } from '../authSession';
import { getServerUrl, normalizeServerUrl } from '../serverUrl';
import { keepDeviceProof, signInRequest } from '../deviceProof';
import { passwordWaitText } from '../passwordWait';

export type FollowedChannelPollChannelResult = SharedFollowedChannelPollChannelResult<Message>;
export type FollowedChannelPollResponse = SharedFollowedChannelPollResponse<Message>;

export type StarterChannel = { name: string; kind: 'text' | 'voice' };

/** The status goes with it: "not this password" and "not now" are different things to whoever asks. */
const refusal = (status: number, words: string) => Object.assign(new Error(words), { status });
/** Wabi, or something in front of it, gave up waiting. The server goes on, and may have done what was asked. */
const gaveUp = (status: number, said: { error?: unknown } | null) => status === 408 || (status >= 502 && !said?.error);

export async function register(username: string, password: string, handle?: string, starterChannels?: StarterChannel[], defaultRetention?: string, communityName?: string, whoCanJoin?: AuthPolicy): Promise<AuthResponse> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/auth/register`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username, password, handle, starterChannels, defaultRetention, communityName, whoCanJoin }),
		timeoutMs: PATIENT_TIMEOUT_MS
	});

	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		if (gaveUp(res.status, error)) throw new RequestTimeoutError();
		throw refusal(res.status, error.error || 'Registration failed');
	}

	try {
		const account = await res.json();
		keepDeviceProof(account);
		return account;
	} catch (error) {
		// Cut off in the middle, or no answer of Wabi's at all.
		throw error instanceof SyntaxError ? new Error('Invalid response from server during registration') : new RequestTimeoutError();
	}
}

export async function joinAsGuest(username: string): Promise<AuthResponse> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/auth/guest`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username }),
		timeoutMs: PATIENT_TIMEOUT_MS
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Guest join failed');
	}
	return await res.json();
}

export async function login(username: string, password: string): Promise<AuthResponse> {
	// Explicit frontend-only fixture mode; never enabled in an ordinary build.
	if (import.meta.env.VITE_WABI_LOCAL_MOCK === '1') {
		return { accessToken: 'local-preview', user: { id: 1, username, handle: 'preview_artist', color: '#98D8C8', isRegistered: true } };
	}
	const server = getServerUrl();
	const res = await signInRequest(server, (proof) => fetchWithTimeout(`${server}/api/auth/login`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...proof },
		body: JSON.stringify({ username, password }),
		timeoutMs: PATIENT_TIMEOUT_MS
	}));

	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw refusal(res.status, passwordWaitText(res.status, error) || error.error || 'Login failed');
	}

	try {
		const account = await res.json();
		keepDeviceProof(account, server);
		return account;
	} catch (error) {
		throw error instanceof SyntaxError ? new Error('Invalid response from server during login') : new RequestTimeoutError();
	}
}

/** A guest's account gets a password and is a member's from then on. `inviteToken` where only the invited get in. */
export async function keepPlace(password: string, inviteToken?: string): Promise<AuthResponse> {
	const base = normalizeServerUrl(getServerUrl()) || getApiBase();
	await ensureFreshAccessToken(base);
	const bearer = getAuthToken(base);
	const res = await fetchWithTimeout(`${base}/api/auth/keep-place`, {
		method: 'POST',
		headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), 'Content-Type': 'application/json' },
		body: JSON.stringify({ password, inviteToken }),
		timeoutMs: PATIENT_TIMEOUT_MS
	});
	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		if (gaveUp(res.status, error)) throw new RequestTimeoutError();
		throw refusal(res.status, error.error || 'Keeping the place failed');
	}
	try {
		const account = await res.json();
		keepDeviceProof(account, base);
		return account;
	} catch {
		// Cut off in the middle: it has happened.
		throw new RequestTimeoutError();
	}
}

export async function changePassword(
	token: string | null | undefined,
	currentPassword: string,
	newPassword: string
): Promise<void> {
	// Once, before anything is waited for.
	const base = normalizeServerUrl(getServerUrl()) || getApiBase();
	// Renew an expired or expiring access token first and send the stored one.
	// A 401 below then means the current password was wrong, and the request
	// is not sent again: the server would count the same mistake twice.
	if (token) await ensureFreshAccessToken(base);
	const bearer = token ? getAuthToken(base) || token : token;
	const generation = authSessionGeneration(base);
	const res = await fetchWithTimeout(`${base}/api/auth/change-password`, {
		method: 'POST',
		headers: {
			...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ currentPassword, newPassword }),
		refreshOn401: false
	});

	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(passwordWaitText(res.status, error) || error.error || 'Failed to change password');
	}
	// The change cuts off every older token of this account, this device's
	// refresh token included. The server answers with a pair made after the
	// cut; keep it only if this is still the session that made the change.
	// An older server answers without a pair and nothing changes here.
	const data = (await safeJsonParse(res)) as { accessToken?: unknown; refreshToken?: unknown } | null;
	// It also made this device's older proof void.
	keepDeviceProof(data, base);
	if (
		data &&
		typeof data.accessToken === 'string' &&
		typeof data.refreshToken === 'string' &&
		data.accessToken &&
		data.refreshToken &&
		authSessionGeneration(base) === generation &&
		getAuthToken(base) === bearer
	) {
		setAuthToken(data.accessToken, base);
		setRefreshToken(data.refreshToken, base);
		persistRememberedAuthAfterRefresh(base);
	}
	// The links this device holds for files were ended too.
	clearUploadLinks(base);
	// The change signs out this account's other sessions, and push follows the
	// session a device registered with. Re-register this device with its
	// still-valid session so it keeps getting notifications. Best effort.
	void import('../pwa/pushClient')
		.then((push) => push.autoSubscribePush())
		.catch(() => undefined);
}

/** The server requires the acting admin's own step-up proof (`actorPassword`) for this reset. */
export async function adminResetUserPassword(
	token: string | null | undefined,
	targetUserId: number,
	newPassword: string,
	temporary = false,
	actorPassword = ''
): Promise<void> {
	if (!token || !actorPassword) throw new Error('Enter your own account password to reset this password');
	// The step-up uses plain fetch so a wrong password never refreshes; renew an
	// expired or expiring access token first so it is not mistaken for one.
	const base = getApiBase();
	await ensureFreshAccessToken(base);
	const bearer = getAuthToken(base) || token;
	const stepupToken = await requestStepupToken(base, bearer, actorPassword);
	const res = await fetchWithTimeout(`${base}/api/admin/users/reset-password`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${bearer}`,
			'X-Stepup-Token': stepupToken,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ targetUserId, newPassword, temporary })
	});

	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw Object.assign(new Error(error.error || 'Failed to reset user password'), { status: res.status });
	}
}

export async function adminClearUserLoginLockout(token: string | null | undefined, targetUserId: number): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/admin/users/clear-login-lockout`, {
		method: 'POST',
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ targetUserId })
	});

	if (!res.ok) {
		const error = (await safeJsonParse(res)) as Record<string, any>;
		throw new Error(error.error || 'Failed to clear login lockout');
	}
}

export async function storeEncryptionKeys(
	token: string | null | undefined,
	publicKey: string,
	privateKeyEncrypted: string
): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/user/encryption-keys`, {
		method: 'POST',
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({ publicKey, privateKeyEncrypted })
	});

	if (!res.ok && res.status !== 409) {
		const error = new Error(`Failed to store encryption keys (${res.status})`);
		(error as any).status = res.status;
		throw error;
	}
}

export async function getPublicKey(token: string | null | undefined, userId: number): Promise<string | null> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/users/${userId}/public-key`, {
		method: 'GET',
		headers: token ? { Authorization: `Bearer ${token}` } : undefined
	});

	if (!res.ok) {
		return null;
	}

	const data = await res.json();
	return data.publicKey || null;
}

export async function getUserSettings(token: string | null | undefined): Promise<UserSettingsResponse> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/user/settings`, {
		method: 'GET',
		headers: token ? { Authorization: `Bearer ${token}` } : undefined
	});

	if (!res.ok) {
		if (res.status === 401 && signInIsOver()) {
			authStore.setAuthError('Your session has expired. Please log in again.', 'session_expired');
		}
		throw new Error('Failed to load settings');
	}

	try {
		return await res.json();
	} catch {
		throw new Error('Invalid response from server while loading settings');
	}
}

export async function pollFollowedChannelActivity(
	baseUrl: string,
	token: string | null | undefined,
	sessionId: string | null | undefined,
	channels: FollowedChannelPollRequest[]
): Promise<FollowedChannelPollResponse> {
	const res = await fetchWithTimeout(`${getApiBaseFor(baseUrl)}/api/following/poll`, {
		method: 'POST',
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(!token && sessionId ? { 'X-Session-Id': sessionId } : {}),
			'Content-Type': 'application/json'
		},
		credentials: 'omit',
		body: JSON.stringify({ channels }),
		timeoutMs: 10000
	});

	const data = (await safeJsonParse(res)) as Record<string, any>;
	if (!res.ok) {
		const error = new Error(
			typeof data.error === 'string' ? data.error : 'Failed to poll followed channel activity'
		) as Error & { status?: number };
		error.status = res.status;
		throw error;
	}

	return {
		success: Boolean(data.success),
		serverTime: typeof data.serverTime === 'number' ? data.serverTime : Date.now(),
		channels: Array.isArray(data.channels) ? (data.channels as FollowedChannelPollChannelResult[]) : []
	};
}

export async function saveUserSettings(token: string | null | undefined, settings: UserSettingsPayload): Promise<void> {
	const res = await fetchWithTimeout(`${getApiBase()}/api/user/settings`, {
		method: 'POST',
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(settings)
	});

	if (!res.ok) {
		if (res.status === 401 && signInIsOver()) {
			authStore.setAuthError('Your session has expired. Please log in again.', 'session_expired');
		}
		throw new Error('Failed to save settings');
	}
}
