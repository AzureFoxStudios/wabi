<!--
	"Search settings" (design contract §8.9): a chrome field in the Settings navigation (or at
	the top of the phone page list) that works as a combobox over settingsFrame's search index.

	- Typing opens a listbox of results (label + page); ↑/↓ move, Enter or a click opens one.
	- Esc clears a typed search first and keeps Settings open; with nothing typed it is left to
	  the dialog, so one press closes Settings.
	- The parent calls `focus()` for the "/" shortcut and gets the chosen result in `onpick`.
-->
<script lang="ts">
	import { _ as t } from '$lib/i18n';
	import SuggestionList from '$lib/suggestions/SuggestionList.svelte';
	import Icon from '../ui/Icon.svelte';
	import { SETTINGS_PAGES, searchDestinations, searchSettings, type ExtraPages, type SettingsSearchResult } from './settingsFrame';
	import { searchLongLists } from './settingsLongLists';

	interface Props {
		canManageAdmin: boolean;
		extra?: ExtraPages;
		/** The phone list puts the field under the nav title and drops the "/" keycap. */
		variant?: 'desk' | 'phone';
		onpick: (result: SettingsSearchResult) => void;
	}

	let { canManageAdmin, extra, variant = 'desk', onpick }: Props = $props();

	let query = $state('');
	let open = $state(false);
	let list = $state<SuggestionList>();
	const resultsId = $props.id();
	let input: HTMLInputElement | null = $state(null);

	const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
	const results = $derived.by(() => {
		const direct = searchDestinations(query, canManageAdmin, extra ?? {}, $t);
		const rows = searchSettings(query, canManageAdmin, undefined, extra, $t)
			.filter(row => !direct.some(hit => hit.tab === row.tab && hit.label === row.label && hit.part === row.part));
		return [...direct, ...rows, ...searchLongLists(query, mac, $t)];
	});
	const showResults = $derived(open && query.trim().length > 0);
	const rows = $derived(results.map((result) => ({
		key: `${result.tab} ${result.part ?? ''} ${result.destination ?? false} ${result.label} ${result.theme ?? ''}${result.within ? '?' : ''}`,
		label: result.within ? $t('settings.search_within', { values: { count: result.count ?? 0, query: result.within } }) : result.label,
		hint: result.destination && !result.part ? $t('settings.title') : translated(SETTINGS_PAGES[result.tab].labelKey, result.pageLabel)
	})));
	const placeholder = $derived(translated('settings.search', 'Search settings'));

	function translated(key: string, fallback: string): string {
		const value = $t(key);
		return value && value !== key ? value : fallback;
	}

	export function focus(): void {
		input?.focus();
	}

	function pick(result: SettingsSearchResult): void {
		query = '';
		open = false;
		onpick(result);
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Escape' && (showResults || query)) {
			event.preventDefault();
			event.stopPropagation();
			query = '';
			open = false;
		} else list?.handleKey(event);
	}
</script>

<div class="settings-search" class:settings-search--phone={variant === 'phone'}>
	<label class="w-field w-field--chrome settings-search__field">
		<Icon name="search" size={16} />
		<input
			bind:this={input}
			bind:value={query}
			type="text"
			role="combobox"
			aria-label={placeholder}
			aria-expanded={showResults}
			aria-controls={showResults ? resultsId : undefined}
			aria-autocomplete="list"
			{placeholder}
			autocomplete="off"
			spellcheck="false"
			oninput={() => {
				open = true;
				list?.reset();
			}}
			onfocus={() => (open = true)}
			onblur={() => (open = false)}
			onkeydown={handleKeydown}
		/>
		{#if variant === 'desk' && !query}<kbd class="w-kbd" aria-hidden="true">/</kbd>{/if}
	</label>
	{#if showResults && input}
		<SuggestionList bind:this={list} controlsId={resultsId} field={input} items={rows} kind="search" label={placeholder}
			empty={$t('expressions.no_matches', { values: { query: query.trim() } })}
			onpick={(index) => pick(results[index])} onclose={() => (open = false)} />
	{/if}
</div>
