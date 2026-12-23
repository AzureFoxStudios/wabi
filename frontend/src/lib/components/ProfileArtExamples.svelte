<script lang="ts">
	import { _ } from '$lib/i18n';
	import { PROFILE_ART_EXAMPLES, type ProfileArtExample } from '$lib/profileArtExamples';
	import { profileMotionAllowed } from '$lib/profileAppearance';
	import ProfileName from './ProfileName.svelte';
	import ProfileMedia from './ProfileMedia.svelte';

	let { onUseDesign }: { onUseDesign: (example: ProfileArtExample) => void } = $props();
	let playing = $state(false);
</script>

<section class="art-examples" aria-labelledby="art-examples-heading">
	<div class="examples-heading">
		<div><h4 id="art-examples-heading">{$_('profile_art.heading')}</h4><p>{$_('profile_art.heading_help')}</p></div>
		<button type="button" class="w-btn w-btn--sm examples-motion" disabled={!$profileMotionAllowed} aria-pressed={playing && $profileMotionAllowed} onclick={() => playing = !playing}>{playing && $profileMotionAllowed ? $_('profile_art.pause') : $_('profile_art.play')}</button>
	</div>
	{#if !$profileMotionAllowed}<p>{$_('profile_art.motion_note')}</p>{/if}
	<div class="examples-grid">
		{#each PROFILE_ART_EXAMPLES as example (example.id)}
			<article class="example-card">
				<div class="example-banner"><ProfileMedia src={example.animation && playing && $profileMotionAllowed ? example.banner : example.still} alt={$_('profile_art.banner_alt', { values: { title: example.title } })} class="example-banner-image" /></div>
				<div class="example-person"><span class="example-avatar" aria-hidden="true">A</span><strong><ProfileName username={$_('profile_art.your_name')} font={example.usernameFont} preview={true} /></strong><span class="example-handle">@your-handle · {$_('profile_art.example')}</span></div>
				<div class="example-info"><h5>{example.title}</h5><p>{example.description}</p><span class="example-spec">{example.canvas}{example.animation ? ` · ${example.animation}` : ''}</span></div>
				<div class="example-downloads"><a href={example.banner} download>{$_('profile_art.download_banner')} · {example.animation ? 'WebP' : 'PNG'}</a>{#if example.gif}<a href={example.gif} download>{$_('profile_art.gif_version')}</a><a href={example.still} download>{$_('profile_art.still_image')} · PNG</a>{/if}<a href={example.nameFile} download>{$_('profile_art.name_design')} · JSON</a>{#if example.source}<a href={example.source} download>{$_('profile_art.animation_source')}</a>{/if}</div>
				<button type="button" class="w-btn w-btn--sm example-edit" onclick={() => onUseDesign(example)}>{$_('profile_art.edit_design', { values: { title: example.title } })}</button>
			</article>
		{/each}
	</div>
	<p>{$_('profile_art.footnote')}</p>
	<a class="examples-pack" href="/profile-art/examples/profile-examples.zip" download>{$_('profile_art.pack')} · ZIP</a>
</section>

<style>
	.art-examples { min-width: 0; margin-top: 24px; padding-top: 20px; border-top: var(--w-bw) solid var(--w-line); }
	.examples-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: 12px; }
	.examples-heading > div { flex: 1 1 200px; }
	h4, h5 { margin: 0; font: var(--w-t-subhead); }
	h5 { font: var(--w-t-label); }
	p { max-width: 68ch; margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-small); }
	.examples-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr)); gap: 16px; margin: 16px 0; }
	.example-card { display: flex; flex-direction: column; min-width: 0; overflow: hidden; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-lg); background: var(--w-bg2); }
	.example-banner { aspect-ratio: 3 / 1; overflow: hidden; background: var(--w-sink); }
	.example-banner :global(.example-banner-image) { display: block; width: 100%; height: 100%; object-fit: cover; }
	.example-person { display: grid; justify-items: start; gap: 2px; padding: 0 14px; }
	.example-avatar { display: grid; place-items: center; width: 44px; height: 44px; margin: -22px 0 6px; border: 3px solid var(--w-bg2); border-radius: var(--w-avr); background: var(--w-raise); font: var(--w-t-label); }
	.example-person strong { min-width: 0; max-width: 100%; }
	.example-handle, .example-spec { color: var(--w-mute); font: var(--w-t-caption); }
	.example-info { padding: 12px 14px 0; }
	.example-spec { display: block; margin-top: 4px; }
	.example-downloads { display: flex; flex: 1; flex-wrap: wrap; align-content: start; gap: 4px 12px; padding: 10px 14px 14px; }
	a { color: var(--w-accent); font: var(--w-t-small); text-underline-offset: 3px; }
	.example-edit { align-self: start; margin: 0 14px 14px; }
	.examples-pack { display: inline-block; margin-top: 8px; }
	@media (pointer: coarse) { .example-downloads a { padding-block: 6px; } }
</style>
