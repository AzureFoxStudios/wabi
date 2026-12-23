import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

let token: string | null = 'synthetic-account';
let base = 'https://synthetic.invalid';
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => token }));
mock.module('$lib/api/utils', () => ({ getApiBase: () => base }));
const { subscribeWebPush, autoSubscribePush, unsubscribeWebPush, getPushSubscriptionState } = await import('./pushClient');
const syntheticKey = btoa(String.fromCharCode(4) + '\0'.repeat(64)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const saved = new Map<string, PropertyDescriptor | undefined>();
let calls: string[], subscribe: ReturnType<typeof mock>, permission: ReturnType<typeof mock>;
let manager: { getSubscription: () => Promise<PushSubscription | null>; subscribe: ReturnType<typeof mock> };
let registration: { pushManager: typeof manager };
function globalValue(name: string, value: unknown) {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
beforeEach(() => {
    token = 'synthetic-account'; base = 'https://synthetic.invalid'; calls = [];
    subscribe = mock(async () => ({ endpoint: 'https://synthetic-push.invalid', toJSON: () => ({ endpoint: 'https://synthetic-push.invalid', keys: {} }) }) as PushSubscription);
    permission = mock(async () => 'granted');
    manager = { getSubscription: async () => null, subscribe };
    registration = { pushManager: manager };
    globalValue('window', { isSecureContext: true, PushManager: {}, Notification: {} });
    globalValue('Notification', { permission: 'granted', requestPermission: permission });
    globalValue('navigator', { userAgent: 'synthetic-test', serviceWorker: { ready: Promise.resolve(registration) } });
    globalValue('fetch', mock(async (url: string) => {
        calls.push(url);
        return url.endsWith('vapid-public-key') ? Response.json({ publicKey: syntheticKey }) : Response.json({ ok: true });
    }));
});
afterEach(() => {
    for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    }
    saved.clear();
});
test('requires sign-in before any device permission or subscription action', async () => {
    token = null;
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'not_authenticated' });
    expect(permission).not.toHaveBeenCalled(); expect(subscribe).not.toHaveBeenCalled(); expect(calls).toEqual([]);
});
test('reports endpoint HTTP refusal before browser registration', async () => {
    globalValue('fetch', mock(async () => new Response('private diagnostic', { status: 403 })));
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'vapid_http_403' });
    expect(subscribe).not.toHaveBeenCalled();
});
test('refuses account switch during service worker wait without using either account', async () => {
    let release!: (value: typeof registration) => void;
    globalValue('navigator', { serviceWorker: { ready: new Promise(resolve => release = resolve) } });
    const pending = subscribeWebPush(); token = 'other-account'; release(registration);
    expect(await pending).toEqual({ ok: false, reason: 'account_changed' });
    expect(subscribe).not.toHaveBeenCalled(); expect(calls).toEqual([]);
});
test('refuses server switch during public-key response before device registration', async () => {
    globalValue('fetch', mock(async () => { base = 'https://other.invalid'; return Response.json({ publicKey: syntheticKey }); }));
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'account_changed' });
    expect(subscribe).not.toHaveBeenCalled();
});
test('does not upload under a changed account after browser registration', async () => {
    subscribe.mockImplementation(async () => { token = 'other-account'; return { endpoint: 'synthetic', toJSON: () => ({ endpoint: 'synthetic' }) } as PushSubscription; });
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'account_changed' });
    expect(calls).toHaveLength(1);
});
test('reports browser permission refusal as device failure', async () => {
    subscribe.mockImplementation(async () => { throw new DOMException('sensitive vendor diagnostic', 'NotAllowedError'); });
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'browser_subscription_denied' });
    expect(calls).toHaveLength(1);
});
test('reports registration key conflict without hiding it as missing VAPID', async () => {
    subscribe.mockImplementation(async () => { throw new DOMException('sensitive key detail', 'InvalidStateError'); });
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'browser_subscription_conflict' });
});
test('maps a push-service reachability abort to a structured network reason', async () => {
    subscribe.mockImplementation(async () => { throw new DOMException('Registration failed - network error', 'AbortError'); });
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'browser_subscription_network' });
});
test('unknown browser registration failures stay generic without raw messages', async () => {
    subscribe.mockImplementation(async () => { throw new TypeError('odd vendor failure'); });
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'browser_subscription_failed' });
});
function installLocalStorage(initial?: Record<string, string>) {
    const store = new Map<string, string>(Object.entries(initial ?? {}));
    globalValue('localStorage', {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key)
    });
    return store;
}
test('auto-subscribe never re-subscribes a device that opted out', async () => {
    installLocalStorage({ 'wabi.pushOptOut': 'true' });
    await autoSubscribePush();
    expect(subscribe).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
});
test('auto-subscribe waits for a granted notification permission', async () => {
    installLocalStorage();
    globalValue('Notification', { permission: 'default', requestPermission: permission });
    await autoSubscribePush();
    expect(subscribe).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
});
test('auto-subscribe registers an opted-in device after login', async () => {
    installLocalStorage();
    await autoSubscribePush();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['https://synthetic.invalid/api/push/vapid-public-key', 'https://synthetic.invalid/api/push/subscribe']);
});
test('auto-subscribe re-posts an existing browser subscription so the server rebinds it', async () => {
    // The subscription lives in the browser but its server binding is per
    // account: skipping the re-post because "already subscribed" leaves the
    // previous account pushing into a device signed in as someone else.
    installLocalStorage();
    const existing = {
        endpoint: 'https://synthetic-push.invalid',
        toJSON: () => ({ endpoint: 'https://synthetic-push.invalid', keys: {} })
    } as PushSubscription;
    manager.getSubscription = async () => existing;
    await autoSubscribePush();
    expect(subscribe).not.toHaveBeenCalled(); // reuse the browser subscription
    expect(calls).toEqual(['https://synthetic.invalid/api/push/vapid-public-key', 'https://synthetic.invalid/api/push/subscribe']);
});
test('unsubscribe at logout deletes the server binding with the captured bearer', async () => {
    installLocalStorage();
    const unsubscribeBrowser = mock(async () => true);
    manager.getSubscription = async () =>
        ({
            endpoint: 'https://synthetic-push.invalid',
            toJSON: () => ({ endpoint: 'https://synthetic-push.invalid', keys: {} }),
            unsubscribe: unsubscribeBrowser
        }) as unknown as PushSubscription;
    const authHeaders: string[] = [];
    globalValue('fetch', mock(async (url: string, init?: RequestInit) => {
        calls.push(url);
        authHeaders.push(String((init?.headers as Record<string, string>).Authorization));
        return Response.json({ ok: true });
    }));
    token = null; // the session is already cleared by the time the import resolves
    await unsubscribeWebPush('bearer-captured-at-logout');
    expect(calls).toEqual(['https://synthetic.invalid/api/push/subscribe']);
    expect(authHeaders).toEqual(['Bearer bearer-captured-at-logout']);
    expect(unsubscribeBrowser).toHaveBeenCalledTimes(1);
});
test('server subscription refusal exposes status without raw operator response', async () => {
    globalValue('fetch', mock(async (url: string) => url.endsWith('vapid-public-key') ? Response.json({ publicKey: syntheticKey }) : new Response('private diagnostic', { status: 500 })));
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'subscription_http_500' });
});
test('server persistence network failure is not reported as successful registration', async () => {
    globalValue('fetch', mock(async (url: string) => { if (url.endsWith('vapid-public-key')) return Response.json({ publicKey: syntheticKey }); throw new Error('offline'); }));
    expect(await subscribeWebPush()).toEqual({ ok: false, reason: 'subscription_network_error' });
});
test('registers with current server after synthetic device subscription', async () => {
    expect(await subscribeWebPush()).toEqual({ ok: true, endpoint: 'https://synthetic-push.invalid' });
    expect(calls).toEqual(['https://synthetic.invalid/api/push/vapid-public-key', 'https://synthetic.invalid/api/push/subscribe']);
});
test('an expired access token is renewed once and the subscription retried', async () => {
    let status = 401;
    const postTokens: string[] = [];
    globalValue('fetch', mock(async (url: string, init?: RequestInit) => {
        calls.push(url);
        if (url.endsWith('vapid-public-key')) return Response.json({ publicKey: syntheticKey });
        postTokens.push(String((init?.headers as Record<string, string>).Authorization));
        const response = Response.json({ ok: true }, { status });
        status = 200;
        return response;
    }));
    mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => { token = 'renewed-account'; return true; } }));
    expect(await subscribeWebPush()).toEqual({ ok: true, endpoint: 'https://synthetic-push.invalid' });
    expect(postTokens).toEqual(['Bearer synthetic-account', 'Bearer renewed-account']);
});
function heldSubscription() {
    const unsubscribe = mock(async () => true);
    const sub = { endpoint: 'https://synthetic-push.invalid/secret-address', toJSON: () => ({ endpoint: 'https://synthetic-push.invalid/secret-address', keys: {} }), unsubscribe };
    manager.getSubscription = async () => sub as unknown as PushSubscription;
    return unsubscribe;
}
type Sent = { url: string; method?: string; bearer: string; body: string };
function answerWith(...answers: (Response | (() => Response))[]) {
    const sent: Sent[] = [];
    globalValue('fetch', mock(async (url: string, init?: RequestInit) => {
        sent.push({ url, method: init?.method, bearer: String((init?.headers as Record<string, string>)?.Authorization), body: String(init?.body) });
        const next = answers[Math.min(sent.length, answers.length) - 1];
        return typeof next === 'function' ? next() : next;
    }));
    return sent;
}
const asked = 'https://synthetic.invalid/api/push/device-status';
test('the held subscription is checked with the server once, by body, and nothing is registered', async () => {
    heldSubscription();
    const sent = answerWith(Response.json({ registered: false, eligible: true }));
    expect(await getPushSubscriptionState()).toEqual({ permission: 'granted', subscribed: true, server: 'not-registered', eligible: true });
    expect(sent).toEqual([{ url: asked, method: 'POST', bearer: 'Bearer synthetic-account', body: JSON.stringify({ endpoint: 'https://synthetic-push.invalid/secret-address' }) }]);
});
test('a browser without a subscription asks the server nothing', async () => {
    const sent = answerWith(Response.json({}));
    expect(await getPushSubscriptionState()).toEqual({ permission: 'granted', subscribed: false, server: 'unknown', eligible: null });
    expect(sent).toEqual([]);
});
test('the check renews an expired sign-in once', async () => {
    heldSubscription();
    mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => { token = 'renewed-account'; return true; } }));
    const sent = answerWith(new Response('{}', { status: 401 }), Response.json({ registered: true, eligible: true }));
    expect((await getPushSubscriptionState()).server).toBe('registered');
    expect(sent.map((s) => s.bearer)).toEqual(['Bearer synthetic-account', 'Bearer renewed-account']);
});
test('an answer for another server, another account or no answer at all is unknown', async () => {
    heldSubscription();
    answerWith(() => { base = 'https://other.invalid'; return Response.json({ registered: true, eligible: true }); });
    expect((await getPushSubscriptionState()).server).toBe('unknown');
    base = 'https://synthetic.invalid';
    answerWith(() => { token = 'other-account'; return Response.json({ registered: true, eligible: true }); });
    expect((await getPushSubscriptionState()).server).toBe('unknown');
    answerWith(() => { throw new Error('offline'); });
    expect((await getPushSubscriptionState()).server).toBe('unknown');
    mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
    const sent = answerWith(new Response('{}', { status: 401 }));
    expect((await getPushSubscriptionState()).server).toBe('unknown');
    expect(sent).toHaveLength(1);
});
test('an older server that does not know the question is told apart', async () => {
    heldSubscription();
    answerWith(new Response('Not Found', { status: 404 }));
    expect((await getPushSubscriptionState()).server).toBe('older-server');
});
test('the browser subscription stays when the server says it belongs to another account', async () => {
    installLocalStorage();
    const unsubscribe = heldSubscription();
    answerWith(new Response('{}', { status: 403 }));
    await unsubscribeWebPush();
    expect(unsubscribe).not.toHaveBeenCalled();
});
test('unsubscribe talks to the server the token belongs to, even after a server switch', async () => {
    installLocalStorage();
    heldSubscription();
    let release!: (value: typeof registration) => void;
    globalValue('navigator', { userAgent: 'synthetic-test', serviceWorker: { ready: new Promise((resolve) => (release = resolve)) } });
    const sent = answerWith(Response.json({ ok: true }));
    const pending = unsubscribeWebPush('bearer-captured-at-logout');
    base = 'https://other.invalid';
    release(registration);
    await pending;
    const later = unsubscribeWebPush('bearer-captured-at-logout', 'https://synthetic.invalid');
    await later;
    expect(sent.map((s) => s.url)).toEqual(['https://synthetic.invalid/api/push/subscribe', 'https://synthetic.invalid/api/push/subscribe']);
});
