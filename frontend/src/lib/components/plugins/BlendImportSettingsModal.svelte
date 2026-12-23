<script context="module" lang="ts">
  export type BlendImportPreset = 'fast-preview' | 'balanced' | 'high-fidelity';
  export type BlendIncludeScope = 'visible-only' | 'selected-only' | 'full-scene';
  export type BlendAxisPreset = 'blender-default' | 'y-up';
  export type BlendOutputFormat = 'glb';

  export interface BlendImportSettingsPayload {
    sourcePath: string;
    fileName: string;
    preset: BlendImportPreset;
    applyModifiers: boolean;
    dracoCompression: boolean;
    embedTextures: boolean;
    includeScope: BlendIncludeScope;
    axisPreset: BlendAxisPreset;
    scale: number;
    outputFormat: BlendOutputFormat;
  }
</script>

<script lang="ts">
	import { _ } from '$lib/i18n';
  import { createEventDispatcher } from 'svelte';
  import BaseModal from '$lib/components/BaseModal.svelte';
  import Select from '$lib/components/ui/Select.svelte';
  import Switch from '$lib/components/ui/Switch.svelte';

  export let isOpen = false;
  export let sourcePath = '';
  export let fileName = '';
  export let isSubmitting = false;

  let preset: BlendImportPreset = 'balanced';
  let applyModifiers = true;
  let dracoCompression = false;
  let embedTextures = true;
  let includeScope: BlendIncludeScope = 'visible-only';
  let axisPreset: BlendAxisPreset = 'blender-default';
  let scale = 1;
  const outputFormat: BlendOutputFormat = 'glb';

  $: presets = [
    { value: 'fast-preview', label: $_('blend.fast') },
    { value: 'balanced', label: $_('a11y.balanced') },
    { value: 'high-fidelity', label: $_('blend.high') }
  ];
  $: scopes = [
    { value: 'visible-only', label: $_('blend.visible_only') },
    { value: 'selected-only', label: $_('blend.selected_only') },
    { value: 'full-scene', label: $_('blend.full_scene') }
  ];
  $: axes = [
    { value: 'blender-default', label: $_('blend.axis_blender') },
    { value: 'y-up', label: $_('blend.axis_y_up') }
  ];

  const dispatch = createEventDispatcher<{
    close: void;
    submit: BlendImportSettingsPayload;
  }>();

  function applyPreset(next: BlendImportPreset): void {
    preset = next;
    if (next === 'fast-preview') {
      applyModifiers = true;
      dracoCompression = true;
      embedTextures = false;
      includeScope = 'visible-only';
      axisPreset = 'blender-default';
      scale = 1;
      return;
    }
    if (next === 'balanced') {
      applyModifiers = true;
      dracoCompression = false;
      embedTextures = true;
      includeScope = 'visible-only';
      axisPreset = 'blender-default';
      scale = 1;
      return;
    }
    applyModifiers = true;
    dracoCompression = false;
    embedTextures = true;
    includeScope = 'full-scene';
    axisPreset = 'blender-default';
    scale = 1;
  }

  function closeModal(): void {
    if (isSubmitting) return;
    dispatch('close');
  }

  function submit(): void {
    const payload: BlendImportSettingsPayload = {
      sourcePath,
      fileName,
      preset,
      applyModifiers,
      dracoCompression,
      embedTextures,
      includeScope,
      axisPreset,
      scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
      outputFormat
    };
    dispatch('submit', payload);
  }
</script>

<BaseModal {isOpen} onClose={closeModal} size="md" padded title={$_('blend.title')} note={fileName || $_('blend.default_file')} closeLabel={$_('common.close')}>
  <div class="w-srows">
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('vcd.preset')}</span></span><Select ariaLabel={$_('vcd.preset')} options={presets} value={preset} onchange={(value) => applyPreset(value as BlendImportPreset)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('blend.include')}</span></span><Select ariaLabel={$_('blend.include')} options={scopes} value={includeScope} onchange={(value) => (includeScope = value as BlendIncludeScope)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('model_inspect.axis')}</span></span><Select ariaLabel={$_('model_inspect.axis')} options={axes} value={axisPreset} onchange={(value) => (axisPreset = value as BlendAxisPreset)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('a11y.preset_scale')}</span></span><input class="w-field w-mono scale" type="number" min="0.001" step="0.001" aria-label={$_('a11y.preset_scale')} bind:value={scale} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('blend.apply_modifiers')}</span></span><Switch checked={applyModifiers} label={$_('blend.apply_modifiers')} onchange={(on) => (applyModifiers = on)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('blend.embed_textures')}</span></span><Switch checked={embedTextures} label={$_('blend.embed_textures')} onchange={(on) => (embedTextures = on)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('blend.draco')}</span></span><Switch checked={dracoCompression} label={$_('blend.draco')} onchange={(on) => (dracoCompression = on)} /></div>
    <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('blend.output')}</span></span><span class="w-mono">GLB</span></div>
  </div>
  <svelte:fragment slot="footer">
    <div class="w-dialog__foot w-dialog__foot--rule">
      <button type="button" class="w-btn w-btn--quiet" on:click={closeModal} disabled={isSubmitting}>{$_('common.cancel')}</button>
      <button type="button" class="w-btn w-btn--primary" on:click={submit} disabled={isSubmitting} aria-busy={isSubmitting}>{isSubmitting ? $_('blend.queueing') : $_('blend.queue')}</button>
    </div>
  </svelte:fragment>
</BaseModal>

<style>
  .scale {
    width: 104px;
  }
</style>
