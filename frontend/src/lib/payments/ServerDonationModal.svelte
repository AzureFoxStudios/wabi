<script lang="ts">
	import './payments.css';
	import { _ } from '$lib/i18n';
	import BaseModal from '../components/BaseModal.svelte';
	import {
		getPaymentDonationSummary,
		listPaymentProviders,
		type PaymentDonationConfig,
		type PaymentDonationLedgerEntry,
		type OfflineDonationLedgerEntry,
		type PaymentDonationTotal,
		type PaymentProviderCapability
	} from '$lib/api';
	import { formatMinorAmount, minorToMajorInput } from '$lib/payments/paymentAmounts';
	import { subscribePaymentRealtimeEvent } from '$lib/payments/paymentRealtime';

	interface DonationPrefillPayload {
		amountInput: string;
		providerPluginId: string;
		methodId: string;
		currency: string;
		countryCode: string | null;
		description: string;
		metadata: Record<string, unknown>;
	}

	let {
		isOpen = false,
		onClose = () => {},
		onDonate,
		overlayZIndex = null
	}: {
		isOpen?: boolean;
		onClose?: () => void;
		onDonate?: (payload: DonationPrefillPayload) => void;
		overlayZIndex?: number | string | null;
	} = $props();

	let loading = $state(false);
	let loaded = $state(false);
	let error = $state('');
	let config = $state<PaymentDonationConfig | null>(null);
	let totals = $state<PaymentDonationTotal[]>([]);
	let offlineTotals = $state<PaymentDonationTotal[]>([]);
	let recentDonations = $state<PaymentDonationLedgerEntry[]>([]);
	let recentOfflineDonations = $state<OfflineDonationLedgerEntry[]>([]);
	let providerCatalog = $state<PaymentProviderCapability[]>([]);
	let providerCatalogLoaded = $state(false);
	let amountInput = $state('10.00');

	const donationRouteReady = $derived(
		Boolean(config?.enabled && config?.providerPluginId && config?.methodId)
	);
	const donationRouteProvider = $derived(
		providerCatalog.find((provider) => provider.pluginId === config?.providerPluginId) || null
	);
	const donationRouteMethod = $derived(
		donationRouteProvider?.methods.find((method) => method.id === config?.methodId) || null
	);

	const unsubscribeDonationRealtime = subscribePaymentRealtimeEvent('payments:donations-updated', () => {
		if (!isOpen) return;
		void loadDonationSummary();
	});

	$effect(() => () => unsubscribeDonationRealtime());

	$effect(() => {
		if (isOpen && !loaded) {
			void loadDonationSummary();
		}
	});

	$effect(() => {
		if (isOpen && !providerCatalogLoaded) {
			void loadProviderCatalog();
		}
	});

	$effect(() => {
		if (!isOpen) {
			loaded = false;
			error = '';
			providerCatalogLoaded = false;
		}
	});

	function formatRelativeTime(timestamp: number | null): string {
		if (!timestamp || !Number.isFinite(timestamp)) return $_('reader_doc.just_now');
		const deltaMs = Math.max(0, Date.now() - timestamp);
		const deltaMinutes = Math.floor(deltaMs / 60_000);
		if (deltaMinutes < 1) return $_('reader_doc.just_now');
		if (deltaMinutes < 60) return $_('donation.minutes_ago', { values: { n: deltaMinutes } });
		const deltaHours = Math.floor(deltaMinutes / 60);
		if (deltaHours < 48) return $_('donation.hours_ago', { values: { n: deltaHours } });
		const deltaDays = Math.floor(deltaHours / 24);
		if (deltaDays < 30) return $_('donation.days_ago', { values: { n: deltaDays } });
		const deltaMonths = Math.floor(deltaDays / 30);
		if (deltaMonths < 12) return $_('donation.months_ago', { values: { n: deltaMonths } });
		const deltaYears = Math.floor(deltaMonths / 12);
		return $_('donation.years_ago', { values: { n: deltaYears } });
	}

	async function loadDonationSummary(): Promise<void> {
		loading = true;
		error = '';
		try {
			const response = await getPaymentDonationSummary();
			config = response.config;
			totals = response.totals;
			offlineTotals = response.offlineTotals;
			recentDonations = response.recentDonations;
			recentOfflineDonations = response.recentOfflineDonations;
			loaded = true;
			const firstSuggested = response.config.suggestedAmountsMinor[0];
			if (typeof firstSuggested === 'number' && Number.isFinite(firstSuggested) && firstSuggested > 0) {
				amountInput = minorToMajorInput(firstSuggested, response.config.currency);
			}
		} catch (loadError) {
			error = loadError instanceof Error ? loadError.message : $_('donation.load_failed');
		} finally {
			loading = false;
		}
	}

	async function loadProviderCatalog(): Promise<void> {
		try {
			providerCatalog = await listPaymentProviders();
		} catch {
			providerCatalog = [];
		} finally {
			providerCatalogLoaded = true;
		}
	}

	function chooseSuggestedAmount(amountMinor: number): void {
		amountInput = minorToMajorInput(amountMinor, config?.currency || 'USD');
	}

	function handleDonate(): void {
		if (!config?.enabled || !config.providerPluginId || !config.methodId) {
			return;
		}
		onDonate?.({
			amountInput,
			providerPluginId: config.providerPluginId,
			methodId: config.methodId,
			currency: config.currency,
			countryCode: config.countryCode,
			description: config.headline,
			metadata: {
				kind: 'server_donation',
				target: 'default_workspace'
			}
		});
	}
