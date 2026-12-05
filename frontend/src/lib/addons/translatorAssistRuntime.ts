import {
	ensureCommunityTranslatorConfig,
	normalizeTranslatorLanguageCode,
	translatorSupportsTarget,
	withResolvedProvider,
	sanitizeTranslatorProviderUrl,
	type TranslationResult,
	type TranslatorProbeResult,
	type TranslatorSettings
} from '$lib/components/message/messageTranslator';

const REQUEST_TIMEOUT_MS = 12_000;
const MAX_TRANSLATION_CACHE_ENTRIES = 400;
const translationCache = new Map<string, TranslationResult>();

export async function requestTranslation(
	text: string,
	settings: TranslatorSettings
): Promise<string> {
	const result = await requestTranslationDetailed(text, settings);
	return result.translatedText;
}

export async function requestTranslationDetailed(
	text: string,
	settings: TranslatorSettings
): Promise<TranslationResult> {
	const input = text.trim();
	if (!input) throw new Error('Nothing to translate');
	if (settings.mode === 'off') throw new Error('Translator Assist is disabled');

	settings = await resolveProvider(settings);
	const providerUrl = effectiveProviderUrl(settings);
	if (!providerUrl) {
		throw new Error(
			settings.model === 'libretranslate-self-hosted'
				? 'Set a valid HTTPS LibreTranslate URL in Add-ons settings'
				: settings.model === 'community'
					? 'This server does not offer a community translator'
					: 'Local LibreTranslate is not configured'
		);
	}

	const targetLang = normalizeTranslatorLanguageCode(settings.targetLang, 'en');
	const cacheKey = `${providerUrl}\n${targetLang}\n${input}`;
	const cached = translationCache.get(cacheKey);
	if (cached) return cached;

	const response = await fetchWithTimeout(providerUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'omit',
		referrerPolicy: 'no-referrer',
		body: JSON.stringify({
			q: input,
			source: settings.sourceLang || 'auto',
			target: targetLang,
			format: 'text'
		})
	});
	const raw = await response.text();
	if (!response.ok) {
		throw new Error(`Translator failed (${response.status}) ${raw.slice(0, 180)}`);
	}

	const result = parseTranslationResponse(raw);
	if (!result.translatedText) throw new Error('No translated text returned');
	rememberTranslation(cacheKey, result);
	return result;
}

/** Detect language directly against the selected LibreTranslate instance. */
export async function requestLanguageDetection(
	text: string,
	settings: TranslatorSettings
): Promise<string | undefined> {
	const input = text.trim();
	if (!input) return undefined;
	settings = await resolveProvider(settings);
	const providerUrl = effectiveProviderUrl(settings);
	if (!providerUrl) return undefined;
	const detectUrl = resolveSiblingEndpoint(providerUrl, 'detect');
	const response = await fetchWithTimeout(detectUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'omit',
		referrerPolicy: 'no-referrer',
		body: JSON.stringify({ q: input })
	});
	if (!response.ok) {
		throw new Error(`Language detection failed (${response.status})`);
	}
	const raw = await response.text();
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
		const language = parsed[0]?.language;
		return typeof language === 'string'
			? normalizeTranslatorLanguageCode(language, '') || undefined
			: undefined;
	} catch {
		return undefined;
	}
}

