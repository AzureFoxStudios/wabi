<!--
	Your own theme: six colors on the look of any theme, optional colors per panel, and a small window that shows
	the result. Nothing on screen changes until it is saved; the preview is drawn from the same roles the app uses.
-->
<script lang="ts">
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import { buildCustomTheme, readableText, readsWell } from '$lib/theme/customTheme';
	import { gradientOf, readGradient, safePanelFill } from '$lib/theme/panelColors';
	import { mixHex, readableOn, toHex } from '$lib/theme/roles';
	import { saveThemeRecord } from '$lib/theme/themeRecord';
	import { themePickerGroups } from '$lib/theme/themePicker';
	import { THEMES } from '$lib/theme/themes';
	import { currentTheme, themeStore, wornCustomTheme } from '$lib/theme/themeStore';
	import type { CustomTheme, PanelColorOverride, PanelColors, ThemeAmbientOverride } from '../../types/theme';
	import ThemePreview from './ThemePreview.svelte';
	import SettingsRange from './settings/SettingsRange.svelte';
	import ColorField from './ui/ColorField.svelte';
	import Icon from './ui/Icon.svelte';
	import Notice from './ui/Notice.svelte';
	import Segmented from './ui/Segmented.svelte';
	import Select from './ui/Select.svelte';
	import Switch from './ui/Switch.svelte';

	const FIELDS = ['bgSecondary', 'bgTertiary', 'bgPrimary', 'textPrimary', 'textSecondary', 'accentHex'] as const;
	type Field = (typeof FIELDS)[number];
	type Colors = Record<Field, string>;
	const PANELS = ['serverRail', 'leftSidebar', 'center', 'rightPanel'] as const;
	type PanelKey = (typeof PANELS)[number];

	/** Themes a look can be borrowed from. Wabi Ink stands for the plain one. */
	const PLAIN = 'wabi-ink';
	const looks = themePickerGroups(THEMES).flatMap((group) => group.themes.map((theme) => ({ value: theme.id, label: theme.name, group: $_(`settings.appearance.group_${group.id}`) })));

	let colors = $state<Colors>(seed());
	let base = $state(seedBase());
	let panels = $state<Record<PanelKey, PanelColorOverride>>(seedPanels(null));
	let panelsOn = $state(false);
	let panel = $state<PanelKey>('leftSidebar');
	let saving = $state(false);
	let failed = $state(false);
	let fileInput: HTMLInputElement;

	/** The colors on screen now, whichever theme they come from. */
	function seed(): Colors {
		const c = get(currentTheme).colors;
		const hex = (value: string, fallback: string) => toHex(value) ?? fallback;
		return {
			bgSecondary: hex(c.bgSecondary, '#101417'),
			bgTertiary: hex(c.bgTertiary, '#1c2126'),
			bgPrimary: hex(c.modalBg, '#0a0d10'),
			textPrimary: hex(c.textPrimary, '#f2efe8'),
			textSecondary: hex(c.textSecondary, '#a8a59d'),
			accentHex: hex(c.accentHex, '#d2a24c')
		};
	}

	function seedBase(): string {
		const id = $themeStore.themeId === 'custom' ? $themeStore.customTheme?.base : $themeStore.themeId;
		return id && Object.hasOwn(THEMES, id) ? id : PLAIN;
	}

	function seedPanels(saved: PanelColors | null | undefined): Record<PanelKey, PanelColorOverride> {
		return Object.fromEntries(
			PANELS.map((key) => [key, { enabled: false, mode: 'solid', bg: get(currentTheme).colors.bgSecondary, autoText: true, ...saved?.[key] }])
		) as Record<PanelKey, PanelColorOverride>;
	}

	// Start again from the theme on screen when another one is chosen; edits here are kept until then.
	let seededFrom: unknown = null;
	$effect(() => {
		const from = $themeStore.themeId === 'custom' ? $themeStore.customTheme : $themeStore.themeId;
		if (from === seededFrom) return;
		seededFrom = from;
		colors = seed();
		base = seedBase();
		const saved = wornCustomTheme($themeStore)?.panelColors;
		panels = seedPanels(saved);
		panelsOn = saved ? (saved.enabled ?? PANELS.some((key) => saved[key]?.enabled)) : false;
	});

	const panelColors = $derived<PanelColors>({ enabled: panelsOn, ...panels });
	const draft = $derived<CustomTheme>({
		colors: { ...colors, textTertiary: mixHex(colors.textSecondary, colors.bgSecondary, 0.2), accent: colors.accentHex },
		backgroundImage: $themeStore.customTheme?.backgroundImage,
		panelColors,
		base
	});
	/** Another theme is on, but one made earlier is kept: there is room for one. */
	const replaces = $derived($themeStore.customTheme !== null && $themeStore.themeId !== 'custom');
	const readable = $derived(readsWell(colors.textPrimary, colors.bgSecondary) && readsWell(colors.textPrimary, colors.bgTertiary));
	const chosen = $derived(panels[panel]);
	const gradient = $derived(readGradient(chosen.bg));

	function setPanel(patch: Partial<PanelColorOverride>) {
		panels = { ...panels, [panel]: { ...panels[panel], ...patch } };
	}

	async function save() {
		if (saving) return;
		saving = true;
		failed = false;
		const next = $state.snapshot(draft) as CustomTheme;
		seededFrom = next;
		themeStore.setCustomTheme(next);
		try {
			await saveThemeRecord();
			showToast($_('theme_c.saved'), 'info');
		} catch (error) {
			console.error('[Theme] Could not save the custom theme:', error);
			failed = true;
		} finally {
			saving = false;
		}
	}

	function exportTheme() {
		const data = { name: 'Custom Theme', theme: { ...$state.snapshot(draft), effect: $currentTheme.ambient }, exportedAt: new Date().toISOString() };
		const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'wabi-theme.json';
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	/** Fills the draft from a file. Only colors and plain two-stop gradients are taken from it. */
	async function importTheme(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		try {
			const theme = JSON.parse(await file.text())?.theme;
			if (!theme?.colors && !theme?.panelColors) throw new Error('No colors in this file');
			const next = { ...colors };
			for (const field of FIELDS) {
				const hex = typeof theme.colors?.[field] === 'string' ? toHex(theme.colors[field]) : null;
				if (hex) next[field] = hex;
			}
			colors = next;
			if (typeof theme.base === 'string' && Object.hasOwn(THEMES, theme.base)) base = theme.base;
			if (theme.panelColors) {
				panels = seedPanels(null);
				for (const key of PANELS) {
					const from = theme.panelColors[key];
					if (typeof from?.bg !== 'string' || !safePanelFill(from.bg)) continue;
					panels[key] = { enabled: from.enabled === true, mode: from.mode === 'gradient' ? 'gradient' : 'solid', bg: from.bg, autoText: from.autoText !== false, text: toHex(String(from.text ?? '')) ?? undefined };
				}
				panelsOn = theme.panelColors.enabled ?? PANELS.some((key) => panels[key].enabled);
			}
			if (typeof theme.effect?.effect === 'string') {
				const { effect, color, color2, color3, intensity = 0, size = 1, speed = 1 } = theme.effect as ThemeAmbientOverride;
				themeStore.setThemeAmbient({ effect, color, color2, color3, intensity, size, speed, themeId: 'custom', state: $themeStore.themeAmbient?.state });
			}
			showToast($_('theme_c.imported'), 'info');
		} catch (error) {
			console.error('[Theme] Could not read the theme file:', error);
			showToast($_('theme_c.import_failed'), 'error');
		}
	}
</script>

<div class="own-theme">
	<p class="settings-block__hint">{$_('theme_c.create_desc')}{replaces ? ` ${$_('theme_c.replaces')}` : ''}</p>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('theme_c.base')}</p>
				<p class="w-srow__hint">{$_('theme_c.base_desc')}</p>
			</div>
			<div class="w-srow__control"><Select ariaLabel={$_('theme_c.base')} align="end" options={looks} bind:value={base} /></div>
		</div>
	</div>
	<div class="bench">
		<div class="fields">
			{#each FIELDS as field (field)}
				<div class="field">
					<span class="words"><span class="name">{$_(`theme_c.f_${field}`)}</span><span class="hint">{$_(`theme_c.h_${field}`)}</span></span>
					<ColorField label={$_(`theme_c.f_${field}`)} value={colors[field]} oninput={(hex) => (colors = { ...colors, [field]: hex })} />
				</div>
			{/each}
		</div>
		<ThemePreview theme={buildCustomTheme(draft)} panels={panelColors} />
	</div>
	{#if !readable}
		<Notice tone="warn" title={$_('theme_c.hard_to_read')} text={$_('theme_c.hard_to_read_text')}>
			{#snippet actions()}
				<button type="button" class="w-btn w-btn--sm" onclick={() => { const { textPrimary, textSecondary } = readableText(colors.bgSecondary); colors = { ...colors, textPrimary, textSecondary }; }}>{$_('theme_c.fix_text')}</button>
			{/snippet}
		</Notice>
	{/if}

	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="theme-panels">{$_('theme_c.panel_master_title')}</p>
				<p class="w-srow__hint">{$_('theme_c.panel_master_desc')}</p>
			</div>
			<div class="w-srow__control"><Switch labelledby="theme-panels" bind:checked={panelsOn} /></div>
		</div>
		{#if panelsOn}
			<div class="panel-tabs">
				<Segmented label={$_('theme_c.choose_panel')} options={PANELS.map((key) => ({ value: key, label: $_(`theme_c.p_${key}`) }))} bind:value={panel} />
			</div>
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text"><p class="w-srow__label" id="theme-panel-own">{$_('theme_c.panel_own')}</p></div>
				<div class="w-srow__control"><Switch labelledby="theme-panel-own" checked={chosen.enabled ?? false} onchange={(enabled) => setPanel({ enabled })} /></div>
			</div>
			{#if chosen.enabled}
				{#if panel !== 'center'}
					<div class="w-srow settings-srow--sub">
						<div class="w-srow__text"><p class="w-srow__label" id="theme-panel-fill">{$_('theme_c.fill')}</p></div>
						<div class="w-srow__control">
							<Segmented
								labelledby="theme-panel-fill"
								options={[{ value: 'solid', label: $_('theme_c.solid') }, { value: 'gradient', label: $_('theme_c.gradient_mode') }]}
								value={chosen.mode ?? 'solid'}
								onchange={(mode) => setPanel(mode === 'gradient' ? { mode: 'gradient', bg: gradientOf({ ...gradient, to: colors.bgTertiary }) } : { mode: 'solid', bg: gradient.from })}
							/>
						</div>
					</div>
				{/if}
				<div class="w-srow settings-srow--sub">
					<div class="w-srow__text"><p class="w-srow__label">{$_('theme_c.background')}</p></div>
					<div class="w-srow__control">
						{#if chosen.mode === 'gradient' && panel !== 'center'}
							<ColorField label={$_('gradient_editor.start_color')} value={gradient.from} oninput={(from) => setPanel({ bg: gradientOf({ ...gradient, from }) })} />
							<Icon name="arrowRight" size={16} />
							<ColorField label={$_('gradient_editor.end_color')} value={gradient.to} oninput={(to) => setPanel({ bg: gradientOf({ ...gradient, to }) })} />
						{:else}
							<ColorField label={$_('theme_c.background')} value={gradient.from} oninput={(bg) => setPanel({ mode: 'solid', bg })} />
						{/if}
					</div>
				</div>
				{#if chosen.mode === 'gradient' && panel !== 'center'}
					<SettingsRange sub id="theme-panel-angle" label={$_('theme_c.angle')} text={`${gradient.angle}°`} value={gradient.angle} min={0} max={360} step={5} oninput={(angle) => setPanel({ bg: gradientOf({ ...gradient, angle }) })} />
				{/if}
				<div class="w-srow settings-srow--sub">
					<div class="w-srow__text"><p class="w-srow__label" id="theme-panel-text">{$_('theme_c.auto_contrast')}</p></div>
					<div class="w-srow__control">
						{#if chosen.autoText === false}
							<ColorField label={$_('theme_c.text_color')} value={chosen.text ?? readableOn(gradient.from)} oninput={(text) => setPanel({ text })} />
						{/if}
						<Switch labelledby="theme-panel-text" checked={chosen.autoText !== false} onchange={(autoText) => setPanel({ autoText })} />
					</div>
				</div>
			{/if}
		{/if}
	</div>

	{#if failed}<Notice title={$_('theme_c.save_failed')} text={$_('theme_c.save_failed_text')} onretry={save} />{/if}
	<div class="actions">
		<button type="button" class="w-btn w-btn--primary" onclick={save} aria-busy={saving}>{$_('theme_c.save_theme')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={exportTheme}><Icon name="download" size={16} />{$_('theme_c.export_theme')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={() => fileInput.click()}><Icon name="upload" size={16} />{$_('theme_c.import_theme')}</button>
		<input bind:this={fileInput} type="file" accept=".json,application/json" hidden aria-label={$_('theme_c.import_theme')} onchange={(event) => void importTheme(event.currentTarget)} />
	</div>
</div>

<style>
	.own-theme {
		display: flex;
		flex-direction: column;
		gap: 16px;
		container-type: inline-size;
	}
	.own-theme > .settings-block__hint {
		margin: 0;
	}
	.bench {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(240px, 300px);
		align-items: start;
		gap: 16px 28px;
	}
	.field {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 44px;
	}
	.words {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.name {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.hint {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.panel-tabs {
		padding: 12px 0 12px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	@container (max-width: 560px) {
		.bench {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
