/**
 * Pictures of games. They come from this Wabi server, never from Steam, so Steam does not see who looks.
 * The address needs a sign-in, which an <img> cannot send; the picture is fetched and shown from memory.
 */
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { steamAppId } from './model';

const shown = new Map<string, Promise<string | null>>();
onAuthSessionCleared(() => {
	for (const picture of shown.values()) void picture.then((url) => { if (url) URL.revokeObjectURL(url); });
	shown.clear();
});

async function fetchPicture(server: string, token: string, path: string): Promise<string | null> {
	try {
		const response = await fetch(`${server.replace(/\/+$/, '')}/api/games/${path}`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'omit' });
		if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) return null;
		return URL.createObjectURL(await response.blob());
	} catch {
		return null;
	}
}

function picture(path: string): Promise<string | null> {
	const server = getServerUrl(), token = getAuthToken(server), key = `${server} ${path}`;
	if (!token) return Promise.resolve(null);
	const known = shown.get(key);
	if (known) return known;
	const loading = fetchPicture(server, token, path);
	shown.set(key, loading);
	// One that is not there may be there later.
	void loading.then((url) => { if (!url && shown.get(key) === loading) shown.delete(key); });
	return loading;
}

/** The cover of a Steam game, or null: then the drawn one stays. */
export function coverPicture(key: string): Promise<string | null> {
	const app = steamAppId(key);
	return app ? picture(`cover/${app}`) : Promise.resolve(null);
}

export const achievementPicture = (app: number, file: string): Promise<string | null> =>
	/^[0-9a-f]{40}\.jpg$/.test(file) ? picture(`achievement/${app}/${file}`) : Promise.resolve(null);
