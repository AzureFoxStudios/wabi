<script lang="ts">
	import { safeNameStyle } from '$lib/addons/nameStyles';
	import { profileNamesVisible, profilePlatesVisible, profileMotionAllowed } from '$lib/profileAppearance';
	import { normalizeNameDesign, nameDesignPlateStyle, type EditableUsernameFont } from '$lib/profileDesign';
	import { identityFor } from '$lib/theme/identity';
	import { identityInk } from '$lib/theme/roles';
	import type { Theme } from '$lib/theme/themeTypes';
	import { sharedNameFont } from '$lib/theme/themeStore';
	let { username, font = null, color = '', preview = false, theme = null }: {
		username: string; font?: EditableUsernameFont | null; color?: string; preview?: boolean;
		/** The theme behind the name when it is not the one on screen: a profile that wears its own. */
		theme?: Theme | null;
	} = $props();
	const design = $derived(normalizeNameDesign(font?.design));
	const showName = $derived(preview || $profileNamesVisible);
	const showPlate = $derived((preview || $profilePlatesVisible) && design?.plate !== 'none');
	// A chosen color is identity data, never painted raw: --ink keeps its hue at 4.5:1 in the theme on screen.
	// Any color identityInk can read (#rgb, #rrggbb, rgb()) is inked; the result is a computed hex, so the user's
	// string never reaches the style attribute. Anything else (a CSS variable, a gradient) inherits the row's text.
	const ink = $derived((theme && color ? identityInk(color, theme) : $identityFor(color))?.ink ?? '');
	// On the name, as a dot beside it or not at all: "Name colors" in Settings › Accessibility. A preview shows what others get.
	const textStyle = $derived((ink && preview ? 'color:var(--ink);' : '') + (!preview && $sharedNameFont ? safeNameStyle($sharedNameFont as EditableUsernameFont) : safeNameStyle(font, showName)));
</script>

<span class="profile-nameplate" class:decorated={showPlate && !!design} class:inked={!!ink && !preview} style={(ink ? `--ink:${ink};` : '') + (showPlate ? nameDesignPlateStyle(design) : '')}>
	<span class="profile-name-text" class:shimmer={showName && design?.effect === 'shimmer' && $profileMotionAllowed} style={textStyle}>{username}</span>
</span>

<style>
	.profile-nameplate { display: inline-flex; align-items: center; max-width: 100%; min-width: 0; vertical-align: middle; }
	.profile-nameplate.decorated { padding: 0.1em 0.45em; border-radius: var(--radius-sm); }
	.profile-name-text { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.inked .profile-name-text { color: var(--ink); }
	:global(:root:is([data-role-color-mode='dot'], [data-role-color-mode='off'])) .inked .profile-name-text { color: inherit; }
	:global(:root[data-role-color-mode='dot']) .inked::before { content: ''; flex: none; width: 6px; height: 6px; margin-inline-end: 0.4em; border-radius: 50%; background: var(--ink); }
	.shimmer { background-size: 200% 100%; animation: shimmer var(--profile-shimmer-seconds, 8s) linear infinite; }
	@keyframes shimmer { from { background-position: 0% 50%; } to { background-position: 200% 50%; } }
	@media (prefers-reduced-motion: reduce) { .shimmer { animation: none; } }
	:global(html[data-reduce-motion='true']) .shimmer { animation: none; }
	@media (forced-colors: active) { .profile-name-text { background: none !important; color: CanvasText !important; filter: none !important; } .profile-nameplate.decorated { border: 1px solid CanvasText !important; background: none !important; } }
</style>
