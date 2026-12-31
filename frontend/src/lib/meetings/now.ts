/** What time it is, for words like "in 5 minutes": right twice a minute, and only while somebody looks. */
import { readable } from 'svelte/store';

export const now = readable(Date.now(), (set) => {
	set(Date.now());
	const timer = setInterval(() => set(Date.now()), 15_000);
	return () => clearInterval(timer);
});
