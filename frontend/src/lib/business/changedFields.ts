/** Fields that say one thing together: a new start with somebody else's old end would be no time at all. */
export const TOGETHER = [['startDate', 'endDate', 'targetEndDate', 'allDay'], ['status', 'completedAt']];
/** What a form changed about the thing it was opened with. The rest may be newer by now: another window works on it too. */
export function changedFields<T extends object>(opened: T, form: Partial<T>): Partial<T> {
	const keys = Object.keys(form) as (keyof T & string)[];
	const changed = new Set<string>(keys.filter((key) => JSON.stringify(form[key]) !== JSON.stringify(opened[key])));
	return Object.fromEntries(keys.filter((key) => (TOGETHER.find((one) => one.includes(key)) ?? [key]).some((one) => changed.has(one))).map((key) => [key, form[key]])) as Partial<T>;
}
