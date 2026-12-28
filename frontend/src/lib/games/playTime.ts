type Words = (id: string, options?: { values: Record<string, string | number> }) => string;
/** "142 h" for the owner's own eyes; nothing for less than an hour. */
export const playedFor = (minutes: number | undefined, words: Words): string =>
	minutes && minutes >= 60 ? words('gfind.hours', { values: { hours: Math.round(minutes / 60) } }) : '';
