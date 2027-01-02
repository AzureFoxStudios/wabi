<script lang="ts">
  import { onMount, onDestroy, createEventDispatcher } from 'svelte';
  import { get } from 'svelte/store';
  import { _ } from '$lib/i18n';
  import { refusedOnPhone } from '$lib/refusedOnPhone';
  import BaseModal from './BaseModal.svelte';
  import Icon from './ui/Icon.svelte';
  import LoadLine from './ui/LoadLine.svelte';
  import Notice from './ui/Notice.svelte';

  export let isOpen = false;

  const dispatch = createEventDispatcher<{
    close: void;
    capture: Blob;
  }>();

  type CaptureState = 'preview' | 'captured';

  let state: CaptureState = 'preview';
  let videoElement: HTMLVideoElement;
  let stream: MediaStream | null = null;
  let facingMode: 'user' | 'environment' = 'user';
  let capturedImage: string | null = null;
  let capturedBlob: Blob | null = null;
  let error: string | null = null;
  let permissionDenied = false;
  let hasMultipleCameras = false;
  const t = (key: string) => get(_)(key);

  // Start camera
  let starting = false;
  /** The room was left with this open. `isOpen` keeps saying yes then. */
  let gone = false;
  async function startCamera() {
    if (starting || stream || gone) return;
    starting = true;
    try {
      error = null;
      permissionDenied = false;

      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          facingMode: facingMode
        }
      });
      // Closed while the browser was still asking: the camera goes straight back off.
      if (!isOpen || gone) {
        stopCamera();
        return;
      }

      if (videoElement) {
        videoElement.srcObject = stream;
      }

      // Check if device has multiple cameras
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter(device => device.kind === 'videoinput');
      hasMultipleCameras = videoDevices.length > 1;
    } catch (err) {
      console.error('Camera access denied:', err);
      if (err instanceof Error) {
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
          error = refusedOnPhone('camera') ?? t('camera.errors.access_required');
          permissionDenied = true;
        } else if (err.name === 'NotFoundError') {
          error = t('camera.errors.not_found');
        } else {
          error = t('camera.errors.access_failed');
        }
      }
    } finally {
      starting = false;
    }
  }

  // Stop camera
  function stopCamera() {
    if (stream) {
      stream.getTracks().forEach(track => track.stop());
      stream = null;
    }
    if (videoElement) {
      videoElement.srcObject = null;
    }
  }

  // Capture photo
  function capturePhoto() {
    if (!videoElement || !stream) return;

    const canvas = document.createElement('canvas');
    canvas.width = videoElement.videoWidth;
    canvas.height = videoElement.videoHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      error = t('camera.errors.capture_failed');
      return;
    }

    ctx.drawImage(videoElement, 0, 0);

    canvas.toBlob(
      (blob) => {
        if (blob) {
          // Check file size (10MB limit)
          if (blob.size > 10 * 1024 * 1024) {
            error = t('camera.errors.photo_too_large');
            return;
          }

          capturedBlob = blob;
          capturedImage = URL.createObjectURL(blob);
          state = 'captured';
          stopCamera();
        } else {
          error = t('camera.errors.capture_failed');
        }
      },
      'image/jpeg',
      0.85 // 85% quality
    );
  }

  // Toggle camera (front/back)
  async function toggleCamera() {
    facingMode = facingMode === 'user' ? 'environment' : 'user';
    stopCamera();
    await startCamera();
  }

  // Retake photo
  async function retake() {
    if (capturedImage) {
      URL.revokeObjectURL(capturedImage);
      capturedImage = null;
    }
    capturedBlob = null;
    state = 'preview';
    await startCamera();
  }

  // Send photo
  function sendPhoto() {
    if (capturedBlob) {
      dispatch('capture', capturedBlob);
      close();
    }
  }

  // Close modal
  function close() {
    cleanup();
    dispatch('close');
  }

  // Cleanup resources
  function cleanup() {
    stopCamera();
    if (capturedImage) {
      URL.revokeObjectURL(capturedImage);
      capturedImage = null;
    }
    capturedBlob = null;
    state = 'preview';
    error = null;
  }

  /** Space or Enter takes the picture, unless a control has the keyboard and means its own thing. */
  function handleKeydown(e: KeyboardEvent) {
    if (!isOpen || (e.key !== ' ' && e.key !== 'Enter') || (e.target as Element | null)?.closest?.('button, a')) return;
    if (state === 'preview' && !error && !permissionDenied) {
      e.preventDefault();
      capturePhoto();
    }
  }

  // The camera runs while there is a picture to frame, and at no other time.
  $: if (isOpen && state === 'preview' && !stream && !permissionDenied && !error) {
    setTimeout(() => {
      if (isOpen && state === 'preview' && !error) void startCamera();
    }, 100);
  }

  onDestroy(() => { gone = true; cleanup(); });
</script>

<svelte:window on:keydown={handleKeydown} />

<BaseModal {isOpen} onClose={close} width="640px" padded title={$_('camera.title')}>
  <div class="camera">
    {#if error}<Notice tone="danger" title={error} />{/if}
    {#if !error}
      <div class="frame">
        {#if state === 'preview'}
          <!-- svelte-ignore a11y_media_has_caption (a live picture of the person holding the camera) -->
          <video bind:this={videoElement} autoplay playsinline class:hidden={!stream}></video>
          {#if !stream && !permissionDenied}<LoadLine label={$_('camera.accessing')} /><p>{$_('camera.accessing')}</p>{/if}
          {#if hasMultipleCameras && !permissionDenied}
            <button type="button" class="w-ibtn turn" on:click={toggleCamera} aria-label={$_('camera.switch_camera')} title={$_('camera.switch_camera')}><Icon name="refresh" /></button>
          {/if}
        {:else if capturedImage}
          <img src={capturedImage} alt={$_('camera.captured_alt')} />
        {/if}
      </div>
    {/if}
    <div class="acts">
      {#if error}
        <button type="button" class="w-btn" on:click={close}>{$_('common.close')}</button>
      {:else if state === 'captured'}
        <button type="button" class="w-btn w-btn--quiet" on:click={retake}>{$_('camera.retake')}</button>
        <button type="button" class="w-btn w-btn--primary" on:click={sendPhoto}>{$_('camera.send')}</button>
      {:else}
        <button type="button" class="w-btn w-btn--quiet" on:click={close}>{$_('common.cancel')}</button>
        <button type="button" class="w-btn w-btn--primary" disabled={!stream} on:click={capturePhoto}>{$_('camera.take_photo')}</button>
      {/if}
    </div>
  </div>
</BaseModal>

<style>
  .camera {
    display: grid;
    gap: 16px;
  }
  .frame {
    position: relative;
    display: grid;
    place-items: center;
    aspect-ratio: 4 / 3;
    max-height: calc(100dvh - 240px);
    overflow: hidden;
    border-radius: var(--radius-md);
    background: var(--w-sink);
  }
  .frame :is(video, img) {
    grid-area: 1 / 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    object-fit: contain;
  }
  .hidden {
    visibility: hidden;
  }
  .frame p {
    grid-area: 1 / 1;
    margin: 0;
    color: var(--w-mute);
    font: var(--w-t-small);
  }
  .turn {
    position: absolute;
    top: 12px;
    right: 12px;
    border: var(--w-bw) solid var(--w-line-strong);
    background: var(--w-bg);
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
