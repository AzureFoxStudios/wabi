/** computerChats.ts wired to the app: what is open, and asking the server while somebody looks. */
import { get, writable } from 'svelte/store';
import { ensureFreshAccessToken } from './api/authRefresh';
import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from './authSession';
import { inTurns, merge, nothing, question, stillOurs, type ChatAnswer, type ChatPicks, type ComputerData, type WrittenWords } from './computerChats';
import { activeServerUrl, normalizeServerUrl } from './serverUrl';

/** Before the server stops believing that somebody looks (75 seconds), also when one answer is lost. */
const AGAIN = 25_000;

/** Whether "Your computer" is on stage in the DMs, and which of its chats. */
export const computerView = writable<{ open: boolean; chat: string | null }>({ open: false, chat: null });
export const computerData = writable<ComputerData>(nothing());
/** The last answer did not come. */
export const computerTrouble = writable(false);

/** What is in the box of each chat. It stays when the person looks at another one. */
export const computerDrafts = writable<Record<string, string>>({});
/** What is picked and written for each question, by its chat and number. It stays until the chat asks something else. */
export const computerPicks = writable<Record<string, ChatPicks>>({});
/** Written here and not known to Wabi yet, by chat; and what the person has put away. */
export const computerSaid = writable<Record<string, WrittenWords[]>>({});
export const computerPutAway = writable<string[]>([]);

const server = () => normalizeServerUrl(get(activeServerUrl)) ?? '';
let refusedWith = 0;
/** Null when it was refused, or when another server or account is signed in by now. */
async function ask(path: string, body?: object): Promise<Record<string, unknown> | null> {
	const at = server(), account = authSessionGeneration(at);
	await ensureFreshAccessToken(at).catch(() => undefined);
	const token = getAuthToken(at), here = () => at === server() && account === authSessionGeneration(at);
	if (!token || !here()) return null;
	const response = await fetch(`${at}/api/my-computer${path}`, {
		method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(45_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {})
	});
	refusedWith = response.ok ? 0 : response.status;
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
	const { chat } = get(computerView), at = server(), before = earlier, now = Date.now();
	earlier = false;
	try {
		const look = ask('/look', question(get(computerData), chat, before));
		asked = look.catch(() => undefined);
		const answer = await look;
		if (at === server() && looking) {
			if (answer) computerData.update((data) => merge(data, answer as never, get(computerView).chat));
			// Wabi knows these now: the page needs no copy of its own.
			const told = (answer as { chat?: { key: string; words?: { own: string }[] } } | null)?.chat, ours = told && get(computerSaid)[told.key];
			if (told?.words && ours?.length) computerSaid.update((all) => ({ ...all, [told.key]: stillOurs(ours, told.words ?? [], now, Date.now()) }));
			// A server that went back to an older version does not know this part of the question.
			if (!answer && [400, 422].includes(refusedWith)) computerData.update((data) => (data.text?.growing || data.text?.form ? { ...data, text: { ...data.text, growing: null, form: null } } : data));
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

const change = (key: string, own: string, how: (words: WrittenWords) => WrittenWords | null) =>
	computerSaid.update((all) => ({ ...all, [key]: (all[key] ?? []).flatMap((words) => words.own === own ? how(words) ?? [] : words) }));
/** Gives words to Wabi. On a line that breaks off it asks again with the same number, and that is one message. */
async function give(key: string, { own, text, answer: answers }: WrittenWords, still: () => boolean): Promise<void> {
	for (let tries = 0; tries < 4; tries++) {
		if (tries) await new Promise((next) => setTimeout(next, 1500 * tries));
		if (!still()) return;
		// Gone from here when Wabi showed that it has them: an answer got lost, and they did not.
		const words = get(computerSaid)[key]?.find((words) => words.own === own);
		if (!words) return;
		const answer = await ask('/say', { key, own, text, ...(answers ? { answer: answers } : {}) }).catch(() => null);
		if (typeof answer?.refused === 'string') { change(key, own, (words) => (words.doubt ? { ...words, stage: 'unsure', why: null } : { ...words, stage: 'refused', why: answer.refused as string })); return; }
		if (answer) {
			// Sent again, and it was settled meanwhile that they are not sent.
			if (answer.stage === 'refused') { change(key, own, (words) => ({ ...words, stage: 'refused', why: (answer.why as string | null) ?? null })); return; }
			change(key, own, (words) => ({ ...words, stage: 'waiting', takenMillis: Date.now() }));
			void askComputer();
			return;
		}
		change(key, own, (words) => ({ ...words, doubt: true }));
	}
	change(key, own, (words) => ({ ...words, stage: 'lost' }));
}
const turns = inTurns(() => { const at = server(), account = authSessionGeneration(at); return () => at === server() && account === authSessionGeneration(at); });
const inTurn = (key: string, words: WrittenWords) => turns.add(key, (still) => give(key, words, still));
export function writeToComputer(key: string, text: string, answer?: ChatAnswer): void {
	// Not `randomUUID`: a server at home can be on plain http, where there is none.
	const own = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	const words: WrittenWords = { own, text, stage: 'sending', why: null, atMillis: Date.now(), ...(answer ? { answer, form: answer.form } : {}) };
	computerSaid.update((all) => ({ ...all, [key]: [...(all[key] ?? []), words] }));
	inTurn(key, words);
}
/** The same words with the same number: if they did arrive, they are not there twice. */
export function giveAgain(key: string, words: WrittenWords): void {
	change(key, words.own, (old) => ({ ...old, stage: 'sending' }));
	inTurn(key, words);
}
/** Takes words that did not get through off the page and, if wanted, back into the box. */
export function putAway(key: string, { own, text }: WrittenWords, back: boolean): void {
	if (back) computerDrafts.update((all) => ({ ...all, [key]: [all[key]?.trim(), text].filter(Boolean).join('\n\n') }));
	change(key, own, () => null);
	computerPutAway.update((all) => [...all, own].slice(-100));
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
function leave(): void { computerView.set({ open: false, chat: null }); computerData.set(nothing()); computerDrafts.set({}); computerSaid.set({}); computerPicks.set({}); computerPutAway.set([]); turns.clear(); }
onAuthSessionCleared(leave);
let was: string | null = null;
activeServerUrl.subscribe((url) => { if (was !== null && was !== (url ?? '')) leave(); was = url ?? ''; });
