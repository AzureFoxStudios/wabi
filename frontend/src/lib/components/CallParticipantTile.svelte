<script lang="ts">
	/** One camera, shared screen or person without a camera on a direct or group call's stage. */
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { bindMediaStream } from '$lib/mediaStreamBinding';
	import { watchCameraFrames } from '$lib/cameraFrames';
	import { inkFor } from '$lib/theme/identity';
	import type { RenderTile } from '$lib/callRenderModel';
	import { nothingToSee, PICTURE_WORDS } from '$lib/callingVideoState';
	import type { PictureTrouble } from '$lib/pictureTrouble';
	import type { PresenterOverlayElement, PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import PresenterOverlayCanvas from './PresenterOverlayCanvas.svelte';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { callThing } from '$lib/context-menu/callThing';
	import { thing } from '$lib/context-menu/thing';
	import Icon from './ui/Icon.svelte';

	interface Props {
		tile: RenderTile;
		name: string;
		person: { avatarUrl: string | null; color: string | undefined; initial: string };
		hero: boolean;
		isPinned: boolean;
		isSpeaking: boolean;
		isMuted: boolean;
		isAway: boolean;
		trouble: PictureTrouble | null;
		isDirect: boolean;
		onPin: (tileId: string) => void;
		presenterOverlayVisible: boolean;
		activePresenterOverlayTileId: string;
		presenterOverlayTool: PresenterOverlayTool;
		presenterOverlayColor: string;
		presenterOverlayStrokeWidth: number;
		presenterOverlayElements: PresenterOverlayElement[];
		onPresenterOverlayChange: (elements: PresenterOverlayElement[]) => void;
		onPresenterOverlayActivate: () => void;
	}
	let {
		tile, name, person, hero, isPinned, isSpeaking, isMuted, isAway, trouble, isDirect, onPin,
		presenterOverlayVisible, activePresenterOverlayTileId, presenterOverlayTool, presenterOverlayColor,
		presenterOverlayStrokeWidth, presenterOverlayElements, onPresenterOverlayChange, onPresenterOverlayActivate
	}: Props = $props();

	let video = $state<HTMLVideoElement>();
	let still = $state(false);
	// A plain yes or no: `tile` itself is rebuilt all the time, which would restart the count.
	const remoteCamera = $derived(tile.kind === 'video' && !tile.isLocal);
	$effect(() => {
		still = false;
		if (!video || !remoteCamera) return;
		return watchCameraFrames(video, (next) => (still = next));
	});

	/** A picture that comes straight from the other computer does not care how the way through the server is, as long as it moves. */
	const said = $derived(isDirect && !still ? null : trouble);
	/** One picture now and then looks as if none came: that one stays. */
	const blank = $derived(nothingToSee(said) || (still && (isDirect || said !== 'still')));

	const menu = $derived(callThing({ title: name, userId: tile.isLocal ? 'local' : tile.participantId, pin: { pinned: isPinned, run: () => onPin(tile.id) } }));
	const pinWords = $derived(isPinned ? $_('call_tile.unpin_tile') : $_('call_tile.pin_tile'));
</script>

<article
	class="media-tile"
	class:hero
	class:speaking={isSpeaking}
	class:drawing={presenterOverlayVisible && tile.kind === 'screen' && activePresenterOverlayTileId === tile.id}
	data-tile-id={tile.id}
	use:thing={presenterOverlayVisible && tile.kind === 'screen' ? null : menu}
>
	{#if tile.kind !== 'avatar' && tile.stream}
		<video
			bind:this={video}
			hidden={blank}
			class="tile-video"
			class:contain={tile.kind === 'screen'}
			class:mirror={tile.isLocal && tile.kind === 'video'}
			autoplay
			playsinline
			muted
			use:bindMediaStream={tile.stream}
		></video>
		{#if tile.kind === 'screen' && presenterOverlayVisible}
			<PresenterOverlayCanvas
				elements={presenterOverlayElements}
				enabled={presenterOverlayVisible}
				active={activePresenterOverlayTileId === tile.id}
				tool={presenterOverlayTool}
				strokeColor={presenterOverlayColor}
				strokeWidth={presenterOverlayStrokeWidth}
				tileLabel={name}
				onChange={onPresenterOverlayChange}
				onActivate={onPresenterOverlayActivate}
			/>
		{/if}
	{/if}
	{#if tile.kind === 'avatar' || !tile.stream || blank}
		<span class="stamp" style={$inkFor(person.color)}>
			{#if person.avatarUrl}<img src={shownUrl(person.avatarUrl)} alt="" />
			{:else}<span aria-hidden="true">{person.initial}</span>{/if}
		</span>
	{/if}
	<span class="name">
		{#if tile.kind === 'screen'}<Icon name="monitor" size={12} />{/if}
		{#if isMuted}<Icon name="micOff" size={12} label={$_('calls.muted')} />{/if}
		<span>{name}</span>
		{#if said}<span class="away">{$_(PICTURE_WORDS[said])}</span>
		{:else if isAway}<span class="away">{$_('call_tile.disconnected')}</span>{/if}
	</span>
	<span class="corner">
		<ThingDots thing={menu} always class="w-ibtn w-ibtn--sm" />
		<button type="button" class="w-ibtn w-ibtn--sm pin" aria-pressed={isPinned} aria-label={pinWords} title={pinWords} onclick={() => onPin(tile.id)}><Icon name="pin" /></button>
	</span>
</article>

<style>
	.media-tile {
		position: relative;
		isolation: isolate; /* its name and pin stay under the call bar and what that says */
		display: grid;
		place-items: center;
		overflow: hidden;
		box-sizing: border-box;
		min-width: 0;
		min-height: 0;
		aspect-ratio: 16 / 9;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--w-sink);
		transition:
			border-color var(--w-dur-1) var(--w-ease),
			box-shadow var(--w-dur-1) var(--w-ease);
	}
	.media-tile.hero {
		aspect-ratio: auto;
	}
	.media-tile.speaking {
		border-color: var(--w-online);
		box-shadow: inset 0 0 0 1px var(--w-online);
	}
	.media-tile.drawing {
		border-color: var(--w-accent);
		box-shadow: inset 0 0 0 1px var(--w-accent);
	}
	.tile-video {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	/* Whoever or whatever fills the stage is never cropped. */
	.tile-video.contain,
	.hero .tile-video {
		object-fit: contain;
	}
	/* Clear, not `visibility: hidden`: Firefox stops a picture nobody can see, and then nobody learns when the camera is back. */
	.tile-video[hidden] {
		display: block;
		opacity: 0;
	}
	.mirror {
		transform: scaleX(-1);
	}
	.stamp {
		display: grid;
		place-items: center;
		overflow: hidden;
		width: clamp(40px, 26%, 88px);
		aspect-ratio: 1;
		border-radius: var(--w-avr);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(22px * var(--w-fs)) / 1 var(--w-serif);
	}
	.stamp img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.name {
		position: absolute;
		z-index: 3;
		bottom: 8px;
		left: 8px;
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 6px;
		overflow: hidden;
		box-sizing: border-box;
		max-width: calc(100% - 16px);
		padding: 2px 8px;
		border-radius: var(--radius-inner);
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
		color: var(--w-text);
		font: var(--w-t-caption);
		white-space: nowrap;
		pointer-events: none;
	}
	.name > span {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	/* On a small tile the words stand under the name. */
	.name > .away {
		color: var(--w-mute);
		white-space: normal;
	}
	.corner {
		position: absolute;
		z-index: 3;
		top: 8px;
		right: 8px;
		display: flex;
		gap: 4px;
	}
	.corner > :global(button) {
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
	}
	.pin[aria-pressed='true'] {
		color: var(--w-sig);
	}
	@media (hover: hover) {
		.media-tile:not(:hover, :focus-within) .corner > :global(:is([aria-pressed='false'], .thing-dots:not(.thing-dots--open))) {
			opacity: 0;
		}
	}
</style>
