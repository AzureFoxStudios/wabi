<script lang="ts">
	/** The awards on a post, with who gave each one and why, and the form to give one. */
	import { onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { forumAuthors } from '$lib/forumIdentity';
	import { MAX_AWARD_WHY, type ForumAward } from '$lib/forumExtras';
	import { confirmAction } from '$lib/confirm';
	import Icon from './ui/Icon.svelte';

	export let awards: ForumAward[];
	/** The form is open. */
	export let giving = false;
	export let to: string;
	export let left = 0;
	/** Null when it worked, else the server's reason. */
	export let onGive: (why: string) => Promise<string | null>;
	export let onTakeOff: (award: ForumAward) => Promise<string | null>;
	export let draftSurface = 'center';
	export let postId: string;

	let why = '';
	let busy = false;
	let refused = '';
	let field: HTMLInputElement | null = null;
	let mounted = false;
	onMount(() => { mounted = true; });
	$: if (mounted && giving) void tick().then(() => field?.focus());
	$: giver = (award: ForumAward) => $forumAuthors.get(award.givenBy)?.username ?? $_('forum_channel.member_number', { values: { id: award.givenBy } });

	function close() {
		giving = false;
		refused = '';
	}

	async function give() {
		if (busy || !why.trim()) return;
		busy = true;
		refused = (await onGive(why.trim())) ?? '';
		busy = false;
		if (refused) return;
		why = '';
		giving = false;
	}

	async function takeOff(award: ForumAward) {
		if (busy || !(await confirmAction({ title: $_('forum_awards.take_off_title'), body: $_('forum_awards.take_off_body'), confirm: $_('forum_awards.take_off'), danger: true }))) return;
		busy = true;
		refused = (await onTakeOff(award)) ?? '';
		busy = false;
	}
</script>

{#if awards.length > 0}
	<ul class="forum-awards" aria-label={$_('forum_awards.on_post')}>
		{#each awards as award (award.id)}
			<li>
				<Icon name="award" size={18} />
				<span class="forum-award-text"><span class="forum-award-why">{award.why}</span> <span class="forum-award-from">{$_('forum_awards.from', { values: { name: giver(award) } })}</span></span>
				{#if award.canRemove}<button type="button" class="w-ibtn" aria-label={$_('forum_awards.take_off_from', { values: { name: giver(award) } })} disabled={busy} on:click={() => void takeOff(award)}><Icon name="x" size={14} /></button>{/if}
			</li>
		{/each}
	</ul>
{/if}
{#if giving}
	<form class="forum-award-form" on:submit|preventDefault={() => void give()}>
		<label for="forum-award-{draftSurface}-{postId}">{$_('forum_awards.why', { values: { name: to } })}</label>
		<div>
			<input
				id="forum-award-{draftSurface}-{postId}"
				class="w-field"
				maxlength={MAX_AWARD_WHY}
				placeholder={$_('forum_awards.why_placeholder')}
				bind:this={field}
				bind:value={why}
				disabled={busy}
				on:keydown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } }}
			/>
			<button type="submit" class="w-btn w-btn--primary" aria-busy={busy} disabled={busy || !why.trim()}>{$_('forum_awards.give')}</button>
			<button type="button" class="w-btn w-btn--quiet" disabled={busy} on:click={close}>{$_('common.cancel')}</button>
		</div>
		<p class="forum-label-hint">{$_('forum_awards.left', { values: { count: left } })}</p>
	</form>
{/if}
{#if refused}<p class="w-field-error" role="alert"><Icon name="alert" size={14} />{refused}</p>{/if}
