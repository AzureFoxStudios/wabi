import { replacementUrl, signedUploadUrl } from './uploadLinkStore';

/**
 * `fetch` for a file of a Wabi server: it asks for a link first if the server
 * wants one, and once more if the link is refused. Any other address is fetched
 * as it is. No sign-in token is sent with the request.
 */
export async function fetchUpload(
	url: string,
	init?: RequestInit,
	deps: { fetch?: typeof fetch; sign?: typeof signedUploadUrl; replace?: typeof replacementUrl } = {}
): Promise<Response> {
	const go = deps.fetch ?? fetch;
	const signed = await (deps.sign ?? signedUploadUrl)(url);
	const response = await go(signed, init);
	if (response.status !== 401 && response.status !== 403) return response;
	const next = await (deps.replace ?? replacementUrl)(signed);
	return next ? go(next, init) : response;
}
