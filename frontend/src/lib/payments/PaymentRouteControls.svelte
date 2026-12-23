<script lang="ts">
	import { _ } from '$lib/i18n';
	import type {
		PaymentMethodCapability,
		PaymentProviderCapability
	} from '$lib/api';
	import type { RoutePreset } from '$lib/payments/paymentSheetHelpers';

	let {
		routePresets = [],
		selectedRoutePreset = null,
		showAdvancedRouting = $bindable(false),
		providers = [],
		selectedProviderId = $bindable(''),
		eligibleProviderMethods = [],
		selectedMethodId = $bindable(''),
		amountInput = $bindable(''),
		providerCurrencyOptions = [],
		currency = $bindable(''),
		providerCountryOptions = [],
		countryCode = $bindable(''),
		selectedProvider = null,
		selectedMethod = null,
		isThaiPromptPayDraft = false,
		shouldShowProviderPicker = false,
		shouldShowMethodPicker = false,
		shouldShowCurrencyPicker = false,
		shouldShowCountryPicker = false,
		draftMethodBehaviorNote = null,
		onApplyRoutePreset
	}: {
		routePresets?: RoutePreset[];
		selectedRoutePreset?: RoutePreset | null;
		showAdvancedRouting?: boolean;
		providers?: PaymentProviderCapability[];
		selectedProviderId?: string;
		eligibleProviderMethods?: PaymentMethodCapability[];
		selectedMethodId?: string;
		amountInput?: string;
		providerCurrencyOptions?: string[];
		currency?: string;
		providerCountryOptions?: string[];
		countryCode?: string;
		selectedProvider?: PaymentProviderCapability | null;
		selectedMethod?: PaymentMethodCapability | null;
		isThaiPromptPayDraft?: boolean;
		shouldShowProviderPicker?: boolean;
		shouldShowMethodPicker?: boolean;
		shouldShowCurrencyPicker?: boolean;
		shouldShowCountryPicker?: boolean;
		draftMethodBehaviorNote?: string | null;
		onApplyRoutePreset?: (preset: RoutePreset) => void;
	} = $props();
</script>

{#if routePresets.length > 1}
	<div class="block">
		<div class="head">
			<h3>{$_('payment_route.pay_with')}</h3>
			<button class="w-btn w-btn--quiet w-btn--sm" type="button" onclick={() => (showAdvancedRouting = !showAdvancedRouting)}>
				{showAdvancedRouting ? $_('payment_route.hide_manual') : $_('payment_route.adjust_manual')}
			</button>
		</div>
		<div class="routes">
			{#each routePresets as preset (preset.key)}
				<button
					type="button"
					class="route"
					aria-pressed={selectedRoutePreset?.key === preset.key}
					onclick={() => onApplyRoutePreset?.(preset)}
				>
					<span aria-hidden="true">{preset.flag}</span>
					<span>{preset.label}</span>
				</button>
			{/each}
		</div>
	</div>
{/if}

<div class="grid">
	{#if shouldShowProviderPicker}
		<label>
			<span>{$_('utilities.provider')}</span>
			<select class="w-field" bind:value={selectedProviderId} disabled={providers.length === 0}>
				{#each providers as provider (provider.pluginId)}
					<option value={provider.pluginId}>{provider.providerName}</option>
				{/each}
			</select>
		</label>
	{/if}

	{#if shouldShowMethodPicker}
		<label>
			<span>{$_('payment_route.method')}</span>
			<select class="w-field" bind:value={selectedMethodId} disabled={eligibleProviderMethods.length === 0}>
				{#each eligibleProviderMethods as method (method.id)}
					<option value={method.id}>{method.label}</option>
				{/each}
			</select>
		</label>
	{/if}

	<label>
		<span>{$_('offline_donations.amount')}</span>
		<input class="w-field amount" type="text" bind:value={amountInput} placeholder="100.00" inputmode="decimal" />
	</label>

	{#if shouldShowCurrencyPicker}
		<label>
			<span>{$_('donation_config.currency')}</span>
			{#if providerCurrencyOptions.length > 0}
				<select class="w-field" bind:value={currency} disabled={providerCurrencyOptions.length <= 1}>
					{#each providerCurrencyOptions as providerCurrency (providerCurrency)}
						<option value={providerCurrency}>{providerCurrency}</option>
					{/each}
				</select>
			{:else}
				<input class="w-field" type="text" bind:value={currency} maxlength="3" placeholder={$_('appset.auto')} />
			{/if}
		</label>
	{/if}

	{#if shouldShowCountryPicker}
		<label>
			<span>{$_('donation_config.country')}</span>
			{#if providerCountryOptions.length > 0}
				<select class="w-field" bind:value={countryCode} disabled={providerCountryOptions.length <= 1}>
					{#each providerCountryOptions as providerCountry (providerCountry)}
						<option value={providerCountry}>{providerCountry}</option>
					{/each}
				</select>
			{:else}
				<input class="w-field" type="text" bind:value={countryCode} maxlength="2" placeholder={$_('appset.auto')} />
			{/if}
		</label>
	{/if}
</div>

{#if !shouldShowCurrencyPicker || !shouldShowCountryPicker || !shouldShowMethodPicker}
	<div class="facts">
		{#if selectedProvider}
			<span>{selectedProvider.providerName}</span>
		{/if}
		{#if selectedMethod}
			<span>{selectedMethod.label}</span>
		{/if}
		{#if currency}
			<span>{currency}</span>
		{/if}
		{#if countryCode}
			<span>{countryCode}</span>
		{/if}
	</div>
{/if}

{#if selectedProvider?.notes && !isThaiPromptPayDraft}
	<p class="hint">{selectedProvider.notes}</p>
{/if}

{#if selectedMethod?.notes && !isThaiPromptPayDraft}
	<p class="hint">{$_('payment_route.method_note')} {selectedMethod.notes}</p>
{/if}

{#if draftMethodBehaviorNote && !isThaiPromptPayDraft}
	<p class="hint emphasis">{draftMethodBehaviorNote}</p>
{/if}

{#if selectedProvider && eligibleProviderMethods.length === 0}
	<p class="hint">{$_('payment_route.no_method')}</p>
{/if}
