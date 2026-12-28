<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { _ as t, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import ThemeCustomizer from '../ThemeCustomizer.svelte';
	import UniformFontMode from '../UniformFontMode.svelte';
	import EffectsTab from '$lib/effects/EffectsTab.svelte';
	import CRTSettings from '$lib/effects/CRTSettings.svelte';
	import MouseFeelerSettings from '$lib/effects/MouseFeelerSettings.svelte';
	import ChatBackdropSettings from './ChatBackdropSettings.svelte';
	import NewsSettings from '$lib/projectNews/NewsSettings.svelte';
	import Icon from '../ui/Icon.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import { profileAppearance, profileOsReducedMotion, setProfileAppearance, type ProfileAppearance } from '$lib/profileAppearance';
	import { themeStore } from '$lib/theme/themeStore';
	import { THEMES, getThemeById } from '$lib/theme/themes';
	import { saveThemeRecord } from '$lib/theme/themeRecord';
	import {
		themeCharacterWord,
		themeChoiceAction,
		themePickerGroups,
		themePreviewAttributes,
		themePreviewStyle
	} from '$lib/theme/themePicker';
	import {
		getStoredAccessibilitySettings,
		updateAccessibilitySettings,
		type MessageDensity
	} from '$lib/accessibility';
	import { APPEARANCE_TEXT_SIZES, textSizeOptions, textSizeValue } from './settingsFrame';

	$: effectGroups = [
		{ id: 'background', label: $t('et.title'), component: EffectsTab },
		{ id: 'monitor', label: $t('crt.heading'), component: CRTSettings },
		{ id: 'pointer', label: $t('feeler.heading'), component: MouseFeelerSettings }
	];
	let openEffects: Record<string, boolean> = {};

	const themeGroups = themePickerGroups(THEMES);
	const themeCount = Object.keys(THEMES).length;
	const languages = getAvailableLocales().map((locale) => ({ value: locale.code, label: locale.label }));

	let ownMessagesOnRight = false;
	let reducedMotion = false;
	let interfaceScale = 1;
	let messageDensity: MessageDensity = 'cozy';
	let showAllThemes = false;
	let showThemeTuning = false;
	let themeSaveError = '';
	/** Failed saves so far: each failure re-creates the alert so it is read out again. */
	let themeSaveFailures = 0;
	let themeSaveSeq = 0;
	let themeRetrying = false;
	let themeRetryButton: HTMLButtonElement | null = null;
	let themeSaveTimer: ReturnType<typeof setTimeout> | null = null;
	let themeButtons: Record<string, HTMLButtonElement | null> = {};

	const THEME_SAVE_FAILED = $t('appset.theme_save_failed');
	const THEME_SAVE_FAILED_AGAIN = $t('appset.theme_save_failed_again');

	$: customThemeActive = $themeStore.themeId === 'custom';
	$: selectedThemeId = customThemeActive ? null : getThemeById($themeStore.themeId)?.id ?? null;
	// Collapsed, the extra group still shows the chosen theme, so the checked radio never disappears.
	$: visibleThemeGroups = themeGroups
		.map((group) =>
			group.id === 'more' && !showAllThemes
				? { ...group, themes: group.themes.filter((theme) => theme.id === selectedThemeId) }
				: group
		)
		.filter((group) => group.themes.length);
	$: visibleThemeIds = visibleThemeGroups.flatMap((group) => group.themes.map((theme) => theme.id));
	// The one radio Tab lands on: the checked theme, else the first one shown.
	$: themeTabStop = selectedThemeId && visibleThemeIds.includes(selectedThemeId) ? selectedThemeId : visibleThemeIds[0];
	$: textSizes = textSizeOptions(interfaceScale, APPEARANCE_TEXT_SIZES);
	$: textSize = textSizeValue(interfaceScale, textSizes);
	$: profileDecorations = $profileAppearance.showCosmetics;
	$: languageLabel = translatedOr($t, 'settings.language', $t('settings.language'));

	onMount(() => {
		const stored = getStoredAccessibilitySettings();
		ownMessagesOnRight = stored.ownMessagesOnRight;
		reducedMotion = stored.reducedMotion;
		interfaceScale = stored.interfaceScale;
		messageDensity = stored.messageDensity;
		if (customThemeActive) showThemeTuning = true;
	});

	onDestroy(() => {
		if (themeSaveTimer) {
			clearTimeout(themeSaveTimer);
			void persistTheme($themeStore.themeId);
		}
	});

	function translatedOr(translate: (key: string) => string, key: string, fallback: string): string {
		const translated = translate(key);
		return translated && translated !== key ? translated : fallback;
	}

	// ---------------------------------------------------------------- theme
	/**
	 * Applies at once; saving waits for a pause, so arrowing through the radios sends one save.
	 * Choosing the shown theme again after a failed save retries it (themeChoiceAction).
	 */
	function chooseTheme(themeId: string) {
		const action = themeChoiceAction(themeId, $themeStore.themeId, Boolean(themeSaveError));
		if (action === 'none') return;
		if (action === 'apply') themeStore.setThemeId(themeId);
		themeSaveError = '';
		if (themeSaveTimer) clearTimeout(themeSaveTimer);
		themeSaveTimer = setTimeout(() => {
			themeSaveTimer = null;
			void persistTheme(themeId);
		}, action === 'retry' ? 0 : 450);
	}

	/**
	 * Try again keeps its row, and so its focus, while the save runs (aria-busy). A repeat failure
	 * re-reads the alert in new words; a success hands focus to the checked theme before the row
	 * goes, so keyboard focus never falls out of the dialog.
	 */
	async function retryThemeSave() {
		if (themeRetrying) return;
		if (themeSaveTimer) {
			clearTimeout(themeSaveTimer);
			themeSaveTimer = null;
		}
		themeRetrying = true;
		// persistTheme takes the next sequence number; a newer save started meanwhile owns the
		// alert (and the account's copy), so this older retry must not clear it.
		const retrySeq = themeSaveSeq + 1;
		const saved = await persistTheme($themeStore.themeId);
		themeRetrying = false;
		if (!saved || retrySeq !== themeSaveSeq) return;
		if (themeRetryButton && document.activeElement === themeRetryButton) {
			const checked = (selectedThemeId && themeButtons[selectedThemeId]) || (themeTabStop && themeButtons[themeTabStop]) || null;
			checked?.focus();
		}
		themeSaveError = '';
		themeSaveFailures = 0;
	}

	/** True when saved. Only the latest attempt reports, so an older failure never covers a newer choice. */
	async function persistTheme(themeId: string): Promise<boolean> {
		const seq = ++themeSaveSeq;
		try {
			await saveThemeRecord();
			// Once no error shows, the next failure is a first failure again.
			if (seq === themeSaveSeq && !themeSaveError) themeSaveFailures = 0;
			return true;
		} catch (error) {
			console.error('[Settings] Failed to save theme:', error);
			if (seq === themeSaveSeq) {
				themeSaveError = themeSaveFailures > 0 ? THEME_SAVE_FAILED_AGAIN : THEME_SAVE_FAILED;
				themeSaveFailures += 1;
			}
			return false;
		}
	}

	/** Radio keys: arrows move and choose (wrapping across groups), Home/End jump. */
	async function handleThemeKeydown(event: KeyboardEvent, themeId: string) {
		const index = visibleThemeIds.indexOf(themeId);
		let next = -1;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % visibleThemeIds.length;
		else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + visibleThemeIds.length) % visibleThemeIds.length;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = visibleThemeIds.length - 1;
		else return;
		event.preventDefault();
		const target = visibleThemeIds[next];
		chooseTheme(target);
		await tick();
		themeButtons[target]?.focus();
	}

	// ---------------------------------------------------------------- reading
	function updateTextSize(value: number) {
		interfaceScale = updateAccessibilitySettings({ interfaceScale: value }).interfaceScale;
	}

	function updateMessageDensity(value: MessageDensity) {
		messageDensity = updateAccessibilitySettings({ messageDensity: value }).messageDensity;
	}

	function setOwnMessagesOnRight(value: boolean) {
		ownMessagesOnRight = updateAccessibilitySettings({ ownMessagesOnRight: value }).ownMessagesOnRight;
	}

	/** The switch also marks <html data-motion="reduce">, which the newer surfaces read (§4.7). */
	function setReducedMotion(value: boolean) {
		reducedMotion = updateAccessibilitySettings({ reducedMotion: value }).reducedMotion;
		if (typeof document !== 'undefined') {
			if (reducedMotion) document.documentElement.setAttribute('data-motion', 'reduce');
			else document.documentElement.removeAttribute('data-motion');
		}
	}

	function changeLanguage(code: string) {
		void setAppLocale(code);
	}

	// ---------------------------------------------------------------- profile decorations
	const decorationRows: Array<{ key: Exclude<keyof ProfileAppearance, 'showCosmetics'>; label: string; hint: string }> = [
		{ key: 'names', label: 'appset.dec_names', hint: 'appset.dec_names_hint' },
		{ key: 'plates', label: 'appset.dec_plates', hint: 'appset.dec_plates_hint' },
		{ key: 'decorations', label: 'appset.dec_banners', hint: 'appset.dec_banners_hint' },
		{ key: 'animate', label: 'appset.dec_anim', hint: 'appset.dec_anim_hint' }
	];
