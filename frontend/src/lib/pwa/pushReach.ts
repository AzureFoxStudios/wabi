import { isTauriRuntime } from '$lib/tauri-platform';
import { getPushSubscriptionState } from './pushClient';
import { backgroundPushView } from './pushSwitch';

/** A service worker that never gets ready must not hold up the answer. */
const PATIENCE_MS = 3000;

/**
 * Whether a channel that is switched on would ring here. `app`: the desktop and phone apps show no
 * channel notifications yet. When nobody can tell, nothing is claimed to be missing.
 */
export async function alertsReachThisDevice(): Promise<'yes' | 'no' | 'app'> {
	if (isTauriRuntime()) return 'app';
	const state = await Promise.race([
		getPushSubscriptionState(),
		new Promise<null>((done) => setTimeout(() => done(null), PATIENCE_MS))
	]);
	if (!state) return 'yes';
	const view = backgroundPushView({ ...state, browserSubscribed: state.subscribed && state.permission === 'granted' });
	return view.on || view.unchecked ? 'yes' : 'no';
}
