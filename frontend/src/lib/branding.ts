import { isOpeningPage } from './place';

export interface BrandConfig {
	name: string;
	shortName: string;
	tagline: string;
	description: string;
	/** An address as it stands in empty fields, as an example. Nobody's real server. */
	domain: string;
	logoUrl: string;
	logoSmallUrl: string;
	bootLogoUrl: string;
	faviconUrl: string;
	headline: string;
	subheadline: string;
	footerText: string;
	customCss: string;
	palette: {
		accent: string;
		muted: string;
		surface: string;
	};
}

export const brandConfig: BrandConfig = {
	name: 'Wabi',
	shortName: 'Wabi',
	tagline: 'A place to talk, create, and work together.',
	description: 'Open-source, self-hosted communication and collaboration for small communities, with chat, calls, shared workspaces, and creative review.',
	domain: 'wabi.example.org',
	logoUrl: '/wabi-logo.png',
	logoSmallUrl: '/wabi-logo-small.webp',
	bootLogoUrl: '/wabi-logo-boot.webp',
	faviconUrl: '/favicon.png',
	headline: '',
	subheadline: '',
	footerText: '',
	customCss: '',
	palette: {
		accent: '#6366f1',
		muted: '#94a3b8',
		surface: '#1a1a2e'
	}
};

/**
 * The logo for a small spot. Wabi's own full-size picture is 548 KB, a third of
 * the sign-in page, so the 256-pixel copy of the same drawing stands in for it.
 * Servers from before 2026-12-22 name `/icon.png`, which no build contains.
 * A community's own logo is returned as it is.
 */
export function smallBrandLogo(url: string | null | undefined): string {
	const logo = url ?? '';
	return /^\/(?:wabi-logo\.(?:png|webp)|icon\.png)(?:\?.*)?$/.test(logo) ? brandConfig.logoSmallUrl : logo;
}

/** Wabi's own drawing, in any size it was ever named: not a picture somebody chose for their server. */
export function isWabiLogo(url: string | null | undefined): boolean {
	return /^\/(?:wabi-logo(?:-small|-boot)?\.(?:png|webp)|icon\.png)(?:\?.*)?$/.test(url ?? '');
}

/**
 * Neutral (unbranded) fallback glyph used when a community opts into the
 * strip-Wabi mode. Gray chat-bubble mark — no product identity baked in.
 */
const NEUTRAL_LOGO_DATA_URI =
	'data:image/svg+xml;utf8,' +
	"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 96 96'>" +
	"<rect width='96' height='96' rx='22' fill='%23a1a1aa'/>" +
	"<path d='M24 34a8 8 0 0 1 8-8h32a8 8 0 0 1 8 8v18a8 8 0 0 1-8 8H45l-13 11v-11h-8a8 8 0 0 1-8-8z' fill='%23101012'/>" +
	'</svg>';

/**
 * B3 — strip-Wabi default theme. Same shape as BrandConfig but fully neutral:
 * no name, no tagline, no domain, generic gray glyph, neutral gray palette.
 */
export const neutralBrandConfig: BrandConfig = {
	name: '',
	shortName: '',
	tagline: '',
	description: '',
	domain: '',
	logoUrl: NEUTRAL_LOGO_DATA_URI,
	logoSmallUrl: NEUTRAL_LOGO_DATA_URI,
	bootLogoUrl: NEUTRAL_LOGO_DATA_URI,
	faviconUrl: '',
	headline: '',
	subheadline: '',
	footerText: '',
	customCss: '',
	palette: {
		accent: '#a1a1aa',
		muted: '#71717a',
		surface: '#18181b'
	}
};

/** B3 selector — swap the active brand config to the neutral one on demand. */
export function selectBrandConfig(useNeutral: boolean): BrandConfig {
	return useNeutral ? neutralBrandConfig : brandConfig;
}

export const brandName = brandConfig.name;

export function brandDocumentTitle(segment?: string): string {
	if (!segment) return brandName || 'Chat';
	return brandName ? `${segment} · ${brandName}` : segment;
}

export type BootBrandSnapshot = {
	neutral?: boolean;
	brandName?: string;
	logoUrl?: string;
	accent?: string;
	/** Server-injected flag: does this host have a launch story? (Phase 1 boot brand) */
	launchEnabled?: boolean;
	bannerUrl?: string;
	/** Intentionally override a locked boot brand (rare). */
	force?: boolean;
};

