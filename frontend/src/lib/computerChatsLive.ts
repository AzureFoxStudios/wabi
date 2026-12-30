/** computerChats.ts wired to the app: what is open, and asking the server while somebody looks. */
import { get, writable } from 'svelte/store';
import { ensureFreshAccessToken } from './api/authRefresh';
import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from './authSession';
import { merge, nothing, question, type ComputerData } from './computerChats';
import { activeServerUrl, normalizeServerUrl } from './serverUrl';

/** Before the server stops believing that somebody looks (75 seconds), also when one answer is lost. */
const AGAIN = 25_000;

/** Whether "Your computer" is on stage in the DMs, and which of its chats. */
export const computerView = writable<{ open: boolean; chat: string | null }>({ open: false, chat: null });
export const computerData = writable<ComputerData>(nothing());
/** The last answer did not come. */
export const computerTrouble = writable(false);

const server = () => normalizeServerUrl(get(activeServerUrl)) ?? '';
/** Null when it was refused, or when another server or account is signed in by now. */
async function ask(path: string, body?: object): Promise<Record<string, unknown> | null> {
	const at = server(), account = authSessionGeneration(at);
	await ensureFreshAccessToken(at).catch(() => undefined);
	const token = getAuthToken(at), here = () => at === server() && account === authSessionGeneration(at);
	if (!token || !here()) return null;
	const response = await fetch(`${at}/api/my-computer${path}`, {
		method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(45_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {})
	});
	const answer = response.ok ? await response.json() : null;
	return here() ? answer : null;
}

/** Whether the person has a computer of their own in Wabi. Undefined: no answer. */
export async function hasComputer(): Promise<boolean | undefined> {
	const found = await ask('').catch(() => null);
	return found ? typeof found.computer === 'string' : undefined;
}

let looking = 0, asking = false, again = false, earlier = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let asked: Promise<unknown> = Promise.resolve();

export async function askComputer(): Promise<void> {
	if (!looking || document.hidden) return;
	if (asking) { again = true; return; }
	asking = true;
	clearTimeout(timer);
	const { chat } = get(computerView), at = server(), before = earlier;
	earlier = false;
	try {
		const look = ask('/look', question(get(computerData), chat, before));
		asked = look.catch(() => undefined);
		const answer = await look;
		if (at === server() && looking) {
			if (answer) computerData.update((data) => merge(data, answer as never, get(computerView).chat));
			computerTrouble.set(!answer);
		}
	} catch { if (looking) computerTrouble.set(true); }
	asking = false;
	if (again) { again = false; void askComputer(); } else if (looking) timer = setTimeout(() => void askComputer(), AGAIN);
}
export function askEarlier(): void { earlier = true; void askComputer(); }

/** While a component shows the chats. Gives back how to stop. */
export function lookAtComputer(): () => void {
	looking += 1;
	const wake = () => void askComputer();
	if (looking === 1) {
		window.addEventListener('wabi-my-computer', wake);
		document.addEventListener('visibilitychange', wake);
	}
	wake();
	return () => {
		looking -= 1;
		if (looking) return;
		window.removeEventListener('wabi-my-computer', wake);
		document.removeEventListener('visibilitychange', wake);
		clearTimeout(timer);
		forget();
	};
}

/** Its text leaves the server's memory now, not when it would run out. After a question that is on its way, which would open it again. */
function drop(chat: string | null): void {
	if (chat) void asked.then(() => { if (!looking || get(computerView).chat !== chat) return ask('/close', { key: chat }); }).catch(() => undefined);
}
function forget(): void {
	drop(get(computerView).chat);
	computerData.set(nothing());
	computerTrouble.set(false);
}

export function openComputer(): void { computerView.set({ open: true, chat: null }); }
export function openComputerChat(key: string | null): void {
	const { chat } = get(computerView);
	if (chat === key) return;
	computerView.set({ open: true, chat: key });
	drop(chat);
	computerData.update((data) => ({ ...data, text: null }));
	void askComputer();
}
export function closeComputer(): void {
	const { open, chat } = get(computerView);
	if (!open) return;
	computerView.set({ open: false, chat: null });
	drop(chat);
}

/** Another person or another server: nothing of this one stays on the page. */
function leave(): void { computerView.set({ open: false, chat: null }); computerData.set(nothing()); }
onAuthSessionCleared(leave);
let was: string | null = null;
activeServerUrl.subscribe((url) => { if (was !== null && was !== (url ?? '')) leave(); was = url ?? ''; });
