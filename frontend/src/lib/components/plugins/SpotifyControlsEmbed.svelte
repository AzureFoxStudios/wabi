<script lang="ts">
	import { embedsBlocked } from '$lib/desktopEmbeds';
	import EmbedNotice from '../EmbedNotice.svelte';
	import { buildSpotifyEmbedUrl, buildSpotifyOpenUrl } from '$lib/spotifyControls';

	export let url: string;
	/** Behind a click-to-load gate (privacy/remoteMedia.ts): do not tell Spotify which page embedded it. */
	export let noReferrer = false;

	$: embedUrl = buildSpotifyEmbedUrl(url);
	$: openUrl = buildSpotifyOpenUrl(url);
</script>

{#if embedUrl && embedsBlocked()}
	<EmbedNotice name="Spotify" href={openUrl ?? url} />
{:else if embedUrl}
	<div class="spotify-controls-card">
		<iframe
			src={embedUrl}
			title="Spotify player"
			referrerpolicy={noReferrer ? 'no-referrer' : undefined}
			loading="lazy"
			allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
			allowfullscreen
		></iframe>
		{#if openUrl}
			<div class="spotify-controls-actions">
				<a href={openUrl} target="_blank" rel="noopener noreferrer">Open in Spotify</a>
			</div>
		{/if}
	</div>
{/if}

<style>
	.spotify-controls-card {
		margin-top: 0.45rem;
		border-radius: 12px;
		border: 1px solid color-mix(in srgb, var(--border-subtle) 76%, transparent);
		background: color-mix(in srgb, var(--surface-raised) 88%, transparent);
		padding: 0.42rem;
	}

	.spotify-controls-card iframe {
		width: 100%;
		height: 152px;
		border: 0;
		border-radius: 10px;
		display: block;
		background: #121212;
	}

	.spotify-controls-actions {
		display: flex;
		justify-content: flex-end;
		margin-top: 0.32rem;
	}

	.spotify-controls-actions a {
		font-size: 0.72rem;
		color: var(--accent-primary-color);
		text-decoration: none;
	}

	.spotify-controls-actions a:hover {
		text-decoration: underline;
	}

	@media (max-width: 768px) {
		.spotify-controls-card iframe {
			height: 132px;
		}
	}
</style>
