/**
 * What guests may show as their picture and banner, as the admin screen reads it
 * (`guest_profile_images` and `guest_default_media` policies). The server stays the authority:
 * anything that is not a clear yes reads as no here too.
 */
export type GuestMedia = { avatarUrl: string; bannerUrl: string };

const field = (config: unknown, key: string): unknown =>
	config && typeof config === 'object' ? (config as Record<string, unknown>)[key] : undefined;

export function readGuestImagesAllowed(config: unknown): boolean {
	return field(config, 'guestImagesAllowed') === true;
}

export function readGuestMedia(config: unknown): GuestMedia {
	const text = (key: string) => {
		const value = field(config, key);
		return typeof value === 'string' ? value : '';
	};
	return { avatarUrl: text('avatarUrl'), bannerUrl: text('bannerUrl') };
}

/** True when the server would refuse this address: it takes an uploaded file's path or a full https address. */
export function guestMediaUrlProblem(value: string): boolean {
	const url = value.trim();
	if (!url) return false;
	if (url.length > 2048) return true;
	if (url.startsWith('/uploads/') || url.startsWith('/api/')) return false;
	return !url.startsWith('https://') || !URL.canParse(url);
}
