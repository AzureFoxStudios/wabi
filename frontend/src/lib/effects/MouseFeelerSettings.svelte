<!-- Pointer effects: a switch, then a pattern with its three main sliders, then everything else behind one row. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import SettingsRange from '$lib/components/settings/SettingsRange.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import {
		applyFeelerSettings,
		BASIC_FEELER_PATTERNS,
		CONNECTED_WORLD_PATTERNS,
		DEFAULT_FEELER_SETTINGS,
		FEELER_DEMO_EVENT,
		FEELER_DEMO_STATE_EVENT,
		FEELER_ERROR_EVENT,
		FEELER_ERROR_REQUEST_EVENT,
		FEELER_SETTINGS_EVENT,
		FEELER_STORAGE_KEY,
		isConnectedWorldPattern,
		isFeelerPattern,
		isLittleWorldPattern,
		LITTLE_WORLD_PATTERNS,
		normalizeFeelerSettings,
		readFeelerSettings,
		type FeelerDemoRequest,
		type FeelerSettings
	} from './mouseFeelerConfig';
	import {
		downloadPointerShaderTemplate,
		importLocalImageEffect,
		importLocalShaderEffect,
		listLocalVisualEffects,
		LOCAL_VISUAL_EFFECTS_EVENT,
		removeLocalVisualEffect,
		type LocalVisualEffectRecord
	} from './localVisualEffects';

	type NumericSetting = { [K in keyof FeelerSettings]: FeelerSettings[K] extends number ? K : never }[keyof FeelerSettings];
	type Slider = { key: NumericSetting; label: string; min: number; max: number; step: number; unit: 'percent' | 'px' | 'ms' | 'scale'; description?: string };
	const mainSliders: Slider[] = [
		{ key: 'intensity', label: $_('upf.glow'), min: 0, max: 0.15, step: 0.01, unit: 'percent' },
		{ key: 'textureOpacity', label: $_('feeler.texture'), min: 0, max: 0.4, step: 0.02, unit: 'percent' },
		{ key: 'radius', label: $_('wb.radius'), min: 80, max: 360, step: 10, unit: 'px' }
	];
	const fineSliders: Slider[] = [
		{ key: 'patternScale', label: $_('feeler.spacing'), min: 0.5, max: 2, step: 0.05, unit: 'scale', description: $_('feeler.spacing_desc') },
		{ key: 'idleDelayMs', label: $_('feeler.idle_delay'), min: 30, max: 300, step: 10, unit: 'ms', description: $_('feeler.idle_delay_desc') },
		{ key: 'fadeMs', label: $_('feeler.fade'), min: 150, max: 1200, step: 10, unit: 'ms' },
		{ key: 'trailMs', label: $_('feeler.trail'), min: 0, max: 1200, step: 20, unit: 'ms', description: $_('feeler.trail_desc') },
		{ key: 'trailStrength', label: $_('feeler.trail_strength'), min: 0, max: 1, step: 0.05, unit: 'percent' }
	];
	const connectedSliders: Slider[] = [
		{ key: 'fieldDensity', label: $_('feeler.field_density'), min: 0.6, max: 1.5, step: 0.05, unit: 'scale' },
		{ key: 'materialDetail', label: $_('feeler.material_detail'), min: 0.5, max: 2, step: 0.05, unit: 'scale' },
		{ key: 'settleSpeed', label: $_('feeler.settle_speed'), min: 0.25, max: 4, step: 0.05, unit: 'scale', description: $_('feeler.settle_speed_desc') },
		{ key: 'mazeCurve', label: $_('feeler.maze_curve'), min: 0, max: 1, step: 0.05, unit: 'percent' },
		{ key: 'response', label: $_('feeler.response'), min: 0, max: 1, step: 0.05, unit: 'percent', description: $_('feeler.response_desc') }
	];
	const patternGroups = [
		{ label: $_('feeler.group_basics'), patterns: BASIC_FEELER_PATTERNS },
		{ label: $_('feeler.group_little'), patterns: LITTLE_WORLD_PATTERNS },
		{ label: $_('feeler.group_connected'), patterns: CONNECTED_WORLD_PATTERNS }
	];

	let settings = $state<FeelerSettings>({ ...DEFAULT_FEELER_SETTINGS });
	let localEffects = $state<LocalVisualEffectRecord[]>([]);
	let importBusy = $state(false);
	let importMessage = $state('');
	let runtimeError = $state('');
	let demoRunning = $state(false);
	let fineTuning = $state(false);
	let reducedMotion = $state(false);
	let finePointer = $state(true);
	let imageInput = $state<HTMLInputElement>();
	let shaderInput = $state<HTMLInputElement>();
	let sampleArea = $state<HTMLDivElement>();
	let mounted = false;
	let libraryRequest = 0;

	const selection = $derived(settings.pattern === 'local' && settings.customEffectId ? `local:${settings.customEffectId}` : settings.pattern);
	const selectedPattern = $derived(patternGroups.flatMap((group) => [...group.patterns]).find((pattern) => pattern.id === settings.pattern));
	const patternName = $derived(selectedPattern?.name ?? localEffects.find((effect) => effect.id === settings.customEffectId)?.name ?? $_('feeler.local_fallback'));
	const family = $derived(isLittleWorldPattern(settings.pattern) ? $_('feeler.group_little') : isConnectedWorldPattern(settings.pattern) ? $_('feeler.group_connected') : settings.pattern === 'local' ? $_('feeler.family_local') : $_('feeler.group_basics'));
	const isMaterial = $derived(settings.pattern === 'water' || settings.pattern === 'sand');
	const isLocalShader = $derived(settings.pattern === 'local' && localEffects.some((effect) => effect.id === settings.customEffectId && effect.kind === 'shader'));
	const availableConnectedSliders = $derived(connectedSliders.filter((slider) =>
		(slider.key !== 'materialDetail' || isMaterial) &&
		(slider.key !== 'fieldDensity' || !isMaterial) &&
		(slider.key !== 'mazeCurve' || settings.pattern === 'maze')));

	function apply(patch: Partial<FeelerSettings>): void {
		settings = applyFeelerSettings(patch);
	}

	async function refreshLibrary(): Promise<void> {
		const request = ++libraryRequest;
		try {
			const effects = await listLocalVisualEffects();
			if (mounted && request === libraryRequest) localEffects = effects;
		} catch (error) {
			if (mounted && request === libraryRequest) {
				importMessage = error instanceof Error ? error.message : $_('feeler.load_failed');
			}
		}
	}

	onMount(() => {
		mounted = true;
		settings = readFeelerSettings();
		void refreshLibrary();
		const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
		const pointer = window.matchMedia('(pointer: fine)');
		const updatePointer = () => { finePointer = pointer.matches; };
		updatePointer();
		pointer.addEventListener('change', updatePointer);
		const updateMotion = () => { reducedMotion = motion.matches; };
		updateMotion();
		motion.addEventListener('change', updateMotion);
		const handleLibraryChanged = () => void refreshLibrary();
		const handleSettingsChanged = (event: Event) => {
			settings = normalizeFeelerSettings({ ...settings, ...(event as CustomEvent<Partial<FeelerSettings>>).detail });
		};
		const handleStorageChanged = (event: StorageEvent) => {
			if (event.key === null || event.key === FEELER_STORAGE_KEY) settings = readFeelerSettings();
		};
		const handleDemoState = (event: Event) => { demoRunning = (event as CustomEvent<{ running: boolean }>).detail?.running === true; };
		const handleError = (event: Event) => {
			const detail = (event as CustomEvent<unknown>).detail;
			runtimeError = typeof detail === 'string' ? detail : '';
		};
		window.addEventListener(LOCAL_VISUAL_EFFECTS_EVENT, handleLibraryChanged);
		window.addEventListener(FEELER_SETTINGS_EVENT, handleSettingsChanged);
		window.addEventListener('storage', handleStorageChanged);
		window.addEventListener(FEELER_DEMO_STATE_EVENT, handleDemoState);
		window.addEventListener(FEELER_ERROR_EVENT, handleError);
		window.dispatchEvent(new CustomEvent(FEELER_ERROR_REQUEST_EVENT));
		return () => {
			mounted = false;
			++libraryRequest;
			if (demoRunning) window.dispatchEvent(new CustomEvent<FeelerDemoRequest>(FEELER_DEMO_EVENT, { detail: { stop: true } }));
			motion.removeEventListener('change', updateMotion);
			pointer.removeEventListener('change', updatePointer);
			window.removeEventListener(LOCAL_VISUAL_EFFECTS_EVENT, handleLibraryChanged);
			window.removeEventListener(FEELER_SETTINGS_EVENT, handleSettingsChanged);
			window.removeEventListener('storage', handleStorageChanged);
			window.removeEventListener(FEELER_DEMO_STATE_EVENT, handleDemoState);
			window.removeEventListener(FEELER_ERROR_EVENT, handleError);
		};
	});

	function choosePattern(value: string): void {
		runtimeError = '';
		if (value.startsWith('local:')) {
			apply({ pattern: 'local', customEffectId: value.slice('local:'.length) || null });
		} else if (isFeelerPattern(value)) {
			apply({ pattern: value, customEffectId: null });
		}
	}

	function sampleSweep(): void {
		if (demoRunning) {
			window.dispatchEvent(new CustomEvent<FeelerDemoRequest>(FEELER_DEMO_EVENT, { detail: { stop: true } }));
			return;
		}
		if (!sampleArea || !settings.enabled || reducedMotion || !finePointer) return;
		const { left, top, width, height } = sampleArea.getBoundingClientRect();
		window.dispatchEvent(new CustomEvent<FeelerDemoRequest>(FEELER_DEMO_EVENT, { detail: { bounds: { left, top, width, height } } }));
	}

	const patternOptions = $derived([
		...patternGroups.flatMap((group) => group.patterns.map((pattern) => ({ value: pattern.id as string, label: pattern.name, group: group.label }))),
		...(settings.pattern === 'local' && !localEffects.some((effect) => effect.id === settings.customEffectId)
			? [{ value: selection, label: $_('feeler.unavailable_effect'), group: $_('feeler.family_local'), disabled: true }]
			: []),
		...localEffects.map((effect) => ({ value: `local:${effect.id}`, label: effect.name, group: $_('feeler.family_local'), hint: effect.kind === 'image' ? $_('feeler.image_texture') : $_('feeler.pointer_shader') }))
	]);
	/** Some sliders mean nothing for some patterns: they stay in place, dimmed. */
	const idle = (key: NumericSetting) =>
		(settings.pattern === 'none' && ['textureOpacity', 'patternScale'].includes(key)) ||
		(isLocalShader && ['patternScale', 'trailStrength'].includes(key)) ||
		(key === 'trailStrength' && settings.trailMs === 0);

	/** Everything but the switch itself. */
	function backToDefaults(): void {
		runtimeError = '';
		apply({ ...DEFAULT_FEELER_SETTINGS, enabled: settings.enabled });
	}

	function reshuffle(): void {
		const random = crypto.getRandomValues(new Uint32Array(1))[0];
		apply({ seed: random === settings.seed ? (random + 1) >>> 0 : random });
	}

	function formatValue(value: number, unit: Slider['unit']): string {
		if (unit === 'percent') return `${Math.round(value * 100)}%`;
		if (unit === 'scale') return `${Number(value.toFixed(2))}×`;
		return `${Math.round(value)} ${unit}`;
	}

	async function importEffect(kind: 'image' | 'shader', file: File | undefined): Promise<void> {
		if (!file || importBusy) return;
		importBusy = true;
		importMessage = '';
		try {
			const effect = await (kind === 'image' ? importLocalImageEffect(file) : importLocalShaderEffect(file));
			await refreshLibrary();
			if (!mounted) return;
			runtimeError = '';
			apply({ pattern: 'local', customEffectId: effect.id });
			importMessage = $_('feeler.imported', { values: { name: effect.name } });
		} catch (error) {
			if (mounted) importMessage = error instanceof Error ? error.message : (kind === 'image' ? $_('feeler.image_failed') : $_('feeler.shader_failed'));
		} finally {
			importBusy = false;
			if (imageInput) imageInput.value = '';
			if (shaderInput) shaderInput.value = '';
		}
	}

	async function removeEffect(effect: LocalVisualEffectRecord): Promise<void> {
		if (importBusy) return;
		importBusy = true;
		try {
			await removeLocalVisualEffect(effect.id);
			if (settings.customEffectId === effect.id) apply({ pattern: 'triangles', customEffectId: null });
			await refreshLibrary();
			importMessage = $_('feeler.removed', { values: { name: effect.name } });
		} catch (error) {
			importMessage = error instanceof Error ? error.message : $_('feeler.remove_failed');
		} finally {
			importBusy = false;
		}
	}
