<script lang="ts">
	/**
	 * Docked live-tile strip (calling-audit P1.4).
	 *
	 * When the connected voice channel has ANY inbound wabidb video/screen
	 * feed, render a compact tile strip docked above the composer — inside the
	 * chat stack, never a center-stage takeover (docked-first contract).
	 * Hidden when there is nothing to show. Clicking a tile opens the embedded
	 * call shell via openChannelCallPanel().
	 */
	import {
		selectedRemoteVideo as wabidbRemoteVideoStreams,
		selectedLocalVideoActive as wabidbLocalVideoActive,
		selectedLocalVideo as wabidbLocalPreviewStreams,
		selectedPictureTrouble, nothingToSee, PICTURE_WORDS
	} from '$lib/callingVideoState';
	import { _ } from '$lib/i18n';
	import { isInCall, callMode, openChannelCallPanel } from '$lib/calling';
	import { voiceChannelMembers } from '$lib/presenceStore';
	import { callThing } from '$lib/context-menu/callThing';
	import { thing } from '$lib/context-menu/thing';
	import { bindMediaStream } from '$lib/mediaStreamBinding';

	interface StripTile {
		/** As in `selectedPictureTrouble`. */
		key: string;
		label: string;
		stream: MediaStream;
		isScreen: boolean;
	}

	// Reactive merge: remote feeds + local previews. Svelte 5 contract: all
	// store reads happen in top-level $: derivations; the template only walks
	// the precomputed array.
	// Stable id → display name, so a tile says who it is instead of a raw id.
	$: namesById = (() => {
		const map = new Map<string, string>();
		for (const roster of Object.values($voiceChannelMembers)) {
			for (const member of roster) if (member.username) map.set(member.userId, member.username);
		}
		return map;
	})();

	$: stripTiles = computeStripTiles(
		$wabidbRemoteVideoStreams,
		$wabidbLocalVideoActive,
		$wabidbLocalPreviewStreams,
		$isInCall,
		$callMode,
		namesById,
		$_
	);

	function computeStripTiles(
		remote: Map<string, MediaStream>,
		localActive: boolean,
		localPreviews: Map<'camera' | 'screen', MediaStream>,
		inCall: boolean,
		mode: string | null,
		names: Map<string, string>,
		words: typeof $_
	): StripTile[] {
		if (!inCall || mode !== 'channel') return [];
		const out: StripTile[] = [];
		for (const [key, stream] of remote) {
			const sep = key.lastIndexOf(':');
			const source = key.slice(sep + 1);
			const stableId = key.slice(0, sep);
			const name = names.get(stableId) ?? words('notif.someone');
			out.push({
				key,
				label: source === 'screen' ? words('share_preview.title', { values: { name } }) : name,
				stream,
				isScreen: source === 'screen'
			});
		}
		if (localActive) {
			const camera = localPreviews.get('camera');
			if (camera) out.push({ key: 'own:camera', label: words('call_stage.you'), stream: camera, isScreen: false });
			const screen = localPreviews.get('screen');
			if (screen) out.push({ key: 'own:screen', label: words('voice.your_screen'), stream: screen, isScreen: true });
		}
		return out;
	}

	function openCallView(): void {
		openChannelCallPanel();
	}
</script>

{#if stripTiles.length > 0}
	<div class="voice-live-strip" role="region" aria-label={$_('calls.strip_label')}>
		{#each stripTiles as tile (tile.key)}
			{@const trouble = $selectedPictureTrouble.get(tile.key)}
			{@const why = trouble ? $_(PICTURE_WORDS[trouble]) : ''}
			<button
				type="button"
				class="voice-live-tile"
				class:screen={tile.isScreen}
				use:thing={callThing({ title: tile.label, userId: tile.key.startsWith('own:') ? 'local' : tile.key.slice(0, tile.key.lastIndexOf(':')), open: openCallView })}
				on:click={openCallView}
				aria-label={[`${$_('calls.strip_open')}: ${tile.label}`, why].filter(Boolean).join(', ')}
				title={$_('calls.strip_open')}
			>
				{#if !nothingToSee(trouble)}
					<video
						class="voice-live-video"
						muted
						autoplay
						playsinline
						use:bindMediaStream={tile.stream}
					></video>
				{/if}
				<span class="voice-live-label"><span>{tile.label}</span>{#if why}<span class="voice-live-why">{why}</span>{/if}</span>
			</button>
		{/each}
	</div>
{/if}

<style>
	/* Role tokens only (design contract §5, §8.5): a hairline above, the column surface, video on
	   the sink, the label on an image scrim. Sizes follow the interface scale. */
	.voice-live-strip {
		display: flex;
		gap: 8px;
		padding: 8px 12px;
		overflow-x: auto;
		border-top: var(--w-bw) solid var(--w-line);
		background: var(--w-bg2);
	}

	.voice-live-tile {
		position: relative;
		flex: 0 0 auto;
		width: 160px;
		height: 90px;
		padding: 0;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		background: var(--w-sink);
		cursor: pointer;
		transition: border-color var(--w-dur-1) var(--w-ease);
	}
	.voice-live-tile:hover {
		border-color: var(--w-line-strong);
	}
	.voice-live-tile:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}

	.voice-live-tile.screen {
		width: 240px;
	}

	.voice-live-video {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.voice-live-tile.screen .voice-live-video {
		object-fit: contain;
	}

	.voice-live-label {
		position: absolute;
		left: 6px;
		bottom: 6px;
		max-width: calc(100% - 12px);
		padding: 0 6px;
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--w-bg) 80%, transparent);
		color: var(--w-text);
		font: var(--w-t-caption);
		text-align: start;
	}
	.voice-live-label > span {
		display: block;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	/* The reason may take a second line: half of it would say nothing. */
	.voice-live-label > .voice-live-why {
		color: var(--w-mute);
		white-space: normal;
	}
</style>
