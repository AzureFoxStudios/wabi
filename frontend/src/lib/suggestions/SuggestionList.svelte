<script lang="ts">
	import { tick } from 'svelte';
	import { followField } from './placement';
	import EmojiPicture from '$lib/components/emoji/EmojiPicture.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import { consumeKey, popupPlacement, revealOption, suggestionKey, type SuggestionKind, type SuggestionRow } from './navigation';

	// The provider owns the data and the edit. A list owns one field's focus and navigation.
	interface Props {
		field: HTMLElement;
		items: SuggestionRow[];
		kind?: SuggestionKind;
		label: string;
		controlsId?: string;
		anchor?: () => DOMRect | null;
		onpick: (index: number) => void;
		onclose: () => void;
		tab?: boolean;
		empty?: string;
	}
	let { field, items, kind = 'value', label, controlsId, anchor, onpick, onclose, empty, tab = true }: Props = $props();
	const uid = $props.id();
	const id = $derived(controlsId ?? uid);
	let list = $state<HTMLDivElement>();
	let selected = $state<string>();
	const active = $derived(Math.max(0, items.findIndex(row => row.key === selected)));
	const optionId = (index: number) => id + '-' + index;
	const rowClass = $derived(kind === 'mention' ? 'mention-suggestion' : kind === 'emoji' ? 'emoji-suggestion' : '');

	export function handleKey(event: KeyboardEvent): boolean {
		const action = suggestionKey(event, items.length, active, tab);
		if (!action) return false;
		consumeKey(event);
		if (action === 'close') onclose();
		else if (action === 'accept') onpick(active);
		else {
			selected = items[action.move].key;
			void tick().then(() => {
				const row = list?.children[active];
				if (list && row instanceof HTMLElement) revealOption(list, row);
			});
		}
		return true;
	}

	$effect(() => {
		const host = field;
		const attrs = ['aria-controls', 'aria-autocomplete', 'aria-activedescendant', 'aria-expanded'];
		const before = attrs.map(name => host.getAttribute(name));
		host.setAttribute('aria-controls', id);
		host.setAttribute('aria-autocomplete', 'list');
		if (host.getAttribute('role') === 'combobox') host.setAttribute('aria-expanded', 'true');
		return () => attrs.forEach((name, i) => {
			const value = before[i];
			if (value === null) host.removeAttribute(name);
			else host.setAttribute(name, value);
		});
	});
	$effect(() => {
		if (items.length) field.setAttribute('aria-activedescendant', optionId(active));
		else field.removeAttribute('aria-activedescendant');
	});

	let reposition: (() => void) | undefined;
	$effect(() => {
		// CodeMirror's caret can change line without resizing its editor.
		void items;
		reposition?.();
	});
	function position(node: HTMLElement) {
		const host = field;
		const position = followField(node, host, viewport => {
			const rect = anchor?.() ?? host.getBoundingClientRect();
			const { down, edge, width, height, left } = popupPlacement(rect, viewport);
			node.style.width = width + 'px';
			node.style.left = left + 'px';
			node.style.top = down ? edge + 'px' : 'auto';
			node.style.bottom = down ? 'auto' : (window.innerHeight - edge) + 'px';
			node.style.maxHeight = height + 'px';
		});
		const outside = (e: Event) => {
			if (!node.contains(e.target as Node) && !host.contains(e.target as Node)) onclose();
		};
		reposition = position.update;
		document.addEventListener('pointerdown', outside, true);
		document.addEventListener('focusin', outside, true);
		return () => {
			reposition = undefined;
			position.destroy();
			document.removeEventListener('pointerdown', outside, true);
			document.removeEventListener('focusin', outside, true);
		};
	}

	// A changed request starts at the first row. A provider adding rows to the same
	// request (e.g. more rooms answering) keeps the highlighted key.
	export function reset() {
		selected = undefined;
		if (list) list.scrollTop = 0;
	}
</script>

<div class="suggestions" class:command-palette={kind === 'command'} class:emoji-suggestions={kind === 'emoji'}
	class:mention-suggestions={kind === 'mention'} {id} bind:this={list} role="listbox" aria-label={label}
	popover="manual" {@attach position}>
	{#each items as item, index (item.key)}
		<button type="button" role="option" class={rowClass} class:selected={active === index} id={optionId(index)}
			tabindex="-1" aria-selected={active === index}
			onmousedown={event => event.preventDefault()}
			onpointermove={event => { if (event.pointerType === 'mouse' && (event.movementX || event.movementY)) selected = item.key; }}
			onclick={() => onpick(index)}>
			{#if item.character}<span class="glyph" aria-hidden="true">{item.character}</span>
			{:else if item.bot}<span class="glyph face" aria-hidden="true">{#if item.bot.picture}<img src={mediaUrl(item.bot.picture)} alt="" />{:else}{item.bot.name.charAt(0).toUpperCase()}{/if}</span>
			{:else if item.emoji}<span class="glyph"><EmojiPicture emoji={item.emoji} /></span>{/if}
			<span class="copy">
				<span class="mention-label">{item.label}</span>
				{#if item.detail}<span class="mention-detail">{item.detail}</span>{/if}
			</span>
			{#if item.hint}<span class="mention-kind">{item.hint}</span>{/if}
		</button>
	{:else}
		<div class="empty" role="option" aria-selected="false" aria-disabled="true">{empty}</div>
	{/each}
</div>

<style>
	.suggestions {
		position: fixed;
		inset: auto;
		z-index: var(--z-popout);
		box-sizing: border-box;
		margin: 0;
		padding: 5px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
		color: var(--w-text);
		box-shadow: var(--w-shadow);
		overflow: hidden auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
	}
	:global(:root[data-mode='light']) .suggestions { background: var(--w-lift); }
	.empty { padding: 8px; color: var(--w-mute); font: var(--w-t-ui); }
	button {
		display: flex;
		width: 100%;
		min-height: 40px;
		box-sizing: border-box;
		align-items: center;
		gap: 10px;
		padding: 6px 10px;
		border: 0;
		border-radius: var(--radius-inner);
		background: none;
		color: var(--w-text);
		text-align: start;
		font: var(--w-t-ui);
		cursor: pointer;
	}
	button:hover, button.selected { background: var(--w-raise); }
	:global(:root[data-char='contrast']) button:is(:hover, .selected) { box-shadow: inset 0 0 0 1px var(--w-line-strong); }
	.glyph { --picture-size: 24px; flex: none; width: 24px; height: 24px; object-fit: contain; font-size: 20px; line-height: 24px; text-align: center; }
	.face { overflow: hidden; border-radius: 50%; background: var(--w-raise); font: var(--w-t-caption); line-height: 24px; }
	.face img { display: block; width: 100%; height: 100%; object-fit: cover; }
	.copy { flex: 1; min-width: 0; }
	.mention-label, .mention-detail, .mention-kind { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.mention-label { font: var(--w-t-label); }
	.mention-detail { color: var(--w-mute); font: var(--w-t-small); }
	.mention-kind { max-width: 38%; font: var(--w-t-caption); color: var(--w-mute); }
	.selected .mention-kind { color: var(--w-sig); }
	@media (pointer: coarse), (max-width: 599px) { button { min-height: 44px; } }
</style>
