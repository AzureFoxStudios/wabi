<script lang="ts">
  import { onDestroy, createEventDispatcher } from 'svelte';
  import { get } from 'svelte/store';
  import { _ } from '$lib/i18n';
  import {
    startRecording as engineStart,
    stopRecording as engineStop,
    stopAll as engineStopAll,
    loadDevices as engineLoadDevices,
    getDeviceLabel as engineGetDeviceLabel,
    formatTime,
    type RecordingState
  } from './audioRecorderEngine';
  import type { SoundRecorder } from './oggRecorder';
  import BaseModal from './BaseModal.svelte';
  import Notice from './ui/Notice.svelte';
  import Select from './ui/Select.svelte';

  export let isOpen = false;

  const dispatch = createEventDispatcher<{ close: void; send: Blob }>();
  const t = (key: string) => get(_)(key);
  const MAX_DURATION = 300;

  let state: RecordingState = 'idle';
  let stream: MediaStream | null = null;
  let recorder: SoundRecorder | null = null;
  let duration = 0;
  let audioBlob: Blob | null = null;
  let audioUrl: string | null = null;
  let error: string | null = null;
  let permissionDenied = false;
  let availableDevices: MediaDeviceInfo[] = [];
  let selectedDeviceId: string = '';
  let devicesLoaded = false;
  /** Loudness of the last few seconds, oldest first. */
  const BARS = 64;
  let levels: number[] = Array(BARS).fill(0);

  let search = 0;
  async function loadDevices() {
    const mine = ++search;
    const found = await engineLoadDevices();
    // Closed or asked again meanwhile: that answer is old.
    if (mine !== search) return;
    availableDevices = found;
    // One that was pulled out can't record any more.
    if (!found.some((device) => device.deviceId === selectedDeviceId)) selectedDeviceId = found[0]?.deviceId ?? '';
    devicesLoaded = true;
  }

  function getDeviceLabel(device: MediaDeviceInfo, index: number): string {
    return engineGetDeviceLabel(device, index, t);
  }

  let starting = false;
  /** The room was left with the recorder open. `isOpen` keeps saying yes then. */
  let gone = false;
  async function startRecording() {
    if (starting || gone) return;
    starting = true;
    error = null;
    permissionDenied = false;
    const result = await engineStart({
      deviceId: selectedDeviceId,
      onStream: (s) => { stream = s; if (!isOpen || gone) cleanup(); },
      onStateChange: (s) => { state = s; },
      onDurationTick: (d) => { duration = d; },
      onLevelTick: (level) => { levels = [...levels.slice(1), level]; },
      onComplete: (blob, url) => { audioBlob = blob; audioUrl = url; state = 'preview'; },
      onError: (msg, denied) => { error = msg; permissionDenied = denied; state = 'idle'; },
      t
    });
    stream = result.stream;
    recorder = result.recorder;
    starting = false;
    // Closed while the browser was still asking: the microphone goes straight back off.
    if (!isOpen || gone) cleanup();
  }

  function stopRecording() {
    engineStop(recorder, state);
    state = 'stopped';
  }

  function reRecord() {
    cleanup();
    void startRecording();
  }

  function sendAudio() {
    if (audioBlob) { dispatch('send', audioBlob); cleanup(); dispatch('close'); }
  }

  function close() {
    cleanup();
    dispatch('close');
  }

  function cleanup() {
    engineStopAll(stream, recorder, audioUrl);
    stream = null; recorder = null; audioUrl = null; audioBlob = null;
    duration = 0; error = null; state = 'idle'; levels = Array(BARS).fill(0);
  }

  /** Space or Enter starts and stops, unless a control has the keyboard and means its own thing. */
  function handleKeydown(e: KeyboardEvent) {
    if (!isOpen || (e.key !== ' ' && e.key !== 'Enter') || (e.target as Element | null)?.closest?.('button, a, audio, input, [role="menu"]')) return;
    if (state === 'idle') { e.preventDefault(); void startRecording(); }
    else if (state === 'recording') { e.preventDefault(); stopRecording(); }
  }

  $: if (isOpen && !devicesLoaded) loadDevices();
  $: if (isOpen && state === 'idle' && !permissionDenied && !error) setTimeout(() => { if (isOpen && state === 'idle') void startRecording(); }, 100);
  // Nobody told it about a microphone that came meanwhile: it looks again when it opens.
  $: if (!isOpen) { cleanup(); forgetDevices(); }

  function forgetDevices() { search += 1; devicesLoaded = false; }

  // Only while it is open. This makes the browser look at the sound system, and in the Linux app the whole
  // window stands still until that answers. The recorder hides behind every text field of a room.
  let listening = false;
  const devicesChanged = () => void loadDevices();
  function listen(on: boolean) {
    if (on === listening || typeof navigator === 'undefined') return;
    listening = on;
    if (on) navigator.mediaDevices?.addEventListener('devicechange', devicesChanged);
    else navigator.mediaDevices?.removeEventListener('devicechange', devicesChanged);
  }
  $: listen(isOpen);
  onDestroy(() => { gone = true; listen(false); cleanup(); });
</script>

<svelte:window on:keydown={handleKeydown} />

<BaseModal {isOpen} onClose={close} size="sm" padded title={$_('audio.title')}>
  <div class="recorder">
    {#if error}<Notice tone="danger" title={error} />{/if}
    <p class="time"><b>{formatTime(duration)}</b> / {formatTime(MAX_DURATION)}</p>
    {#if state === 'preview' && audioUrl}
      <audio src={audioUrl} controls></audio>
    {:else}
      <div class="level" class:live={state === 'recording'} aria-hidden="true">{#each levels as level}<i style:transform="scaleY({Math.max(0.03, level)})"></i>{/each}</div>
    {/if}
    {#if availableDevices.length > 1 && state === 'idle'}
      <Select ariaLabel={$_('audio.microphone_label')} options={availableDevices.map((device, index) => ({ value: device.deviceId, label: getDeviceLabel(device, index) }))} bind:value={selectedDeviceId} />
    {/if}
    <div class="acts">
      {#if state === 'preview'}
        <button type="button" class="w-btn w-btn--quiet" on:click={reRecord}>{$_('audio.rerecord')}</button>
        <button type="button" class="w-btn w-btn--primary" on:click={sendAudio}>{$_('audio.send')}</button>
      {:else if error}
        <button type="button" class="w-btn" on:click={close}>{$_('common.close')}</button>
      {:else}
        <button type="button" class="w-btn w-btn--quiet" on:click={close}>{$_('common.cancel')}</button>
        {#if state === 'recording'}
          <button type="button" class="w-btn w-btn--primary" on:click={stopRecording}>{$_('audio.stop')}</button>
        {:else}
          <button type="button" class="w-btn w-btn--primary" disabled={state === 'stopped'} on:click={startRecording}>{$_('audio.record')}</button>
        {/if}
      {/if}
    </div>
  </div>
</BaseModal>

<style>
  .recorder {
    display: grid;
    gap: 16px;
  }
  .time {
    margin: 0;
    color: var(--w-faint);
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
  }
  .time b {
    color: var(--w-text);
    font-size: calc(28px * var(--w-fs));
    font-weight: 500;
    letter-spacing: -0.02em;
  }
  .level {
    display: flex;
    align-items: center;
    gap: 2px;
    height: 64px;
    border-block: var(--w-bw) solid var(--w-line);
  }
  .level i {
    flex: 1;
    height: 100%;
    background: var(--w-line-strong);
  }
  .level.live i {
    background: var(--w-text);
  }
  audio {
    width: 100%;
    height: 40px;
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
