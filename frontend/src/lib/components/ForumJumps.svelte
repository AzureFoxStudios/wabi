<!-- Moves from the top of one post to the top of the next, so nobody scrolls down and up again to read an answer. -->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { ForumPost } from '$lib/forumStore';
	import { forumLanding, forumReadUpTo, markForumRead } from '$lib/forumRead';
	import Icon from './ui/Icon.svelte';
	import { isSeen } from '$lib/windowing/panelPages';

	interface Props {
		scroller: HTMLElement;
		threadId: string;
		starter: ForumPost;
		replies: ForumPost[];
		me: number | undefined;
		/** The reply above which "New" is written. */
		firstNew: string | null;
		onEnd: (() => void) | null;
	}
	let { scroller, threadId, starter, replies, me, firstNew = $bindable(), onEnd }: Props = $props();
	/** Air above a post, and how far off its top still counts as standing on it. */
	const AIR = 8, NEAR = 4;
	const account = $derived(me ?? 'guest');
	let seen = $state(Infinity);
	let atTop = $state(true);
	let waiting = $derived(replies.filter((reply) => reply.created_at_micros > seen && reply.author_user_id !== me));

	const posts = () => Array.from(scroller.querySelectorAll<HTMLElement>('[data-forum-post]'));
	/** The "New" line belongs to the post under it. */
	const topOf = (post: HTMLElement) => (post.previousElementSibling?.matches('.forum-new-line') ? post.previousElementSibling : post).getBoundingClientRect().top - scroller.getBoundingClientRect().top;
	const atEnd = () => scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
	function goTo(post: HTMLElement | undefined, smooth = true): void {
		if (!post) return;
		const calm = !smooth || matchMedia('(prefers-reduced-motion: reduce)').matches;
		scroller.scrollTo({ top: post.dataset.forumPost === starter.post_id ? 0 : scroller.scrollTop + topOf(post) - AIR, behavior: calm ? 'instant' : 'smooth' });
	}
	const named = (id: string) => posts().find((post) => post.dataset.forumPost === id);

	function look(): void {
		atTop = scroller.scrollTop < NEAR;
		const shown = new Set(posts().filter((post) => topOf(post) < scroller.clientHeight - 24).map((post) => post.dataset.forumPost));
		const newest = Math.max(...[starter, ...replies].filter((post) => shown.has(post.post_id)).map((post) => post.created_at_micros));
		if (!Number.isFinite(newest)) return;
		seen = Math.max(seen === Infinity ? 0 : seen, newest);
		if (isSeen(scroller)) markForumRead(account, threadId, newest);
	}
	function next(): void {
		const post = posts().find((one) => topOf(one) > AIR + NEAR);
		if (post && !atEnd()) goTo(post);
		else if (onEnd) onEnd();
	}
	const previous = () => goTo(posts().reverse().find((post) => topOf(post) < AIR - NEAR) ?? posts()[0]);

	onMount(() => {
		const landing = forumLanding(replies, forumReadUpTo(account, threadId), me);
		firstNew = landing?.isNew ? landing.postId : null;
		void tick().then(() => {
			goTo(landing ? named(landing.postId) : undefined, false);
			look();
		});
		scroller.addEventListener('scroll', look, { passive: true });
		document.addEventListener('visibilitychange', look);
		return () => {
			scroller.removeEventListener('scroll', look);
			document.removeEventListener('visibilitychange', look);
		};
	});
	$effect(() => {
		replies;
		if (seen !== Infinity) void tick().then(look);
	});
</script>

<div class="jumps">
	<div class="jumps__keys">
		{#if waiting.length}
			<button type="button" class="w-btn w-btn--sm" onclick={() => goTo(named(waiting[0].post_id))}>{$_('forum.jump_new', { values: { n: waiting.length } })}</button>
		{/if}
		<button type="button" class="w-ibtn" disabled={atTop} aria-label={$_('forum.jump_previous')} title={$_('forum.jump_previous')} onclick={previous}><Icon name="chevUp" /></button>
		<button type="button" class="w-ibtn" aria-label={$_('forum.jump_next')} title={$_('forum.jump_next')} onclick={next}><Icon name="chevDown" /></button>
	</div>
</div>

<style>
	.jumps {
		position: relative;
		z-index: 1;
		flex: none;
		height: 0;
	}
	.jumps__keys {
		position: absolute;
		right: 20px;
		bottom: 12px;
		display: flex;
		align-items: center;
		gap: 2px;
		padding: 2px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-lift);
		box-shadow: var(--w-shadow-1);
	}
</style>
