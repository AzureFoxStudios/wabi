<!--
	Pictures that came together, in one row like a hand of cards: each newer one lies over the older.
	The one something just happened to is open in front; a mouse, the arrow keys or a tap bring another
	out. Pressing the front one opens it in the gallery. A covered picture stays covered here.
-->
<script lang="ts" module>
	import { SvelteSet } from 'svelte/reactivity';
	/** Pictures that just came in and had their turn. */
	const landed = new SvelteSet<string>();
</script>

<script lang="ts">
	import { onDestroy, tick, untrack } from 'svelte';
	import StreamRow from '$lib/components/message/StreamRow.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import SpoilerCover from '$lib/components/ui/SpoilerCover.svelte';
	import { channels } from '$lib/channelStore';
	import { guessGalleryMediaKind, showsPicture } from '$lib/galleryFilter';
	import { _ } from '$lib/i18n';
	import { signedUploadUrl } from '$lib/fileLinks/uploadLinkStore';
	import { mediaUrl } from '$lib/mediaUrl';
	import { navigateToRef } from '$lib/navigateToRef';
	import { isCovered } from '$lib/spoilers';
	import { inkFor } from '$lib/theme/identity';
	import { calm } from './choice';
	import type { Change, NewsPicture } from './news';
	import Outline from './Outline.svelte';
	import { gap, REST_MS, speed, WAITING_MAX } from './pace';
	import { firstTime, movesNow } from './play';
	import { roll } from './roll';
	import { OUT, Scene } from './scene';
	import { climb, settle } from './sound';

	let { pictures, at, changes, channelId, nameOf, colorOf }: {
		/** The oldest first. */
		pictures: NewsPicture[];
		at: number;
		changes: ReadonlyMap<string, Change>;
		channelId: string;
		nameOf: (id: number) => string;
		colorOf: (id: number) => string | null;
	} = $props();

	/** Only these many load their file: of the ones further down a narrow strip shows. */
	const LOADED = 8;
	let width = $state(0);
	/** As many as fit; the older ones are the number in front. */
	const room = $derived(Math.max(6, Math.floor((width - 222) / 9) + 1));
	/** Those that just came in wait for their turn. When their time is over they are simply there. */
	const waiting = $derived($calm ? [] : pictures.filter((picture) => {
		const change = changes.get(picture.id);
		return change?.what.includes('new') && !landed.has(change.token);
	}));
	const here = $derived(waiting.length ? pictures.filter((picture) => !waiting.includes(picture)) : pictures);
	const shown = $derived(here.slice(-room));
	const rest = $derived(here.length - shown.length);

	let picked = $state<string | null>(null);
	/** The one somebody just commented on. */
	let latest = $state<string | null>(null);
	const front = $derived(shown.find((picture) => picture.id === picked) ?? shown.find((picture) => picture.id === latest) ?? shown[shown.length - 1]);
	const frontAt = $derived(shown.indexOf(front));
	const roomCovered = $derived($channels.find((channel) => channel.id === channelId)?.forceSpoiler === true);
	const covered = (picture: NewsPicture) => $isCovered(picture.id, picture.spoiler, roomCovered);
	const titleOf = (picture: NewsPicture) => covered(picture) ? $_('gallery.spoiler') : picture.caption?.trim() || picture.name;
	const comments = (n: number) => $_(n === 1 ? 'project_news.comment_one' : 'project_news.comment_many', { values: { n } });
	const describe = (picture: NewsPicture) => [
		titleOf(picture), ...(picture.byUserId === null ? [] : [nameOf(picture.byUserId)]), ...(picture.comments ? [comments(picture.comments)] : [])
	].join(' · ');

	/** Counts along with what lies there. */
	const headline = $derived.by((): { who: number[]; rest: string; does: string } => {
		const counted = here.length ? here : pictures.slice(0, 1);
		const all = [...new Set(counted.flatMap((picture) => picture.byUserId ?? []))];
		const n = counted.length;
		const what = counted.some((picture) => guessGalleryMediaKind(picture.mime, picture.name) !== 'image') ? 'file' : 'picture';
		return {
			who: all.length > 3 ? all.slice(0, 2) : all,
			rest: all.length > 3 ? $_('project_news.others', { values: { n: all.length - 2 } }) : all.length ? '' : $_('project_news.somebody'),
			does: $_(`project_news.${all.length > 1 ? 'together_' : ''}added_${what}${n === 1 ? '' : 's'}`, { values: { n } })
		};
	});

	const scenes = new Set<Scene>();
	let gone = false;
	async function playOn(scene: Scene, act: Promise<unknown>) {
		scenes.add(scene);
		await act;
		scene.end();
		scenes.delete(scene);
	}
	const itemOf = (id: string) => row?.querySelector<HTMLElement>(`[data-picture="${CSS.escape(id)}"]`) ?? null;
	/** Its file is here, or did not come soon. */
	async function fetched(picture: NewsPicture): Promise<void> {
		if (covered(picture) || guessGalleryMediaKind(picture.mime, picture.name) !== 'image') return;
		const image = new Image();
		const read = signedUploadUrl(mediaUrl(picture.url)).then((url) => { image.src = url; return image.decode(); }).catch(() => {});
		await Promise.race([read, new Promise((done) => setTimeout(done, 500))]);
	}

	let run = { n: 0, last: -Infinity };
	let landing = false;
	/** One after the other, and faster the more there are. */
	async function landAll() {
		if (landing) return;
		landing = true;
		while (waiting.length && !gone) {
			if (performance.now() - run.last > REST_MS) run = { n: 0, last: 0 };
			if (run.n < 3 && movesNow()) await fetched(waiting[0]);
			if (gone || !waiting.length) break;
			// Without motion they are all simply there.
			const turn = waiting.slice(0, movesNow() ? Math.max(0, waiting.length - WAITING_MAX) + 1 : undefined);
			const next = turn[turn.length - 1];
			const left = new Map([...row?.querySelectorAll('.held') ?? []].map((item) => [item, item.getBoundingClientRect().left]));
			const n = run.n + turn.length - 1;
			latest = null;
			letGo();
			for (const picture of turn) landed.add(changes.get(picture.id)!.token);
			await tick();
			const moves = movesNow(), host = itemOf(next.id);
			if (moves && host) {
				const scene = new Scene(speed(n));
				for (const [item, was] of left) {
					const moved = was - item.getBoundingClientRect().left;
					if (item.isConnected && Math.abs(moved) > 1) void scene.act(item, [{ transform: `translateX(${moved}px)` }, { transform: 'none' }], 130, { easing: OUT });
				}
				if (inView()) climb(next.id, n, moves.landsAfter * scene.pace);
				void playOn(scene, moves.picture(scene, { host, was: null, first: true, quick: false, near: [host.closest('.stream-row')?.querySelector('.head')] }));
			}
			run = { n: n + 1, last: performance.now() };
			await new Promise((done) => setTimeout(done, gap(n, waiting.length)));
			if (!waiting.length) endRun();
		}
		landing = false;
	}

	/** The scale comes home when nothing follows. */
	function endRun() {
		clearTimeout(ending);
		ending = setTimeout(() => { if (!waiting.length && inView()) settle(run.n); }, 900);
	}
	let ending: ReturnType<typeof setTimeout> | undefined;
	/** Somebody who reads further up neither sees nor hears it. */
	function inView(): boolean {
		const box = row?.closest('.stream-row')?.getBoundingClientRect(), list = row?.closest('.messages-container, [role="log"]')?.getBoundingClientRect();
		return !!box && box.bottom > (list?.top ?? 0) && box.top < (list?.bottom ?? innerHeight);
	}

	/** One comment after the other; more than a few at once only count up. */
	let talking = Promise.resolve();
	let queued = 0;
	async function comment(picture: NewsPicture, change: Change) {
		const moves = movesNow();
		if (!moves || gone || !shown.some((one) => one.id === picture.id)) return;
		latest = picture.id;
		letGo();
		await tick();
		const host = itemOf(picture.id);
		if (!host) return;
		const was = (change.before as NewsPicture | null)?.comments ?? 0, number = host.querySelector('.count .n');
		const scene = new Scene();
		if (was && number) roll(scene, number, String(was));
		await playOn(scene, moves.comment(scene, { host, was: null, first: !was, quick: false, near: [] }));
	}

	$effect(() => {
		const due = waiting.length > 0;
		const comments = pictures.flatMap((picture) => { const change = changes.get(picture.id); return change?.what.includes('comment') ? [{ picture, change }] : []; });
		if (!row) return;
		untrack(() => {
			if (due) void landAll();
			for (const { picture, change } of comments) {
				if (!firstTime(change.token) || queued >= 3) continue;
				queued++;
				talking = talking.then(() => comment(picture, change)).catch(() => {}).then(() => { queued--; });
			}
		});
	});
	onDestroy(() => {
		gone = true;
		clearTimeout(ending);
		for (const scene of scenes) scene.end();
	});

	let row = $state<HTMLElement>();
	let hovering = false;
	let wasFront = false;
	/** What a finger brought out goes back when something happens; what the mouse or the keys are on stays. */
	function letGo() { if (!hovering && !row?.contains(document.activeElement)) picked = null; }
	const open = (picture: NewsPicture) => void navigateToRef({ kind: 'gallery_work', channelId, workId: picture.id });
	function activate(event: MouseEvent, picture: NewsPicture) {
		// A finger on a picture further down first brings it out. Lifting it ends its hover before the
		// click comes, so nothing may move then: the click would land on the neighbour.
		if (event.detail && !wasFront) { picked = picture.id; return; }
		open(picture);
	}
	function keydown(event: KeyboardEvent) {
		const to = { ArrowLeft: frontAt - 1, ArrowRight: frontAt + 1, Home: 0, End: shown.length - 1 }[event.key];
		if (to === undefined) return;
		event.preventDefault();
		const next = shown[Math.max(0, Math.min(shown.length - 1, to))];
		picked = next.id;
		row?.querySelector<HTMLElement>(`[data-picture="${CSS.escape(next.id)}"]`)?.focus({ preventScroll: true });
	}
