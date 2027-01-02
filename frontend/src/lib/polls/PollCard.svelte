<script lang="ts">
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/presenceIdentity';
	import { serverMembers } from '$lib/presenceIdentity';
	import { userLookup, getUserByIdentityId, getCurrentReactionIdentityIds } from '$lib/userLookupStore';
	import { channelMessages } from '$lib/socket';
	import { connected } from '$lib/socketConnectionState';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { mediaUrl } from '$lib/mediaUrl';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import { hasEnded, pollIn, readPoll, storedMessageId } from './block';
	import { followEnd } from './clock';
	import { countVotes, countVoter, picksOf, signsOf, votesOf, withVotes } from './count';
	import { openPollMaker } from './make';
	import { rowOfPoll, type PollLive } from './place.svelte';
	import { openVotes, pressVote } from './votes';

	let {
		source,
		live,
		quoted = false
	}: {
		source: string;
		live: PollLive;
		quoted?: boolean;
	} = $props();

	const poll = $derived(readPoll(source));
	// From whichever view holds the message. Without it nobody knows the votes: in the Reader, or since it was deleted.
	const row = $derived(rowOfPoll($channelMessages, live));
	const messageId = $derived(row?.id ?? live.messageId);
	const ready = $derived(Boolean(row) && storedMessageId(messageId));
	const lookup = $derived($userLookup);
	const me = $derived($currentUser);
	const myIds = $derived(getCurrentReactionIdentityIds(me));
	const membersReady = $derived($serverMembers.length > 0);
	const here = (id: string) => countVoter(membersReady, Boolean(getUserByIdentityId(id, lookup)), myIds.includes(id));
	/** What this person pressed counts at once; the server may not show it yet. */
	const wanted = $derived($openVotes[messageId]);
	const votes = $derived(votesOf(signsOf(row?.reactions, myIds), wanted));
	const tally = $derived(poll ? countVotes(poll, wanted ? withVotes(row?.reactions, myIds, votes) : row?.reactions, here) : null);
	const mine = $derived(poll ? picksOf(poll, votes) : []);
	let now = $state(Date.now());
	$effect(() => {
		now = Date.now();
		return followEnd(poll?.ends ?? null, (at) => (now = at));
	});
	const ended = $derived(poll ? hasEnded(poll, now) : false);
	let revealed = $state(false);
	const counts = $derived(Boolean(!quoted && live.first && row));
	const voting = $derived(Boolean(live.canVote && counts && ready && !ended));
	const showBars = $derived(Boolean(counts && (revealed || mine.length || ended)));
	const calm = prefersReducedMotion() || (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce');
	const own = $derived(Boolean(me && (live.authorId === me.id || live.authorId === `user-${me.dbUserId}` || row?.userId === me.id)));
	let namesFor = $state<number | null>(null);
	const groupHint = $derived(poll ? (poll.one ? $_('poll.pick_one') : $_('poll.pick_several')) : '');

	function whenEnds(iso: string): string {
		const at = new Date(iso);
		const today = new Date(now);
		const sameDay = at.toDateString() === today.toDateString();
		const tomorrow = new Date(today);
		tomorrow.setDate(today.getDate() + 1);
		const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
		if (sameDay) return $_('poll.ends_today', { values: { time } });
		if (at.toDateString() === tomorrow.toDateString()) return $_('poll.ends_tomorrow', { values: { time } });
		return $_('poll.ends_on', { values: { when: at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) } });
	}

	function vote(index: number): void {
		if (voting) pressVote(live.channelId, messageId, index);
	}

	function names(index: number): string {
		if (!tally) return '';
		return tally.voters[index]
			.map((id) => getUserByIdentityId(id, lookup)?.username || $_('messages.unknown_user'))
			.join(', ');
	}

	function edit(): void {
		// Its own words, not the ones this person's word filter covers here: those would be saved.
		const stored = pollIn(row?.text ?? '');
		if (stored && live.channelId && ready) void openPollMaker({ channelId: live.channelId, poll: stored, messageId });
	}
</script>

{#if poll && tally}
	<article class="poll" class:ended class:calm aria-label={poll.question}>
		<h3 class="poll__question">{poll.question}</h3>
		{#if counts}<div class="poll__seen">{$_('poll.who_sees')}</div>{/if}
		<div class="poll__hint" id="poll-hint-{messageId}">{groupHint}</div>
		<div class="poll__answers" role="group" aria-label={poll.question} aria-describedby="poll-hint-{messageId}">
			{#each poll.answers as answer, index (index)}
				{@const count = tally.counts[index]}
				{@const share = tally.total ? Math.round((count / Math.max(tally.total, 1)) * 100) : 0}
				{@const picked = mine.includes(index)}
				{@const lead = ended && tally.leaders.includes(index)}
				<div class="poll__row" class:lead class:picked>
					{#if voting}
						<button
							type="button"
							class="poll__choice w-btn"
							class:picked
							aria-pressed={picked}
							onclick={() => vote(index)}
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
						{#if namesFor === index}<div class="poll__names">{names(index)}</div>{/if}
					{/if}
				</div>
			{/each}
		</div>
		{#if wanted && !$connected}<div class="poll__waits" role="status">{$_('poll.waits')}</div>{/if}
		{#if !quoted && live.first && (counts || poll.ends)}
			<div class="poll__foot">
				{#if counts}<span>{tally.total === 1 ? $_('poll.voted_one') : $_('poll.voted_many', { values: { n: tally.total } })}</span>{/if}
				{#if counts && !showBars}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (revealed = true)}>{$_('poll.show_results')}</button>{/if}
				{#if ended}
					<span class="poll__ended">{tally.leaders.length > 1 ? $_('poll.tie') : $_('poll.ended')}</span>
				{:else if poll.ends}
					<span>{whenEnds(poll.ends)}</span>
				{/if}
				{#if own && !ended && ready}
					<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={edit}>{$_('poll.change')}</button>
				{/if}
			</div>
		{/if}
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
	/* No <p> in here: in a message the chat's own style for paragraphs would win. */
	.poll__seen, .poll__hint {
		color: var(--w-mute);
		font-size: calc(12px * var(--w-fs));
		line-height: 1.5;
	}
	.poll__hint { margin-bottom: 0.5rem; }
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
	.poll__face :global(img), .poll__face :global(canvas) { width: 20px; height: 20px; border-radius: 50%; }
	.poll__unknown {
		width: 20px;
		height: 20px;
		border-radius: 50%;
		background: color-mix(in srgb, var(--w-text) 16%, var(--w-lift));
		border: var(--w-bw) solid var(--w-line);
		color: var(--w-text);
		font: 600 11px/1 var(--w-sans, sans-serif);
		display: grid;
		place-items: center;
	}
	.poll__names, .poll__foot, .poll__waits {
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
