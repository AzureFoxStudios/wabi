<script lang="ts">
	/**
	 * The stage of a direct or group call. Nobody on camera: the same audio room channel calls use.
	 * With a camera or a shared screen: what is being looked at fills the stage, everyone else is a
	 * strip of small tiles under it; with nothing singled out, the tiles share the stage evenly.
	 */
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { straightWay, type RenderTile } from '$lib/callRenderModel';
	import type { CallLayoutTemplate } from '$lib/callLayoutManager';
	import type { PresenterOverlayElement, PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import { isMuted } from '$lib/calling';
	import { activeGroupCall } from '$lib/callingStateStores';
	import { PICTURE_WORDS, selectedPictureTrouble, selectedRemoteVideo } from '$lib/callingVideoState';
	import { videoStreamKey } from '$lib/pictureStreams';
	import { inkFor } from '$lib/theme/identity';
	import CallParticipantTile from './CallParticipantTile.svelte';
	import Icon from './ui/Icon.svelte';

	interface Props {
		orderedTiles: RenderTile[];
		heroIds: string[];
		layoutTemplate: CallLayoutTemplate;
		pinnedTileIds: string[];
		isSpeaking: (tile: RenderTile) => boolean;
		personOf: (tile: RenderTile) => { avatarUrl: string | null; color: string | undefined; initial: string };
		onPin: (tileId: string) => void;
		presenterOverlayVisible: boolean;
		activePresenterOverlayTileId: string;
		presenterOverlayTool: PresenterOverlayTool;
		presenterOverlayColor: string;
		presenterOverlayStrokeWidth: number;
		presenterOverlayElementsByTile: Record<string, PresenterOverlayElement[]>;
		onPresenterOverlayChange: (tileId: string, elements: PresenterOverlayElement[]) => void;
		onPresenterOverlayActivate: (tileId: string) => void;
	}
	let {
		orderedTiles, heroIds, layoutTemplate, pinnedTileIds, isSpeaking, personOf, onPin,
		presenterOverlayVisible, activePresenterOverlayTileId, presenterOverlayTool, presenterOverlayColor,
		presenterOverlayStrokeWidth, presenterOverlayElementsByTile, onPresenterOverlayChange, onPresenterOverlayActivate
	}: Props = $props();

	const heroes = $derived(orderedTiles.filter((tile) => heroIds.includes(tile.id)));
	const others = $derived(orderedTiles.filter((tile) => !heroIds.includes(tile.id)));
	const nameOf = (tile: RenderTile) => (tile.isLocal && tile.kind !== 'screen' ? $_('call_stage.you') : tile.label);
	/** In the call, but nothing comes from them. */
	const awayOf = (tile: RenderTile) => !tile.isLocal && !tile.stream && !tile.listed;
	const keyOf = (tile: RenderTile) => {
		const source = tile.kind === 'screen' ? 'screen' : 'camera';
		return tile.isLocal ? `own:${source}` : videoStreamKey(tile.participantId, source);
	};
	/** Why this picture is not what it should be. */
	const troubleOf = (tile: RenderTile) => $selectedPictureTrouble.get(keyOf(tile)) ?? null;
	const straightOf = (tile: RenderTile) => ($activeGroupCall ? straightWay(tile, $selectedRemoteVideo) : null);
	const mutedOf = (tile: RenderTile) => tile.kind !== 'screen' && Boolean(tile.isLocal ? $isMuted : tile.isMuted);
</script>

{#snippet tiles(list: RenderTile[], hero: boolean)}
	{#each list as tile (tile.id)}
		<CallParticipantTile
			{tile}
			{hero}
			name={nameOf(tile)}
			person={personOf(tile)}
			isPinned={pinnedTileIds.includes(tile.id)}
			isSpeaking={isSpeaking(tile)}
			isMuted={mutedOf(tile)}
			isAway={awayOf(tile)}
			trouble={troubleOf(tile)}
			straight={straightOf(tile)}
			{onPin}
			{presenterOverlayVisible}
			{activePresenterOverlayTileId}
			{presenterOverlayTool}
			{presenterOverlayColor}
			{presenterOverlayStrokeWidth}
			presenterOverlayElements={presenterOverlayElementsByTile[tile.id] || []}
			onPresenterOverlayChange={(elements) => onPresenterOverlayChange(tile.id, elements)}
			onPresenterOverlayActivate={() => onPresenterOverlayActivate(tile.id)}
		/>
	{/each}
{/snippet}

{#if layoutTemplate === 'floating-bubbles'}
	<div class="cstage-room room">
		<ul class="cstage-people" aria-label={$_('call_stage.people_label')}>
			{#each orderedTiles as tile (tile.id)}
				{@const { avatarUrl, color, initial } = personOf(tile)}
				{@const speaking = isSpeaking(tile)}
				{@const muted = mutedOf(tile)}
				{@const away = awayOf(tile)}
				{@const trouble = troubleOf(tile)}
				<li class="cstage-person" class:speaking class:muted>
					<span class="cstage-stamp" class:cstage-stamp--pic={Boolean(avatarUrl)} style={$inkFor(color)}>
						{#if avatarUrl}<img class="cstage-stamp__img" src={shownUrl(avatarUrl)} alt="" />
						{:else}<span class="cstage-stamp__initial" aria-hidden="true">{initial}</span>{/if}
						{#if muted}<span class="cstage-mark cstage-mark--muted" aria-hidden="true"><Icon name="micOff" size={14} /></span>{/if}
					</span>
					<span class="cstage-person__name">{nameOf(tile)}</span>
					<span class="cstage-person__state">
						{#if trouble}{$_(PICTURE_WORDS[trouble])}{:else if speaking && !away}<Icon name="voice" size={12} />{/if}
						{#if away || speaking || muted}<span class:sr-only={!!trouble}>{$_(away ? 'call_tile.disconnected' : speaking ? 'call_tile.speaking' : 'call_stage.muted')}</span>{/if}
					</span>
				</li>
			{/each}
		</ul>
	</div>
{:else if heroes.length > 0}
	<div class="stage">
		<div class="heroes">{@render tiles(heroes, true)}</div>
		{#if others.length > 0}<div class="strip">{@render tiles(others, false)}</div>{/if}
	</div>
{:else}
	<div class="even">{@render tiles(orderedTiles, false)}</div>
{/if}

<style>
	.room {
		height: 100%;
	}
	.stage {
		display: flex;
		flex-direction: column;
		gap: 12px;
		height: 100%;
	}
	.heroes {
		display: grid;
		flex: 1;
		grid-auto-columns: minmax(0, 1fr);
		grid-auto-flow: column;
		gap: 12px;
		min-height: 180px;
	}
	.strip {
		display: flex;
		flex: none;
		justify-content: safe center;
		gap: 12px;
		overflow-x: auto;
	}
	.strip > :global(*) {
		flex: 0 0 clamp(132px, 20%, 220px);
	}
	/* On a tile this small the name would cover the lower half of the face, and words under the name all of it. */
	.strip :global(.stamp) {
		margin-bottom: 26px;
	}
	.strip :global(.media-tile:has(.away) .stamp) {
		visibility: hidden;
	}
	/* Under a finger two keys of 44 px would cover half of such a picture, and the name. The pin stays and is
	   drawn smaller than it can be pressed; the menu is on the long press. */
	@media (hover: none) and (pointer: coarse) {
		.strip :global(.corner) {
			top: 0;
			right: 0;
		}
		.strip :global(.thing-dots) {
			display: none;
		}
		.strip :global(.pin) {
			padding: 8px;
			border-radius: calc(8px + var(--radius-inner));
			background-clip: content-box;
		}
	}
	.even {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr));
		align-content: safe center;
		gap: 12px;
		min-height: 100%;
	}
	@container (max-width: 560px) {
		.heroes {
			grid-auto-flow: row;
		}
	}
</style>
