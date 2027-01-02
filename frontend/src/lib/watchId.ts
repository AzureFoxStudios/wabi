const ID = /^[\w-]{11}$/;

/** The id of a YouTube video, from a pasted link or the id itself. Nothing else of a link goes on. */
export function youtubeIdFrom(input: string): string | null {
	const raw = input.trim();
	if (ID.test(raw)) return raw;
	let link: URL;
	try {
		link = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
	} catch {
		return null;
	}
	const host = link.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
	const parts = link.pathname.split('/').filter(Boolean);
	let id = '';
	if (host === 'youtu.be') id = parts[0] ?? '';
	else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
		id = ['embed', 'shorts', 'live', 'v'].includes(parts[0]) ? (parts[1] ?? '') : (link.searchParams.get('v') ?? '');
	}
	return ID.test(id) ? id : null;
}
