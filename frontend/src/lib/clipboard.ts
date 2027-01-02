import { get } from 'svelte/store';
import { _ } from './i18n';
import { showToast, toast } from './toast';

/**
 * The older way to copy. A server at home on plain http has nothing else: browsers keep
 * `navigator.clipboard` for https. It works during a press, from a field the page can reach.
 */
function copyFromField(text: string): boolean {
	const before = document.activeElement as HTMLElement | null;
	const field = document.createElement('textarea');
	field.value = text;
	field.readOnly = true; // no keyboard comes up on a phone
	field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;font-size:16px'; // smaller, and an iPhone zooms in on it
	// What lies behind an open dialog cannot take the focus.
	(before?.closest('dialog, [role="dialog"], [role="alertdialog"]') ?? document.body).append(field);
	field.focus({ preventScroll: true });
	field.setSelectionRange(0, text.length);
	try { return document.execCommand('copy'); }
	catch { return false; }
	finally { field.remove(); before?.focus({ preventScroll: true }); }
}

/** Rejects when nothing was copied. */
export async function copyToClipboard(text: string): Promise<void> {
	try { await navigator.clipboard.writeText(text); }
	catch (error) { if (!copyFromField(text)) throw error; }
}

/** The same for a button that has no place of its own for "that did not work". */
export async function copyOrSay(text: string): Promise<boolean> {
	try { await copyToClipboard(text); return true; }
	catch (error) {
		console.warn('[clipboard] Not copied:', error);
		showToast(get(_)('image_viewer.copy_failed'), 'error');
		return false;
	}
}

/** For a button that looks the same afterwards: both are said. */
export async function copyAndSay(text: string): Promise<void> {
	if (await copyOrSay(text)) toast(get(_)('my_ai.copied'));
}
