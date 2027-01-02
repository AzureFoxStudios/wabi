<script lang="ts">
	/** Settings › Layout & panels: what opens first, the sidebar and server rail, and the panels beside the page. */
	import { onMount } from 'svelte';
	import { _ as t } from '$lib/i18n';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import { askText } from '$lib/ask';
	import { copyToClipboard } from '$lib/clipboard';
	import { confirmAction } from '$lib/confirm';
	import { layoutStore } from '$lib/layoutStore';
	import {
		MAX_DOCK_STACK_LIMIT,
		dockStackLimit,
		homeLayout,
		isMobile,
		type HomeLayoutMode,
		railDensity,
		railEdge,
		railLayoutLoaded,
		type RailDensity,
		type RailSide
	} from '$lib/layoutStoreStates';
	import { isTauriRuntime } from '$lib/mediaRuntime';
	import { animationQuality } from '$lib/motion/animationQuality';
	import { getOpeningSurface, setOpeningSurface, type OpeningSurface } from '$lib/openingSurface';
	import { loadRailLayout, setRailDensity, setRailSide } from '$lib/railLayout';
	import { railPeekKey, type RailPeekKey } from '$lib/railPrefs';
	import { desktopServerRailPinned } from '$lib/serverNavigationPreference';
	import { isDesktopTauri } from '$lib/tauri-platform';
	import { dockLimitOptions, layoutScopeHint } from './settingsFrame';

	/** Signed in to an account (Settings knows): some choices here are saved to it. */
	export let signedIn = false;

	const dockLimits = dockLimitOptions(MAX_DOCK_STACK_LIMIT);
	let nativeApp = false;
	let openingSurface: OpeningSurface = 'last-channel';

	/** The desktop app keeps the servers in its menu, and shows the rail only when it's pinned. */
	$: railNotPinned = nativeApp && isDesktopTauri() && !$desktopServerRailPinned;
	$: scopeHint = layoutScopeHint(signedIn, nativeApp, $t);

	onMount(() => {
		nativeApp = isTauriRuntime();
		openingSurface = getOpeningSurface();
		// Somebody with one server has no rail on the page that would have asked.
		if (!$railLayoutLoaded) void loadRailLayout();
	});

	// ---------------------------------------------------------------- layout
	function updateOpeningSurface(surface: OpeningSurface) {
		openingSurface = surface;
		setOpeningSurface(surface);
	}

	function loadWorkspaceByName(name: string) {
		layoutStore.loadWorkspace(name);
	}

	async function saveWorkspaceAsPrompt() {
		const suggested = `${$layoutStore.activeWorkspace}-copy`;
		const name = await askText({ title: $t('appset.prompt_save_layout'), label: $t('ask.name'), value: suggested, confirm: $t('common.save'), cancel: $t('common.cancel') });
		if (!name) return;
		layoutStore.saveWorkspace(name);
	}

	async function renameWorkspacePrompt() {
		const current = $layoutStore.activeWorkspace;
		const nextName = await askText({ title: $t('appset.prompt_rename_layout'), label: $t('ask.name'), value: current, confirm: $t('common.save'), cancel: $t('common.cancel') });
		if (!nextName) return;
		layoutStore.renameWorkspace(current, nextName);
	}

	async function resetActiveWorkspace() {
		const confirmed = await confirmAction({
			title: $t('appset.reset_title'),
			body: $t('appset.reset_body', { values: { name: $layoutStore.activeWorkspace } }),
			confirm: $t('appset.reset_confirm'),
			danger: true
		});
		if (confirmed) layoutStore.resetWorkspace($layoutStore.activeWorkspace);
	}

	async function exportWorkspaceJson() {
		const json = layoutStore.exportLayoutJson();
		try {
			await copyToClipboard(json);
			void confirmAction({ title: $t('appset.layout_copied'), body: $t('appset.layout_copied_body'), confirm: $t('login.wizard.step_done'), cancel: null });
			return;
		} catch {
			// The browser refused. It is shown instead, to be copied by hand.
		}
		void askText({ title: $t('appset.prompt_copy_json'), value: json, multiline: true, readonly: true, confirm: $t('login.wizard.step_done'), cancel: $t('common.cancel') });
	}

	async function importWorkspaceJsonPrompt() {
		const pasted = await askText({ title: $t('appset.prompt_paste_json'), multiline: true, confirm: $t('ask.import'), cancel: $t('common.cancel') });
		if (!pasted) return;
		if (!layoutStore.importLayoutJson(pasted)) {
			void confirmAction({
				title: $t('appset.import_fail_title'),
				body: $t('appset.import_fail_body'),
				confirm: $t('appset.got_it'),
				cancel: null
			});
		}
	}
</script>

