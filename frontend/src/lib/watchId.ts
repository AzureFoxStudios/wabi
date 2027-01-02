/** A YouTube video id from a pasted link or the id itself. */
export function youtubeIdFrom(input: string): string | null {
	const raw = input.trim();
	if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
	try {
		const parsed = new URL(raw);
		const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
		if (host === 'youtu.be') {
			const id = parsed.pathname.replace(/^\//, '').split('/')[0] ?? '';
			return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
		}
		if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
			const v = parsed.searchParams.get('v') ?? '';
			if (/^[A-Za-z0-9_-]{11}$/.test(v)) return v;
			const parts = parsed.pathname.split('/').filter(Boolean);
			const at = parts.findIndex((part) => part === 'embed' || part === 'shorts' || part === 'live');
			const id = at >= 0 ? parts[at + 1] ?? '' : '';
			return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
		}
	} catch {
		return null;
	}
	return null;
}
