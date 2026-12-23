<script lang="ts">
	import './payments.css';
	import { _ } from '$lib/i18n';
	import BaseModal from '../components/BaseModal.svelte';
	import { brandName } from '$lib/branding';
	import { getAuthToken } from '$lib/authSession';
	import {
		deletePaymentAccountLink,
		listPaymentAccountLinks,
		listPaymentProviders,
		upsertPaymentAccountLink,
		type PaymentAccountLink,
		type PaymentProviderCapability
	} from '$lib/api';
	import { subscribePaymentRealtimeEvent } from '$lib/payments/paymentRealtime';

	let {
		isOpen = false,
		onClose = () => {},
		overlayZIndex = null
	}: {
		isOpen?: boolean;
		onClose?: () => void;
		overlayZIndex?: number | string | null;
	} = $props();

	let loadingProviders = $state(false);
	let loadingLinks = $state(false);
	let providersLoaded = $state(false);
	let linksLoaded = $state(false);
	let providersError = $state('');
	let linksError = $state('');
	let actionInfo = $state('');
	let actionError = $state('');
	let savingPluginId = $state('');
	let providers = $state<PaymentProviderCapability[]>([]);
	let paymentAccountLinks = $state<PaymentAccountLink[]>([]);
	let editorRefs = $state<Record<string, string>>({});
	let editorLabels = $state<Record<string, string>>({});

	const unsubscribeAccountLinksRealtime = subscribePaymentRealtimeEvent('payments:account-links-updated', () => {
		if (!isOpen) return;
		linksLoaded = false;
		void loadAccountLinks();
	});

	$effect(() => () => unsubscribeAccountLinksRealtime());

	$effect(() => {
		if (isOpen && !providersLoaded) {
			void loadProviders();
		}
	});

	$effect(() => {
		if (isOpen && !linksLoaded) {
			void loadAccountLinks();
		}
	});

	$effect(() => {
		if (!isOpen) {
			providersLoaded = false;
			linksLoaded = false;
			providersError = '';
			linksError = '';
			actionInfo = '';
			actionError = '';
			savingPluginId = '';
		}
	});

	function getLinkedAccount(pluginId: string): PaymentAccountLink | null {
		return paymentAccountLinks.find((link) => link.pluginId === pluginId) || null;
	}

	function ensureEditorsInitialized(): void {
		const nextRefs = { ...editorRefs };
		const nextLabels = { ...editorLabels };
		let changed = false;

		for (const provider of providers) {
			const existing = getLinkedAccount(provider.pluginId);
			if (!(provider.pluginId in nextRefs)) {
				nextRefs[provider.pluginId] = existing?.providerAccountRef || '';
				changed = true;
			}
			if (!(provider.pluginId in nextLabels)) {
				nextLabels[provider.pluginId] = existing?.displayLabel || '';
				changed = true;
			}
		}

		if (changed) {
			editorRefs = nextRefs;
			editorLabels = nextLabels;
		}
	}

	function syncEditorsForPlugin(pluginId: string): void {
		const existing = getLinkedAccount(pluginId);
		editorRefs = {
			...editorRefs,
			[pluginId]: existing?.providerAccountRef || ''
		};
		editorLabels = {
			...editorLabels,
			[pluginId]: existing?.displayLabel || ''
		};
	}

	function formatMarkets(provider: PaymentProviderCapability): string {
		const countries = provider.countries.length > 0 ? provider.countries.join(', ') : $_('pay_conn.any_region');
		const currencies = provider.currencies.length > 0 ? provider.currencies.join(', ') : $_('pay_conn.any_currency');
		return `${countries} · ${currencies}`;
	}

	function formatMethods(provider: PaymentProviderCapability): string {
		if (provider.methods.length === 0) return $_('pay_conn.no_methods');
		return provider.methods.map((method) => method.label).join(', ');
	}

	function getReferenceFieldLabel(provider: PaymentProviderCapability): string {
		if (provider.pluginId === 'promptpay' || provider.pluginId === 'th-payments') {
			return $_('pay_conn.ref_promptpay');
		}
		if (provider.pluginId === 'payments-crypto') {
			return $_('pay_conn.ref_wallet');
		}
		if (provider.pluginId === 'payments-eu') {
			return $_('pay_conn.ref_iban');
		}
		if (provider.pluginId === 'payments-us') {
			return $_('pay_conn.ref_us');
		}
		return $_('pay_conn.ref_saved');
	}

	function getReferencePlaceholder(provider: PaymentProviderCapability): string {
		if (provider.pluginId === 'promptpay' || provider.pluginId === 'th-payments') {
			return $_('pay_conn.ph_promptpay');
		}
		if (provider.pluginId === 'payments-crypto') {
			return $_('pay_conn.ph_wallet');
		}
		if (provider.pluginId === 'payments-eu') {
			return $_('pay_conn.ph_iban');
		}
		if (provider.pluginId === 'payments-us') {
			return $_('pay_conn.ph_us');
		}
		return $_('pay_conn.ph_default');
	}

	function getDisplayLabelPlaceholder(provider: PaymentProviderCapability): string {
		if (provider.pluginId === 'promptpay' || provider.pluginId === 'th-payments') {
			return $_('pay_conn.label_promptpay');
		}
		if (provider.pluginId === 'payments-crypto') {
			return $_('pay_conn.label_wallet');
		}
		if (provider.pluginId === 'payments-eu') {
			return $_('pay_conn.label_bank');
		}
		if (provider.pluginId === 'payments-us') {
			return $_('pay_conn.label_us');
		}
		return $_('pay_conn.label_default');
	}

	function getConnectionHelp(provider: PaymentProviderCapability): string {
		if (provider.pluginId === 'promptpay' || provider.pluginId === 'th-payments') {
			return $_('pay_conn.help_promptpay');
		}
		if (provider.pluginId === 'payments-crypto') {
			return $_('pay_conn.help_crypto', { values: { brand: brandName } });
		}
		if (provider.pluginId === 'payments-eu') {
			return $_('pay_conn.help_sepa');
		}
		if (provider.pluginId === 'payments-us') {
			return $_('pay_conn.help_us');
		}
		return $_('pay_conn.help_default', { values: { brand: brandName } });
	}

	async function loadProviders(): Promise<void> {
		loadingProviders = true;
		providersError = '';
		try {
			providers = await listPaymentProviders();
			providersLoaded = true;
			ensureEditorsInitialized();
		} catch (error) {
			providersError = error instanceof Error ? error.message : $_('pay_conn.err_load_providers');
		} finally {
			loadingProviders = false;
		}
	}

	async function loadAccountLinks(): Promise<void> {
		const token = getAuthToken();
		if (!token) {
			paymentAccountLinks = [];
			linksLoaded = true;
			ensureEditorsInitialized();
			return;
		}

		loadingLinks = true;
		linksError = '';
		try {
			paymentAccountLinks = await listPaymentAccountLinks(token);
			linksLoaded = true;
			ensureEditorsInitialized();
		} catch (error) {
			linksError = error instanceof Error ? error.message : $_('pay_conn.err_load_links');
		} finally {
			loadingLinks = false;
		}
	}

	async function handleSave(pluginId: string): Promise<void> {
		actionInfo = '';
		actionError = '';
		const token = getAuthToken();
		if (!token) {
			actionError = $_('pay_conn.err_login_save');
			return;
		}

		const providerAccountRef = (editorRefs[pluginId] || '').trim();
		if (!providerAccountRef) {
			actionError = $_('pay_conn.err_enter_ref');
			return;
		}

		savingPluginId = pluginId;
		try {
			const saved = await upsertPaymentAccountLink(token, {
				pluginId,
				providerAccountRef,
				displayLabel: (editorLabels[pluginId] || '').trim() || undefined
			});
			paymentAccountLinks = [
				saved,
				...paymentAccountLinks.filter((link) => link.pluginId !== pluginId)
			];
			syncEditorsForPlugin(pluginId);
			actionInfo = $_('pay_conn.ok_saved', { values: { plugin: saved.pluginId } });
		} catch (error) {
			actionError = error instanceof Error ? error.message : $_('pay_conn.err_save');
		} finally {
			savingPluginId = '';
		}
	}

	async function handleClear(pluginId: string): Promise<void> {
		actionInfo = '';
		actionError = '';
		const token = getAuthToken();
		if (!token) {
			actionError = $_('pay_conn.err_login_clear');
			return;
		}

		savingPluginId = pluginId;
		try {
			await deletePaymentAccountLink(token, pluginId);
			paymentAccountLinks = paymentAccountLinks.filter((link) => link.pluginId !== pluginId);
			syncEditorsForPlugin(pluginId);
			actionInfo = $_('pay_conn.ok_cleared', { values: { plugin: pluginId } });
		} catch (error) {
			actionError = error instanceof Error ? error.message : $_('pay_conn.err_clear');
		} finally {
			savingPluginId = '';
		}
	}
