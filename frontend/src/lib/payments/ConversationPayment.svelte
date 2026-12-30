<!--
	The payment sheet of one conversation, for a channel and for both private chat screens. It is large, so
	it is loaded when somebody first asks for it and never while a chat opens. Put it in a `{#key}` of the
	conversation: another conversation closes the sheet instead of asking for the money somewhere else.
-->
<script lang="ts" module>
	export type PaymentPrefill = { amountInput?: string | null; description?: string | null; customerRef?: string | null };
</script>

<script lang="ts">
	import { _ } from '$lib/i18n';
	import { toast } from '$lib/toast';
	import { loadPaymentSheet } from './loadSheet';

	let { channelId, label, kind, onManageConnections }: {
		channelId: string;
		/** Who or where, as the sheet's heading says it. */
		label: string;
		kind: 'channel' | 'dm' | 'group';
		onManageConnections: () => void;
	} = $props();

	let Sheet = $state.raw<typeof import('./PaymentSheet.svelte').default | null>(null);
	let isOpen = $state(false);
	let openSeed = $state(0);
	let prefill = $state.raw<PaymentPrefill>({});

	export async function show(next: PaymentPrefill = {}): Promise<void> {
		try {
			Sheet ??= await loadPaymentSheet();
		} catch (error) {
			console.warn('[Payments] the sheet did not load:', error);
			toast($_('payment_sheet.not_loaded'), { tone: 'warning' });
			return;
		}
		prefill = next;
		openSeed += 1;
		isOpen = true;
	}
</script>

{#if Sheet}
	<Sheet
		{isOpen}
		{openSeed}
		initialAmountInput={prefill.amountInput?.trim() || null}
		initialDescription={prefill.description?.trim() ?? ''}
		initialCustomerRef={prefill.customerRef?.trim() ?? ''}
		defaultChannelId={channelId}
		defaultTargetLabel={label}
		defaultTargetKind={kind}
		onClose={() => { isOpen = false; }}
		onManageConnections={() => { isOpen = false; onManageConnections(); }}
	/>
{/if}