</script>

<StreamRow kind="stream-news" {at} {...headline} {nameOf} {colorOf}>
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<ul class="hand" bind:this={row} bind:clientWidth={width} onkeydown={keydown}
	onpointerleave={(event) => { if (event.pointerType !== 'touch') { hovering = false; picked = null; } }}
	onfocusout={(event) => { if (!hovering && !event.currentTarget.contains(event.relatedTarget as Node | null)) picked = null; }}>
	{#if rest}
		{@const next = here[rest - 1]}
		<li class="rest"><button type="button" aria-label={$_(rest === 1 ? 'project_news.earlier_picture' : 'project_news.earlier_pictures', { values: { n: rest } })} onclick={() => open(next)}>+{rest}</button></li>
	{/if}
	{#each shown as picture, index (picture.id)}
		{@const hidden = covered(picture)}
		{@const kind = guessGalleryMediaKind(picture.mime, picture.name)}
		{@const loads = picture === front || index >= shown.length - LOADED}
		<li class="held" class:front={picture === front} class:after={index > frontAt}
			style:z-index={index > frontAt ? shown.length - index : index + 1 + (picture === front ? shown.length : 0)}>
			<button type="button" class="thing" data-picture={picture.id} tabindex={picture === front ? 0 : -1} aria-label={describe(picture)}
				onpointerenter={(event) => { if (event.pointerType !== 'touch') { hovering = true; picked = picture.id; } }}
				onpointerdown={() => { wasFront = picture === front; }} onclick={(event) => activate(event, picture)}>
				<span class="body">
					<Outline shape="print" />
					<span class="in">
						<span class="photo">
							<SpoilerCover on={hidden} small>
								{#if !showsPicture(kind)}
									<!-- Its name is all there is to see of it, and that stands below. -->
									<span class="sheet"><Icon name={kind === 'model' ? 'box' : kind === 'shader' ? 'play' : 'file'} size={24} /></span>
								{:else if !loads}
									<span class="sheet"></span>
								{:else if kind === 'video'}
									<video src={mediaUrl(picture.url)} muted preload="metadata" playsinline tabindex="-1"></video>
								{:else}
									<img src={mediaUrl(picture.url)} alt="" decoding="async" draggable="false" />
								{/if}
							</SpoilerCover>
							{#if kind === 'video' && !hidden}<span class="plays"><Icon name="play" size={14} /></span>{/if}
							{#if !hidden}{#each picture.pins as [x, y], pin (`${pin}:${x}:${y}`)}<i class="pin" style:left="{x}%" style:top="{y}%"></i>{/each}{/if}
						</span>
						<span class="cap">
							{#if picture.byUserId !== null}<span class="disc" style={$inkFor(colorOf(picture.byUserId))}>{(nameOf(picture.byUserId).trim().charAt(0) || '?').toUpperCase()}</span>{/if}
							<span class="name">{titleOf(picture)}</span>
						</span>
					</span>
					{#if picture.comments}<span class="count"><Outline shape="chip" /><Icon name="chat" size={14} /><span class="n">{picture.comments}</span></span>{/if}
				</span>
			</button>
		</li>
	{/each}
</ul>
</StreamRow>

<style>
	.hand { isolation:isolate; display:flex; min-width:0; height:calc(132px * var(--w-fs)); max-width:440px; margin:14px 0 0; padding:0 2px 0 0; list-style:none; }
	li { position:relative; flex:1 1 0; min-width:0; max-width:74px; height:calc(132px * var(--w-fs)); }
	li.front { flex:0 0 min(178px, 66%); max-width:none; }
	.rest { flex:0 0 40px; }
	.rest button {
		position:absolute; inset:8px 0 0 0; box-sizing:border-box; min-width:0; min-height:0; padding:0; cursor:pointer;
		border:var(--w-bw) solid var(--w-line-strong); border-inline-end:0; border-radius:4px 0 0 4px; background:var(--w-raise); color:var(--w-mute); font:var(--w-t-mono);
	}
	.thing { position:absolute; inset:8px -20px 0 0; min-width:0; min-height:0; margin:0; padding:0; border:0; background:none; text-align:start; color:var(--w-text); cursor:pointer; perspective:900px; touch-action:pan-y; }
	/* Brought out from the middle: the newer ones slide under it from the other side. */
	.after .thing { inset:8px 0 0 -20px; }
	.front .thing { inset:0; --edge:var(--w-accent); }
	.thing:focus-visible, .rest button:focus-visible { outline:2px solid var(--w-accent); outline-offset:2px; border-radius:4px; }
	.body { position:absolute; inset:0; }
	.in { position:absolute; inset:0; padding:7px; display:flex; flex-direction:column; gap:5px; min-width:0; }
	.photo { position:relative; flex:1; min-height:0; overflow:hidden; border-radius:3px; background:var(--w-sink); }
	.photo :is(img, video) { display:block; width:100%; height:100%; object-fit:cover; }
	.sheet { display:grid; place-items:center; width:100%; height:100%; color:var(--w-mute); }
	.plays { position:absolute; right:5px; bottom:5px; display:grid; place-items:center; width:22px; height:22px; border-radius:50%; background:color-mix(in srgb, var(--w-bg) 70%, transparent); }
	.pin { position:absolute; width:11px; height:11px; margin:-6px; border-radius:50%; background:var(--w-accent); border:2px solid var(--w-bg); box-sizing:border-box; }
	.cap { display:flex; align-items:center; gap:6px; min-width:0; padding:0 3px; font:var(--w-t-caption); }
	.held:not(.front) :is(.cap, .pin) { visibility:hidden; }
	.name { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
	.disc { flex:none; display:grid; place-items:center; width:18px; height:18px; border-radius:var(--w-avr); background:var(--disc, var(--w-lift)); color:var(--on, var(--w-text)); font:600 calc(10px * var(--w-fs)) / 1 var(--w-serif); }
	.count { position:absolute; left:-7px; top:-11px; z-index:2; min-width:34px; height:28px; box-sizing:border-box; padding:0 8px 4px; display:flex; align-items:center; gap:4px; font:var(--w-t-caption); --paper:var(--w-raise); }
	.count :global(svg:not(.shape)) { position:relative; color:var(--w-mute); }
	.n { position:relative; font-variant-numeric:tabular-nums; }
</style>