</script>

{#snippet slider(row: Slider)}
	<SettingsRange
		sub
		id={`feeler-${row.key}`}
		label={row.label}
		text={formatValue(settings[row.key], row.unit)}
		hint={row.description}
		value={settings[row.key]}
		min={row.min}
		max={row.max}
		step={row.step}
		disabled={idle(row.key)}
		oninput={(value) => apply({ [row.key]: value })}
	/>
{/snippet}

<div class="w-srows feeler">
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id="feeler-enabled">{$_('feeler.heading')}</p>
			<p class="w-srow__hint">{finePointer ? $_('feeler.desc') : $_('feeler.sample_pointer')}</p>
		</div>
		<div class="w-srow__control"><Switch labelledby="feeler-enabled" checked={settings.enabled} disabled={!finePointer && !settings.enabled} onchange={(enabled) => apply({ enabled })} /></div>
	</div>

	{#if settings.enabled}
		<div class="w-srow settings-srow--sub">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('wb.pattern')}<span class="family">{family}</span></p>
				<p class="w-srow__hint">{selectedPattern?.description ?? $_('feeler.imported_default')}</p>
			</div>
			<div class="w-srow__control"><Select id="feeler-pattern" ariaLabel={$_('wb.pattern')} align="end" placeholder={patternName} options={patternOptions} value={selection} onchange={choosePattern} /></div>
		</div>

		<div class="sample" bind:this={sampleArea} role="group" aria-label={$_('feeler.sample_area')}>
			<p>{reducedMotion ? $_('feeler.sample_reduced') : !finePointer ? $_('feeler.sample_pointer') : demoRunning ? $_('feeler.sample_drawing') : $_('feeler.sample_move')}</p>
			<button type="button" class="w-btn w-btn--sm" data-pointer-demo-control onclick={sampleSweep} disabled={reducedMotion || !finePointer} aria-pressed={demoRunning}>{demoRunning ? $_('feeler.stop_sample') : $_('feeler.draw_sample')}</button>
		</div>
		{#if runtimeError}<p class="w-field-error note" role="alert"><Icon name="alert" size={14} />{runtimeError}</p>{/if}
		{#if isLocalShader}<p class="note">{$_('feeler.shader_note')}</p>{/if}

		{#each mainSliders as row (row.key)}{@render slider(row)}{/each}
		<button type="button" class="w-disclosure" aria-expanded={fineTuning} aria-controls={fineTuning ? 'feeler-fine' : undefined} onclick={() => (fineTuning = !fineTuning)}>
			<Icon name="chevRight" size={16} />
			{$_('feeler.fine_tune')}
		</button>
		{#if fineTuning}
			<div class="w-disclosure__body settings-disclosure__body" id="feeler-fine">
				{#each fineSliders as row (row.key)}{@render slider(row)}{/each}
				{#if isConnectedWorldPattern(settings.pattern)}
					{#each availableConnectedSliders as row (row.key)}{@render slider(row)}{/each}
				{/if}
				{#if isLittleWorldPattern(settings.pattern) || isConnectedWorldPattern(settings.pattern)}
					<div class="w-srow settings-srow--sub">
						<div class="w-srow__text">
							<label class="w-srow__label" for="feeler-seed">{$_('feeler.seed_label')}</label>
							<p class="w-srow__hint">{$_('feeler.seed_desc')}</p>
						</div>
						<div class="w-srow__control">
							<input id="feeler-seed" class="w-field w-field--chrome seed" type="number" min="0" max="4294967295" step="1" value={settings.seed} onchange={(event) => apply({ seed: Number(event.currentTarget.value) })} />
							<button type="button" class="w-btn w-btn--sm" onclick={reshuffle}>{$_('feeler.reshuffle')}</button>
						</div>
					</div>
				{/if}
				<div class="w-srow settings-srow--sub">
					<div class="w-srow__text">
						<p class="w-srow__label">{$_('feeler.your_effects')}</p>
						<p class="w-srow__hint">{$_('feeler.your_effects_desc')}</p>
						{#if importMessage}<p class="w-srow__hint" role="status">{importMessage}</p>{/if}
					</div>
					<div class="w-srow__control wrap">
						<button type="button" class="w-btn w-btn--sm" disabled={importBusy} onclick={() => imageInput?.click()}>{$_('feeler.import_image')}</button>
						<button type="button" class="w-btn w-btn--sm" disabled={importBusy} onclick={() => shaderInput?.click()}>{$_('feeler.import_shader')}</button>
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={downloadPointerShaderTemplate}>{$_('feeler.shader_template')}</button>
					</div>
					<input bind:this={imageInput} hidden type="file" aria-label={$_('feeler.import_image_label')} accept=".png,.webp,.jpg,.jpeg,.gif,.svg,image/png,image/webp,image/jpeg,image/gif,image/svg+xml" onchange={(event) => void importEffect('image', event.currentTarget.files?.[0])} />
					<input bind:this={shaderInput} hidden type="file" aria-label={$_('feeler.import_shader_label')} accept=".frag,.glsl,text/plain" onchange={(event) => void importEffect('shader', event.currentTarget.files?.[0])} />
				</div>
				{#each localEffects as effect (effect.id)}
					<div class="w-srow settings-srow--sub local">
						<div class="w-srow__text">
							<p class="w-srow__label">{effect.name}</p>
							<p class="w-srow__hint">{effect.kind === 'image' ? $_('feeler.image_texture') : $_('feeler.pointer_shader')}</p>
						</div>
						<div class="w-srow__control">
							<button type="button" class="w-btn w-btn--sm" disabled={importBusy} aria-label={$_('feeler.use_named', { values: { name: effect.name } })} aria-pressed={settings.pattern === 'local' && settings.customEffectId === effect.id} onclick={() => { runtimeError = ''; apply({ pattern: 'local', customEffectId: effect.id }); }}>{$_('feeler.use')}</button>
							<button type="button" class="w-ibtn w-ibtn--sm" disabled={importBusy} aria-label={$_('feeler.remove_named', { values: { name: effect.name } })} title={$_('feeler.remove_named', { values: { name: effect.name } })} onclick={() => void removeEffect(effect)}><Icon name="trash" size={16} /></button>
						</div>
					</div>
				{/each}
				<div class="w-srow settings-srow--sub">
					<div class="w-srow__text">
						<p class="w-srow__label">{$_('feeler.defaults')}</p>
						<p class="w-srow__hint">{$_('feeler.defaults_desc')}</p>
					</div>
					<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" onclick={backToDefaults}>{$_('theme_c.reset_to_default')}</button></div>
				</div>
			</div>
		{/if}
	{/if}
</div>

<style>
	.family {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.sample {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 12px;
		box-sizing: border-box;
		min-height: 168px;
		padding: 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: var(--w-sink);
	}
	.sample p {
		max-width: 36ch;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-align: center;
		pointer-events: none;
	}
	.note {
		margin: 0;
		padding: 10px 0 10px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
	}
	.note.w-field-error {
		color: var(--w-danger);
	}
	.seed {
		width: 13ch;
		font: var(--w-t-mono);
	}
	.wrap {
		flex-wrap: wrap;
	}
	.local {
		min-height: 52px;
	}
</style>
