import { _ } from '../i18n';
import { get } from 'svelte/store';

export interface PublishedRules { text: string; revision: number; requireAckBeforePosting: boolean }

/** One request about the house rules. A refusal comes with the server's own words and its `status`. */
export async function askRules(server: string, token: string, body?: { text: string; requireAckBeforePosting: boolean; materialChange: boolean }, signal?: AbortSignal): Promise<PublishedRules> {
	const response = await fetch(`${server}/api/server-center/rules`, {
		method: body ? 'PUT' : 'GET', credentials: 'include', signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		...(body ? { body: JSON.stringify(body) } : {})
	});
	const answer = await response.json().catch(() => null) as { error?: unknown; rules?: PublishedRules } | null;
	if (!response.ok || !answer?.rules) throw Object.assign(new Error(typeof answer?.error === 'string' ? answer.error : get(_)('crp.request_failed', { values: { status: response.status } })), { status: response.status });
	return answer.rules;
}

/** Whoever wrote the rules isn't asked whether they have read them. */
export async function saidYes(server: string, token: string, revision: number, signal?: AbortSignal): Promise<void> {
	await fetch(`${server}/api/server-center/rules/ack`, {
		method: 'POST', credentials: 'include', signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ revision })
	}).catch(() => undefined);
}
