<script lang="ts">
	import { _ } from '$lib/i18n';
	import { tick } from 'svelte';
	import { currentUser } from '$lib/socket';
	import { getServerUrl } from '$lib/serverUrl';
	import {
		DEFAULT_NAME_DESIGN, CREATOR_PRESETS, parseProfileDesignFile, serializeProfileDesignFile,
		type NameStyleDesign, type EditableUsernameFont
	} from '$lib/profileDesign';
	import { saveProfilePatch } from '$lib/profileSave';
	import ProfileName from '$lib/components/ProfileName.svelte';
	import { inkFor } from '$lib/theme/identity';
	import SettingsRange from './settings/SettingsRange.svelte';
	import ColorField from './ui/ColorField.svelte';
	import Icon from './ui/Icon.svelte';
	import Segmented from './ui/Segmented.svelte';
	import Select from './ui/Select.svelte';
	import Switch from './ui/Switch.svelte';

	const families = ['Arial', 'Georgia', 'Times New Roman', 'Comic Sans MS', 'Courier New', 'Trebuchet MS', 'Verdana', 'Impact', 'Palatino', 'Helvetica'];
	const sizes = [{ value: '0.9em', label: $_('upf.size_small') }, { value: '1em', label: $_('upf.size_medium') }, { value: '1.2em', label: $_('upf.size_large') }, { value: '1.4em', label: $_('upf.size_xl') }];
	let title = $state($_('upf.default_title'));
	let family = $state('inherit');
	let size = $state('1em');
	let weight = $state('600');
	let fontStyle = $state('normal');
	let legacyPreset = $state('none');
	let design = $state<NameStyleDesign>({ ...DEFAULT_NAME_DESIGN });
	let designEnabled = $state(false);
	let saving = $state(false);
	let feedback = $state('');
	let error = $state('');
	let loadedIdentity = $state('');
	let importInput: HTMLInputElement;
	let studioHeading: HTMLHeadingElement;
	let editing = $state(false);
	const font = $derived<EditableUsernameFont>({ family, size, weight, style: fontStyle, preset: legacyPreset, ...(designEnabled ? { design: { ...design } } : {}) });
	const previewName = $derived($currentUser?.username || $_('upf.your_name'));

	function loadFont(value?: EditableUsernameFont | null) {
		family = value?.family || 'inherit'; size = value?.size || '1em';
		weight = value?.weight || '600'; fontStyle = value?.style || 'normal';
		legacyPreset = value?.preset || 'none';
		design = { ...DEFAULT_NAME_DESIGN, ...value?.design };
		designEnabled = Boolean(value?.design);
	}
	export function loadExampleDraft(example: { title: string; usernameFont: EditableUsernameFont }): void {
		loadFont(example.usernameFont); title = example.title;
		feedback = $_('upf.example_loaded'); error = '';
		void tick().then(() => {
			studioHeading?.focus({ preventScroll: true });
			studioHeading?.scrollIntoView({ block: 'start' });
		});
	}
	$effect(() => {
		const identity = `${getServerUrl()}:${$currentUser?.dbUserId ?? $currentUser?.id ?? ''}`;
		if (identity !== loadedIdentity) {
			loadedIdentity = identity;
			loadFont($currentUser?.usernameFont as EditableUsernameFont | undefined);
		}
	});

	function applyPreset(preset: typeof CREATOR_PRESETS[number]) {
		design = { ...DEFAULT_NAME_DESIGN, ...preset.design };
		legacyPreset = 'none'; designEnabled = true;
		title = preset.label;
		feedback = $_('upf.preset_loaded');
		error = '';
	}
	function isPresetSelected(preset: typeof CREATOR_PRESETS[number]) { return designEnabled && JSON.stringify(design) === JSON.stringify(preset.design); }
	function changed() { feedback = $_('upf.unsaved'); error = ''; legacyPreset = 'none'; designEnabled = true; }
	function typographyChanged() { feedback = $_('upf.unsaved'); error = ''; }
	async function saveDesign() {
		if (saving) return;
		saving = true; error = ''; feedback = $_('upf.saving');
		try {
			const submitted = JSON.stringify(font);
			await saveProfilePatch({ usernameFont: JSON.parse(submitted) });
			feedback = submitted === JSON.stringify(font) ? $_('upf.saved') : $_('upf.saved_earlier');
		} catch (reason) {
			feedback = ''; error = reason instanceof Error ? reason.message : $_('upf.save_failed');
		} finally { saving = false; }
	}
	function resetDraft() {
		loadFont(); title = $_('upf.default_title'); feedback = $_('upf.plain_loaded'); error = '';
	}
	function downloadDesign() {
		try {
			const data = serializeProfileDesignFile(title.trim() || $_('upf.default_title'), font);
			const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
			const link = document.createElement('a'); link.href = url;
			link.download = `${(title.trim() || 'wabi-profile').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 64)}.wabi-profile.json`;
			link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
			feedback = $_('upf.exported'); error = '';
		} catch (reason) { error = reason instanceof Error ? reason.message : $_('upf.export_failed'); }
	}
	async function importDesign(event: Event) {
		const input = event.currentTarget as HTMLInputElement; const file = input.files?.[0];
		if (!file) return;
		try {
			if (file.size > 16 * 1024) throw new Error($_('upf.file_too_large'));
			const imported = parseProfileDesignFile(await file.text());
			loadFont(imported.usernameFont); title = imported.title;
			feedback = $_('upf.imported'); error = '';
		} catch (reason) { error = reason instanceof Error ? reason.message : $_('upf.invalid_file'); feedback = ''; }
		finally { input.value = ''; }
	}
