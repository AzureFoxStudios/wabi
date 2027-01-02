export interface Here { latitude: number; longitude: number; /** In metres. */ accuracy: number }
/** Why there is no answer. `http`: a browser only tells pages that came over https. */
export type Nowhere = 'http' | 'refused' | 'unknown';

/** Asks this device where it is, once and only after somebody pressed the button. */
export function whereAmI(): Promise<Here | Nowhere> {
	if (!window.isSecureContext) return Promise.resolve('http');
	if (!navigator.geolocation) return Promise.resolve('unknown');
	return new Promise((resolve) => navigator.geolocation.getCurrentPosition(
		({ coords: { latitude, longitude, accuracy } }) => resolve({ latitude, longitude, accuracy }),
		({ code }) => resolve(code === 1 ? 'refused' : 'unknown'),
		{ enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 }
	));
}
