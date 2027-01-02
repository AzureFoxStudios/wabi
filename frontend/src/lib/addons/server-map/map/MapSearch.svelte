<!--
	The one search field of the map. What it finds comes from `find`, which looks on this device only. A row
	that leaves Wabi has to be pressed, or chosen with the arrow keys: the Enter key alone never takes it, also
	not when the mouse happens to lie there.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { Hit, Section } from './streetSearch';

	let { find, note, beat = 0, onopen, onpick }: {
		find: (typed: string) => Section[];
		/** Said when nothing on this device was found. */
		note: string;
		/** Goes up when the map has learned more, so that an open list is right again. */
		beat?: number;
		onopen: () => void;
		/** The field is done: whoever has it puts the focus where the answer shows. */
		onpick: () => void;
	} = $props();

	const id = $props.id();
	let field = $state<HTMLInputElement>();
	let list = $state<HTMLElement>();
	let text = $state('');
	let asked = $state('');
	let open = $state(false);
	let chosen = $state<string | null>(null);
	let wait: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(wait));

	const sections = $derived.by(() => { void beat; return open && asked.trim() ? find(asked.trim()) : []; });
	const hits = $derived(sections.flatMap(({ hits }) => hits));
	const found = $derived(hits.some(({ outside }) => !outside));
	/** What was pointed at, as long as it is there; else the first that stays in Wabi. */
	const at = $derived.by(() => { const kept = hits.findIndex((hit) => hit.id === chosen); return kept >= 0 ? kept : hits.findIndex(({ outside }) => !outside); });

	function typed(): void {
		open = true;
		onopen();
		clearTimeout(wait);
		wait = setTimeout(() => { asked = text; chosen = null; }, 150);
	}
	/** What stands in the field counts at once, without the little wait for more letters. */
	function now(): void {
		clearTimeout(wait);
		if (asked === text && open) return;
		asked = text; chosen = null; open = true;
		onopen();
	}
	function pick(hit: Hit | undefined): void {
		if (!hit) return;
		open = false;
		// The keyboard of a phone goes away and the map is there again.
		if (!hit.outside) { text = hit.title; asked = ''; onpick(); }
		hit.run();
	}
	function clear(): void {
		clearTimeout(wait);
		text = ''; asked = ''; open = false;
		field?.focus();
	}
	function key(event: KeyboardEvent): void {
		if (event.isComposing) return;
		if (event.key === 'Enter') {
			event.preventDefault();
			now();
			pick(hits[at]);
		} else if (event.key === 'Escape') {
			if (!open && !text) return;
			event.preventDefault(); event.stopPropagation();
			if (open && asked) open = false; else clear();
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			now();
			if (!hits.length) return;
			event.preventDefault();
			chosen = hits[(at + (event.key === 'ArrowDown' ? 1 : at < 0 ? 0 : -1) + hits.length) % hits.length].id;
			requestAnimationFrame(() => list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
		}
	}
	function back(): void {
		onopen();
		if (text.trim()) { asked = text; open = true; }
	}
</script>

<div class="map-search" onfocusout={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) open = false; }} role="search">
	<label class="w-field w-field--chrome">
		<Icon name="search" size={16} />
		<input
			bind:this={field} bind:value={text} type="text" role="combobox" aria-expanded={sections.length > 0} aria-controls={`${id}-list`} aria-autocomplete="list"
			aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined} aria-label={$_('street_map.search')} placeholder={$_('street_map.search')}
			autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" maxlength="80" oninput={typed} onfocus={back} onkeydown={key} />
		{#if text}<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('street_map.clear_search')} onclick={clear}><Icon name="x" size={14} /></button>{/if}
	</label>
	{#if sections.length}
		<!-- The field keeps the focus: a row that is pressed must not take it, or the list would be gone before. -->
		<div class="found" role="presentation" onmousedown={(event) => event.preventDefault()}>
			{#if !found}<p role="status">{note}</p>{/if}
			<!-- It scrolls in here, inside the frame: where the frame itself scrolls over a map, Chromium leaves a black field under it. -->
			<div class="rows" bind:this={list} id={`${id}-list`} role="listbox" aria-label={$_('street_map.search')}>
				{#each sections as section (section.id)}
					<div role="group" aria-label={section.label}>
						<div class="w-kicker" role="presentation">{section.label}</div>
						{#each section.hits as hit (hit.id)}
							{@const here = hits.indexOf(hit)}
							<!-- The field owns the keyboard; the rows answer the pointer. -->
							<!-- svelte-ignore a11y_click_events_have_key_events -->
							<div id={`${id}-${here}`} class="row" role="option" tabindex="-1" aria-selected={here === at} onpointermove={() => { if (chosen !== hit.id && !hit.outside) chosen = hit.id; }} onclick={() => pick(hit)}>
								<Icon name={hit.icon} size={16} />
								<span class="name">{hit.title}</span>
								{#if hit.hint}<span class="hint">{hit.hint}</span>{/if}
							</div>
						{/each}
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<style>
	/* What it finds hangs under the whole bar it stands in. */
	.map-search {
		flex: 1;
		min-width: 0;
	}
	.w-field {
		border-color: transparent;
		background: transparent;
		padding-inline-end: 2px;
	}
	.found {
		position: absolute;
		inset-block-start: calc(100% + 8px);
		inset-inline: 0;
		z-index: 5;
		padding: 8px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-lift);
		box-shadow: var(--w-shadow);
	}
	.rows {
		max-height: min(440px, 55dvh);
		overflow: auto;
		overscroll-behavior: contain;
	}
	p {
		margin: 4px 8px 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.w-kicker {
		padding: 6px 8px 4px;
	}
	.row {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr) auto;
		align-items: center;
		gap: 10px;
		min-height: 36px;
		padding-inline: 8px;
		border-radius: var(--radius-md);
		font: var(--w-t-ui);
		cursor: pointer;
	}
	.row:hover,
	.row[aria-selected='true'] {
		background: var(--w-raise);
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.hint {
		max-width: 180px;
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (pointer: coarse) {
		.row {
			min-height: 44px;
		}
	}
	@media (forced-colors: active) {
		.row[aria-selected='true'] {
			outline: 2px solid Highlight;
		}
	}
</style>