</script>

{#snippet stamp(large: boolean)}
	<span class="stamp" class:stamp--large={large} style={$inkFor($currentUser?.color)} aria-hidden="true">{previewName.charAt(0).toUpperCase()}</span>
{/snippet}

<section class="studio" aria-labelledby="profile-design-heading">
	<!-- The page above already shows this title; "Use design" in the artwork guide lands here. -->
	<h3 class="sr-only" id="profile-design-heading" bind:this={studioHeading} tabindex="-1">{$_('upf.heading')}</h3>
	<p class="note">{$_('upf.intro')}</p>

	<div class="presets" role="group" aria-label={$_('upf.starting_designs')}>
		{#each CREATOR_PRESETS as preset (preset.id)}
			<button type="button" class="preset" aria-pressed={isPresetSelected(preset)} onclick={() => applyPreset(preset)} aria-label={$_('upf.use_preset', { values: { label: preset.label } })} title={preset.description}>
				<ProfileName username={previewName} font={{ family: 'inherit', size: '1em', weight: '600', style: 'normal', preset: 'none', design: preset.design }} color={$currentUser?.color} preview={true} />
				<span class="preset-name">{preset.label}</span>
			</button>
		{/each}
	</div>

	<!-- The draft where people will meet it: in a message, in the people list, on the profile card. -->
	<div class="previews" role="group" aria-label={$_('upf.live_previews')}>
		<div class="preview">
			<span class="w-kicker">{$_('upf.ctx_messages')}</span>
			<div class="line">{@render stamp(false)}<div><ProfileName username={previewName} {font} color={$currentUser?.color} preview={true} /> <span class="time">12:34</span><p>{$_('upf.sample_message')}</p></div></div>
		</div>
		<div class="preview">
			<span class="w-kicker">{$_('upf.ctx_people')}</span>
			<div class="line line--middle">{@render stamp(false)}<ProfileName username={previewName} {font} color={$currentUser?.color} preview={true} /></div>
		</div>
		<div class="preview">
			<span class="w-kicker">{$_('upf.ctx_profile')}</span>
			<div class="line line--middle">{@render stamp(true)}<ProfileName username={previewName} {font} color={$currentUser?.color} preview={true} /></div>
		</div>
	</div>
	<p class="note">{$_('upf.previews_note')}</p>

	<button type="button" class="w-disclosure" aria-expanded={editing} onclick={() => (editing = !editing)}>
		<Icon name="chevRight" size={16} />
		{$_('upf.customize')}
	</button>
	{#if editing}
		<div class="w-srows">
			<div class="w-srow">
				<div class="w-srow__text"><label class="w-srow__label" for="name-design-title">{$_('upf.design_title')}</label></div>
				<div class="w-srow__control"><input id="name-design-title" class="w-field" maxlength="80" bind:value={title} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label">{$_('upf.font')}</p></div>
				<div class="w-srow__control"><Select ariaLabel={$_('upf.font')} align="end" value={family} options={[{ value: 'inherit', label: $_('upf.app_default') }, ...families.map((item) => ({ value: item, label: item }))]} onchange={(value) => { family = value; typographyChanged(); }} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label">{$_('upf.size')}</p></div>
				<div class="w-srow__control"><Segmented label={$_('upf.size')} value={size} options={sizes} onchange={(value) => { size = value; typographyChanged(); }} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label">{$_('upf.weight')}</p></div>
				<div class="w-srow__control"><Segmented label={$_('upf.weight')} value={weight} options={[{ value: '400', label: $_('upf.regular') }, { value: '500', label: $_('upf.size_medium') }, { value: '600', label: $_('upf.semibold') }, { value: '700', label: $_('upf.bold') }]} onchange={(value) => { weight = value; typographyChanged(); }} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label" id="name-design-italic">{$_('upf.italic')}</p></div>
				<div class="w-srow__control"><Switch labelledby="name-design-italic" checked={fontStyle === 'italic'} onchange={(on: boolean) => { fontStyle = on ? 'italic' : 'normal'; typographyChanged(); }} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label" id="name-design-on">{$_('upf.use_editable')}</p>{#if !designEnabled}<p class="w-srow__hint">{$_('upf.kept_note')}</p>{/if}</div>
				<div class="w-srow__control"><Switch labelledby="name-design-on" checked={designEnabled} onchange={(on: boolean) => { designEnabled = on; typographyChanged(); }} /></div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label">{$_('upf.effect')}</p></div>
				<div class="w-srow__control"><Segmented label={$_('upf.effect')} value={design.effect} options={[{ value: 'solid', label: $_('upf.fx_solid') }, { value: 'gradient', label: $_('upf.gradient') }, { value: 'glow', label: $_('upf.fx_glow') }, { value: 'shimmer', label: $_('upf.fx_shimmer') }]} onchange={(value) => { design.effect = value as NameStyleDesign['effect']; changed(); }} /></div>
			</div>
			{@render color($_('upf.name_color'), design.color, (value) => (design.color = value))}
			{#if design.effect === 'gradient' || design.effect === 'shimmer'}
				{@render color($_('upf.color2'), design.color2, (value) => (design.color2 = value))}
				<SettingsRange id="name-design-angle" label={$_('upf.angle')} text={`${Math.round(design.angle)}°`} value={design.angle} min={0} max={360} step={1} sub oninput={(value) => { design.angle = value; changed(); }} />
			{/if}
			{#if design.effect === 'glow'}
				<SettingsRange id="name-design-glow" label={$_('upf.glow')} text={`${design.glow} px`} value={design.glow} min={0} max={12} step={1} sub oninput={(value) => { design.glow = value; changed(); }} />
			{/if}
			{#if design.effect === 'shimmer'}
				<SettingsRange id="name-design-cycle" label={$_('upf.anim_cycle')} text={$_('upf.seconds', { values: { count: design.animationSeconds } })} value={design.animationSeconds} min={4} max={20} step={1} sub oninput={(value) => { design.animationSeconds = value; changed(); }} />
			{/if}
			<div class="w-srow">
				<div class="w-srow__text"><p class="w-srow__label">{$_('upf.nameplate')}</p></div>
				<div class="w-srow__control"><Segmented label={$_('upf.nameplate')} value={design.plate} options={[{ value: 'none', label: $_('upf.none') }, { value: 'solid', label: $_('upf.plate_solid') }, { value: 'gradient', label: $_('upf.gradient') }, { value: 'outline', label: $_('upf.outline') }]} onchange={(value) => { design.plate = value as NameStyleDesign['plate']; changed(); }} /></div>
			</div>
			{#if design.plate !== 'none'}
				{@render color($_('upf.plate_color'), design.plateColor, (value) => (design.plateColor = value))}
				{#if design.plate === 'gradient'}{@render color($_('upf.plate_color2'), design.plateColor2, (value) => (design.plateColor2 = value))}{/if}
				<SettingsRange id="name-design-opacity" label={$_('upf.plate_opacity')} text={`${Math.round(design.plateOpacity * 100)}%`} value={design.plateOpacity} min={0} max={1} step={0.05} sub oninput={(value) => { design.plateOpacity = value; changed(); }} />
			{/if}
		</div>
	{/if}

	<div class="actions">
		<button type="button" class="w-btn w-btn--primary" disabled={saving} onclick={saveDesign}>{saving ? $_('upf.saving_btn') : $_('upf.save_style')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={downloadDesign}><Icon name="download" size={16} />{$_('upf.export')}</button>
		<button type="button" class="w-btn w-btn--quiet" onclick={() => importInput?.click()}><Icon name="upload" size={16} />{$_('upf.import')}</button>
		<input bind:this={importInput} type="file" accept=".json,application/json" hidden onchange={importDesign} />
		<button type="button" class="w-btn w-btn--quiet last" disabled={saving} onclick={resetDraft}>{$_('upf.start_plain')}</button>
	</div>
	{#if feedback}<p class="note" role="status">{feedback}</p>{/if}
	{#if error}<p class="note note--error" role="alert">{error}</p>{/if}
</section>

{#snippet color(label: string, value: string, set: (value: string) => void)}
	<div class="w-srow settings-srow--sub">
		<div class="w-srow__text"><p class="w-srow__label">{label}</p></div>
		<div class="w-srow__control"><ColorField {label} {value} oninput={(next) => { set(next); changed(); }} /></div>
	</div>
{/snippet}

<style>
	.studio {
		display: flex;
		flex-direction: column;
		gap: 16px;
		min-width: 0;
	}
	h3,
	p {
		margin: 0;
	}
	.note {
		max-width: 68ch;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-wrap: pretty;
	}
	.note--error {
		color: var(--w-danger);
	}

	/* Presets: a strip of names between two rules; the chosen one is underlined. */
	.presets {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
		border-top: var(--w-bw) solid var(--w-line);
	}
	.preset {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 8px;
		min-width: 0;
		padding: 14px 12px 12px;
		overflow: hidden;
		border: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: left;
		cursor: pointer;
	}
	.preset:hover {
		background: color-mix(in srgb, var(--w-raise) 60%, transparent);
	}
	.preset[aria-pressed='true'] {
		background: var(--w-raise);
		box-shadow: inset 0 -2px 0 var(--w-sig);
	}
	.preset:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.preset-name {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}

	.previews {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
		gap: 20px 28px;
		padding: 4px 0;
	}
	.preview {
		display: flex;
		flex-direction: column;
		gap: 10px;
		min-width: 0;
	}
	.line {
		display: flex;
		gap: 12px;
		min-width: 0;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.line--middle {
		align-items: center;
	}
	.line p {
		margin-top: 2px;
		font: var(--w-t-small);
	}
	.time {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	.stamp {
		display: grid;
		flex: none;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: var(--w-avr, 50%);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 15px / 1 var(--w-serif);
	}
	.stamp--large {
		width: 44px;
		height: 44px;
		font-size: 20px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.last {
		margin-left: auto;
	}
</style>
