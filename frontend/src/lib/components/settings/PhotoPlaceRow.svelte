<!-- Settings › Privacy & security: photos and films lose the place they were taken before they are sent (privacy/photoPlace.ts). -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Switch from '$lib/components/ui/Switch.svelte';
	import { photoPlaceOut, setPhotoPlaceOut } from '$lib/privacy/photoPlace';
</script>

<section class="settings-block" aria-labelledby="privacy-photo-place">
	<h3 class="settings-block__title" id="privacy-photo-place">{$_('photo_place.title')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="privacy-photo-place-label">{$_('photo_place.label')}</p>
				<p class="w-srow__hint" id="privacy-photo-place-hint">{$_('photo_place.hint')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="privacy-photo-place-label" describedby="privacy-photo-place-hint" checked={$photoPlaceOut} onchange={setPhotoPlaceOut} />
			</div>
		</div>
	</div>
</section>
