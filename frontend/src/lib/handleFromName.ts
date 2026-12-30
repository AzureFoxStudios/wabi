/** What the server accepts as the permanent @name. */
export const HANDLE_RULE = /^[a-z][a-z0-9_]{1,31}$/;

/** Letters that Unicode does not take apart into a Latin letter and its mark. */
const SPELLED: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', þ: 'th', ł: 'l', ı: 'i' };

/**
 * The @name a typed name leads to: "María José" is @mariajose. Empty when nothing is left that the
 * server would accept (a name in Thai or Arabic letters, a single letter, an emoji): then the page
 * has to ask for one, because the @name can never be changed.
 */
export function handleFromName(name: string): string {
	const handle = name
		.normalize('NFKD')
		.toLowerCase()
		.replace(/[ßæœøđðþłı]/g, (letter) => SPELLED[letter])
		.replace(/[^a-z0-9_]/g, '')
		.replace(/^[^a-z]+/, '')
		.slice(0, 32);
	return HANDLE_RULE.test(handle) ? handle : '';
}

/** What somebody typed as their @name, the way the server stores it. */
export function cleanHandle(typed: string): string {
	return typed.trim().replace(/^@/, '').toLowerCase();
}

/** Something to start from when the name gives nothing, or when its @name is taken. */
export function spareHandle(from = '', random: () => number = Math.random): string {
	return `${(from || 'friend').slice(0, 28)}${1000 + Math.floor(random() * 9000)}`;
}
