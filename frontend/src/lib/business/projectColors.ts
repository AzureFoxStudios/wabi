export type ColorMode = 'status' | 'priority' | 'assignee';
export type ColorCard = { status: string; priority: string; assigneeUserId: number | null };
export type Lens = { mode: ColorMode; filter: string; grouped: boolean };
export const defaultLens = (): Lens => ({ mode: 'status', filter: '', grouped: false });

const colors: Record<string, string> = {
	ideas: 'faint', todo: 'info', in_progress: 'warn', done: 'ok', scrapped: 'mute',
	urgent: 'danger', high: 'warn', medium: 'info', low: 'faint'
};
const people = ['sig', 'info', 'warn', 'ok', 'accent'];
export function groupKey(card: ColorCard, mode: ColorMode) {
	return mode === 'assignee' ? String(card.assigneeUserId ?? 'none') : card[mode];
}

export function ink(mode: ColorMode, key: string) {
	const role = mode === 'assignee' ? people[Number(key) % people.length] : colors[key];
	return `var(--w-${role ?? 'mute'})`;
}

const order = ['urgent', 'high', 'medium', 'low', 'ideas', 'todo', 'in_progress', 'done', 'scrapped'];
export function compareKeys(a: string, b: string) {
	return order.indexOf(a) - order.indexOf(b) || a.localeCompare(b, undefined, { numeric: true });
}

/** Stable within a lane or a calendar day. Never reorder the source or persist this view. */
export function throughLens<T extends ColorCard>(items: T[], lens: Lens): T[] {
	const key = (item: T) => groupKey(item, lens.mode);
	const visible = items.filter(item => !lens.filter || key(item) === lens.filter);
	return lens.grouped ? visible.sort((a, b) => compareKeys(key(a), key(b))) : visible;
}
