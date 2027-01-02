<script lang="ts">
	import { _ } from '$lib/i18n';
	import { displayEnhancementSettingsStore, setBetterSearchPageEnabled, setGoogleSearchReplaceEnabled } from '$lib/displayEnhancements';
	import { getSearchEngineProvider, getCustomSearchEngineTemplate, setCustomSearchEngineTemplate, setSearchEngineProvider, type SearchEngineProvider } from '$lib/searchEngineJump';
	import AddonRow from './AddonRow.svelte';
	import Select from '../../ui/Select.svelte';

	export let localAddonControlMatches: (controlId: string) => boolean;


	let betterSearchPageEnabled = true;
	let googleSearchReplaceEnabled = true;
	let searchEngineProvider: SearchEngineProvider = 'brave';
	let searchEngineCustomTemplate = '';
	const SEARCH_ENGINE_CUSTOM_TEMPLATE_PLACEHOLDER = 'https://example.com/search?q={query}';
	const WORKING_TEMPLATE = 'https://search.brave.com/search?q={query}';
	const SEARCH_ENGINE_CUSTOM_QUERY_TOKEN = '{query}';
	let templateRefused = false;

	$: betterSearchPageEnabled = $displayEnhancementSettingsStore.betterSearchPageEnabled;
	$: googleSearchReplaceEnabled = $displayEnhancementSettingsStore.googleSearchReplaceEnabled;

	function initSearchSettings(): void {
		searchEngineProvider = getSearchEngineProvider();
		searchEngineCustomTemplate = getCustomSearchEngineTemplate();
	}
	initSearchSettings();

	function toggleBetterSearchPageAddon(): void {
		setBetterSearchPageEnabled(!betterSearchPageEnabled);
	}

	function toggleGoogleSearchReplaceAddon(): void {
		setGoogleSearchReplaceEnabled(!googleSearchReplaceEnabled);
	}

	function updateSearchEngineProvider(value: string): void {
		if (
			value === 'google' ||
			value === 'duckduckgo' ||
			value === 'bing' ||
			value === 'brave' ||
			value === 'startpage' ||
			value === 'custom'
		) {
			searchEngineProvider = value as SearchEngineProvider;
			setSearchEngineProvider(searchEngineProvider);
		}
	}

	function saveCustomSearchEngineTemplateFromSettings(): void {
		const saved = setCustomSearchEngineTemplate(searchEngineCustomTemplate);
		if (!saved) {
			templateRefused = true;
			return;
		}
		templateRefused = false;
		searchEngineCustomTemplate = getCustomSearchEngineTemplate();
	}
</script>

{#if localAddonControlMatches('better_search_page')}
	<AddonRow
		id="better_search_page"
		label={$_('addon_search.pinned_label')}
		description={$_('addon_search.pinned_desc')}
		enabled={betterSearchPageEnabled}
		onToggle={toggleBetterSearchPageAddon}
	/>
{/if}

{#if localAddonControlMatches('google_search_replace')}
	<AddonRow
		id="google_search_replace"
		label={$_('addon_search.web_label')}
		description={$_('addon_search.web_desc')}
		enabled={googleSearchReplaceEnabled}
		onToggle={toggleGoogleSearchReplaceAddon}
	>
		{#snippet preferences()}
			<div class="addon-field">
				<span class="w-label">{$_('addon_search.engine')}</span>
				<Select ariaLabel={$_('addon_search.engine')} options={[{ value: 'brave', label: 'Brave' }, { value: 'duckduckgo', label: 'DuckDuckGo' }, { value: 'startpage', label: 'Startpage' }, { value: 'bing', label: 'Bing' }, { value: 'google', label: 'Google' }, { value: 'custom', label: $_('addon_search.custom') }]} value={searchEngineProvider} onchange={(value) => updateSearchEngineProvider(value)} disabled={!googleSearchReplaceEnabled} />
			</div>
			{#if searchEngineProvider === 'custom'}
				<div class="addon-actions">
					<input
						type="text"
						class="w-field"
						bind:value={searchEngineCustomTemplate}
						placeholder={SEARCH_ENGINE_CUSTOM_TEMPLATE_PLACEHOLDER}
						disabled={!googleSearchReplaceEnabled}
					/>
					<button
						class="w-btn w-btn--sm"
						on:click={saveCustomSearchEngineTemplateFromSettings}
						disabled={!googleSearchReplaceEnabled}
					>
						{$_('utilities.save_template')}
					</button>
				</div>
				{#if templateRefused}<div class="addon-note is-error" role="alert">{$_('addon_search.bad_address', { values: { token: SEARCH_ENGINE_CUSTOM_QUERY_TOKEN, example: WORKING_TEMPLATE } })}</div>{/if}
				<div class="addon-note">{$_('addon_search.token_hint', { values: { token: SEARCH_ENGINE_CUSTOM_QUERY_TOKEN } })}</div>
			{/if}
		{/snippet}
	</AddonRow>
{/if}
