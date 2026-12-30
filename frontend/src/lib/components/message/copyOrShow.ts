import { get } from 'svelte/store';
import { askText } from '$lib/ask';
import { _ } from '$lib/i18n';

/** Copies the text. Where there is no clipboard (plain http, or refused) it is shown, to be copied by hand. */
export async function copyOrShow(text: string, title: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		const t = get(_);
		void askText({ title, value: text, multiline: true, readonly: true, confirm: t('login.wizard.step_done'), cancel: t('common.cancel') });
	}
}
