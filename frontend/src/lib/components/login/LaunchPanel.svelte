<script lang="ts">
	import type { LaunchPageConfig } from '$lib/api';

	let { config }: { config: LaunchPageConfig } = $props();
</script>

<section class="launch-panel">
	{#if config.heroImageUrl}
		<img class="launch-hero-image" src={config.heroImageUrl} alt={config.brandName} />
	{/if}
	{#if config.brandName}
		<div class="launch-brand">{config.brandName}</div>
	{/if}
	{#if config.heroTitle || config.headline}
		<h1>{config.heroTitle || config.headline}</h1>
	{/if}
	{#if config.heroBody || config.subheadline}
		<p>{config.heroBody || config.subheadline}</p>
	{/if}
	{#if config.heroPrimaryCtaLabel && config.heroPrimaryCtaUrl}
		<a class="launch-primary-cta" href={config.heroPrimaryCtaUrl} target="_blank" rel="noreferrer">
			{config.heroPrimaryCtaLabel}
		</a>
	{/if}
	{#if config.highlights?.length}
		<ul class="launch-highlights">
			{#each config.highlights as highlight, i (i)}
				<li>
					<strong>{highlight.title}</strong>
					<span>{highlight.description}</span>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	/* The host's page beside the sign-in form: words on the page, not a card. The host's palette
	   (--launch-*) and its own CSS still win; without one it is drawn with Wabi's roles. */
	.launch-panel {
		--ink: var(--launch-text, var(--w-text));
		display: flex;
		flex-direction: column;
		gap: 16px;
		color: var(--ink);
	}
	.launch-hero-image {
		width: 100%;
		max-height: 260px;
		border-radius: var(--radius-md);
		object-fit: cover;
	}
	.launch-brand {
		color: color-mix(in srgb, var(--ink) 72%, transparent);
		font: var(--w-t-kicker);
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.launch-panel h1 {
		margin: 0;
		font: var(--w-t-display);
		text-wrap: balance;
	}
	.launch-panel p {
		max-width: 52ch;
		margin: 0;
		color: color-mix(in srgb, var(--ink) 84%, transparent);
		font: var(--w-t-read);
		text-wrap: pretty;
	}
	.launch-primary-cta {
		align-self: flex-start;
		padding: 9px 18px;
		border: var(--w-bw) solid var(--launch-accent, var(--w-line-strong));
		border-radius: var(--radius-md);
		color: var(--ink);
		font: var(--w-t-label);
		text-decoration: none;
	}
	.launch-primary-cta:hover {
		background: color-mix(in srgb, var(--launch-accent, var(--w-text)) 12%, transparent);
	}
	.launch-primary-cta:focus-visible {
		outline: 2px solid var(--launch-accent, var(--w-accent));
		outline-offset: 2px;
	}
	.launch-highlights {
		margin: 8px 0 0;
		padding: 0;
		border-top: var(--w-bw) solid color-mix(in srgb, var(--ink) 18%, transparent);
		list-style: none;
	}
	.launch-highlights li {
		display: grid;
		grid-template-columns: minmax(96px, 0.4fr) 1fr;
		gap: 4px 20px;
		padding: 12px 0;
		border-bottom: var(--w-bw) solid color-mix(in srgb, var(--ink) 18%, transparent);
	}
	.launch-highlights strong {
		font: var(--w-t-label);
	}
	.launch-highlights span {
		color: color-mix(in srgb, var(--ink) 76%, transparent);
		font: var(--w-t-small);
	}
	@media (max-width: 480px) {
		.launch-highlights li {
			grid-template-columns: 1fr;
		}
	}
</style>
