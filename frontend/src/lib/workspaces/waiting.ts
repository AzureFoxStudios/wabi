/**
 * Shared files that hold something their server doesn't have yet. The list stands outside the office code:
 * the app looks at it when the connection stands, and loads that code only if something waits. So nobody has
 * to open a file again to send what they typed on the train, or in the last second before they closed it.
 */
import { connected } from '$lib/socketConnectionState';
import { captureScope } from './bridge';

export const OFFICE_DATABASE = 'wabi-workspace-artifacts-v1';
const LIST = 'wabi-office-waiting', SEARCHED = 'wabi-office-waiting-searched';
/** The chat comes first after a start. What didn't get through is tried again after a pause, and each pause is longer. */
const CALM = 5000, LATER = 5 * 60_000, LONGEST = 30 * 60_000;

function read(): Record<string, string[]> {
	try {
		const files = JSON.parse(localStorage.getItem(LIST) || '{}');
		return files && typeof files === 'object' ? files : {};
	} catch { return {}; }
}
export function waitingFiles(scopeId: string): string[] {
	const files = read()[scopeId];
	return Array.isArray(files) ? files.filter((id) => typeof id === 'string') : [];
}
export function noteWaiting(scopeId: string, id: string, waits: boolean): void {
	const files = waitingFiles(scopeId);
	if (files.includes(id) === waits) return;
	const next = { ...read(), [scopeId]: waits ? [...files, id] : files.filter((other) => other !== id) };
	if (!next[scopeId].length) delete next[scopeId];
	// Without this storage, opening the file sends it.
	try { localStorage.setItem(LIST, JSON.stringify(next)); } catch { /* */ }
}
/** Once per device: work from before this list was kept. Asking for the names of the databases opens none. */
async function searchOnce(): Promise<void> {
	try {
		if (localStorage.getItem(SEARCHED)) return;
		if ((await indexedDB.databases()).some(({ name }) => name === OFFICE_DATABASE)) {
			for (const { scopeId, id } of await (await import('./session')).allWaiting()) noteWaiting(scopeId, id, true);
		}
		localStorage.setItem(SEARCHED, '1');
	} catch { /* An older browser: opening the file sends it. */ }
}
/** True while something still waits. */
async function send(): Promise<boolean> {
	const scope = await captureScope().catch(() => null);
	if (!scope) return false; // Nobody is signed in: the next connection asks again.
	await searchOnce();
	return waitingFiles(scope.scopeId).length > 0 && (await import('./session')).sendWaiting(scope);
}
let timer: ReturnType<typeof setTimeout> | undefined;
export function sendSoon(after = 0, pause = LATER): void {
	clearTimeout(timer);
	// Also when the office code itself didn't arrive on a weak line.
	timer = setTimeout(() => void send().catch(() => true).then((again) => { if (again) sendSoon(pause, Math.min(LONGEST, pause * 2)); }), after);
}
export function installOutbox(): () => void {
	return connected.subscribe((on) => { if (on) sendSoon(CALM); });
}
