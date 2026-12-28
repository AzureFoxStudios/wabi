<script lang="ts">
	import { _ } from '$lib/i18n';
	import {
		getStoredAccessibilitySettings,
		updateAccessibilitySettings,
		type RoleColorMode
	} from '$lib/accessibility';
	import {
		animationPassStore,
		updateAnimationPassSettings,
		type AnimationPassPreset,
		type AnimationPassLevel
	} from '$lib/animationPass';
	import { animationQuality } from '$lib/motion/animationQuality';
	import { profileOsReducedMotion } from '$lib/profileAppearance';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import UiSizeRow from './UiSizeRow.svelte';
	import { ACCESSIBILITY_TEXT_SIZES, textSizeOptions, textSizeValue } from './settingsFrame';

	const stored = getStoredAccessibilitySettings();
	let interfaceScale = stored.interfaceScale;
	let colorAssistEnabled = stored.colorAssistEnabled;
	let saturation = stored.saturation;
	let contrast = stored.contrast;
	let reducedMotion = stored.reducedMotion;
	let animationPassEnabled = $animationPassStore.enabled;
	let animationPassPreset: AnimationPassPreset = $animationPassStore.preset;
	let animationPassLevel: AnimationPassLevel = $animationPassStore.level;
	let animationPassDurationMultiplier = $animationPassStore.durationMultiplier;
	let roleColorMode: RoleColorMode = stored.roleColorMode;

	const presetOptions: Array<{ value: AnimationPassPreset; label: string }> = [
		{ value: 'slip', label: $_('a11y.preset_slip') },
		{ value: 'fade', label: $_('a11y.preset_fade') },
		{ value: 'scale', label: $_('a11y.preset_scale') },
		{ value: 'flip', label: $_('a11y.preset_flip') }
	];

	$: textSizes = textSizeOptions(interfaceScale, ACCESSIBILITY_TEXT_SIZES);
	$: textSize = textSizeValue(interfaceScale, textSizes);
	// The device setting reduces motion everywhere (motion.css), whatever the switch says.
	$: motionReduced = reducedMotion || $profileOsReducedMotion;
	$: motionPolishAvailable = animationPassEnabled && !motionReduced;

	const percent = (value: number) => `${Math.round(value * 100)}%`;
	const fill = (value: number, min: number, max: number) => `--w-range-fill: ${((value - min) / (max - min)) * 100}%`;

	function updateTextSize(value: number) {
		interfaceScale = updateAccessibilitySettings({ interfaceScale: value }).interfaceScale;
	}

	function setColorAssist(value: boolean) {
		colorAssistEnabled = updateAccessibilitySettings({ colorAssistEnabled: value }).colorAssistEnabled;
	}

	function updateSaturation(value: number) {
		saturation = updateAccessibilitySettings({ saturation: value }).saturation;
	}

	function updateContrast(value: number) {
		contrast = updateAccessibilitySettings({ contrast: value }).contrast;
	}

	/** Also marks <html data-motion="reduce">, which the newer surfaces read (§4.7). */
	function setReducedMotion(value: boolean) {
		reducedMotion = updateAccessibilitySettings({ reducedMotion: value }).reducedMotion;
		if (typeof document !== 'undefined') {
			if (reducedMotion) document.documentElement.setAttribute('data-motion', 'reduce');
			else document.documentElement.removeAttribute('data-motion');
		}
	}

	function setAnimationPass(value: boolean) {
		animationPassEnabled = updateAnimationPassSettings({ enabled: value }).enabled;
	}

	function updateAnimationPreset(value: string) {
		animationPassPreset = updateAnimationPassSettings({ preset: value as AnimationPassPreset }).preset;
	}

	function updateAnimationLevel(value: AnimationPassLevel) {
		animationPassLevel = updateAnimationPassSettings({ level: value }).level;
	}

	function updateAnimationDurationMultiplier(value: number) {
		animationPassDurationMultiplier = updateAnimationPassSettings({ durationMultiplier: value }).durationMultiplier;
	}

	function updateRoleColorMode(mode: RoleColorMode) {
		roleColorMode = updateAccessibilitySettings({ roleColorMode: mode }).roleColorMode;
	}

	function resetAccessibilityVisuals() {
		const next = updateAccessibilitySettings({
			interfaceScale: 1,
			colorAssistEnabled: false,
			saturation: 1,
			contrast: 1,
			reducedMotion: false,
			roleColorMode: 'full'
		});
		interfaceScale = next.interfaceScale;
		colorAssistEnabled = next.colorAssistEnabled;
		saturation = next.saturation;
		contrast = next.contrast;
		setReducedMotion(next.reducedMotion);
		roleColorMode = next.roleColorMode;

		const animationReset = updateAnimationPassSettings({
			enabled: true,
			preset: 'slip',
			level: 'balanced',
			durationMultiplier: 1
		});
		animationPassEnabled = animationReset.enabled;
		animationPassPreset = animationReset.preset;
		animationPassLevel = animationReset.level;
		animationPassDurationMultiplier = animationReset.durationMultiplier;
	}
</script>

