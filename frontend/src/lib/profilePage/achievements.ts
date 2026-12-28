/**
 * Achievements on a profile page. Steam tells the server which ones somebody has; the page keeps the few
 * they pick as words and the name of a picture. `proof` goes along once, so the server takes no made-up ones.
 */
export interface PageAchievement {
	app: number;
	id: string;
	game: string;
	name: string;
	text: string;
	icon: string;
	/** Tenths of a percent of the players who had it when it was picked. */
	rare: number | null;
	proof: string;
}
export const MAX_ACHIEVEMENTS = 12;

const words = (value: unknown, max: number): string => (typeof value === 'string' ? [...value].slice(0, max).join('') : '');

export function readAchievements(value: unknown, max: number): PageAchievement[] {
	const read: PageAchievement[] = [];
	for (const raw of Array.isArray(value) ? value.slice(0, max) : []) {
		if (!raw || typeof raw !== 'object') continue;
		const one = raw as Record<string, unknown>;
		const found = {
			app: Number.isInteger(one.app) && (one.app as number) > 0 ? one.app as number : 0,
			id: words(one.id, 128), game: words(one.game, 120), name: words(one.name, 160), text: words(one.text, 300),
			icon: typeof one.icon === 'string' && /^[0-9a-f]{40}\.jpg$/.test(one.icon) ? one.icon : '',
			rare: Number.isInteger(one.rare) && (one.rare as number) >= 0 && (one.rare as number) <= 1000 ? one.rare as number : null,
			proof: words(one.proof, 64)
		};
		if (found.app && found.id && found.name && !read.some((other) => sameAchievement(other, found))) read.push(found);
	}
	return read;
}

export const sameAchievement = (a: Pick<PageAchievement, 'app' | 'id'>, b: Pick<PageAchievement, 'app' | 'id'>): boolean => a.app === b.app && a.id === b.id;

/** Only the fields that hold something, as the server stores them. */
export function writeAchievement(one: PageAchievement): Record<string, unknown> {
	const wire: Record<string, unknown> = { app: one.app, id: one.id, game: one.game, name: one.name };
	if (one.text) wire.text = one.text;
	if (one.icon) wire.icon = one.icon;
	if (one.rare !== null) wire.rare = one.rare;
	if (one.proof) wire.proof = one.proof;
	return wire;
}

/** "4.1" for 41, "0.1" at the least, and no needless ".0". */
export const percent = (rare: number): string => (Math.max(rare, 1) / 10).toFixed(1).replace(/\.0$/, '');
