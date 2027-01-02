interface Known { url: string; effectiveName: string; frontendMetadata?: { displayName?: string | null } | null; launchPageBranding?: { brandName?: string | null } | null }

/** Is a place of this name in the list already, somewhere else? Small differences that nobody would see don't count. */
export function namedLike(places: ReadonlyArray<Known>, name: string, url: string): boolean {
	const plain = (text: string) => text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
	return places.some((place) => place.url !== url
		// The name somebody gave it here, and the one it gives itself.
		&& [place.effectiveName, place.frontendMetadata?.displayName, place.launchPageBranding?.brandName].some((known) => !!known && plain(known) === plain(name)));
}
