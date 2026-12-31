/**
 * The payment form is large and rarely wanted, so its code comes when somebody asks for it. Whoever asks
 * says that it did not come, in better words than the general notice for a missing screen
 * (failedScreenLoad.ts), which therefore stays quiet here.
 */
export async function loadPaymentSheet(): Promise<typeof import('./PaymentSheet.svelte').default> {
	const quiet = (event: Event) => event.stopImmediatePropagation();
	globalThis.addEventListener?.('vite:preloadError', quiet, true);
	try {
		return (await import('./PaymentSheet.svelte')).default;
	} finally {
		globalThis.removeEventListener?.('vite:preloadError', quiet, true);
	}
}
