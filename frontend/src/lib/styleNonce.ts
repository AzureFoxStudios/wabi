/**
 * Style sheets made while the app runs, on the desktop. Tauri stamps the page's own <style> with a
 * one-time key and puts that key in the content policy; once a policy names a key, a <style>
 * without it is thrown away without a word (the note editor lost its layout this way). So every
 * sheet the app adds carries the page's key. A browser page has none, and nothing changes there.
 */
let known: string | undefined;

export function styleNonce(): string {
	if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
	return (known ??= document.querySelector<HTMLStyleElement>('style[nonce]')?.nonce ?? '');
}

/** The <style> with this id, made (with the key) the first time. */
export function styleSheet(id: string): HTMLStyleElement {
	const found = document.getElementById(id) as HTMLStyleElement | null;
	if (found) return found;
	const element = document.createElement('style');
	element.id = id;
	const nonce = styleNonce();
	if (nonce) element.nonce = nonce;
	document.head.appendChild(element);
	return element;
}
