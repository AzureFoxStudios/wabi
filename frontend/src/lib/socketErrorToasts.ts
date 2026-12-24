/**
 * Errors the socket reports go through the app's one toast (toast.ts): same place, same look, and
 * it waits while the pointer is on it. `startSocketErrorToasts()` is called once at boot.
 */
import { toast } from './toast';

let listening = false;

export function startSocketErrorToasts() {
	if (listening || typeof window === 'undefined') return;
	listening = true;
	window.addEventListener('wabi-socket-error', ((e: CustomEvent) => {
		toast(String(e.detail?.message || 'Something went wrong'), { tone: 'error' });
	}) as EventListener);
}
