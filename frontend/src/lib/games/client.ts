import { get } from 'svelte/store';
import { authSessionGeneration, getAuthToken } from '$lib/authSession';
import { currentUser } from '$lib/presenceIdentity';
import { getServerUrl } from '$lib/serverUrl';

/** Requests never retry mutations and never deliver into a retired account/view. */
export interface GameContext { server: string; userId: string; generation: number; token: string | null }
/** Only the callable HTTP interface is required; Bun's optional fetch.preconnect is not. */
export type GameFetch = (input: string, init?: RequestInit) => Promise<Response>;
/** No answer, or none from Wabi. The message is for the log; `key` names the words for people. */
export class NoGamesAnswer extends Error {
  readonly key: 'games_ws.no_answer' | 'games_ws.not_confirmed';
  constructor(reading: boolean) {
    super(reading ? 'Could not load games.' : 'Could not confirm the result; reload before retrying a save.');
    this.key = reading ? 'games_ws.no_answer' : 'games_ws.not_confirmed';
  }
}
export function createGameClient(context: () => GameContext, fetcher: GameFetch = fetch) {
  // Capture primitives, not the caller's mutable context object.
  const origin = { ...context() }; const controllers = new Set<AbortController>(); let disposed = false;
  const active = () => {
    const now = context();
    return !disposed && !!origin.token && now.server === origin.server && now.userId === origin.userId &&
      now.generation === origin.generation && now.token === origin.token;
  };
  return {
    active,
    async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
      if (!active()) throw new Error('Session changed. Reopen Games.');
      if (!/^\/(games|steam)\//.test(path) || path.includes('..')) throw new Error('Invalid game request');
      const controller = new AbortController(); controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), 16000);
      try {
        const response = await fetcher(`${origin.server.replace(/\/+$/, '')}/api${path}`, {
          method, headers: {Authorization:`Bearer ${origin.token}`, 'Content-Type':'application/json'},
          body: body === undefined ? undefined : JSON.stringify(body), cache:'no-store', credentials:'omit', signal:controller.signal
        });
        if (!active()) throw new Error('Session changed. Response discarded.');
        const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (!active()) throw new Error('Session changed. Response discarded.');
        // A proxy's error page, or an answer that broke off: nobody can say what the server did.
        if (!payload && (response.ok || response.status >= 500)) throw new TypeError('Not an answer from Wabi');
        if (!response.ok) throw Object.assign(new Error(typeof payload?.error === 'string' ? payload.error.slice(0,400) : `Request failed (${response.status})`), { status: response.status });
        return payload as T;
      } catch (error) {
        if (!active()) throw new Error('Session changed. Response discarded.');
        if (controller.signal.aborted || error instanceof TypeError) throw new NoGamesAnswer(method==='GET');
        throw error;
      } finally {clearTimeout(timer);controllers.delete(controller);}
    },
    dispose() {disposed=true;for (const c of controllers) c.abort();controllers.clear();}
  };
}
export type GameClient = ReturnType<typeof createGameClient>;
/** For the account that is signed in now. */
export const ownGameClient = (): GameClient => createGameClient(() => ({
  server: getServerUrl(), userId: String(get(currentUser)?.dbUserId || ''),
  generation: authSessionGeneration(getServerUrl()), token: getAuthToken(getServerUrl())
}));
