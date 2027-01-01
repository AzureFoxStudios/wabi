<!-- Offers a card to somebody else, with what is done and what is left. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { keepForm, mayDiscard } from '$lib/business/projectDrafts.svelte';
	import { offerCard, type Offer } from '$lib/business/projectWorkroom';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	type Option = { value: string; label: string };
	let { channelId, cards, people, saving, onsend, oncancel }: {
		channelId: string; cards: Option[]; people: Option[]; saving: boolean;
		onsend: (send: () => Promise<unknown>) => void; oncancel: () => void;
	} = $props();
	const id = $props.id();
	const words = $state({ offered: '', toUser: '', done: '', left: '' });
	const draft = untrack(() => keepForm(channelId, 'offer', words, { arrived: oncancel }));
	const ready = $derived(!saving && cards.some((card) => card.value === words.offered) && !!words.left.trim());
	function send(): void {
		if (!ready) return;
		const offer: Offer = { taskId: words.offered, ...(words.toUser ? { toUserId: Number(words.toUser) } : {}), done: words.done.trim(), left: words.left.trim() };
		onsend(() => draft.send({ what: 'offer', offer }, ({ operationId, correct }) => offerCard(channelId, { operationId, ...offer }, correct)));
	}
	async function cancel(): Promise<void> {
		if (!(await mayDiscard(draft.written))) return;
		draft.settle();
		oncancel();
	}
</script>

<form class="offer-form" inert={saving} aria-label={$_('pflow.wr_offer')} onsubmit={(event) => { event.preventDefault(); send(); }}>
	<Select label={$_('pflow.wr_card')} heading={$_('pflow.wr_card')} options={cards} placeholder={$_('pflow.wr_pick')} bind:value={words.offered} />
	<Select label={$_('pflow.wr_to')} heading={$_('pflow.wr_to')} options={people} bind:value={words.toUser} />
	<div><label class="w-label" for="{id}-done">{$_('pflow.wr_done')}</label><textarea id="{id}-done" class="w-field" rows="2" maxlength="2000" bind:value={words.done}></textarea></div>
	<div><label class="w-label" for="{id}-left">{$_('pflow.wr_left')}</label><textarea id="{id}-left" class="w-field" rows="2" maxlength="2000" required bind:value={words.left}></textarea></div>
	<footer><button type="submit" class="w-btn w-btn--primary" disabled={!ready}>{$_('pflow.wr_send')}</button><button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void cancel()}>{$_('common.cancel')}</button>{#if draft.written}<DraftNote kept={draft.kept} />{/if}</footer>
</form>

<style>
	.offer-form { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; padding: 8px 0 16px; }
	.offer-form > div { display: flex; flex-direction: column; width: 100%; }
	textarea.w-field { font: var(--w-t-ui); }
	footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
