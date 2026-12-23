/** The settings of `policySwitch.ts` wired to the app: who is signed in where, and the live connection. */
import { derived } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { getAdminPolicy, saveAdminPolicy, type AdminPolicyKey } from '$lib/api/admin';
import { requestStepupToken } from '$lib/api/stepup';
import { getApiBaseFor } from '$lib/api/utils';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { createPolicySwitch, type PolicySwitchScope } from './policySwitch';

type EventSocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };

/** Calls `onEvent` for this event on whatever connection is current; returns the unsubscribe. */
export function onServerEvent(event: string, onEvent: () => void): () => void {
	let bound: EventSocket | null = null;
	const stop = socket.subscribe((next: EventSocket | null) => {
		if (next === bound) return;
		bound?.off(event, onEvent);
		bound = next ?? null;
		bound?.on(event, onEvent);
	});
	return () => {
		stop();
		bound?.off(event, onEvent);
		bound = null;
	};
}

const scope = derived([activeServerUrl, currentUser], ([$server, $user]): PolicySwitchScope => ({
	server: $server ?? '',
	accountId: $user?.dbUserId ?? null,
	role: $user?.highestRole?.toLowerCase() ?? null
}));

function wired(key: AdminPolicyKey, field: string, event?: string) {
	return createPolicySwitch({
		field,
		scope,
		load: async ({ server }) => {
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			return getAdminPolicy<unknown>(token, key);
		},
		save: async ({ server }, body, stillHere, password) => {
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (!token || !stillHere()) throw new Error('signed out');
			const stepup = password ? await requestStepupToken(getApiBaseFor(server), token, password) : undefined;
			if (!stillHere()) throw new Error('moved');
			return saveAdminPolicy(token, key, body, stepup);
		},
		changes: event ? (onChange) => onServerEvent(event, onChange) : undefined
	});
}

/** "Moderators can handle reports"; the owner changes it. */
export const reportHandling = wired('report_handling', 'moderatorsHandle', 'report-handling-updated');
/** "Admins can turn guest access on"; the owner changes it. */
export const guestAccessOpening = wired('guest_access_opening', 'adminsMayOpen', 'guest-access-opening-updated');
/** "Show the Reference Desk before sign-in"; the owner and admins change it. */
export const deskVisibility = wired('reference_desk_visibility', 'beforeSignIn');
/** "Bots can download files by fingerprint"; the owner changes it, turning it on with their password. */
export const botBlobDownloads = wired('bot_blob_downloads', 'botsMayDownload', 'bot-blob-downloads-updated');
/** "Members may let their own AI into rooms"; the owner changes it, turning it on with their password. */
export const memberAiPlacement = wired('member_ai_placement', 'membersMayPlace', 'member-ai-placement-updated');
/** "Also erase the files of a deleted message from the disk"; the owner changes it, turning it on with their password. */
export const eraseDeletedFiles = wired('erase_deleted_message_files', 'eraseFromDisk', 'erase-deleted-files-updated');
