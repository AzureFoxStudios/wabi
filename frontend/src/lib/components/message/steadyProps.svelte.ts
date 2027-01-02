/**
 * The same properties, but each one only counts as changed when it is another object.
 *
 * The list goes through all its rows for everything that happens in a room, and what it hands a row counts as new
 * each time, even when it is the very same object. Without this, one arriving message draws every row again.
 * Only for what is never changed in place: a changed message, person or room is a new object in all our stores.
 */
export function steadyProps<T extends object, K extends keyof T>(props: T, names: readonly K[]): Pick<T, K> {
	const steady = {} as Pick<T, K>;
	for (const name of names) {
		const value = $derived(props[name]);
		Object.defineProperty(steady, name, { enumerable: true, get: () => value });
	}
	return steady;
}