</script>

<BaseModal
	padded
	{isOpen}
	onClose={onClose}
	width="760px"
	{overlayZIndex}
	title={$_('pay_conn.title')}
	subtitle={$_('pay_conn.subtitle', { values: { brand: brandName } })}
>
	<div class="pay">
		{#if !getAuthToken()}
			<p class="error" role="alert">{$_('pay_conn.sign_in_needed')}</p>
		{/if}

		{#if loadingProviders || loadingLinks}
			<p class="hint">{$_('pay_conn.loading')}</p>
		{/if}

		{#if providersError}
			<p class="error" role="alert">{providersError}</p>
		{/if}

		{#if linksError}
			<p class="error" role="alert">{linksError}</p>
		{/if}

		{#if actionInfo}
			<p class="info" role="status">{actionInfo}</p>
		{/if}

		{#if actionError}
			<p class="error" role="alert">{actionError}</p>
		{/if}

		{#if !loadingProviders && providers.length === 0}
			<p class="hint">
				{$_('pay_conn.no_rails')}
			</p>
		{/if}

			{#each providers as provider (provider.pluginId)}
				{@const linkedAccount = getLinkedAccount(provider.pluginId)}
				<div class="block">
					<div class="head">
						<div>
							<h3>{provider.providerName}</h3>
							<p class="meta">{provider.pluginId} · {formatMarkets(provider)}</p>
						</div>
						<span class="state" class:state-saved={Boolean(linkedAccount)}>
							{linkedAccount ? $_('pay_conn.saved') : $_('pay_conn.not_saved')}
						</span>
					</div>

					{#if provider.notes}
						<p class="hint">{provider.notes}</p>
					{/if}

					<p class="hint">{$_('pay_conn.available_methods', { values: { methods: formatMethods(provider) } })}</p>
					<p class="hint">{getConnectionHelp(provider)}</p>

					<div class="grid">
						<label>
							<span>{getReferenceFieldLabel(provider)}</span>
							<input class="w-field"
								type="text"
								value={editorRefs[provider.pluginId] || ''}
								maxlength="240"
								placeholder={getReferencePlaceholder(provider)}
								oninput={(event) => (editorRefs = { ...editorRefs, [provider.pluginId]: event.currentTarget.value })}
							/>
						</label>

						<label>
							<span>{$_('pay_conn.display_label')}</span>
							<input class="w-field"
								type="text"
								value={editorLabels[provider.pluginId] || ''}
								maxlength="160"
								placeholder={getDisplayLabelPlaceholder(provider)}
								oninput={(event) => (editorLabels = { ...editorLabels, [provider.pluginId]: event.currentTarget.value })}
							/>
						</label>
					</div>

					<div class="buttons">
						<button
							class="w-btn"
							onclick={() => void handleSave(provider.pluginId)}
							disabled={!getAuthToken() || savingPluginId === provider.pluginId}
						>
							{savingPluginId === provider.pluginId
								? $_('pay_conn.saving')
								: linkedAccount
									? $_('pay_conn.update_ref')
									: $_('pay_conn.save_ref')}
						</button>
						<button
							class="w-btn w-btn--quiet"
							onclick={() => void handleClear(provider.pluginId)}
							disabled={!getAuthToken() || !linkedAccount || savingPluginId === provider.pluginId}
						>
							{$_('pay_conn.clear_ref')}
						</button>
					</div>

					{#if linkedAccount}
						<p class="hint">
							{$_('pay_conn.saved_as')}
							<code>{linkedAccount.displayLabel || linkedAccount.providerAccountRef}</code>
						</p>
					{/if}
				</div>
			{/each}
	</div>
</BaseModal>

