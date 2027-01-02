import { withoutNotice } from '$lib/failedScreenLoad';

/**
 * The payment form is large and rarely wanted, so its code comes when somebody asks for it. Whoever asks
 * says that it did not come, in better words than the general notice for a missing screen
 * (failedScreenLoad.ts), which therefore stays quiet here.
 */
export async function loadPaymentSheet(): Promise<typeof import('./PaymentSheet.svelte').default> {
	return withoutNotice(async () => (await import('./PaymentSheet.svelte')).default);
}