</script>

<!-- Theme -->
<section class="settings-block" aria-labelledby="appearance-theme-title">
	<h3 class="settings-block__title" id="appearance-theme-title">{$t('settings.appearance.theme')}</h3>
	<p class="settings-block__hint">{$t('appset.theme_hint')}</p>

	<div class="theme-picker" role="radiogroup" aria-labelledby="appearance-theme-title">
		{#each visibleThemeGroups as group (group.id)}
			<div class="theme-picker__kicker w-kicker" id="theme-group-{group.id}">{group.label}</div>
			<div class="theme-picker__grid">
				{#each group.themes as theme (theme.id)}
					{@const selected = theme.id === selectedThemeId}
					{@const word = themeCharacterWord(theme)}
					<button
						type="button"
						role="radio"
						class="theme-option"
						aria-checked={selected}
						aria-describedby="theme-group-{group.id}"
						tabindex={theme.id === themeTabStop ? 0 : -1}
						title={theme.description}
						data-theme-option={theme.id}
						bind:this={themeButtons[theme.id]}
						on:click={() => chooseTheme(theme.id)}
						on:keydown={(event) => handleThemeKeydown(event, theme.id)}
					>
						<span class="theme-preview" style={themePreviewStyle(theme)} {...themePreviewAttributes(theme)} aria-hidden="true">
							<span class="theme-preview__rail"><i></i><i></i><i></i></span>
							<span class="theme-preview__page"><b>Aa</b><i><span class="theme-preview__sig"></span></i><i></i></span>
							<span class="theme-preview__seal"></span>
							<span class="theme-preview__primary"></span>
						</span>
						<span class="theme-option__name">
							{#if selected}<Icon name="check" size={14} stroke={2.25} />{/if}
							<span class="theme-option__label">{theme.name}</span>
							{#if word}<small class="theme-option__word">{word}</small>{/if}
						</span>
					</button>
				{/each}
			</div>
		{/each}
	</div>

	<div class="theme-picker__foot">
		<button
			type="button"
			class="w-btn w-btn--quiet w-btn--sm theme-picker__more"
			aria-expanded={showAllThemes}
			on:click={() => (showAllThemes = !showAllThemes)}
		>
			{showAllThemes ? $t('appset.show_fewer') : $t('settings.appearance.show_all_themes', { values: { count: themeCount } })}
			<Icon name={showAllThemes ? 'chevUp' : 'chevDown'} size={16} />
		</button>
		{#if customThemeActive}<span class="theme-picker__custom">{$t('appset.custom_theme_active')}</span>{/if}
	</div>
	{#if themeSaveError}
		<div class="settings-block__error settings-error-row">
			{#key themeSaveFailures}
				<p class="w-field-error" role="alert"><Icon name="alert" size={14} />{themeSaveError}</p>
			{/key}
			<button
				type="button"
				class="w-btn w-btn--sm"
				aria-busy={themeRetrying}
				bind:this={themeRetryButton}
				on:click={retryThemeSave}>{$t('messages.zip_preview.retry')}</button
			>
		</div>
	{/if}

	<!-- Your own theme, behind its own disclosure row under the picker (§7.25). -->
	<button
		type="button"
		class="w-disclosure theme-tuning__toggle"
		aria-expanded={showThemeTuning}
		aria-controls={showThemeTuning ? 'appearance-theme-tuning' : undefined}
		on:click={() => (showThemeTuning = !showThemeTuning)}
	>
		<Icon name="chevRight" size={16} />
		{$t('appset.customize_theme')}
	</button>
	{#if showThemeTuning}
		<div class="w-disclosure__body settings-disclosure__body" id="appearance-theme-tuning">
			<ThemeCustomizer />
		</div>
	{/if}
</section>

<!-- Reading -->
<section class="settings-block" aria-labelledby="appearance-reading-title">
	<h3 class="settings-block__title" id="appearance-reading-title">{$t('settings.appearance.reading')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-text-size">{$t('settings.appearance.text_size')}</p>
				<p class="w-srow__hint">{$t('appset.text_size_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented labelledby="appearance-text-size" options={textSizes} value={textSize} onchange={updateTextSize} />
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-density">{$t('settings.appearance.density')}</p>
				<p class="w-srow__hint">{$t('appset.density_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented
					labelledby="appearance-density"
					options={[{ value: 'cozy', label: $t('settings.appearance.cozy') }, { value: 'compact', label: $t('settings.appearance.compact') }]}
					value={messageDensity}
					onchange={(value) => updateMessageDensity(value as MessageDensity)}
				/>
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-reduce-motion">{$t('settings.appearance.reduce_motion')}</p>
				<p class="w-srow__hint">
					{$t('appset.reduce_motion_hint')}{$profileOsReducedMotion ? ' ' + $t('appset.os_motion') : ''}
				</p>
			</div>
			<div class="w-srow__control">
				<Switch
					labelledby="appearance-reduce-motion"
					checked={reducedMotion || $profileOsReducedMotion}
					disabled={$profileOsReducedMotion}
					onchange={setReducedMotion}
				/>
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-own-right">{$t('settings.appearance.own_right')}</p>
				<p class="w-srow__hint">{$t('appset.own_right_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="appearance-own-right" checked={ownMessagesOnRight} onchange={setOwnMessagesOnRight} />
			</div>
		</div>
		<UniformFontMode />
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-language">{languageLabel}</p>
				<p class="w-srow__hint">{$t('appset.language_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Select ariaLabel={languageLabel} heading={languageLabel} align="end" options={languages} value={$currentLocale || 'en'} onchange={changeLanguage} />
			</div>
		</div>
	</div>
</section>

<!-- Chat background: one picker -->
<ChatBackdropSettings />

<!-- Profile decorations (how other people's profiles look here) -->
<section class="settings-block" aria-labelledby="appearance-decorations-title">
	<h3 class="settings-block__title" id="appearance-decorations-title">{$t('appset.h_decorations')}</h3>
	<p class="settings-block__hint">{$t('appset.decorations_hint')}</p>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="appearance-decorations">{$t('appset.show_decorations')}</p>
				<p class="w-srow__hint">{$t('appset.show_decorations_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="appearance-decorations" checked={profileDecorations} onchange={(value) => setProfileAppearance({ showCosmetics: value })} />
			</div>
		</div>
		{#each decorationRows as row (row.key)}
			<div class="w-srow settings-srow--sub" class:settings-srow--off={!profileDecorations}>
				<div class="w-srow__text">
					<p class="w-srow__label" id="appearance-decoration-{row.key}">{$t(row.label)}</p>
					<p class="w-srow__hint">
						{#if !profileDecorations}{$t('appset.dec_turn_on')}{:else if row.key === 'animate'}{$t(row.hint)} {$t('appset.dec_reduce_keep')}{:else}{$t(row.hint)}{/if}
					</p>
				</div>
				<div class="w-srow__control">
					<Switch
						labelledby="appearance-decoration-{row.key}"
						disabled={!profileDecorations}
						checked={$profileAppearance[row.key]}
						onchange={(value) => setProfileAppearance({ [row.key]: value })}
					/>
				</div>
			</div>
		{/each}
	</div>
</section>

<!-- Effects: decoration that moves or bends the screen. All off until asked for; each saves as it changes. -->
<section class="settings-block" aria-labelledby="appearance-effects-title">
	<h3 class="settings-block__title" id="appearance-effects-title">{$t('appset.h_effects')}</h3>
	<p class="settings-block__hint">{$t('appset.effects_hint')}</p>
	{#each effectGroups as group (group.id)}
		<button
			type="button"
			class="w-disclosure"
			aria-expanded={openEffects[group.id]}
			aria-controls={openEffects[group.id] ? `appearance-${group.id}` : undefined}
			on:click={() => (openEffects[group.id] = !openEffects[group.id])}
		>
			<Icon name="chevRight" size={16} />
			{group.label}
		</button>
		{#if openEffects[group.id]}
			<div class="settings-disclosure__body" id="appearance-{group.id}"><svelte:component this={group.component} /></div>
		{/if}
	{/each}
</section>

<section class="settings-block" aria-labelledby="appearance-news-title">
	<h3 class="settings-block__title" id="appearance-news-title">{$t('project_news.set_title')}</h3>
	<NewsSettings />
</section>
