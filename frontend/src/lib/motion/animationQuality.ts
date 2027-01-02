/**
 * Animation quality settings store.
 * Initialized from device tier detection, user can override.
 *
 * disableWindows: Block window.open() and Tauri window spawning
 *
 * What is stored can still hold `cssOnly`, from the time of "Simple animations". It is not read.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { detectTier, type DeviceTier } from './deviceTier';

export interface AnimationQualityState {
  disableWindows: boolean;
  userOverride: boolean;  // true once somebody used the switch
  tier?: DeviceTier;
}

const STORAGE_KEY = 'wabi_animation_quality';

function defaultFromTier(tier: DeviceTier): Pick<AnimationQualityState, 'disableWindows'> {
  return { disableWindows: tier === 'weak' };
}

function load(): AnimationQualityState {
  if (!browser) return { disableWindows: false, userOverride: false };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AnimationQualityState>;
      // If user has overridden, respect their choice exactly
      if (parsed.userOverride) {
        return {
          disableWindows: parsed.disableWindows ?? false,
          userOverride: true,
        };
      }
    }
  } catch {
    // ignore
  }
  // First run — use auto-detected tier defaults
  const tier = detectTier();
  return {
    ...defaultFromTier(tier),
    userOverride: false,
  };
}

function save(state: AnimationQualityState) {
  if (!browser) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore
  }
}

function createAnimationQualityStore() {
  const initial = load();
  const { subscribe, set, update } = writable<AnimationQualityState>(initial);

  function persist(state: AnimationQualityState): AnimationQualityState {
    save(state);
    set(state);
    return state;
  }

  return {
    subscribe,

    setDisableWindows(value: boolean) {
      update(s => persist({ ...s, disableWindows: value, userOverride: true }));
    },

    resetToAuto() {
      const tier = detectTier();
      persist({ ...defaultFromTier(tier), userOverride: false });
    },

    get tier(): DeviceTier {
      return detectTier();
    },
  };
}

export const animationQuality = createAnimationQualityStore();

// Derived: true when windows are allowed
export const windowsEnabled = derived(animationQuality, $aq => !$aq.disableWindows);
