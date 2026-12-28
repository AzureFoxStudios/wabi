<!-- A forum post or a wiki page in the conversation. Pressing it opens it. -->
<script lang="ts">
	import { onDestroy, tick, untrack } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { localDayKey } from '$lib/components/message/streamMarks';
	import { _ } from '$lib/i18n';
	import { navigateToRef } from '$lib/navigateToRef';
	import { inkFor } from '$lib/theme/identity';
	import { excerpt } from './excerpt';
	import type { Change, NewsPost } from './news';
	import Outline from './Outline.svelte';
	import { lastDone, type StreamEntry } from './place';
	import { createPlayer, firstTime, movesNow } from './play';
	import { roll } from './roll';
	import { Scene } from './scene';

	let { entry, change, channelId, nameOf, colorOf }: {
		entry: Extract<StreamEntry, { kind: 'post' | 'page' }>;
		/** What just happened to it. */
		change?: Change;
		channelId: string;
		nameOf: (id: number) => string;
		colorOf: (id: number) => string | null;
	} = $props();

	const post = $derived(entry.kind === 'post' ? entry.post : null);
	const page = $derived(entry.kind === 'page' ? entry.page : null);
	const thing = $derived(entry.kind === 'post' ? entry.post : entry.page);
	const words = $derived(excerpt(thing));

	/** What happened last, in a word. What is new is so for a day. */
	const mark = $derived.by((): { icon: IconName; word: string; tone?: 'new' | 'ok' } | null => {
		if (post?.solved) return { icon: 'check', word: $_('project_news.solved'), tone: 'ok' };
		const { what } = lastDone(thing);
		if (what === 'edit') {
			const times = page?.edits ?? 1;
			return { icon: 'pencil', word: times > 1 ? $_('project_news.edited_times', { values: { n: times } }) : $_('project_news.edited') };
		}
		if (localDayKey(entry.at) !== localDayKey(Date.now())) return null;
		return what === 'reply' ? { icon: 'reply', word: $_('project_news.new_reply') } : { icon: 'plus', word: $_('project_news.new'), tone: 'new' };
	});
	const replies = $derived(post?.replies ? $_(post.replies === 1 ? 'project_news.reply_one' : 'project_news.reply_many', { values: { n: post.replies } }) : '');
	const label = $derived([
		words.title, $_(post ? 'places.forum' : 'places.wiki'), mark?.word, replies,
		post && (post.votesUp || post.votesDown) ? $_('project_news.votes', { values: { up: post.votesUp, down: post.votesDown } }) : ''
	].filter(Boolean).join(' · '));

	let host = $state<HTMLElement>();
	const player = createPlayer(async (scene, { what, before }, quick) => {
		const moves = movesNow();
		// Its outline is measured first.
		await tick();
		if (!moves || !host) return;
		const row = host.closest('.stream-row');
		const former = before as NewsPost | null;
		const moment = {
			host, quick, was: former ? excerpt(former) : null, first: former ? !former.replies : post?.replies === 1,
			near: [row?.previousElementSibling, row?.querySelector('.head')]
		};
		if (what.includes('new')) return moves[post ? 'post' : 'page'](scene, moment);
		for (const one of ['reply', 'edit', 'solved'] as const) if (what.includes(one)) await moves[one](scene, moment);
	});
	/** Votes come while something else plays, and more than one at a time. */
	async function vote({ what, before }: Change) {
		const moves = movesNow();
		if (!moves || !host || !before) return;
		const scene = new Scene();
		scenes.add(scene);
		await Promise.all((['up', 'down'] as const).filter((way) => what.includes(way)).map((way) => {
			const number = host!.querySelector(`.${way} .num`), arrow = host!.querySelector(`.${way} svg`);
			if (!number || !arrow) return;
			roll(scene, number, String((before as NewsPost)[way === 'up' ? 'votesUp' : 'votesDown']), way === 'up' ? 1 : -1);
			return moves.vote(scene, arrow, way === 'up');
		}));
		scene.end();
		scenes.delete(scene);
	}
	const scenes = new Set<Scene>();
	$effect(() => {
		const now = change;
		if (!now || !host) return;
		untrack(() => {
			if (now.what.some((one) => one === 'up' || one === 'down') && firstTime(`votes ${now.token}`)) void vote(now);
			if (now.what.some((one) => one !== 'up' && one !== 'down')) player.play(now);
		});
	});
	onDestroy(() => {
		player.stop();
		for (const scene of scenes) scene.end();
	});

	function open() {
		void navigateToRef(post ? { kind: 'forum_post', channelId, postId: post.threadId } : { kind: 'wiki_page', channelId, pageId: page!.pageId });
	}
</script>

