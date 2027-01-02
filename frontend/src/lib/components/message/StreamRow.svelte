<!--
	One row between the messages that is not a message: no reactions, no reply, no unread count.
	Its time stands in the messages' own time column; a line says who did what, and under it lies what they did it to.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { currentLocale } from '$lib/i18n';
	import { inkFor } from '$lib/theme/identity';
	import { localDayKey } from './streamMarks';

	let { kind, at, who, rest = '', does, label, nameOf, colorOf, children }: {
		kind: string;
		/** In milliseconds. */
		at: number;
		who: number[];
		/** People who are not named: "28 others". */
		rest?: string;
		does: string;
		label?: string;
		nameOf: (id: number) => string;
		colorOf: (id: number) => string | null;
		children: Snippet;
	} = $props();

	const when = $derived.by(() => {
		const today = localDayKey(at) === localDayKey(Date.now());
		return new Intl.DateTimeFormat($currentLocale || undefined, {
			hour: 'numeric', minute: '2-digit', ...(today ? {} : { day: 'numeric', month: 'short' })
		}).format(at);
	});
	/** "Eva, Finn and 28 others", as each language writes a list. The people keep their own color in it. */
	const parts = $derived.by(() => {
		const names = [...who.map(nameOf), ...(rest ? [rest] : [])];
		let turn = 0;
		return new Intl.ListFormat($currentLocale || undefined, { type: 'conjunction' }).formatToParts(names)
			.map((part) => ({ text: part.value, id: part.type === 'element' ? who[turn++] : undefined }));
	});
</script>

<section class="stream-row {kind}" aria-label={label ?? `${parts.map((part) => part.text).join('')} ${does}`}>
	<p class="head">
		<time datetime={new Date(at).toISOString()}>{when}</time>
		<span>{#each parts as part, index (index)}{#if part.id !== undefined}<strong style={$inkFor(colorOf(part.id))}>{part.text}</strong>{:else}{part.text}{/if}{/each}
		{does}</span>
	</p>
	{@render children()}
</section>

<style>
	.stream-row { position:relative; box-sizing:border-box; flex:none; max-width:var(--stream-page); margin:18px 0 0; padding-left:var(--stream-text-x); }
	.head { margin:0; font:var(--w-t-ui); color:var(--w-mute); overflow-wrap:anywhere; }
	.head strong { font-weight:600; color:var(--ink, var(--w-text)); }
	/* In the messages' own time column. */
	.head time {
		position:absolute; left:0; width:var(--stream-time); text-align:end; white-space:nowrap;
		font:var(--w-t-micro); line-height:inherit; font-variant-numeric:tabular-nums; color:var(--w-faint);
	}
	:global(:where(.messages-pane[data-below~='560'])) .stream-row { max-width:none; }
	:global(:where(.messages-pane[data-below~='560'])) .head time { position:static; margin-inline-end:4px; }
</style>