<!-- Reading and color -->
<section class="settings-block" aria-labelledby="a11y-seeing-title">
	<h3 class="settings-block__title" id="a11y-seeing-title">{$_('a11y.seeing')}</h3>
	<div class="w-srows">
		<UiSizeRow />
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-text-size">{$_('a11y.text_size')}</p>
				<p class="w-srow__hint">{$_('a11y.text_size_desc')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented labelledby="a11y-text-size" options={textSizes} value={textSize} onchange={updateTextSize} />
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-color-assist">{$_('a11y.color_assist')}</p>
				<p class="w-srow__hint">{$_('a11y.color_assist_desc')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="a11y-color-assist" checked={colorAssistEnabled} onchange={setColorAssist} />
			</div>
		</div>
		{#if colorAssistEnabled}
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label" id="a11y-saturation">{$_('a11y.saturation')}</p>
					<p class="w-srow__hint">{percent(saturation)}</p>
				</div>
				<div class="w-srow__control">
					<input
						class="w-range settings-range"
						type="range"
						min="0.6"
						max="1.8"
						step="0.05"
						value={saturation}
						style={fill(saturation, 0.6, 1.8)}
						aria-labelledby="a11y-saturation"
						aria-valuetext={percent(saturation)}
						on:input={(event) => updateSaturation(parseFloat(event.currentTarget.value))}
					/>
				</div>
			</div>
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label" id="a11y-contrast">{$_('a11y.contrast')}</p>
					<p class="w-srow__hint">{percent(contrast)}</p>
				</div>
				<div class="w-srow__control">
					<input
						class="w-range settings-range"
						type="range"
						min="0.8"
						max="1.4"
						step="0.05"
						value={contrast}
						style={fill(contrast, 0.8, 1.4)}
						aria-labelledby="a11y-contrast"
						aria-valuetext={percent(contrast)}
						on:input={(event) => updateContrast(parseFloat(event.currentTarget.value))}
					/>
				</div>
			</div>
		{/if}
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-name-colors">{$_('a11y.name_colors')}</p>
				<p class="w-srow__hint">{$_('a11y.name_colors_desc')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented
					labelledby="a11y-name-colors"
					options={[{ value: 'full', label: $_('a11y.name_colored') }, { value: 'dot', label: $_('a11y.name_dot') }, { value: 'off', label: $_('a11y.off') }]}
					value={roleColorMode}
					onchange={(value) => updateRoleColorMode(value as RoleColorMode)}
				/>
			</div>
		</div>
	</div>
</section>

<!-- Motion -->
<section class="settings-block" aria-labelledby="a11y-motion-title">
	<h3 class="settings-block__title" id="a11y-motion-title">{$_('a11y.motion')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-reduce-motion">{$_('a11y.reduce_motion')}</p>
				<p class="w-srow__hint">
					{$_('a11y.reduce_motion_desc')}{$profileOsReducedMotion ? $_('a11y.os_reduce') : ''}
				</p>
			</div>
			<div class="w-srow__control">
				<Switch
					labelledby="a11y-reduce-motion"
					checked={reducedMotion || $profileOsReducedMotion}
					disabled={$profileOsReducedMotion}
					onchange={setReducedMotion}
				/>
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-simple-animations">
					{$_('appset.simple_anim')}
					{#if $animationQuality.cssOnly && !$animationQuality.userOverride}<span class="w-tag settings-auto-tag">{$_('appset.auto')}</span>{/if}
				</p>
				<p class="w-srow__hint">{$_('appset.simple_anim_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Switch
					labelledby="a11y-simple-animations"
					checked={$animationQuality.cssOnly}
					onchange={(value) => animationQuality.setCssOnly(value)}
				/>
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="a11y-motion-polish">{$_('a11y.motion_polish')}</p>
				<p class="w-srow__hint">
					{#if motionReduced}{$_('a11y.polish_off')}{:else}{$_('a11y.polish_on')}{/if}
				</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="a11y-motion-polish" disabled={motionReduced} checked={animationPassEnabled && !motionReduced} onchange={setAnimationPass} />
			</div>
		</div>
		{#if motionPolishAvailable}
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label">{$_('a11y.style')}</p>
					<p class="w-srow__hint">{$_('a11y.style_desc')}</p>
				</div>
				<div class="w-srow__control">
					<Select ariaLabel={$_('a11y.motion_style')} align="end" options={presetOptions} value={animationPassPreset} onchange={updateAnimationPreset} />
				</div>
			</div>
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label" id="a11y-motion-detail">{$_('a11y.detail')}</p>
					<p class="w-srow__hint">{$_('a11y.detail_desc')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="a11y-motion-detail"
						options={[{ value: 'balanced', label: $_('a11y.balanced') }, { value: 'full', label: $_('a11y.full') }]}
						value={animationPassLevel}
						onchange={(value) => updateAnimationLevel(value as AnimationPassLevel)}
					/>
				</div>
			</div>
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label" id="a11y-motion-speed">{$_('a11y.duration')}</p>
					<p class="w-srow__hint">{$_('a11y.of_usual', { values: { value: percent(animationPassDurationMultiplier) } })}</p>
				</div>
				<div class="w-srow__control">
					<input
						class="w-range settings-range"
						type="range"
						min="0.7"
						max="1.6"
						step="0.05"
						value={animationPassDurationMultiplier}
						style={fill(animationPassDurationMultiplier, 0.7, 1.6)}
						aria-labelledby="a11y-motion-speed"
						aria-valuetext={$_('a11y.of_usual', { values: { value: percent(animationPassDurationMultiplier) } })}
						on:input={(event) => updateAnimationDurationMultiplier(parseFloat(event.currentTarget.value))}
					/>
				</div>
			</div>
		{/if}
	</div>
</section>

<!-- The page's foot: one quiet row under the last section, not a section of its own. -->
<section class="settings-block settings-block--foot" aria-labelledby="a11y-reset-title">
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id="a11y-reset-title">{$_('a11y.reset_title')}</p>
			<p class="w-srow__hint">{$_('a11y.reset_desc')}</p>
		</div>
		<div class="w-srow__control">
			<button type="button" class="w-btn" on:click={resetAccessibilityVisuals}>{$_('a11y.reset')}</button>
		</div>
	</div>
</section>
