<script lang="ts">
	/**
	 * The stage of a direct or group call. Nobody on camera: the same audio room channel calls use.
	 * With a camera or a shared screen: every picture is a tile, and everybody is in sight.
	 */
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { straightWay, type RenderTile } from '$lib/callRenderModel';
	import type { PresenterOverlayElement, PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import { isMuted } from '$lib/calling';
	import { activeGroupCall, cameraFacing } from '$lib/callingStateStores';
	import { PICTURE_WORDS, selectedPictureTrouble, selectedRemoteVideo } from '$lib/callingVideoState';
	import { videoStreamKey } from '$lib/pictureStreams';
	import { inkFor } from '$lib/theme/identity';
	import CallTiles, { type ShownTile } from './CallTiles.svelte';
	import Icon from './ui/Icon.svelte';

	interface Props {
		callId: string;
		orderedTiles: RenderTile[];
		isSpeaking: (tile: RenderTile) => boolean;
		personOf: (tile: RenderTile) => { avatarUrl: string | null; color: string | undefined; initial: string };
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
		callId, orderedTiles, isSpeaking, personOf,
		presenterOverlayVisible, activePresenterOverlayTileId, presenterOverlayTool, presenterOverlayColor,
		presenterOverlayStrokeWidth, presenterOverlayElementsByTile, onPresenterOverlayChange, onPresenterOverlayActivate
	}: Props = $props();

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
	const hasMedia = $derived(orderedTiles.some((tile) => tile.kind === 'video' || tile.kind === 'screen'));
	const shown = $derived(orderedTiles.map((tile): ShownTile => {
		const person = personOf(tile);
		return {
			id: tile.id,
			kind: tile.kind === 'screen' ? 'screen' : tile.kind === 'video' ? 'camera' : 'person',
			name: nameOf(tile),
			userId: tile.isLocal ? 'local' : tile.participantId,
			stream: tile.stream,
			isLocal: tile.isLocal,
			mirror: tile.isLocal && tile.kind === 'video' && $cameraFacing !== 'environment',
			speaking: isSpeaking(tile),
			muted: mutedOf(tile),
			away: awayOf(tile),
			trouble: troubleOf(tile),
			straight: straightOf(tile),
			avatarUrl: person.avatarUrl,
			color: person.color,
			initial: person.initial
		};
	}));
</script>

<div class="grid-stage">
{#if !hasMedia}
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
{:else}
	<div class="tiles">
		<CallTiles
			{callId}
			tiles={shown}
			{presenterOverlayVisible}
			{activePresenterOverlayTileId}
			{presenterOverlayTool}
			{presenterOverlayColor}
			{presenterOverlayStrokeWidth}
			{presenterOverlayElementsByTile}
			{onPresenterOverlayChange}
			{onPresenterOverlayActivate}
		/>
	</div>
{/if}
</div>

<style>
	.grid-stage {
		height: 100%;
		min-height: 0;
	}
	.room {
		height: 100%;
	}
	.tiles {
		height: 100%;
		min-height: 0;
	}
</style>
