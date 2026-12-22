/**
 * The web client's password prompt before making an administrator (question 11). Any other
 * role asks nothing. For admin it asks for the signed-in owner's password, mints a step-up
 * from it and returns `{ stepupToken }` for the assign-role payload; null means the owner
 * cancelled and nothing may be sent. A refused password throws "That password is not
 * correct" and nothing is sent. The password is spent at once and never kept or queued.
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { promptPassword } from '$lib/confirm';
import { getAuthToken } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { requestStepupToken } from '$lib/api/stepup';
import { adminRoleStepup } from '$lib/serverRoleCommands';

export function askAdminRoleStepup(roleName: string, name: string): Promise<{ stepupToken?: string } | null> {
	const t = get(_);
	return adminRoleStepup(roleName, {
		ask: () => promptPassword({
			title: t('role_stepup.prompt', { values: { name } }),
			label: t('role_stepup.password'),
			confirm: t('role_stepup.confirm'),
			cancel: t('common.cancel')
		}),
		mint: async (password) => {
			const server = getServerUrl();
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error(t('role_stepup.signed_out'));
			return requestStepupToken(server, bearer, password);
		},
		wrongPassword: t('role_stepup.wrong_password')
	});
}

/** The text for a role-change failure: a missing or stale step-up gets its own sentence. */
export function roleChangeErrorText(error: unknown, fallback: string): string {
	if ((error as { stepupRequired?: unknown } | null)?.stepupRequired === true) return get(_)('role_stepup.required');
	return error instanceof Error ? error.message : fallback;
}