/** Lightweight setup check. No message text is sent. */
export async function probeTranslatorProvider(
	settings: TranslatorSettings
): Promise<TranslatorProbeResult> {
	settings = await resolveProvider(settings, true);
	const providerUrl = effectiveProviderUrl(settings);
	if (!providerUrl) {
		return {
			ok: false,
			message:
				settings.model === 'libretranslate-self-hosted'
					? 'Enter a valid HTTPS LibreTranslate endpoint first.'
					: settings.model === 'community'
						? 'This server does not offer a community translator.'
						: 'Local translator URL is invalid.'
		};
	}

	try {
		const response = await fetchWithTimeout(resolveSiblingEndpoint(providerUrl, 'languages'), {
			method: 'GET',
			headers: { Accept: 'application/json' },
			credentials: 'omit',
			referrerPolicy: 'no-referrer'
		});
		if (!response.ok) {
			return { ok: false, message: `Translator responded with HTTP ${response.status}.` };
		}
		const payload = await response.json().catch(() => null);
		const languages = Array.isArray(payload)
			? payload
					.map((entry) =>
						typeof entry?.code === 'string'
							? normalizeTranslatorLanguageCode(entry.code, '')
							: ''
					)
					.filter(Boolean)
			: [];
		const target = normalizeTranslatorLanguageCode(settings.targetLang, 'en');
		if (languages.length > 0 && !translatorSupportsTarget(languages, target)) {
			return {
				ok: true,
				message: `Translating into "${target}" is not supported by this translator.`,
				languages,
				targetSupported: false
			};
		}
		return {
			ok: true,
			targetSupported: true,
			message:
				languages.length > 0
					? `Translator ready — ${languages.length} language${languages.length === 1 ? '' : 's'} available.`
					: 'Translator ready.',
			languages
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : 'Connection failed';
		return {
			ok: false,
			message:
				(settings.resolvedModel ?? settings.model) === 'libretranslate-local'
					? `No local LibreTranslate service answered at 127.0.0.1:5000 (${detail}).`
					: (settings.resolvedModel ?? settings.model) === 'community'
						? `The community translator is unreachable from this device (${detail}).`
						: `Could not reach the self-hosted translator (${detail}).`
		};
	}
}

/**
 * Auto and community choices are resolved against the server-advertised config
 * at use time. Only reached while translating or checking, i.e. never while the
 * addon is off.
 */
async function resolveProvider(
	settings: TranslatorSettings,
	force = false
): Promise<TranslatorSettings> {
	if (settings.model !== 'auto' && settings.model !== 'community') return settings;
	await ensureCommunityTranslatorConfig(force);
	return withResolvedProvider(settings);
}

function effectiveProviderUrl(settings: TranslatorSettings): string {
	if (settings.model === 'auto' || settings.model === 'community') {
		return settings.providerUrl;
	}
	return sanitizeTranslatorProviderUrl(settings.providerUrl, settings.model);
}

export function clearTranslationCache(): void {
	translationCache.clear();
}

function parseTranslationResponse(raw: string): TranslationResult {
	try {
		const parsed = JSON.parse(raw);
		const translatedText =
			typeof parsed?.translatedText === 'string' ? parsed.translatedText :
			typeof parsed?.translation === 'string' ? parsed.translation :
			typeof parsed?.data?.translatedText === 'string' ? parsed.data.translatedText :
			'';
		const detected =
			typeof parsed?.detectedLanguage?.language === 'string' ? parsed.detectedLanguage.language :
			typeof parsed?.detectedLanguage === 'string' ? parsed.detectedLanguage :
			undefined;
		return {
			translatedText: translatedText.trim(),
			detectedLanguage: detected
				? normalizeTranslatorLanguageCode(detected, '') || undefined
				: undefined
		};
	} catch {
		return { translatedText: raw.trim() };
	}
}

function resolveSiblingEndpoint(translateUrl: string, endpoint: 'detect' | 'languages'): string {
	const url = new URL(translateUrl);
	url.pathname = url.pathname.replace(/\/translate\/?$/, `/${endpoint}`);
	if (!url.pathname.endsWith(`/${endpoint}`)) {
		url.pathname = `${url.pathname.replace(/\/$/, '')}/${endpoint}`;
	}
	url.search = '';
	url.hash = '';
	return url.toString();
}

async function fetchWithTimeout(input: string, init: RequestInit): Promise<Response> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		return await fetch(input, { ...init, signal: controller.signal });
	} catch (error) {
		if (
			typeof DOMException !== 'undefined' &&
			error instanceof DOMException &&
			error.name === 'AbortError'
		) {
			throw new Error('Translator request timed out');
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

function rememberTranslation(key: string, result: TranslationResult): void {
	if (translationCache.has(key)) translationCache.delete(key);
	translationCache.set(key, result);
	while (translationCache.size > MAX_TRANSLATION_CACHE_ENTRIES) {
		const oldest = translationCache.keys().next().value;
		if (typeof oldest !== 'string') break;
		translationCache.delete(oldest);
	}
}
