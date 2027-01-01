/** What a person reads when a server says no. Its own words are English and meant for whoever runs it; they go to the console. */
import { WorkspaceError } from './bridge';

/** An error whose message is already in the person's language. */
export class Said extends Error {}
/** The key of the sentence. Some of them want to know what kind of file it is: `file`. */
export function serverWords(error: WorkspaceError): string {
	console.error('[office] server', error.status, error.message);
	switch (error.status) {
		case 401: return 'office.trouble.signin.title';
		case 403: return 'office.trouble.readonly.title';
		case 404: return 'office.trouble.gone.title';
		case 409: return 'office.trouble.at_once';
		case 408: case 425: case 429: return 'office.trouble.later.title';
		default: return error.status >= 500 ? 'office.trouble.later.title' : 'office.trouble.refused.title';
	}
}
