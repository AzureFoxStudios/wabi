<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { _ as t, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import ThemeCustomizer from '../ThemeCustomizer.svelte';
	import UniformFontMode from '../UniformFontMode.svelte';
	import EffectsTab from '$lib/effects/EffectsTab.svelte';
	import CRTSettings from '$lib/effects/CRTSettings.svelte';
	import MouseFeelerSettings from '$lib/effects/MouseFeelerSettings.svelte';
	import { applyFeelerSettings, DEFAULT_FEELER_SETTINGS } from '$lib/effects/mouseFeelerConfig';
	import ChatBackdropSettings from './ChatBackdropSettings.svelte';
	import NewsSettings from '$lib/projectNews/NewsSettings.svelte';
	import UploadArrivalSettings from '$lib/uploadArrival/UploadArrivalSettings.svelte';
	import SettingsPart from './SettingsPart.svelte';
	import { pageSearch, takePageSearch } from './settingsParts';
	import Icon from '../ui/Icon.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import UiSizeRow from './UiSizeRow.svelte';
	import { profileAppearance, profileOsReducedMotion, setProfileAppearance, type ProfileAppearance } from '$lib/profileAppearance';
	import { ownTheme, sceneryChoice, setScenery, themeStore } from '$lib/theme/themeStore';
	import { SCENERIES, type Scenery } from '$lib/theme/ambientOverride';
	import { THEMES, getThemeById } from '$lib/theme/themes';
	import { saveThemeNow, saveThemeRecord, saveThemeSoon } from '$lib/theme/themeRecord';
	import { resetThemePreferences } from '$lib/theme/themeApi';
	import { getAuthToken } from '$lib/authSession';
	import { confirmAction } from '$lib/confirm';
	import { showToast } from '$lib/toast';
	import {
		frontThemeIds,
		themeChoiceAction,
		THEME_GROUPS,
		themePickerGroups,
		themePreviewAttributes,
		themePreviewStyle
	} from '$lib/theme/themePicker';
	import { loadLookFaces } from '$lib/theme/looks';
	import type { Theme } from '$lib/theme/themeTypes';
	import {
		getStoredAccessibilitySettings,
		updateAccessibilitySettings,
		type MessageDensity
	} from '$lib/accessibility';
	import { APPEARANCE_TEXT_SIZES, textSizeOptions, textSizeValue } from './settingsFrame';

	const themeGroups = themePickerGroups(THEMES);
	const languages = getAvailableLocales().map((locale) => ({ value: locale.code, label: locale.label }));

	let ownMessagesOnRight = false;
	let reducedMotion = false;
	let interfaceScale = 1;
	let messageDensity: MessageDensity = 'cozy';
	let showMoreThemes = false;
	let showBackgroundTuning = false;
	let showThemeTuning = false;
	let showDecorationChoices = false;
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
	$: selectedThemeId = customThemeActive && $ownTheme ? 'custom' : getThemeById($themeStore.themeId)?.id ?? null;
	// Folded, the row on top holds the worn theme; folded out, it keeps as it is and the worn one may be below.
	let frontIds: readonly string[] = [];
	$: frontIds = frontThemeIds(frontIds, showMoreThemes && frontIds.length ? null : selectedThemeId, $ownTheme !== null);
	$: frontThemes = frontIds.map((id) => (id === 'custom' ? $ownTheme : THEMES[id])).filter((theme): theme is Theme => Boolean(theme));
	$: moreGroups = themeGroups.map((group) => ({ ...group, themes: group.themes.filter((theme) => !frontIds.includes(theme.id)) })).filter((group) => group.themes.length);
	$: moreThemes = moreGroups.flatMap((group) => group.themes);
	/** The one radio Tab lands on in a set: the checked one, else the first. */
	$: tabStopOf = (themes: Theme[]) => (themes.some((theme) => theme.id === selectedThemeId) ? selectedThemeId : themes[0]?.id);
	$: textSizes = textSizeOptions(interfaceScale, APPEARANCE_TEXT_SIZES);
	$: textSize = textSizeValue(interfaceScale, textSizes);
	$: profileDecorations = $profileAppearance.showCosmetics;
	$: decorationsShown = decorationRows.filter((row) => $profileAppearance[row.key]).length;
	$: motionReduced = reducedMotion || $profileOsReducedMotion;
	$: sceneryHint = $t(!$sceneryChoice.hasScenery ? 'appset.scenery_none' : motionReduced && $sceneryChoice.scenery === 'moving' ? 'appset.scenery_reduced' : 'appset.scenery_hint');
	$: languageLabel = translatedOr($t, 'settings.language', $t('settings.language'));

	onMount(() => {
		// The previews write "Aa" in each look's own face; without the faces they fall back to a plain one.
		loadLookFaces().catch(() => {});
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
		saveThemeNow();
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
	// "Search settings" found a theme by its name: its card is shown and focused, not chosen.
	$: void showTheme(takePageSearch($pageSearch, 'appearance'));
	async function showTheme(themeId: string | null) {
		if (!themeId) return;
		await tick();
		if (!frontIds.includes(themeId)) showMoreThemes = true;
		await tick();
		themeButtons[themeId]?.focus();
	}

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
			const checked = (selectedThemeId && themeButtons[selectedThemeId]) || themeButtons[frontIds[0]] || null;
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

	/** Radio keys: arrows move and choose within a set, wrapping; Home and End jump. */
	async function handleThemeKeydown(event: KeyboardEvent, themeId: string, set: Theme[]) {
		const index = set.findIndex((theme) => theme.id === themeId);
		const last = set.length - 1;
		let next = -1;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = index === last ? 0 : index + 1;
		else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = index === 0 ? last : index - 1;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = last;
		else return;
		event.preventDefault();
		const target = set[next].id;
		chooseTheme(target);
		await tick();
		themeButtons[target]?.focus();
	}

	function chooseScenery(value: Scenery) {
		setScenery(value);
		saveThemeSoon(() => showToast($t('et.save_failed'), 'error'));
	}

	async function resetTheme() {
		if (!(await confirmAction({ title: $t('theme_c.reset_title'), body: $t('theme_c.reset_body'), confirm: $t('theme_c.reset_to_default'), danger: true }))) return;
		try {
			if (getAuthToken()) await resetThemePreferences();
			themeStore.reset();
			applyFeelerSettings({ ...DEFAULT_FEELER_SETTINGS });
			if (!getAuthToken()) await saveThemeRecord();
		} catch (error) {
			console.error('[Theme] Could not reset the theme:', error);
			showToast($t('theme_c.reset_failed'), 'error');
		}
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

{#snippet card(theme: Theme, set: Theme[], groupId: string | undefined = undefined)}
	{@const selected = theme.id === selectedThemeId}
	<button
		type="button"
		role="radio"
		class="theme-option"
		aria-checked={selected}
		aria-describedby={groupId}
		tabindex={theme.id === tabStopOf(set) ? 0 : -1}
		title={theme.description || undefined}
		data-theme-option={theme.id}
		bind:this={themeButtons[theme.id]}
		on:click={() => chooseTheme(theme.id)}
		on:keydown={(event) => handleThemeKeydown(event, theme.id, set)}
	>
		<span class="theme-preview theme-art" style={themePreviewStyle(theme)} {...themePreviewAttributes(theme)} aria-hidden="true">
			<span class="theme-preview__rail"><i></i><i></i><i></i></span>
			<span class="theme-preview__page"><b>{THEME_GROUPS.thai.includes(theme.id) ? 'กขค' : 'Aa'}</b><i><span class="theme-preview__sig"></span></i><i></i></span>
			<span class="theme-preview__seal"></span>
			<span class="theme-preview__primary"></span>
		</span>
		<span class="theme-option__name">
			{#if selected}<Icon name="check" size={14} stroke={2.25} />{/if}
			<!-- "Loy Krathong · ลอยกระทง": on a narrow card the Thai name moves to a line of its own, whole. -->
			<span class="theme-option__label">{#each (theme.id === 'custom' ? $t('appset.own_theme') : theme.name).split(' · ') as part, i}{i ? ' · ' : ''}<span>{part}</span>{/each}</span>
		</span>
	</button>
{/snippet}

<!-- A title that only repeats the open part's name in the strip is there for screen readers and the settings search. -->
<SettingsPart page="appearance" part="theme">
	<section class="settings-block" aria-labelledby="appearance-theme-title">
		<h3 class="settings-block__title sr-only" id="appearance-theme-title">{$t('settings.appearance.theme')}</h3>
		<p class="settings-block__hint">{$t('appset.theme_hint')}</p>

		<div class="theme-picker__grid theme-picker__grid--front" role="radiogroup" aria-labelledby="appearance-theme-title">
			{#each frontThemes as theme (theme.id)}{@render card(theme, frontThemes)}{/each}
		</div>
		<button
			type="button"
			class="w-disclosure theme-picker__more"
			aria-expanded={showMoreThemes}
			aria-controls={showMoreThemes ? 'appearance-more-themes' : undefined}
			on:click={() => (showMoreThemes = !showMoreThemes)}
		>
			<Icon name="chevRight" size={16} />
			<span id="appearance-more-title">{$t('settings.appearance.more_themes', { values: { count: moreThemes.length } })}</span>
		</button>
		{#if showMoreThemes}
			<div class="theme-picker" id="appearance-more-themes" role="radiogroup" aria-labelledby="appearance-more-title">
				{#each moreGroups as group (group.id)}
					<div class="theme-picker__kicker w-kicker" id="theme-group-{group.id}">{$t(`settings.appearance.group_${group.id}`)}</div>
					<div class="theme-picker__grid">
						{#each group.themes as theme (theme.id)}{@render card(theme, moreThemes, `theme-group-${group.id}`)}{/each}
					</div>
				{/each}
			</div>
		{/if}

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

		<!-- One choice makes any theme a quiet one; the details of the moving background are a step further in. -->
		<div class="w-srows">
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="appearance-scenery">{$t('appset.scenery')}</p>
					<p class="w-srow__hint">{sceneryHint}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="appearance-scenery"
						options={SCENERIES.map((value) => ({ value, label: $t(`appset.scenery_${value}`) }))}
						value={$sceneryChoice.scenery}
						onchange={(value) => chooseScenery(value as Scenery)}
					/>
				</div>
			</div>
		</div>
		{#if $sceneryChoice.scenery === 'moving'}
			<button
				type="button"
				class="w-disclosure"
				aria-expanded={showBackgroundTuning}
				aria-controls={showBackgroundTuning ? 'appearance-background-tuning' : undefined}
				on:click={() => (showBackgroundTuning = !showBackgroundTuning)}
			>
				<Icon name="chevRight" size={16} />
				{$t('et.title')}
			</button>
			{#if showBackgroundTuning}
				<div class="w-disclosure__body settings-disclosure__body" id="appearance-background-tuning"><EffectsTab /></div>
			{/if}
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

	<!-- The way back, so nobody has to be careful with the rest. -->
	<section class="settings-block" aria-labelledby="appearance-start-over">
		<div class="w-srows">
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="appearance-start-over">{$t('appset.start_over')}</p>
					<p class="w-srow__hint">{$t('appset.start_over_hint')}</p>
				</div>
				<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" on:click={resetTheme}>{$t('appset.start_over_button')}</button></div>
			</div>
		</div>
	</section>
</SettingsPart>

<SettingsPart page="appearance" part="reading">
	<section class="settings-block" aria-labelledby="appearance-reading-title">
		<h3 class="settings-block__title sr-only" id="appearance-reading-title">{$t('settings.appearance.reading')}</h3>
		<div class="w-srows">
			<UiSizeRow />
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
</SettingsPart>

<SettingsPart page="appearance" part="people">
	<!-- Chat background: one picker -->
	<ChatBackdropSettings />

	<!-- Names and profiles: how other people look here -->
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
		</div>
		{#if profileDecorations}
			<button
				type="button"
				class="w-disclosure"
				aria-expanded={showDecorationChoices}
				aria-controls={showDecorationChoices ? 'appearance-decoration-choices' : undefined}
				on:click={() => (showDecorationChoices = !showDecorationChoices)}
			>
				<Icon name="chevRight" size={16} />
				{$t('appset.dec_choose')}
				<span class="settings-disclosure__state">{$t('appset.dec_count', { values: { shown: decorationsShown, total: decorationRows.length } })}</span>
			</button>
			{#if showDecorationChoices}
				<div class="w-disclosure__body settings-disclosure__body" id="appearance-decoration-choices">
					<div class="w-srows">
						{#each decorationRows as row (row.key)}
							<div class="w-srow">
								<div class="w-srow__text">
									<p class="w-srow__label" id="appearance-decoration-{row.key}">{$t(row.label)}</p>
									<p class="w-srow__hint">{$t(row.hint)}{row.key === 'animate' ? ` ${$t('appset.dec_reduce_keep')}` : ''}</p>
								</div>
								<div class="w-srow__control">
									<Switch
										labelledby="appearance-decoration-{row.key}"
										checked={$profileAppearance[row.key]}
										onchange={(value) => setProfileAppearance({ [row.key]: value })}
									/>
								</div>
							</div>
						{/each}
					</div>
				</div>
			{/if}
		{/if}
		<div class="w-srows"><UniformFontMode /></div>
	</section>
</SettingsPart>

<SettingsPart page="appearance" part="effects">
	<!-- Effects: extras on top of any theme. Off until asked for; each saves as it changes. -->
	<section class="settings-block" aria-labelledby="appearance-effects-title">
		<h3 class="settings-block__title sr-only" id="appearance-effects-title">{$t('appset.h_effects')}</h3>
		<p class="settings-block__hint">{$t('appset.effects_hint')}</p>
		<CRTSettings />
		<MouseFeelerSettings />
		<UploadArrivalSettings />
	</section>
	<section class="settings-block" aria-labelledby="appearance-news-title">
		<h3 class="settings-block__title" id="appearance-news-title">{$t('project_news.set_title')}</h3>
		<NewsSettings />
	</section>
</SettingsPart>
