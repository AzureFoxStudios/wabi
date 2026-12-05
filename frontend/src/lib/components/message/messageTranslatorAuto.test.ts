import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	AUTO_TARGET_LANG,
	ensureCommunityTranslatorConfig,
	getTranslatorSettings,
	isTranslatorEnabled,
	migrateStoredTranslatorSettings,
	normalizeUiLocaleToTranslatorTarget,
	parseCommunityTranslatorConfig,
	resolveEffectiveProviderUrl,
	saveTranslatorSettings,
	setCommunityTranslatorFetcher,
	shouldAutoTranslateDetectedLanguage,
	translatorSupportsTarget,
	TRANSLATOR_SETTINGS_CHANGED_EVENT,
	UI_LOCALE_CHANGED_EVENT
} from './messageTranslator';

const SETTINGS_KEY = 'addon.translator_assist.settings';
const COMMUNITY = 'https://translate.community.example/translate';

let store: Map<string, string>;
let listeners: Map<string, Array<(event: Event) => void>>;
let events: string[];
const saved = {
	window: globalThis.window,
	localStorage: globalThis.localStorage,
	navigator: globalThis.navigator
};

beforeEach(() => {
	store = new Map();
	listeners = new Map();
	events = [];
	(globalThis as any).localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, String(value)),
		removeItem: (key: string) => void store.delete(key)
	};
	(globalThis as any).window = {
		addEventListener: (type: string, fn: (event: Event) => void) => {
			listeners.set(type, [...(listeners.get(type) ?? []), fn]);
		},
		removeEventListener: () => {},
		dispatchEvent: (event: Event) => {
			events.push(event.type);
			for (const fn of listeners.get(event.type) ?? []) fn(event);
			return true;
		}
	};
	Object.defineProperty(globalThis, 'navigator', { value: { language: 'es-MX' }, configurable: true });
	setCommunityTranslatorFetcher(null);
});

afterEach(() => {
	(globalThis as any).window = saved.window;
	(globalThis as any).localStorage = saved.localStorage;
	Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true });
	setCommunityTranslatorFetcher(null);
});

describe('interface locale → translation target', () => {
	test('reduces regional tags to LibreTranslate base codes', () => {
		expect(normalizeUiLocaleToTranslatorTarget('th-TH')).toBe('th');
		expect(normalizeUiLocaleToTranslatorTarget('en')).toBe('en');
		expect(normalizeUiLocaleToTranslatorTarget('pt-BR')).toBe('pt');
		expect(normalizeUiLocaleToTranslatorTarget('pt_PT')).toBe('pt');
	});

	test('maps Chinese variants to script codes', () => {
		expect(normalizeUiLocaleToTranslatorTarget('zh')).toBe('zh-Hans');
		expect(normalizeUiLocaleToTranslatorTarget('zh-CN')).toBe('zh-Hans');
		expect(normalizeUiLocaleToTranslatorTarget('zh-Hans-SG')).toBe('zh-Hans');
		expect(normalizeUiLocaleToTranslatorTarget('zh-TW')).toBe('zh-Hant');
		expect(normalizeUiLocaleToTranslatorTarget('zh-HK')).toBe('zh-Hant');
		expect(normalizeUiLocaleToTranslatorTarget('zh-Hant')).toBe('zh-Hant');
	});

	test('rejects junk', () => {
		expect(normalizeUiLocaleToTranslatorTarget('')).toBe('');
		expect(normalizeUiLocaleToTranslatorTarget(42)).toBe('');
		expect(normalizeUiLocaleToTranslatorTarget('not a locale!')).toBe('');
	});

	test('auto target follows wabi_locale, else the browser language', () => {
		store.set(SETTINGS_KEY, JSON.stringify({ version: 2, mode: 'on-demand', model: 'libretranslate-local', targetLang: 'auto' }));
		expect(getTranslatorSettings().targetLang).toBe('es');
		store.set('wabi_locale', 'th');
		const settings = getTranslatorSettings();
		expect(settings.targetLang).toBe('th');
		expect(settings.targetLangChoice).toBe(AUTO_TARGET_LANG);
		expect(settings.understoodLanguages).toContain('th');
	});

	test('a locale change re-announces settings without any network request', () => {
		let fetched = 0;
		setCommunityTranslatorFetcher(async () => {
			fetched += 1;
			return null;
		});
		store.set(SETTINGS_KEY, JSON.stringify({ version: 2, mode: 'off', model: 'auto', targetLang: 'auto' }));
		getTranslatorSettings();
		events = [];
		store.set('wabi_locale', 'th');
		window.dispatchEvent(new CustomEvent(UI_LOCALE_CHANGED_EVENT, { detail: 'th' }));
		expect(events).toContain(TRANSLATOR_SETTINGS_CHANGED_EVENT);
		expect(fetched).toBe(0);
	});
});

