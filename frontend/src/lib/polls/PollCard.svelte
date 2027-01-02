<script lang="ts">
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/presenceIdentity';
	import { userLookup, getUserByIdentityId } from '$lib/userLookupStore';
	import { channelMessages } from '$lib/socket';
	import { addReaction, removeReaction } from '$lib/messageReactions';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { mediaUrl } from '$lib/mediaUrl';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import { readPoll, hasEnded } from './block';
	import { countVotes, myVotes, voteId } from './count';
	import { openPollMaker } from './make';

	let {
		source,
		channelId = '',
		messageId = '',
		authorId = '',
		canVote = false,
		quoted = false
	}: {
		source: string;
		channelId?: string;
		messageId?: string;
		authorId?: string;
		canVote?: boolean;
		quoted?: boolean;
	} = $props();

	const poll = $derived(readPoll(source));
	const live = $derived(($channelMessages[channelId] ?? []).find((message) => message.id === messageId));
	const reactions = $derived(live?.reactions);
	const lookup = $derived($userLookup);
	const me = $derived($currentUser);
	const lookupReady = $derived(lookup.byDbId.size > 0);
	const here = (id: string) =>
		!lookupReady ||
		Boolean(getUserByIdentityId(id, lookup) || (me && (id === me.id || id === `user-${me.dbUserId}`)));
	const tally = $derived(poll ? countVotes(poll, reactions, here) : null);
	const mine = $derived(tally ? myVotes(tally, me?.id ?? (me?.dbUserId != null ? `user-${me.dbUserId}` : null)) : []);
	const ended = $derived(poll ? hasEnded(poll) : false);
	let revealed = $state(false);
	const showBars = $derived(Boolean(revealed || mine.length || ended || quoted));
	const calm = prefersReducedMotion() || (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce');
	const own = $derived(Boolean(me && (authorId === me.id || authorId === `user-${me.dbUserId}` || live?.userId === me.id)));
	let namesFor = $state<number | null>(null);

	function whenEnds(iso: string): string {
		const at = new Date(iso);
		const now = new Date();
		const sameDay = at.toDateString() === now.toDateString();
		const tomorrow = new Date(now);
		tomorrow.setDate(now.getDate() + 1);
		const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
		if (sameDay) return $_('poll.ends_today', { values: { time } });
		if (at.toDateString() === tomorrow.toDateString()) return $_('poll.ends_tomorrow', { values: { time } });
		return $_('poll.ends_on', { values: { when: at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) } });
	}

	async function vote(index: number): Promise<void> {
		if (!poll || !canVote || ended || quoted || !channelId || !messageId) return;
		const id = voteId(index);
		if (mine.includes(index)) {
			await removeReaction(channelId, messageId, id);
			return;
		}
		if (poll.one) {
			for (const other of mine) await removeReaction(channelId, messageId, voteId(other));
		}
		await addReaction(channelId, messageId, id);
	}

	function names(index: number): string {
		if (!tally) return '';
		return tally.voters[index]
			.map((id) => getUserByIdentityId(id, lookup)?.username || $_('messages.unknown_user'))
			.join(', ');
	}

	function edit(): void {
		if (!poll || !channelId || !messageId) return;
		void openPollMaker({ channelId, poll, messageId, locked: Boolean(tally && tally.total > 0) });
	}
</script>

