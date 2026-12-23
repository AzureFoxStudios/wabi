import { get } from 'svelte/store';
import { connected } from '$lib/socketConnectionState';

/** Rooms whose pages do not arrive live ask again while somebody looks at them, and at once on return. */
export function refreshWhileSeen(refresh: () => void, everyMs = 10_000): () => void {
	const ask = () => { if (document.visibilityState === 'visible' && get(connected)) refresh(); };
	const timer = setInterval(ask, everyMs);
	document.addEventListener('visibilitychange', ask);
	return () => { clearInterval(timer); document.removeEventListener('visibilitychange', ask); };
}
