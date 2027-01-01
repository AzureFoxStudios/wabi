export type TranslatorMode = 'off' | 'on-demand' | 'auto';
/**
 * What the member picked. 'auto' uses the community translator this server
 * advertises when there is one, otherwise LibreTranslate on this device.
 */
export type TranslatorModelId =
	| 'auto'
	| 'community'
	| 'libretranslate-local'
	| 'libretranslate-self-hosted';
/** The provider actually used after 'auto' is resolved. */
export type ResolvedTranslatorModelId = Exclude<TranslatorModelId, 'auto'>;
/** 'auto' follows the Wabi interface language. */
export const AUTO_TARGET_LANG = 'auto';

export type TranslatorSettings = {
	mode: TranslatorMode;
	/** The member's provider choice (may be 'auto'). */
	model: TranslatorModelId;
	/** Effective endpoint, resolved at read time. The community URL is never stored locally. */
	providerUrl: string;
	sourceLang: string;
	/** Effective target language code (never 'auto'). */
	targetLang: string;
	/** Effective list: what the member listed plus the effective target. */
	understoodLanguages: string[];
	/** Legacy compatibility only. Translation no longer uses the Wabi server as a proxy. */
	useProxy: false;
	/** Stored target choice: 'auto' or a language code. Defaults to targetLang. */
	targetLangChoice?: string;
	/** Languages the member listed themselves (without the auto target). */
	understoodLanguagesChoice?: string[];
	/** Provider after resolving 'auto'. */
	resolvedModel?: ResolvedTranslatorModelId;
	/** Self-hosted endpoint the member typed, kept even while another provider is chosen. */
	selfHostedUrl?: string;
};

export type TranslationResult = {
	translatedText: string;
	detectedLanguage?: string;
};

/** What the translator said about a message, and the words it was asked about. */
export type MessageTranslation = { of: string; text?: string; language?: string; error?: string };

/** The translation of a message as it reads now. Once it says something else, the one of its old words is none. */
export const translationOf = (made: MessageTranslation | undefined, words: string): MessageTranslation | undefined =>
	(made?.of === words ? made : undefined);

/** Counts what is asked about each message: every turn says whether it is still the newest one, as answers may come in another order. */
export function turnsOf(): (id: string) => () => boolean {
	const newest = new Map<string, number>();
	return (id) => {
		const turn = (newest.get(id) ?? 0) + 1;
		newest.set(id, turn);
		return () => newest.get(id) === turn;
	};
}

export type TranslatorProbeResult = {
	ok: boolean;
	message: string;
	languages?: string[];
	/** False when the provider listed its languages and the target is not among them. */
	targetSupported?: boolean;
};

export type CommunityTranslatorConfig = {
	url: string;
	label: string;
};

export const TRANSLATOR_SETTINGS_CHANGED_EVENT = 'wabi:translator-settings-changed';
/** Fired by i18n when the interface language changes. */
export const UI_LOCALE_CHANGED_EVENT = 'wabi:locale-changed';
const TRANSLATOR_SETTINGS_KEY = 'addon.translator_assist.settings';
const UI_LOCALE_STORAGE_KEY = 'wabi_locale';
const SETTINGS_VERSION = 2;
const LOCAL_TRANSLATOR_URL = 'http://127.0.0.1:5000/translate';
const COMMUNITY_RETRY_MS = 60_000;

export function resolveTranslatorProviderUrl(model: string): string {
	if (model === 'libretranslate-local') return LOCAL_TRANSLATOR_URL;
	return '';
}

// ─── Community translator advertised by the server ─────────────────────────
// Fetched from the server only while the addon is on or its settings are open,
// then cached in memory. Wabi never proxies translation through the server.

let communityConfig: CommunityTranslatorConfig | null = null;
let communityLoaded = false;
let communityFailedAt = 0;
let communityInflight: Promise<CommunityTranslatorConfig | null> | null = null;
let communityFetcher: (() => Promise<CommunityTranslatorConfig | null>) | null = null;

/** The cached server-advertised translator, or null when none is known yet. */
export function getCachedCommunityTranslator(): CommunityTranslatorConfig | null {
	return communityConfig;
}

export function hasLoadedCommunityTranslator(): boolean {
	return communityLoaded;
}

