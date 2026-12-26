<!--
	The @, #, ^ and :emoji lists for a plain text field that keeps only text, such as a forum post.
	The list lies over the page, so a field that scrolls or clips does not cut it off.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { suggestStandardEmoji, standardEmoji } from '$lib/emojiShortcodes';
	import { currentUser } from '$lib/presenceIdentity';
	import { loadReferences } from '$lib/referenceSources';
	import { referenceText } from '$lib/referenceText';
	import { getServerUrl } from '$lib/serverUrl';
	import { serverMembers, users } from '$lib/socket';
	import type { Emoji } from '$lib/socket-types';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import EmojiSuggestions from './chat/EmojiSuggestions.svelte';
	import MentionSuggestions from './chat/MentionSuggestions.svelte';
	import { computeMentionSuggestions, mentionDirectory, referenceSectionsNeeded } from './chat/mentionSuggestions';
	import type { MentionSuggestion } from './chat/types';
	import type { User } from '$lib/socket';

	let { field, value = $bindable() }: { field: HTMLTextAreaElement | null; value: string } = $props();

	let items = $state<MentionSuggestion[]>([]);
	let emoji = $state<Emoji[]>([]);
	let selected = $state(0);
	let start = -1;

	const caret = () => field?.selectionStart ?? value.length;
	const count = () => items.length || emoji.length;
	export function close(): void { items = []; emoji = []; selected = 0; }

	function show(): void {
		const at = caret(), text = value.slice(0, at);
		const chosen = items[selected]?.key;
		const result = computeMentionSuggestions(value, at, mentionDirectory(listedMembers($serverMembers as User[]), $users as User[]), $currentUser?.id);
		items = result.show ? result.suggestions.filter((item) => item.kind !== 'game') : [];
		start = result.tokenStart;
		const name = items.length ? null : /(?:^|[\s(])(:([a-zA-Z0-9_+-]{2,}))$/.exec(text);
		emoji = name ? (suggestStandardEmoji(name[2], 8) as unknown as Emoji[]) : [];
		if (name) start = at - name[1].length;
		selected = Math.max(0, items.findIndex((item) => item.key === chosen));
	}

	/** Call it after each change of the text. */
	export function update(): void {
		show();
		const needed = referenceSectionsNeeded(value.slice(0, caret()));
		if (needed.length) void loadReferences(needed, () => {
			if (field && document.activeElement === field && referenceSectionsNeeded(value.slice(0, caret())).length) show();
		});
	}

	async function put(text: string, more = false): Promise<void> {
		const at = caret();
		value = `${value.slice(0, start)}${text}${value.slice(at)}`;
		const end = start + text.length;
		close();
		await tick();
		field?.focus();
		field?.setSelectionRange(end, end);
		if (more) update();
	}
	const apply = (index: number) => {
		const item = items[index];
		if (item) return put(referenceText(item, getServerUrl() || location.origin), item.kind === 'reference_menu');
	};
	const applyEmoji = (index: number) => {
		const character = emoji[index] && standardEmoji(emoji[index].name);
		if (character) return put(`${character} `);
	};

	/** Next to the field, on the side with more room. */
	function overPage(node: HTMLElement) {
		const place = () => {
			if (!field) return;
			const box = field.getBoundingClientRect(), below = window.innerHeight - box.bottom, down = below > box.top;
			node.style.left = `${box.left}px`;
			node.style.width = `${box.width}px`;
			node.style.top = down ? `${box.bottom + 8}px` : 'auto';
			node.style.bottom = down ? 'auto' : `${window.innerHeight - box.top + 8}px`;
			node.style.setProperty('--room', `${Math.max(80, (down ? below : box.top) - 16)}px`);
		};
		const moved = (event: Event) => { if (!(event.target instanceof Node && node.contains(event.target))) place(); };
		node.showPopover?.();
		place();
		const size = new ResizeObserver(place);
		if (field) size.observe(field);
		window.addEventListener('scroll', moved, true);
		window.addEventListener('resize', place);
		return () => { size.disconnect(); window.removeEventListener('scroll', moved, true); window.removeEventListener('resize', place); };
	}

	/** True when the key was for the list. */
	export function handleKey(event: KeyboardEvent): boolean {
		if (!count() || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return false;
		if (event.key === 'ArrowDown') selected = (selected + 1) % count();
		else if (event.key === 'ArrowUp') selected = (selected - 1 + count()) % count();
		else if (event.key === 'Escape') close();
		else if (event.key === 'Tab' && !event.shiftKey || event.key === 'Enter' && items.length && !event.shiftKey) void (items.length ? apply(selected) : applyEmoji(selected));
		else return false;
		event.preventDefault();
		event.stopPropagation();
		return true;
	}
</script>

{#if count()}
	<div class="suggestion-anchor" popover="manual" {@attach overPage}>
		{#if items.length}<MentionSuggestions suggestions={items} selectedIndex={selected} onApply={apply} />
		{:else}<EmojiSuggestions suggestions={emoji} selectedIndex={selected} onApply={applyEmoji} />{/if}
	</div>
{/if}