<section class="settings-block" aria-labelledby="layout-navigation-title">
	<h3 class="settings-block__title" id="layout-navigation-title">{$t('settings.layout.navigation')}</h3>
	{#if scopeHint && !$isMobile}<p class="settings-block__hint" id="layout-scope">{scopeHint}</p>{/if}
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="layout-open-to">{$t('appset.open_to')}</p>
				<p class="w-srow__hint">{$t('appset.open_to_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented
					labelledby="layout-open-to"
					options={[{ value: 'last-channel', label: $t('appset.open_last') }, { value: 'server', label: $t('places.server_home') }, { value: 'messages', label: $t('shell.mobile.messages') }]}
					value={openingSurface}
					onchange={(value) => updateOpeningSurface(value as OpeningSurface)}
				/>
			</div>
		</div>
		<!-- A phone has no channel list or server rail beside the page, and no panels to pin. -->
		{#if !$isMobile}
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-visible-nav">{$t('appset.visible_nav')}</p>
					<p class="w-srow__hint">{$t('appset.visible_nav_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="layout-visible-nav"
						options={[{ value: 'server-browser', label: $t('appset.nav_both') }, { value: 'dm-focused', label: $t('appset.nav_channels') }, { value: 'dm-pure', label: $t('appset.nav_none') }]}
						value={$homeLayout}
						onchange={(value) => homeLayout.set(value as HomeLayoutMode)}
					/>
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-nav-dock">{$t('appset.nav_side')}</p>
					<p class="w-srow__hint">{$t('appset.nav_side_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="layout-nav-dock"
						options={[{ value: 'left', label: $t('panels.left') }, { value: 'right', label: $t('panels.right') }]}
						value={$layoutStore.navDock}
						onchange={(value) => layoutStore.setNavDock(value as 'left' | 'right')}
					/>
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-rail-density">{$t('appset.rail_density')}</p>
					<p class="w-srow__hint">{$t(railNotPinned ? 'appset.rail_density_app' : 'appset.rail_density_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="layout-rail-density"
						options={[{ value: 'full', label: $t('appset.rail_full') }, { value: 'icons-only', label: $t('appset.rail_icons') }, { value: 'hidden', label: $t('appset.rail_hidden') }]}
						value={$railDensity}
						onchange={(value) => setRailDensity(value as RailDensity)}
					/>
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-rail-side">{$t('appset.rail_side')}</p>
					<p class="w-srow__hint">{$t('appset.rail_side_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="layout-rail-side"
						options={[{ value: 'left', label: $t('panels.left') }, { value: 'right', label: $t('panels.right') }]}
						value={$railEdge}
						onchange={(value) => setRailSide(value as RailSide)}
					/>
				</div>
			</div>
		{/if}
	</div>
</section>

{#if !$isMobile}
	<section class="settings-block" aria-labelledby="layout-panels-title">
		<h3 class="settings-block__title" id="layout-panels-title">{$t('settings.layout.panels')}</h3>
		<p class="settings-block__hint">{$t('settings.layout.panels_hint')}</p>
		<div class="w-srows">
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-dock-limit">{$t('appset.dock_limit')}</p>
					<p class="w-srow__hint">{$t('appset.dock_limit_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Select
						ariaLabel={$t('appset.dock_limit')}
						align="end"
						options={dockLimits}
						value={String($dockStackLimit)}
						onchange={(value) => layoutStore.setDockStackLimit(Number(value))}
					/>
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-peek-key">{$t('appset.peek')}</p>
					<p class="w-srow__hint">{$t('appset.peek_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="layout-peek-key"
						options={[{ value: 'shift', label: $t('appset.key_shift') }, { value: 'alt', label: $t('appset.key_alt') }, { value: 'ctrl', label: $t('appset.key_ctrl') }, { value: 'none', label: $t('appset.peek_hover') }]}
						value={$railPeekKey}
						onchange={(value) => railPeekKey.set(value as RailPeekKey)}
					/>
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-disable-windows">
						{$t('appset.keep_inline')}
						{#if $animationQuality.disableWindows && !$animationQuality.userOverride}<span class="w-tag settings-auto-tag">{$t('appset.auto')}</span>{/if}
					</p>
					<p class="w-srow__hint">{$t('appset.keep_inline_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Switch
						labelledby="layout-disable-windows"
						checked={$animationQuality.disableWindows}
						onchange={(value) => animationQuality.setDisableWindows(value)}
					/>
				</div>
			</div>
		</div>
	</section>
{/if}

{#if nativeApp}
	<section class="settings-block" aria-labelledby="layout-presets-title">
		<h3 class="settings-block__title" id="layout-presets-title">{$t('settings.layout.presets')}</h3>
		<div class="w-srows">
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="layout-preset">{$t('appset.layout_preset')}</p>
					<p class="w-srow__hint">{$t('appset.layout_preset_hint')}</p>
				</div>
				<div class="w-srow__control">
					<Select
						ariaLabel={$t('appset.layout_preset')}
						align="end"
						options={$layoutStore.workspaces.map((name) => ({ value: name, label: name }))}
						value={$layoutStore.activeWorkspace}
						onchange={loadWorkspaceByName}
					/>
				</div>
			</div>
			<div class="settings-actions">
				<button type="button" class="w-btn w-btn--sm" on:click={saveWorkspaceAsPrompt}>{$t('appset.save_as')}</button>
				<button type="button" class="w-btn w-btn--sm" on:click={renameWorkspacePrompt}>{$t('appset.rename')}</button>
				<button type="button" class="w-btn w-btn--sm" on:click={exportWorkspaceJson}>{$t('appset.copy_json')}</button>
				<button type="button" class="w-btn w-btn--sm" on:click={importWorkspaceJsonPrompt}>{$t('appset.paste_json')}</button>
				<button type="button" class="w-btn w-btn--sm w-btn--danger" on:click={resetActiveWorkspace}>{$t('appset.reset_layout')}</button>
			</div>
		</div>
	</section>
{/if}