/** Tests: replace the network fetch, or pass null to restore it. Also clears the cache. */
export function setCommunityTranslatorFetcher(
	fetcher: (() => Promise<CommunityTranslatorConfig | null>) | null
): void {
	communityFetcher = fetcher;
	communityConfig = null;
	communityLoaded = false;
	communityFailedAt = 0;
	communityInflight = null;
}

export function parseCommunityTranslatorConfig(payload: unknown): CommunityTranslatorConfig | null {
	if (!payload || typeof payload !== 'object') return null;
	const record = payload as Record<string, unknown>;
	const url = sanitizeTranslatorProviderUrl(
		typeof record.communityTranslatorUrl === 'string' ? record.communityTranslatorUrl : '',
		'libretranslate-self-hosted'
	);
	if (!url) return null;
	const label = typeof record.label === 'string' ? record.label.trim().slice(0, 60) : '';
	return { url, label };
}

async function fetchCommunityTranslatorConfig(): Promise<CommunityTranslatorConfig | null> {
	const [{ getApiBase }, { getAuthToken }] = await Promise.all([
		import('$lib/api/utils'),
		import('$lib/authSession')
	]);
	const token = getAuthToken();
	if (!token) throw new Error('Not signed in');
	const response = await fetch(`${getApiBase()}/api/translator-config`, {
		method: 'GET',
		headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
		credentials: 'include'
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return parseCommunityTranslatorConfig(await response.json().catch(() => null));
}

/**
 * Load (once per session) what this server advertises. Failures are retried
 * after a minute. Callers must only use this while the addon is on or its
 * settings are open, so an Off addon makes no network requests.
 */
export async function ensureCommunityTranslatorConfig(
	force = false
): Promise<CommunityTranslatorConfig | null> {
	if (communityLoaded && !force) return communityConfig;
	if (!force && communityFailedAt && Date.now() - communityFailedAt < COMMUNITY_RETRY_MS) {
		return communityConfig;
	}
	if (communityInflight) return communityInflight;
	const fetcher = communityFetcher ?? fetchCommunityTranslatorConfig;
	communityInflight = (async () => {
		try {
			const next = await fetcher();
			const changed = next?.url !== communityConfig?.url || next?.label !== communityConfig?.label;
			communityConfig = next;
			communityLoaded = true;
			communityFailedAt = 0;
			if (changed) notifySettingsChanged();
			return communityConfig;
		} catch {
			communityFailedAt = Date.now();
			return communityConfig;
		} finally {
			communityInflight = null;
		}
	})();
	return communityInflight;
}

// ─── Interface language → translation target ───────────────────────────────

/**
 * Map an interface/browser locale to a LibreTranslate language code:
 * th-TH → th, pt-BR → pt, zh-TW/zh-HK → zh-Hant, other Chinese → zh-Hans.
 */
export function normalizeUiLocaleToTranslatorTarget(value: unknown): string {
	if (typeof value !== 'string') return '';
	const tag = value.trim().replace(/_/g, '-').toLowerCase();
	if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(tag)) return '';
	const [base, ...rest] = tag.split('-');
	if (base === 'zh') {
		if (rest.includes('hant') || rest.some((part) => part === 'tw' || part === 'hk' || part === 'mo')) {
			return 'zh-Hant';
		}
		return 'zh-Hans';
	}
	return base;
}

let uiLocaleListenerTarget: unknown = null;

function installUiLocaleListener(): void {
	if (typeof window === 'undefined' || uiLocaleListenerTarget === window) return;
	uiLocaleListenerTarget = window;
	window.addEventListener(UI_LOCALE_CHANGED_EVENT, () => {
		// Purely local: recompute the effective target. No network request.
		if (readStoredTargetChoice() === AUTO_TARGET_LANG) notifySettingsChanged();
	});
}

/** Current Wabi interface language, falling back to the browser language, then English. */
export function getUiTranslatorTarget(): string {
	if (typeof window === 'undefined') return 'en';
	installUiLocaleListener();
	let stored: string | null = null;
	try {
		stored = localStorage.getItem(UI_LOCALE_STORAGE_KEY);
	} catch {
		stored = null;
	}
	const fromUi = normalizeUiLocaleToTranslatorTarget(stored);
	if (fromUi) return fromUi;
	const fromBrowser = normalizeUiLocaleToTranslatorTarget(
		typeof navigator !== 'undefined' ? navigator.language : ''
	);
	return fromBrowser || 'en';
}

// ─── Stored settings ───────────────────────────────────────────────────────

type StoredTranslatorSettings = {
	version: number;
	mode: TranslatorMode;
	model: TranslatorModelId;
	providerUrl: string;
	sourceLang: 'auto';
	targetLang: string;
	understoodLanguages: string[];
	useProxy: false;
};

/**
 * Bring stored settings up to the current shape. Version 1 settings had only
 * local and self-hosted providers and a hand-typed target: local (which
 * cannot work from an https site anyway) becomes 'auto', and the untouched
 * old default target 'en' starts following the interface language.
 * Explicit self-hosted choices and non-default targets are kept.
 */
export function migrateStoredTranslatorSettings(parsed: unknown): StoredTranslatorSettings {
	const record = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
	const version = typeof record.version === 'number' ? record.version : 1;
	const legacy = version < SETTINGS_VERSION;
	const mode: TranslatorMode =
		record.mode === 'auto' || record.mode === 'on-demand' || record.mode === 'off'
			? record.mode
			: 'on-demand';
	let model = normalizeModelChoice(record.model);
	if (legacy && model === 'libretranslate-local') model = 'auto';
	const providerUrl = sanitizeTranslatorProviderUrl(
		typeof record.providerUrl === 'string' ? record.providerUrl : '',
		'libretranslate-self-hosted'
	);
	let targetLang = normalizeTargetChoice(record.targetLang);
	if (legacy && (targetLang === 'en' || record.targetLang === undefined)) targetLang = AUTO_TARGET_LANG;
	let understoodLanguages = normalizeLanguageList(record.understoodLanguages, []);
	// v1 always folded the target into this list, so ['en'] alongside the old
	// default target is noise, not a choice. Keep any list the member edited.
	if (
		legacy &&
		targetLang === AUTO_TARGET_LANG &&
		understoodLanguages.length === 1 &&
		understoodLanguages[0] === 'en'
	) {
		understoodLanguages = [];
	}
	return {
		version: SETTINGS_VERSION,
		mode,
		model,
		providerUrl,
		sourceLang: 'auto',
		targetLang,
		understoodLanguages,
		useProxy: false
	};
}

function normalizeModelChoice(value: unknown): TranslatorModelId {
	return value === 'libretranslate-self-hosted' ||
		value === 'libretranslate-local' ||
		value === 'community' ||
		value === 'auto'
		? value
		: // Privacy migration: the old public LibreTranslate preset is not retained
			// as a silent cloud provider; unknown choices fall back to auto.
			'auto';
}

function normalizeTargetChoice(value: unknown): string {
	if (typeof value === 'string' && value.trim().toLowerCase() === AUTO_TARGET_LANG) return AUTO_TARGET_LANG;
	return normalizeTranslatorLanguageCode(value, AUTO_TARGET_LANG);
}

function readStoredSettings(): StoredTranslatorSettings | null {
	if (typeof window === 'undefined') return null;
	try {
		const raw = localStorage.getItem(TRANSLATOR_SETTINGS_KEY);
		if (!raw) return null;
		return migrateStoredTranslatorSettings(JSON.parse(raw));
	} catch {
		return null;
	}
}

function readStoredTargetChoice(): string {
	return readStoredSettings()?.targetLang ?? AUTO_TARGET_LANG;
}

/** Resolve the member's choice to the provider actually used right now. */
export function resolveTranslatorModel(
	model: TranslatorModelId,
	community: CommunityTranslatorConfig | null = communityConfig
): ResolvedTranslatorModelId {
	if (model === 'auto') return community ? 'community' : 'libretranslate-local';
	return model;
}

/** Effective endpoint for a choice. The community URL comes from the in-memory server config. */
export function resolveEffectiveProviderUrl(
	model: TranslatorModelId,
	selfHostedUrl: string,
	community: CommunityTranslatorConfig | null = communityConfig
): string {
	const resolved = resolveTranslatorModel(model, community);
	if (resolved === 'community') return community?.url ?? '';
	return sanitizeTranslatorProviderUrl(selfHostedUrl, resolved);
}

/** Effective target for a stored choice ('auto' follows the interface language). */
export function resolveEffectiveTargetLang(choice: string, uiTarget = getUiTranslatorTarget()): string {
	if (choice === AUTO_TARGET_LANG) return uiTarget || 'en';
	return normalizeTranslatorLanguageCode(choice, uiTarget || 'en');
}

function toEffective(stored: StoredTranslatorSettings): TranslatorSettings {
	const targetLang = resolveEffectiveTargetLang(stored.targetLang);
	return {
		mode: stored.mode,
		model: stored.model,
		providerUrl: resolveEffectiveProviderUrl(stored.model, stored.providerUrl),
		sourceLang: 'auto',
		targetLang,
		understoodLanguages: normalizeUnderstoodLanguages(stored.understoodLanguages, targetLang),
		useProxy: false,
		targetLangChoice: stored.targetLang,
		understoodLanguagesChoice: stored.understoodLanguages,
		resolvedModel: resolveTranslatorModel(stored.model),
		selfHostedUrl: stored.providerUrl
	};
}

export function getTranslatorSettings(): TranslatorSettings {
	const stored = readStoredSettings();
	if (!stored) return defaultTranslatorSettings();
	const settings = toEffective(stored);
	// While the addon is on, learn what the server advertises in the background.
	// When it is off, nothing is fetched.
	if (settings.mode !== 'off' && usesCommunity(settings.model) && !communityLoaded) {
		void ensureCommunityTranslatorConfig();
	}
	return settings;
}

/** Same as getTranslatorSettings, but waits for the server config first (addon must be on). */
export async function getTranslatorSettingsResolved(): Promise<TranslatorSettings> {
	const settings = getTranslatorSettings();
	if (settings.mode === 'off' || !usesCommunity(settings.model)) return settings;
	await ensureCommunityTranslatorConfig();
	return getTranslatorSettings();
}

/** Re-resolve community/auto endpoints against the latest server config. */
export function withResolvedProvider(settings: TranslatorSettings): TranslatorSettings {
	if (!usesCommunity(settings.model)) return settings;
	return {
		...settings,
		providerUrl: resolveEffectiveProviderUrl(settings.model, settings.selfHostedUrl ?? ''),
		resolvedModel: resolveTranslatorModel(settings.model)
	};
}

function usesCommunity(model: TranslatorModelId): boolean {
	return model === 'auto' || model === 'community';
}

export function defaultTranslatorSettings(): TranslatorSettings {
	return toEffective({
		version: SETTINGS_VERSION,
		mode: 'off',
		model: 'auto',
		providerUrl: '',
		sourceLang: 'auto',
		targetLang: AUTO_TARGET_LANG,
		understoodLanguages: [],
		useProxy: false
	});
}

export function saveTranslatorSettings(settings: TranslatorSettings): void {
	if (typeof window === 'undefined') return;
	const model = normalizeModelChoice(settings.model);
	const selfHosted =
		settings.selfHostedUrl ?? (model === 'libretranslate-self-hosted' ? settings.providerUrl : '');
	const stored: StoredTranslatorSettings = {
		version: SETTINGS_VERSION,
		mode: settings.mode === 'auto' || settings.mode === 'on-demand' ? settings.mode : 'off',
		model,
		// Only a self-hosted endpoint the member typed is stored; never the community URL.
		providerUrl: sanitizeTranslatorProviderUrl(selfHosted, 'libretranslate-self-hosted'),
		sourceLang: 'auto',
		targetLang: normalizeTargetChoice(settings.targetLangChoice ?? settings.targetLang),
		understoodLanguages: normalizeLanguageList(
			settings.understoodLanguagesChoice ?? settings.understoodLanguages,
			[]
		),
		useProxy: false
	};
	localStorage.setItem(TRANSLATOR_SETTINGS_KEY, JSON.stringify(stored));
	notifySettingsChanged();
}

function notifySettingsChanged(): void {
	if (typeof window === 'undefined') return;
	const stored = readStoredSettings();
	const detail = stored ? toEffective(stored) : defaultTranslatorSettings();
	window.dispatchEvent(new CustomEvent(TRANSLATOR_SETTINGS_CHANGED_EVENT, { detail }));
}

export function isTranslatorEnabled(settings = getTranslatorSettings()): boolean {
	return settings.mode !== 'off' && Boolean(settings.providerUrl);
}

export function shouldAutoTranslateDetectedLanguage(
	detectedLanguage: string | undefined,
	settings = getTranslatorSettings()
): boolean {
	if (settings.mode !== 'auto') return false;
	const detected = normalizeTranslatorLanguageCode(detectedLanguage, '');
	if (!detected) return false;
	const understood = new Set(settings.understoodLanguages.map((code) => code.toLowerCase()));
	// The effective target language always counts as understood.
	understood.add(normalizeTranslatorLanguageCode(settings.targetLang, 'en').toLowerCase());
	return !understood.has(detected.toLowerCase());
}

/** Whether a provider's language list includes the target (zh-Hans also matches a bare zh). */
export function translatorSupportsTarget(languages: string[], target: string): boolean {
	const wanted = target.toLowerCase();
	const base = wanted.split('-')[0];
	return languages.some((code) => {
		const lower = code.toLowerCase();
		return lower === wanted || (base === 'zh' && lower === 'zh');
	});
}

/**
 * Thin lazy boundary used by core chat. The translation runtime (networking,
 * cache, and future WASM/model engine) is code-split and loaded only after a
 * user actually requests translation.
 */
export async function requestTranslation(
	text: string,
	settings: TranslatorSettings
): Promise<string> {
	const runtime = await import('$lib/addons/translatorAssistRuntime');
	return runtime.requestTranslation(text, settings);
}

export async function requestTranslationDetailed(
	text: string,
	settings: TranslatorSettings
): Promise<TranslationResult> {
	const runtime = await import('$lib/addons/translatorAssistRuntime');
	return runtime.requestTranslationDetailed(text, settings);
}

export async function requestLanguageDetection(
	text: string,
	settings: TranslatorSettings
): Promise<string | undefined> {
	const runtime = await import('$lib/addons/translatorAssistRuntime');
	return runtime.requestLanguageDetection(text, settings);
}

export async function probeTranslatorProvider(
	settings: TranslatorSettings
): Promise<TranslatorProbeResult> {
	const runtime = await import('$lib/addons/translatorAssistRuntime');
	return runtime.probeTranslatorProvider(settings);
}

export async function clearTranslationCache(): Promise<void> {
	const runtime = await import('$lib/addons/translatorAssistRuntime');
	runtime.clearTranslationCache();
}

function normalizeLanguageList(value: unknown, fallback: string[]): string[] {
	const source = Array.isArray(value)
		? value
		: typeof value === 'string'
			? value.split(',')
			: fallback;
	const normalized = source
		.map((entry) => normalizeTranslatorLanguageCode(entry, ''))
		.filter(Boolean);
	return [...new Set(normalized.length > 0 ? normalized : fallback)];
}

function normalizeUnderstoodLanguages(value: unknown, targetLang: string): string[] {
	return [...new Set([...normalizeLanguageList(value, [targetLang]), targetLang])];
}

export function normalizeTranslatorLanguageCode(value: unknown, fallback: string): string {
	if (typeof value !== 'string') return fallback;
	const trimmed = value.trim().toLowerCase();
	if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(trimmed)) return fallback;
	// LibreTranslate spells the Chinese scripts with a capital script subtag.
	if (trimmed === 'zh-hans') return 'zh-Hans';
	if (trimmed === 'zh-hant') return 'zh-Hant';
	return trimmed;
}

export function sanitizeTranslatorProviderUrl(raw: string, model: TranslatorModelId): string {
	if (model === 'libretranslate-local') {
		// Local mode is intentionally not a generic localhost fetcher. Users who
		// need another endpoint should select the explicit self-hosted provider.
		return resolveTranslatorProviderUrl('libretranslate-local');
	}
	if (model === 'auto' || model === 'community') {
		// These endpoints come from the server config at use time, never from input.
		return resolveEffectiveProviderUrl(model, '');
	}

	const candidate = raw.trim();
	if (!candidate) return '';
	try {
		const url = new URL(candidate);
		if (url.protocol !== 'https:') return '';
		if (url.username || url.password) return '';
		if (!url.hostname) return '';
		url.hash = '';
		return url.toString();
	} catch {
		return '';
	}
}

