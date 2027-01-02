/** What time it is, for words like "in 5 minutes": right twice a minute, and only while somebody looks. */
import { readable } from 'svelte/store';
import { serverNow } from './book';

export const now = readable(serverNow(), (set) => {
	set(serverNow());
	const timer = setInterval(() => set(serverNow()), 15_000);
	return () => clearInterval(timer);
});