</script>

<BaseModal
	padded
	{isOpen}
	onClose={onClose}
	width="720px"
	{overlayZIndex}
	title={config?.headline || $_('donation.default_title')}
	subtitle={config?.description || $_('donation.default_subtitle')}
>
	<div class="pay">
		{#if loading}
			<p class="hint">{$_('donation.loading')}</p>
		{/if}

		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}

		{#if config && !config.enabled}
			<p class="hint">{$_('donation.not_enabled')}</p>
		{/if}

		{#if config?.enabled && !donationRouteReady}
			<p class="hint">{$_('donation.not_finished')}</p>
		{/if}

		{#if totals.length > 0}
			<div class="ledger">
				<h3 class="w-kicker">{$_('donation.verified')}</h3>
				<ul>
					{#each totals as total (total.currency)}
						<li>
							<span class="sum">{formatMinorAmount(total.amountMinor, total.currency)}</span>
							<small>{total.paymentCount === 1 ? $_('donation.completed_one') : $_('donation.completed_many', { values: { count: total.paymentCount } })}</small>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if offlineTotals.length > 0}
			<div class="ledger">
				<h3 class="w-kicker">{$_('offline_donations.title')}</h3>
				<ul>
					{#each offlineTotals as total (total.currency)}
						<li>
							<span class="sum">{formatMinorAmount(total.amountMinor, total.currency)}</span>
							<small>{total.paymentCount === 1 ? $_('donation.recorded_one') : $_('donation.recorded_many', { values: { count: total.paymentCount } })}</small>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if !loading && !error && totals.length === 0 && offlineTotals.length === 0}
			<p class="hint">{$_('donation.none_yet')}</p>
		{/if}

		{#if recentDonations.length > 0}
			<div class="ledger">
				<h3 class="w-kicker">{$_('donation.recent_title')}</h3>
				<ul>
					{#each recentDonations as donation (donation.intentId)}
						<li>
							<div>
								<strong>{donation.donorLabel}</strong>
								<small>{formatRelativeTime(donation.refundedAt || donation.completedAt || donation.createdAt)}</small>
							</div>
							<div>
								<span class="sum">{formatMinorAmount(donation.amountMinor, donation.currency)}</span>
								{#if donation.status === 'refunded'}
									<small class="w-tag">{$_('donation.refunded')}</small>
								{/if}
							</div>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if recentOfflineDonations.length > 0}
			<div class="ledger">
				<h3 class="w-kicker">{$_('donation.recent_offline_title')}</h3>
				<ul>
					{#each recentOfflineDonations as donation (donation.settlementId)}
						<li>
							<div>
								<strong>{donation.donorLabel}</strong>
								<small>{formatRelativeTime(donation.voidedAt || donation.completedAt || donation.createdAt)}</small>
							</div>
							<div>
								<span class="sum">{formatMinorAmount(donation.amountMinor, donation.currency)}</span>
								{#if donation.status === 'voided'}
									<small class="w-tag">{$_('donation.voided')}</small>
								{:else}
									<small>{$_('user.status.offline')}</small>
								{/if}
							</div>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if config?.enabled}
			<div class="block">
				{#if config.suggestedAmountsMinor.length > 0}
					<div class="routes">
						{#each config.suggestedAmountsMinor as amountMinor (amountMinor)}
							<button type="button" class="route sum" aria-pressed={amountInput === minorToMajorInput(amountMinor, config?.currency || 'USD')} onclick={() => chooseSuggestedAmount(amountMinor)}>
								{formatMinorAmount(amountMinor, config.currency)}
							</button>
						{/each}
					</div>
				{/if}

				<label>
					<span>{$_('donation.amount_label')}</span>
					<input class="w-field amount" type="text" bind:value={amountInput} placeholder="10.00" inputmode="decimal" />
				</label>

				<p class="hint">
					{$_('donation.route_hint')}
					<code>{donationRouteProvider?.providerName || config.providerPluginId || $_('donation.unset')}</code>
					/
					<code>{donationRouteMethod?.label || config.methodId || $_('donation.unset')}</code>
				</p>

				<div class="buttons">
					<button
						class="w-btn w-btn--primary"
						onclick={handleDonate}
						disabled={!donationRouteReady}
					>
						{$_('donation.continue')}
					</button>
				</div>
			</div>
		{/if}
	</div>
</BaseModal>