describe('stored settings migration', () => {
	test('legacy local provider and default English target become automatic', () => {
		const migrated = migrateStoredTranslatorSettings({
			mode: 'on-demand',
			model: 'libretranslate-local',
			providerUrl: 'http://127.0.0.1:5000/translate',
			targetLang: 'en',
			understoodLanguages: ['en']
		});
		expect(migrated.model).toBe('auto');
		expect(migrated.targetLang).toBe(AUTO_TARGET_LANG);
		expect(migrated.providerUrl).toBe('');
		expect(migrated.version).toBe(2);
	});

	test('a Thai-UI member migrated from v1 defaults gets English translated', () => {
		store.set('wabi_locale', 'th');
		store.set(SETTINGS_KEY, JSON.stringify({ mode: 'auto', model: 'libretranslate-local', targetLang: 'en', understoodLanguages: ['en'] }));
		const settings = getTranslatorSettings();
		expect(settings.targetLang).toBe('th');
		expect(shouldAutoTranslateDetectedLanguage('en', settings)).toBe(true);
		expect(shouldAutoTranslateDetectedLanguage('th', settings)).toBe(false);
		const edited = migrateStoredTranslatorSettings({ model: 'libretranslate-local', targetLang: 'en', understoodLanguages: ['en', 'th'] });
		expect(edited.understoodLanguages).toEqual(['en', 'th']);
	});

	test('explicit self-hosted endpoints and non-default targets are kept', () => {
		const migrated = migrateStoredTranslatorSettings({
			mode: 'auto',
			model: 'libretranslate-self-hosted',
			providerUrl: 'https://translate.example.com/translate',
			targetLang: 'th'
		});
		expect(migrated.model).toBe('libretranslate-self-hosted');
		expect(migrated.providerUrl).toBe('https://translate.example.com/translate');
		expect(migrated.targetLang).toBe('th');
	});

	test('a current-version local choice is respected', () => {
		const migrated = migrateStoredTranslatorSettings({ version: 2, model: 'libretranslate-local', targetLang: 'en' });
		expect(migrated.model).toBe('libretranslate-local');
		expect(migrated.targetLang).toBe('en');
	});

	test('unknown legacy providers fall back to auto', () => {
		expect(migrateStoredTranslatorSettings({ model: 'libretranslate-public' }).model).toBe('auto');
	});
});

describe('community translator', () => {
	test('server config is validated like a self-hosted endpoint', () => {
		expect(parseCommunityTranslatorConfig({ communityTranslatorUrl: COMMUNITY, label: 'Ours' })).toEqual({ url: COMMUNITY, label: 'Ours' });
		expect(parseCommunityTranslatorConfig({ communityTranslatorUrl: 'http://insecure.example/translate' })).toBeNull();
		expect(parseCommunityTranslatorConfig({ communityTranslatorUrl: '' })).toBeNull();
		expect(parseCommunityTranslatorConfig(null)).toBeNull();
	});

	test('auto resolves to the community endpoint when advertised, else local', () => {
		expect(resolveEffectiveProviderUrl('auto', '', null)).toBe('http://127.0.0.1:5000/translate');
		expect(resolveEffectiveProviderUrl('auto', '', { url: COMMUNITY, label: '' })).toBe(COMMUNITY);
		expect(resolveEffectiveProviderUrl('community', '', null)).toBe('');
	});

	test('the community URL is resolved at read time and never written to storage', async () => {
		setCommunityTranslatorFetcher(async () => ({ url: COMMUNITY, label: 'Ours' }));
		store.set(SETTINGS_KEY, JSON.stringify({ version: 2, mode: 'on-demand', model: 'auto', targetLang: 'auto' }));
		await ensureCommunityTranslatorConfig();
		const settings = getTranslatorSettings();
		expect(settings.providerUrl).toBe(COMMUNITY);
		expect(settings.resolvedModel).toBe('community');
		expect(isTranslatorEnabled(settings)).toBe(true);
		saveTranslatorSettings(settings);
		expect(store.get(SETTINGS_KEY)).not.toContain('community.example');
	});

	test('an Off addon never fetches the server config', () => {
		let fetched = 0;
		setCommunityTranslatorFetcher(async () => {
			fetched += 1;
			return { url: COMMUNITY, label: '' };
		});
		store.set(SETTINGS_KEY, JSON.stringify({ version: 2, mode: 'off', model: 'auto', targetLang: 'auto' }));
		getTranslatorSettings();
		getTranslatorSettings();
		expect(fetched).toBe(0);
	});

	test('the effective target always counts as understood', () => {
		store.set('wabi_locale', 'th');
		store.set(SETTINGS_KEY, JSON.stringify({ version: 2, mode: 'auto', model: 'auto', targetLang: 'auto', understoodLanguages: ['en'] }));
		const settings = getTranslatorSettings();
		expect(shouldAutoTranslateDetectedLanguage('th', settings)).toBe(false);
		expect(shouldAutoTranslateDetectedLanguage('en', settings)).toBe(false);
		expect(shouldAutoTranslateDetectedLanguage('ja', settings)).toBe(true);
	});

	test('language support check accepts bare zh for Chinese scripts', () => {
		expect(translatorSupportsTarget(['en', 'th'], 'th')).toBe(true);
		expect(translatorSupportsTarget(['en', 'th'], 'ja')).toBe(false);
		expect(translatorSupportsTarget(['en', 'zh'], 'zh-Hans')).toBe(true);
	});
});
