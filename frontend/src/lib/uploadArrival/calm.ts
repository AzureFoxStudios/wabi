import { derived } from 'svelte/store';
import { accessibilityReducedMotion } from '$lib/accessibility';
import { profileOsReducedMotion } from '$lib/profileAppearance';

/** Less motion was asked for, by Wabi's own switch or by the system. */
export const calmArrival = derived([accessibilityReducedMotion, profileOsReducedMotion], ([own, system]) => own || system);
