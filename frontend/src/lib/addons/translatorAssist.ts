import {
	getTranslatorSettings,
	saveTranslatorSettings,
	type TranslatorSettings
} from '$lib/components/message/messageTranslator';

/**
 * Translator Assist is intentionally frontend-only.
 *
 * Wabi ships no translation model and no cloud account/API dependency. The
 * addon talks directly to a translator selected by the user. "Auto" uses the
 * community LibreTranslate endpoint this server advertises (if any), otherwise
 * localhost; members may also pick an explicit self-hosted HTTPS endpoint. The
 * server only advertises the URL; it never fetches or proxies translations.
 */
export const translatorAssistAddon = {
	id: 'translator-assist',
	name: 'Translator Assist',
	version: '0.3.0',
	privacy: 'client-direct',
	providers: ['auto', 'community', 'libretranslate-local', 'libretranslate-self-hosted'] as const
};

export function getConfig(): TranslatorSettings {
	return getTranslatorSettings();
}

export async function onInit(): Promise<void> {
	// Merely loading the addon starts no translator service, model, worker, or
	// network request. Requests begin only after the user chooses on-demand or
	// automatic translation in their local settings.
}

export async function onDisable(): Promise<void> {
	const settings = getTranslatorSettings();
	if (settings.mode === 'off') return;
	saveTranslatorSettings({ ...settings, mode: 'off' });
}
