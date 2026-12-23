<script lang="ts">
	/**
	 * In the "AI space" / "Human space" popover: the AI accounts of the room and whose each one is.
	 * `bots` comes with the notice; `list` says whose they are and may be missing on an older server.
	 */
	import { _ } from '$lib/i18n';
	import type { AiBot } from '$lib/aiSpaceChoice';
	import { whoseAi, type RoomAiAccounts } from '$lib/roomAiAccounts';
	import { revealHidden } from '$lib/nameMarks';

	let { bots, shutOut, list }: { bots: AiBot[]; shutOut: boolean; list: RoomAiAccounts | undefined } = $props();
	const uid = $props.id();
	const rows = $derived(bots.map((bot) => {
		const account = list?.accounts.find((entry) => entry.id === bot.userId);
		// Only what the server clearly could not tell is said to be unknown.
		return { id: bot.userId, name: revealHidden(bot.username), whose: whoseAi($_, account) ?? (account ? $_('room_ai.whose_unknown') : null) };
	}));
</script>

<div class="room-ais">
	<p id="{uid}-title">{$_(shutOut ? 'room_ai.list_out' : 'room_ai.list_in')}</p>
	<ul aria-labelledby="{uid}-title">
		{#each rows as row (row.id)}
			<li><strong><bdi>{row.name}</bdi></strong>{#if row.whose}<span>{row.whose}</span>{/if}</li>
		{/each}
	</ul>
	{#if list?.state === 'unknown'}<p role="status">{$_('room_ai.whose_failed')}</p>{/if}
</div>

<style>
	.room-ais { display: grid; gap: 4px; margin-top: 10px; font: var(--w-t-small); }
	p { margin: 0; color: var(--w-mute); }
	ul { max-height: 40dvh; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
	li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 12px; padding: 6px 0; border-top: var(--w-bw) solid var(--w-line); }
	strong, span { min-width: 0; overflow-wrap: anywhere; }
	strong { color: var(--w-text); font: var(--w-t-label); }
	span { color: var(--w-mute); }
</style>
