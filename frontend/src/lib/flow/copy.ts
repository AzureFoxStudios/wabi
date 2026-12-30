import { get } from 'svelte/store';
import { askText } from '$lib/ask';
import { _ } from '$lib/i18n';
import { asBlock } from './fences';

/**
 * Copies a map as text. True when it is on the clipboard. On plain http there is none to write to, so it
 * goes the old way there, and when that is shut too, the text is shown to be copied by hand.
 */
export async function copyMap(source: string, button: HTMLElement): Promise<boolean> {
	const text = asBlock(source);
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// Beside the button, because a window keeps the focus inside itself.
		const field = document.createElement('textarea');
		field.value = text;
		field.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
		button.after(field);
		field.select();
		const copied = document.execCommand('copy');
		field.remove();
		button.focus({ preventScroll: true });
		if (copied) return true;
		const say = get(_);
		void askText({ title: say('flow.copy'), value: text, multiline: true, readonly: true, confirm: say('login.wizard.step_done'), cancel: say('common.cancel') });
		return false;
	}
}