declare global {
	interface Window {
		__applyWabiBootBrand?: (snapshot?: BootBrandSnapshot | null) => void;
		__hideWabiBootShell?: () => void;
		/**
		 * Asks for the app's files, or only for its text in the language in use, and is done when all have
		 * arrived. Import them afterwards. Call it again after a failure (the script in src/app.html; only
		 * in a static build that comes from a server). `tell` hears how many of the bytes have arrived.
		 */
		__wabiFetchApp?: (tell?: (here: number, all: number) => void) => Promise<unknown>;
		/** The small room somebody writes in right after an invitation (lib/firstRoom). */
		__wabiFetchRoom?: () => Promise<unknown>;
		/** How many files of the app may come at the same time; 0 lets what somebody waits for go first. */
		__wabiFetchAtOnce?: (files?: number) => void;
		__wabiFetchText?: () => Promise<unknown>;
		/** What the app does not say itself, in this language. */
		__wabiFetchLaterText?: (code: string) => Promise<unknown>;
		/** Around every screen that says something the app does not say itself (scripts/first-visit-build.ts puts it there). */
		__wabiWithWords?: <Module>(screen: Promise<Module>) => Promise<Module>;
		/** The same for what plays a flow map, or also for the windows that make and send one. */
		__wabiFetchFlow?: (windows?: boolean) => Promise<unknown>;
		/** Everything that a piece of a page needs (lib/laterPart.ts), by the address of its script. */
		__wabiFetchPart?: (address: string) => Promise<unknown>;
		/** Done when the stylesheets of the page are here: the start screen does not wait for them. */
		__wabiLook?: () => Promise<unknown>;
		/** A file the start cannot do without got lost. Whether the start screen sees to it (src/app.html). */
		__wabiLostFile?: () => boolean;
		__enterReconnectMode?: () => void;
		__WABI_BOOT_BRAND__?: BootBrandSnapshot;
		/** Server-stamped brand injected into index.html by wabi-server. */
		__WABI_SERVER_BRAND__?: BootBrandSnapshot | null;
	}
}

/** Push brand into the pre-app boot shell (if still mounted). */
export function applyBootShellBrand(snapshot: BootBrandSnapshot): void {
	// The opening page belongs to no server, and its start screen says Wabi.
	if (typeof window === 'undefined' || isOpeningPage()) return;
	// Keep the last committed snapshot for late readers, but the shell lock
	// inside __applyWabiBootBrand is the real anti-flicker guard.
	if (snapshot.force || !window.__WABI_BOOT_BRAND__) {
		window.__WABI_BOOT_BRAND__ = snapshot;
	} else {
		// Merge upward: never drop a custom logo because a default Wabi config arrived late.
		const prev = window.__WABI_BOOT_BRAND__;
		const nextIsDefaultWabi =
			!snapshot.neutral && !snapshot.logoUrl && (!snapshot.brandName || snapshot.brandName === 'Wabi');
		const prevIsCustom = Boolean(prev.neutral || prev.logoUrl || (prev.brandName && prev.brandName !== 'Wabi'));
		if (prevIsCustom && nextIsDefaultWabi && !snapshot.force) {
			// Keep prev; still poke apply so ready-state is set if needed.
			if (typeof window.__applyWabiBootBrand === 'function') {
				window.__applyWabiBootBrand(prev);
			}
			return;
		}
		window.__WABI_BOOT_BRAND__ = { ...prev, ...snapshot };
	}
	if (typeof window.__applyWabiBootBrand === 'function') {
		window.__applyWabiBootBrand(window.__WABI_BOOT_BRAND__);
	} else {
		window.dispatchEvent(new CustomEvent('wabi:boot-brand', { detail: window.__WABI_BOOT_BRAND__ }));
	}
}

export function applyBranding(config: BrandConfig = brandConfig, options?: { neutral?: boolean; force?: boolean }): void {
	if (typeof window === 'undefined') return;
	const neutral = options?.neutral === true || !config.name;

	if (config.name) {
		document.title = config.name;
	} else if (neutral) {
		document.title = 'Chat';
	}

	const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
	if (icon && config.faviconUrl) {
		icon.href = config.faviconUrl;
	}

	// Prefer already-captured localStorage boot brand over a bare default Wabi
	// config so layout onMount doesn't flash Wabi over the server icon.
	const existing = window.__WABI_BOOT_BRAND__;
	const isDefaultWabi =
		!neutral &&
		config.name === brandConfig.name &&
		(config.bootLogoUrl === brandConfig.bootLogoUrl || config.logoUrl === brandConfig.logoUrl);

	if (!options?.force && isDefaultWabi && existing && (existing.neutral || existing.logoUrl || (existing.brandName && existing.brandName !== 'Wabi'))) {
		applyBootShellBrand({ ...existing, force: false });
		return;
	}

	applyBootShellBrand({
		neutral,
		brandName: config.name || '',
		logoUrl: config.bootLogoUrl || config.logoUrl || '',
		accent: config.palette?.accent || '',
		force: options?.force === true
	});
}
