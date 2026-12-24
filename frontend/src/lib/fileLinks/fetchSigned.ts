import { localFile } from './localFiles';
import { replacementUrl, signedUploadUrl } from './uploadLinkStore';

/**
 * `fetch` for a file of a Wabi server: it asks for a link first if the server
 * wants one, once more if the link is refused, and again after a pause when the
 * server has too many requests. A file made in this app comes from memory
 * (`localFiles.ts`). Any other address is fetched as it is. No sign-in token is sent with the request.
 */
export async function fetchUpload(
	url: string,
	init?: RequestInit,
	deps: { fetch?: typeof fetch; sign?: typeof signedUploadUrl; replace?: typeof replacementUrl } = {}
): Promise<Response> {
	const local = localFile(url);
	if (local) return new Response(local);
	const go = deps.fetch ?? fetch;
	let address = await (deps.sign ?? signedUploadUrl)(url);
	let refused = false;
	for (let turn = 1; ; turn += 1) {
		const response = await go(address, init);
		const busy = response.status === 429 && turn < 8;
		if (!busy && ((response.status !== 401 && response.status !== 403) || refused)) return response;
		refused ||= !busy;
		const next = await (deps.replace ?? replacementUrl)(address);
		if (!next) return response;
		address = next;
	}
}