<button type="button" class="thing {entry.kind}" data-news={entry.key} aria-label={label} onclick={open} bind:this={host}>
	<span class="body">
		<Outline shape={post ? 'bubble' : 'sheet'} />
		<span class="in">
			<span class="meta">
				<Icon name={post ? 'forum' : 'book'} size={14} />
				<span>{$_(post ? 'places.forum' : 'places.wiki')}</span>
				{#if mark}<span class="state {mark.tone ?? ''}"><Icon name={mark.icon} size={12} /><span class="word">{mark.word}</span></span>{/if}
			</span>
			<span class="title">{words.title}</span>
			<span class="text">{#each words.lines as line, index (index)}<span class="line">{line}</span>{/each}</span>
			{#if post}
				<span class="votes">
					<span class="up"><Icon name="chevUp" size={14} /><span class="num">{post.votesUp}</span></span>
					<span class="down"><Icon name="chevDown" size={14} /><span class="num">{post.votesDown}</span></span>
				</span>
			{/if}
		</span>
		{#if post?.solved}
			<svg class="seal" viewBox="0 0 38 38" aria-hidden="true"><path pathLength="1" d="M34 17C35 27 28 35 19 35S3 28 3 19 10 3 19 3c6 0 11 2 14 7" /><path pathLength="1" d="m11 20 6 6 12-14" /></svg>
		{/if}
	</span>
	{#if post && replies}
		<span class="tag">
			<Outline shape="reply" />
			{#each post.repliers.toReversed() as id (id)}<span class="disc" style={$inkFor(colorOf(id))}>{(nameOf(id).trim().charAt(0) || '?').toUpperCase()}</span>{/each}
			<span class="n">{replies}</span>
		</span>
	{/if}
</button>

<style>
	.thing {
		position:relative; display:block; box-sizing:border-box; min-width:0; min-height:0; margin:8px 0 0; padding:0; border:0; background:none;
		text-align:start; color:var(--w-text); cursor:pointer; perspective:900px;
	}
	.post { width:min(calc(300px * var(--w-fs)), 100%); height:calc(110px * var(--w-fs)); margin-bottom:15px; }
	/* Room for the replies, which hang on the lower edge. */
	.post:has(.tag) { margin-bottom:20px; }
	.page { width:min(calc(226px * var(--w-fs)), 100%); height:calc(98px * var(--w-fs)); }
	.thing:hover { --edge:var(--w-accent); }
	.thing:focus-visible { outline:2px solid var(--w-accent); outline-offset:3px; border-radius:var(--radius-md); }
	.body { position:absolute; inset:0; }
	.in { position:absolute; inset:0; padding:9px 14px; display:flex; flex-direction:column; gap:2px; min-width:0; }
	.page .in { padding:9px 12px 8px 20px; }
	.meta { display:flex; align-items:center; gap:6px; min-width:0; font:var(--w-t-caption); color:var(--w-mute); white-space:nowrap; }
	.page .meta { padding-inline-end:14px; }
	.meta :global(svg) { flex:none; }
	.state { display:inline-flex; align-items:center; gap:4px; min-width:0; color:var(--w-text); }
	.state::before { content:'·'; color:var(--w-faint); }
	.word { overflow:hidden; text-overflow:ellipsis; }
	.new { color:var(--w-accent); }
	.ok :global(svg) { color:var(--w-ok); }
	.title { font:var(--w-t-label); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	.page .title { font:600 calc(16px * var(--w-fs)) / calc(22px * var(--w-fs)) var(--w-serif); }
	.text { font:var(--w-t-ui); color:var(--w-mute); }
	.line { display:block; width:max-content; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	.votes { display:flex; gap:12px; margin-top:auto; font:var(--w-t-caption); font-variant-numeric:tabular-nums; color:var(--w-mute); }
	.votes > span { position:relative; display:inline-flex; align-items:center; gap:2px; }
	.num { display:inline-block; }
	.tag { position:absolute; right:-4px; bottom:-17px; height:calc(32px * var(--w-fs)); padding:0 12px 0 11px; display:flex; align-items:center; font:var(--w-t-caption); --paper:var(--w-raise); }
	.n { position:relative; margin-inline-start:10px; white-space:nowrap; }
	.disc {
		position:relative; flex:none; display:grid; place-items:center; width:20px; height:20px; margin-inline-end:-4px; border-radius:var(--w-avr); box-shadow:0 0 0 2px var(--w-raise);
		background:var(--disc, var(--w-lift)); color:var(--on, var(--w-text)); font:600 calc(11px * var(--w-fs)) / 1 var(--w-serif);
	}
	.seal { position:absolute; right:12px; top:10px; width:38px; height:38px; overflow:visible; fill:none; stroke:var(--w-ok); stroke-width:2.2; stroke-linecap:round; stroke-linejoin:round; transform:rotate(-8deg); }
	.body:has(.seal) :is(.title, .text) { padding-inline-end:44px; }
</style>
