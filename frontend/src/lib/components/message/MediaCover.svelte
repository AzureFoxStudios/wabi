<script lang="ts">
	import { tick } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { _ } from '$lib/i18n';

	/**
	 * What stands in the place of a covered picture or film of a message. The picture itself is not in the
	 * page, so the browser has nothing to load until somebody presses. The list hears the press and opens
	 * it by its name (`data-covers`, MessageList.svelte).
	 */
	let { covers, width, ratio, word = true, class: kind = '', emotes, inert = false, oncontextmenu }: {
		/** The name of this cover, as `isCovered` knows it. */
		covers: string;
		/** The room it takes, as the picture will. Without it, the cover fills what it stands in. */
		width?: string;
		ratio?: string;
		/** false for one that is too small for a word. */
		word?: boolean;
		class?: string;
		/** As on the picture: how large an emote is that stands alone (styles/stream.css). */
		emotes?: number;
		/** Under the "+3" of a longer list. That one is pressed first. */
		inert?: boolean;
		oncontextmenu?: (event: MouseEvent) => void;
	} = $props();

	/** The cover goes when it opens, and the keyboard goes on with what came in its place. */
	async function press(event: KeyboardEvent) {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		const cover = event.currentTarget as HTMLElement;
		const place = cover.parentElement, message = cover.closest('.message-content');
		cover.click();
		await tick();
		if (cover.isConnected) return;
		// One from another server asks first, and that question may stand where all files of the message stood.
		if (!place?.isConnected) return message?.querySelector<HTMLElement>('.remote-media-gate__load')?.focus();
		// An encrypted picture takes a moment to open. Its place is there at once.
		const opened = place.querySelector<HTMLElement>(`[data-covers="${CSS.escape(covers)}"]`) ?? place.querySelector<HTMLElement>('.remote-media-gate__load') ?? place;
		// A film takes the keyboard by itself, and keeps its place in the order.
		if (!opened.matches('video[controls], button, a[href], [tabindex]')) opened.tabIndex = -1;
		opened.focus();
	}
</script>

<button
	type="button"
	class="media-cover spoiler {kind}"
	class:fills={!width && !kind}
	data-spoiler="true"
	data-covers={covers}
	data-emotes={emotes}
	style:width
	style:aspect-ratio={ratio}
	title={$_('gallery.show_spoiler')}
	aria-label={$_('gallery.show_spoiler')}
	onkeydown={press}
	{inert}
	{oncontextmenu}
>
	<span><Icon name="eyeOff" size={20} />{#if word}{$_('gallery.spoiler')}{/if}</span>
</button>

<style>
	/* A plain plate. The rules for hidden words (ml-spoiler.css) would hide the sign and the word on it. */
	.media-cover.spoiler {
		display: block;
		box-sizing: border-box;
		min-width: 44px;
		max-width: 100%;
		min-height: 44px;
		padding: 0;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		background: var(--w-sink);
		color: var(--w-mute);
		font: var(--w-t-ui);
		cursor: pointer;
	}
	.media-cover.fills {
		flex: 1;
		width: 100%;
		border: 0;
		border-radius: 0;
	}
	.media-cover.spoiler :global(*) {
		visibility: visible;
	}
	.media-cover span {
		display: grid;
		justify-items: center;
		gap: 6px;
	}
	.media-cover.spoiler:hover {
		color: var(--w-text);
	}
	.media-cover:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
</style>