{#if poll && tally}
	<article class="poll" class:ended class:calm aria-label={poll.question}>
		<h3 class="poll__question">{poll.question}</h3>
		<p class="poll__seen">{$_('poll.who_sees')}</p>
		<div class="poll__answers" role={poll.one ? 'radiogroup' : 'group'} aria-label={poll.question}>
			{#each poll.answers as answer, index (index)}
				{@const count = tally.counts[index]}
				{@const share = tally.total ? Math.round((count / Math.max(tally.total, 1)) * 100) : 0}
				{@const picked = mine.includes(index)}
				{@const lead = ended && tally.leaders.includes(index)}
				<div class="poll__row" class:lead class:picked>
					{#if canVote && !ended && !quoted}
						<button
							type="button"
							class="poll__choice w-btn"
							class:picked
							role={poll.one ? 'radio' : 'checkbox'}
							aria-checked={picked}
							onclick={() => void vote(index)}
						>
							<span class="poll__mark" aria-hidden="true">{index + 1}</span>
							<span class="poll__answer">{answer}</span>
						</button>
					{:else}
						<div class="poll__choice poll__choice--still">
							<span class="poll__mark" aria-hidden="true">{index + 1}</span>
							<span class="poll__answer">{answer}</span>
						</div>
					{/if}
					{#if showBars}
						<div class="poll__bar" aria-hidden="true"><span style:width="{share}%"></span></div>
						<span class="poll__count">{count}</span>
					{/if}
					{#if showBars && tally.voters[index].length}
						<button type="button" class="poll__faces" aria-label={names(index)} onclick={() => (namesFor = namesFor === index ? null : index)}>
							{#each tally.voters[index].slice(0, 5) as id (id)}
								{@const person = getUserByIdentityId(id, lookup)}
								<span class="poll__face">
									{#if person?.profilePicture}
										<ProfileMedia src={mediaUrl(person.profilePicture)} alt="" decorative class="poll__pic" />
									{:else}
										<span class="poll__unknown">{(person?.username ?? '?').slice(0, 1)}</span>
									{/if}
								</span>
							{/each}
						</button>
						{#if namesFor === index}<p class="poll__names">{names(index)}</p>{/if}
					{/if}
				</div>
			{/each}
		</div>
		<p class="poll__foot">
			{#if !showBars}
				<span>{tally.total === 1 ? $_('poll.voted_one') : $_('poll.voted_many', { values: { n: tally.total } })}</span>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (revealed = true)}>{$_('poll.show_results')}</button>
			{:else}
				<span>{tally.total === 1 ? $_('poll.voted_one') : $_('poll.voted_many', { values: { n: tally.total } })}</span>
			{/if}
			{#if ended}
				<span class="poll__ended">{tally.leaders.length > 1 ? $_('poll.tie') : $_('poll.ended')}</span>
			{:else if poll.ends}
				<span>{whenEnds(poll.ends)}</span>
			{/if}
			{#if own && !ended && messageId}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={edit}>{$_('poll.change')}</button>
			{/if}
		</p>
	</article>
{/if}

<style>
	.poll {
		margin: 0.35rem 0 0.15rem;
		padding: 0.7rem 0.75rem 0.55rem;
		background: var(--w-lift);
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		box-shadow: var(--w-shadow-1);
		max-width: 28rem;
	}
	.poll__question {
		margin: 0;
		font: var(--w-t-title);
		color: var(--w-text);
	}
	.poll__seen {
		margin: 0.2rem 0 0.55rem;
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
	}
	.poll__answers { display: grid; gap: 0.4rem; }
	.poll__row { display: grid; grid-template-columns: 1fr auto; gap: 0.25rem 0.45rem; align-items: center; }
	.poll__choice {
		grid-column: 1 / -1;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		width: 100%;
		min-height: 44px;
		justify-content: flex-start;
		text-align: left;
		background: var(--w-raise);
		color: var(--w-text);
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		padding: 0.4rem 0.6rem;
	}
	.poll__choice.picked { outline: 2px solid var(--w-accent); outline-offset: 1px; }
	.poll__choice--still { cursor: default; }
	.poll__mark {
		flex: none;
		width: 1.4rem;
		font-family: var(--w-mono, ui-monospace, monospace);
		color: var(--w-mute);
	}
	.poll__answer { flex: 1; overflow-wrap: anywhere; }
	.poll__bar {
		grid-column: 1;
		height: 6px;
		background: var(--w-sink);
		border-radius: 99px;
		overflow: hidden;
	}
	.poll__bar span {
		display: block;
		height: 100%;
		background: var(--w-accent);
	}
	.poll:not(.calm) .poll__bar span { transition: width var(--w-dur-2) var(--w-ease); }
	.poll__count {
		font-family: var(--w-mono, ui-monospace, monospace);
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
	}
	.poll__faces {
		grid-column: 1 / -1;
		display: flex;
		gap: 0.15rem;
		background: none;
		border: 0;
		padding: 0;
		cursor: pointer;
	}
	.poll__face { display: inline-flex; }
	.poll__pic { width: 18px; height: 18px; border-radius: 50%; }
	.poll__unknown {
		width: 18px;
		height: 18px;
		border-radius: 50%;
		background: var(--w-sink);
		color: var(--w-mute);
		font-size: 11px;
		display: grid;
		place-items: center;
	}
	.poll__names, .poll__foot {
		margin: 0.15rem 0 0;
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
	}
	.poll__foot { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
	.poll__ended { color: var(--w-text); }
	.lead .poll__answer { font-weight: 600; }
	@media (max-width: 360px) {
		.poll { max-width: none; padding: 0.55rem; }
	}
</style>
