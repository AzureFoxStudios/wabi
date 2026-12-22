/**
 * Who may offer this person a file directly, device to device (owner's answer to question 25).
 * The server keeps the choice with the account and enforces it; nothing is decided here.
 */
import { derived } from 'svelte/store';
import { currentUser } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { fetchWithTimeout, getApiBase, parseApiJson } from '$lib/api/utils';
import { isGuestAccount } from '$lib/guestAccount';
import { createServerSetting } from '$lib/serverSetting';
import { readFileOfferChoice, type FileOfferChoice } from './fileOfferChoice';

async function ask(method: 'GET' | 'PUT', choice?: FileOfferChoice): Promise<FileOfferChoice | null> {
	const response = await fetchWithTimeout(`${getApiBase()}/api/file-offers/me`, {
		method,
		headers: { Authorization: `Bearer ${getAuthToken() ?? ''}`, ...(choice ? { 'Content-Type': 'application/json' } : {}) },
		...(choice ? { body: JSON.stringify({ allowFrom: choice }) } : {})
	});
	return response.ok ? readFileOfferChoice(await parseApiJson(response)) : null;
}

/** Guests have no such setting: for them there is nothing to ask. */
export const fileOfferScope = derived([activeServerUrl, currentUser], ([$server, $user]) =>
	$server && $user?.dbUserId && !isGuestAccount($user) ? `${$server}|${$user.dbUserId}` : ''
);

export const fileOfferPolicy = createServerSetting<FileOfferChoice>({
	scope: fileOfferScope,
	load: () => ask('GET'),
	save: (choice) => ask('PUT', choice)
});
