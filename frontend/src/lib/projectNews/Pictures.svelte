<!--
	Pictures that came together, in one row like a hand of cards: each newer one lies over the older.
	The one something just happened to is open in front; a mouse, the arrow keys or a tap bring another
	out. Pressing the front one opens it in the gallery. A covered picture stays covered here.
-->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import SpoilerCover from '$lib/components/ui/SpoilerCover.svelte';
	import { channels } from '$lib/channelStore';
	import { guessGalleryMediaKind } from '$lib/galleryFilter';
	import { _ } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { navigateToRef } from '$lib/navigateToRef';
	import { isCovered } from '$lib/spoilers';
	import { inkFor } from '$lib/theme/identity';
	import type { NewsPicture } from './news';
	import Outline from './Outline.svelte';

	let { pictures, channelId, nameOf, colorOf }: {
		pictures: NewsPicture[];
		channelId: string;
		nameOf: (id: number) => string;
		colorOf: (id: number) => string | null;
	} = $props();

	/** Only these many load their file: of the ones further down a narrow strip shows. */
	const LOADED = 8;
	let width = $state(0);
	/** As many as fit; the older ones are the number in front. */
	const room = $derived(Math.max(6, Math.floor((width - 222) / 9) + 1));
	const shown = $derived(pictures.slice(-room));
	const rest = $derived(pictures.length - shown.length);

	let picked = $state<string | null>(null);
	const front = $derived(shown.find((picture) => picture.id === picked) ?? shown[shown.length - 1]);
	const frontAt = $derived(shown.indexOf(front));
	const roomCovered = $derived($channels.find((channel) => channel.id === channelId)?.forceSpoiler === true);
	const covered = (picture: NewsPicture) => $isCovered(picture.id, picture.spoiler, roomCovered);
	const titleOf = (picture: NewsPicture) => covered(picture) ? $_('gallery.spoiler') : picture.caption?.trim() || picture.name;
	const comments = (n: number) => $_(n === 1 ? 'project_news.comment_one' : 'project_news.comment_many', { values: { n } });
	const describe = (picture: NewsPicture) => [
		titleOf(picture), ...(picture.byUserId === null ? [] : [nameOf(picture.byUserId)]), ...(picture.comments ? [comments(picture.comments)] : [])
	].join(' · ');

	let row = $state<HTMLElement>();
	let hovering = false;
	let wasFront = false;
	const open = (picture: NewsPicture) => void navigateToRef({ kind: 'gallery_work', channelId, workId: picture.id });
	function activate(event: MouseEvent, picture: NewsPicture) {
		// A finger on a picture further down first brings it out.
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

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<ul class="hand" bind:this={row} bind:clientWidth={width} onkeydown={keydown}
	onpointerleave={() => { hovering = false; picked = null; }}
	onfocusout={(event) => { if (!hovering && !event.currentTarget.contains(event.relatedTarget as Node | null)) picked = null; }}>
	{#if rest}
		{@const next = pictures[rest - 1]}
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
								{#if kind === 'document' || kind === 'model' || kind === 'unknown'}
									<!-- Its name is all there is to see of it, and that stands below. -->
									<span class="sheet">{#if !hidden}<Icon name={kind === 'model' ? 'box' : 'file'} size={24} />{/if}</span>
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

<style>
	.hand { isolation:isolate; display:flex; min-width:0; max-width:440px; margin:14px 0 0; padding:0 2px 0 0; list-style:none; }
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
