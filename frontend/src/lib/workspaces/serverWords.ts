/** What a person reads when a server says no. Its own words are English and meant for whoever runs it; they go to the console. */
import { limitRefusalKey } from '$lib/limitRefusal';
import { WorkspaceError } from './bridge';
import { Said, Told } from './said';

export { Said, Told };
export type { Phrase } from './said';
type Say = (key: string, options?: { values?: Record<string, string | number> }) => string;
/** What a person reads about an error. Whatever wasn't written for them stays in the console, and `cause` says what didn't work. */
export function spoken(e: unknown, say: Say, file: string, cause: string): string {
	if (e instanceof Told) return say(e.key, { values: e.values });
	if (e instanceof Said) return e.message;
	if (e instanceof WorkspaceError) return say(serverWords(e), { values: { file } });
	return cause || say('office.trouble.failed');
}
/** The key of the sentence. Some of them want to know what kind of file it is: `file`. */
export function serverWords(error: WorkspaceError): string {
	console.error('[office] server', error.status, error.message);
	const limit = limitRefusalKey(error);
	if (limit) return limit;
	switch (error.status) {
		case 401: return 'office.trouble.signin.title';
		case 403: return 'office.trouble.readonly.title';
		case 404: return 'office.trouble.gone.title';
		case 409: return 'office.trouble.at_once';
		case 408: case 425: case 429: return 'office.trouble.later.title';
		default: return error.status >= 500 ? 'office.trouble.later.title' : 'office.trouble.refused.title';
	}
}
