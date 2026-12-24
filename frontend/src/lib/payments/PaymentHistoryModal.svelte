<script lang="ts">
	import './payments.css';
	import { _ } from '$lib/i18n';
	import BaseModal from '../components/BaseModal.svelte';
	import { getAuthToken } from '$lib/authSession';
	import { listPaymentHistory, type PaymentIntent } from '$lib/api';
	import { formatMinorAmount } from '$lib/payments/paymentAmounts';
	import { subscribePaymentRealtimeEvent } from '$lib/payments/paymentRealtime';
	import {
		getPaymentIntentStatusHelp,
		getPaymentIntentStatusLabel,
		getPaymentVerificationLabel,
		getPaymentVerificationMode
	} from '$lib/payments/paymentRequestPresentation';

	let {
		isOpen = false,
		onClose = () => {},
		onCreatePayment,
		overlayZIndex = null
	}: {
		isOpen?: boolean;
		onClose?: () => void;
		onCreatePayment?: () => void;
		overlayZIndex?: number | string | null;
	} = $props();

	let loading = $state(false);
	let loaded = $state(false);
	let error = $state('');
	let intents = $state<PaymentIntent[]>([]);

	const unsubscribePaymentHistoryRealtime = subscribePaymentRealtimeEvent('payments:intent-updated', () => {
		if (!isOpen) return;
		void loadHistory();
	});

	$effect(() => () => unsubscribePaymentHistoryRealtime());

	$effect(() => {
		if (isOpen && !loaded) {
			void loadHistory();
		}
	});

	$effect(() => {
		if (!isOpen) {
			loaded = false;
			error = '';
		}
	});

	function formatDate(timestamp: number | null): string {
		if (!timestamp || !Number.isFinite(timestamp)) return $_('payment_intent.na');
		return new Date(timestamp).toLocaleString();
	}

	function escapeCsv(value: unknown): string {
		const normalized = value == null ? '' : String(value);
		if (/[",\n]/.test(normalized)) {
			return `"${normalized.replace(/"/g, '""')}"`;
		}
		return normalized;
	}

	function downloadFile(filename: string, content: string, mimeType: string): void {
		const blob = new Blob([content], { type: mimeType });
		const objectUrl = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = objectUrl;
		anchor.download = filename;
		anchor.click();
		URL.revokeObjectURL(objectUrl);
	}

	async function loadHistory(): Promise<void> {
		const token = getAuthToken();
		if (!token) {
			error = $_('payment_history.sign_in');
			intents = [];
			loaded = true;
			return;
		}

		loading = true;
		error = '';
		try {
			const response = await listPaymentHistory(token, 250);
			intents = response.intents;
			loaded = true;
		} catch (loadError) {
			error = loadError instanceof Error ? loadError.message : $_('payment_history.load_failed');
		} finally {
			loading = false;
		}
	}

	function exportJson(): void {
		downloadFile(
			`wabi-payments-${Date.now()}.json`,
			JSON.stringify(intents, null, 2),
			'application/json;charset=utf-8'
		);
	}

	function exportCsv(): void {
		const headers = [
			'intentId',
			'status',
			'amountMinor',
			'currency',
			'providerName',
			'pluginId',
			'verificationMode',
			'countryCode',
			'channelId',
			'description',
			'paymentReference',
			'createdAt',
			'completedAt',
			'refundedAt',
			'failureMessage'
		];
		const rows = intents.map((intent) =>
			[
				intent.intentId,
				intent.status,
				intent.amountMinor,
				intent.currency,
				intent.providerName,
				intent.pluginId,
				getPaymentVerificationMode(intent),
				intent.countryCode || '',
				intent.channelId || '',
				intent.description || '',
				intent.customerRef || '',
				intent.createdAt,
				intent.completedAt || '',
				intent.refundedAt || '',
				intent.failureMessage || ''
			]
				.map(escapeCsv)
				.join(',')
		);
		downloadFile(
			`wabi-payments-${Date.now()}.csv`,
			`${headers.join(',')}\n${rows.join('\n')}`,
			'text/csv;charset=utf-8'
		);
	}
</script>

<BaseModal
	padded
	{isOpen}
	onClose={onClose}
	width="820px"
	{overlayZIndex}
	title={$_('payment_history.title')}
	subtitle={$_('payment_history.subtitle')}
>
	<div class="pay">
		<div class="buttons">
			<button class="w-btn w-btn--quiet" onclick={() => void loadHistory()} disabled={loading}>
				{loading ? $_('donation_config.refreshing') : $_('yt.refresh')}
			</button>
			<button class="w-btn w-btn--quiet" onclick={exportJson} disabled={intents.length === 0}>
				{$_('payment_history.export_json')}
			</button>
			<button class="w-btn w-btn--quiet" onclick={exportCsv} disabled={intents.length === 0}>
				{$_('payment_history.export_csv')}
			</button>
			<button class="w-btn w-btn--primary last" onclick={() => onCreatePayment?.()}>
				{$_('payment_sheet.new_request')}
			</button>
		</div>

		{#if loading}
			<p class="hint">{$_('payment_history.loading')}</p>
		{/if}

		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}

		{#if !loading && !error && intents.length === 0}
			<p class="hint">{$_('payment_history.empty')}</p>
		{/if}

		{#if intents.length > 0}
			<p class="hint">{intents.length === 1 ? $_('payment_history.loaded_one') : $_('payment_history.loaded_many', { values: { count: intents.length } })}</p>
				{#each intents as intent (intent.intentId)}
					<div class="block">
						<div class="head">
							<div>
								<h3 class="sum">{formatMinorAmount(intent.amountMinor, intent.currency)}</h3>
								<p class="meta">
									{intent.providerName} · {formatDate(intent.createdAt)}
								</p>
							</div>
							<span class="state state-{intent.status}">{getPaymentIntentStatusLabel(intent)}</span>
						</div>
						{#if getPaymentIntentStatusHelp(intent)}
							<p class="hint">{getPaymentIntentStatusHelp(intent)}</p>
						{/if}

						<div class="grid">
							<div>
								<small>{$_('payment_history.intent')}</small><br />
								<code>{intent.intentId}</code>
							</div>
							<div>
								<small>{$_('donation_config.country')}</small><br />
								<span>{intent.countryCode || $_('payment_intent.na')}</span>
							</div>
							<div>
								<small>{$_('payment_history.reference')}</small><br />
								<span>{intent.customerRef || $_('payment_intent.na')}</span>
							</div>
							<div>
								<small>{$_('payment_history.verification')}</small><br />
								<span>{getPaymentVerificationLabel(intent)}</span>
							</div>
						</div>

						{#if intent.description}
							<p class="hint emphasis">{intent.description}</p>
						{/if}

						{#if intent.failureMessage}
							<p class="error" role="alert">{intent.failureMessage}</p>
						{/if}
					</div>
				{/each}
		{/if}
	</div>
</BaseModal>

