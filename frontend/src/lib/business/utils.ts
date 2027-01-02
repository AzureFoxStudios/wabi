import { mergeThing } from './mergePlanner';

export function generateId(): string {
	return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Changes one thing of a list. `opened` is what a form was opened with. Another window can have changed the
 * thing since, and then the changes of both are in it; or removed it, and then what was just written keeps it. A form nobody wrote in brings nothing back.
 */
export function changeOne<T extends { id: string; updatedAt?: number }>(list: T[], id: string, updates: Partial<T>, opened?: T): T[] {
	if (!opened) return list.map((one) => (one.id === id ? { ...one, ...updates } : one));
	const mine = { ...opened, ...updates };
	if (list.some((one) => one.id === id)) return list.map((one) => (one.id === id ? mergeThing(opened, mine, one) : one));
	return JSON.stringify({ ...mine, updatedAt: 0 }) === JSON.stringify({ ...opened, updatedAt: 0 }) ? list : [...list, mine];
}
