declare const __WABI_WORKSPACE_PACKAGED__: { sheets: boolean; present: boolean };
import { getAuthToken } from '$lib/authSession';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { parseApiJson } from './api/utils';
import { getServerUrl } from '$lib/serverUrl';
import { isEndpointUnsupported, markEndpointUnsupported } from './optionalEndpoints';

/**
 * Canonical addon capability from GET /api/addons (A2/A3).
 * Server shape is camelCase via serde rename_all.
 */
export interface AddonCapabilityRecord {
	id: string;
	name: string;
	version: string;
	description?: string;
	enabled?: boolean;
	/** Always compiled into the server binary (no cargo feature to detach it). */
	compiled?: boolean;
	backendRuntime?: string;
	cargoFeature?: string | null;
	/** Env var that switches this add-on on/off at runtime, when one exists. */
	runtimeEnv?: string | null;
	/** True when the owner can flip this add-on in-app (Server Center → Add-ons). */
	runtimeSwitch?: boolean;
	permissions?: string[];
	frontend?: {
		bundled?: boolean;
		contributions?: {
			channelTypes?: string[];
			workspacePanels?: unknown[];
			settingsPages?: unknown[];
			mobileTabs?: unknown[];
		};
	};
}

/**
 * Compatibility shape used by RightPanel / workspacePanels / settings.
 * Derived from AddonCapabilityRecord so callers keep working without
 * knowing the A2 response shape.
 */
export interface PluginApiRecord {
	id?: string;
	name?: string;
	version?: string;
	description?: string;
	enabled?: boolean;
	compiled?: boolean;
	cargoFeature?: string | null;
	runtimeEnv?: string | null;
	runtimeSwitch?: boolean;
	signerKeyId?: string | null;
	frontendEntry?: string | null;
	backendEntry?: string | null;
	hasFrontend?: boolean;
	hasBackend?: boolean;
	frontendExtensions?: {
		workspacePanels?: any[];
		mobileTabs?: any[];
		settingsPages?: any[];
		channelTypes?: string[];
	};
	workspacePanels?: any[];
	permissions?: string[];
}

// ModelViewer3D (three.js) is intentionally excluded: on desktop Tauri builds it
// is NOT bundled (native wgpu viewer is the default) and is only loaded at runtime
// when a server-provided `model-viewer` addon is present. On web it is imported
// directly by ModelViewerLauncher.
const frontendAddonModules = import.meta.glob([
	'./components/plugins/*.svelte',
	'!./components/plugins/ModelViewer3D.svelte'
]);

/** Bundled frontend allowlist IDs (must match loader.ts BUNDLED_ADDON_LOADERS). */
const BUNDLED_FRONTEND_IDS = new Set([
	'name-styles',
	'youtube-sync',
	'spotify-sync',
	'steam',
	'game-sync',
	'translator-assist'
]);

function detectBuiltinFrontendAddonIds(): Set<string> {
	const ids = new Set<string>(BUNDLED_FRONTEND_IDS);
	for (const path of Object.keys(frontendAddonModules)) {
		const fileName = path.split('/').pop()?.replace('.svelte', '') || path;
		ids.add(
			fileName
				.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
				.replace(/[_\s]+/g, '-')
				.toLowerCase()
		);
	}
	return ids;
}

/** Map A2 AddonCapability → PluginApiRecord for existing consumers. */
export function capabilityToPluginRecord(cap: AddonCapabilityRecord): PluginApiRecord {
	const contrib = cap.frontend?.contributions;
	const bundled = Boolean(cap.frontend?.bundled);
	const hasBackend = Boolean(cap.backendRuntime);
	return {
		id: cap.id,
		name: cap.name,
		version: cap.version,
		description: cap.description,
		enabled: cap.enabled !== false,
		compiled: cap.compiled !== false,
		cargoFeature: cap.cargoFeature ?? null,
		runtimeEnv: cap.runtimeEnv ?? null,
		runtimeSwitch: cap.runtimeSwitch === true,
		hasFrontend: bundled,
		hasBackend,
		// Never a remote URL — only a marker when bundled (Finding 14).
		frontendEntry: bundled ? `bundled:${cap.id}` : null,
		backendEntry: hasBackend ? `rust:${cap.backendRuntime || 'rust'}` : null,
		permissions: cap.permissions || [],
		frontendExtensions: {
			workspacePanels: (contrib?.workspacePanels as any[]) || [],
			mobileTabs: (contrib?.mobileTabs as any[]) || [],
			settingsPages: (contrib?.settingsPages as any[]) || [],
			channelTypes: contrib?.channelTypes || []
		},
		workspacePanels: (contrib?.workspacePanels as any[]) || []
	};
}

/**
 * Fetch enabled addons from the canonical server endpoint.
 * GET /api/addons → { addons: AddonCapability[] }
 *
 * Name kept as fetchPluginInventory for call-site stability (RightPanel, etc.).
 */
export async function fetchPluginInventory(): Promise<PluginApiRecord[] | null> {
	const base = getServerUrl();
	const addonsUrl = `${base}/api/addons`;
	if (isEndpointUnsupported(addonsUrl)) return null;

	try {
		// Owner answer 39: the list needs an account credential. Renew a stale
		// access token first, then read it.
		await ensureFreshAccessToken(base);
		const token = getAuthToken(base);
		const response = await fetch(addonsUrl, {
			headers: token ? { Authorization: `Bearer ${token}` } : undefined
		});
		if (!response.ok) {
			// Missing route / method — remember and soft-fail (no console spam).
			if (response.status === 404 || response.status === 405) {
				markEndpointUnsupported(addonsUrl);
			}
			return null;
		}
		// Tim/SPA often returns 200 text/html for missing /api/addons — treat like 404.
		const payload = await parseApiJson(response);
		if (payload == null || typeof payload !== 'object') {
			markEndpointUnsupported(addonsUrl);
			return null;
		}
		const body = payload as { addons?: unknown };
		const raw: AddonCapabilityRecord[] = Array.isArray(body.addons)
			? (body.addons as AddonCapabilityRecord[])
			: Array.isArray(payload)
				? (payload as AddonCapabilityRecord[])
				: [];
		return raw
			.filter((a) => a && typeof a.id === 'string' && a.id.length > 0)
			.map(capabilityToPluginRecord);
	} catch (error) {
		// Network / unexpected only — HTML/empty already soft-failed above.
		console.warn('[Addons] Failed to detect backend add-ons:', error);
		return null;
	}
}

/**
 * True if this client/build can use the named addon capability.
 * Order: bundled frontend allowlist → builtin plugin modules → server inventory.
 * Never remote-imports frontend code.
 *
 * Results are cached per addon id so repeat checks resolve instantly
 * (this was a real UX bug: the create-form Project chip and the
 * LoreWorkspace "New Project Channel" button both raced the first fetch
 * and silently swallowed clicks when the check was still pending).
 */
const capabilityCache = new Map<string, Promise<boolean>>();

export function hasAddonCapability(addonId: string): Promise<boolean> {
	const normalizedId = addonId.trim().toLowerCase();
	if (!normalizedId) return Promise.resolve(false);
	if (normalizedId === 'sheets' || normalizedId === 'present') return Promise.resolve(typeof __WABI_WORKSPACE_PACKAGED__ !== 'undefined' && __WABI_WORKSPACE_PACKAGED__[normalizedId]);

	const cached = capabilityCache.get(normalizedId);
	if (cached) return cached;

	const promise = (async (): Promise<boolean> => {
		let result = false;
		try {
			if (BUNDLED_FRONTEND_IDS.has(normalizedId)) {
				result = true;
			} else {
				const builtinIds = detectBuiltinFrontendAddonIds();
				if (builtinIds.has(normalizedId)) {
					result = true;
				} else {
					const plugins = await fetchPluginInventory();
					result = !!plugins && plugins.some(
						(plugin) =>
							String(plugin.id || '')
								.trim()
								.toLowerCase() === normalizedId && plugin.enabled !== false
					);
				}
			}
		} finally {
			// A negative result must NOT be cached forever: the inventory
			// fetch can race the very first page load (stale shell, flaky
			// network) and a permanent `false` silently hides the Project chip
			// for the whole session. Only positive results are sticky; a
			// `false` resolution is evicted so the next call re-probes.
			if (!result && capabilityCache.get(normalizedId) === promise) {
				capabilityCache.delete(normalizedId);
			}
		}
		return result;
	})();

	capabilityCache.set(normalizedId, promise);
	return promise;
}

/** Drop cached capability results (e.g. after a shell refresh) so the next
 *  check re-probes the server inventory instead of trusting a stale answer. */
export function resetAddonCapabilityCache(): void {
	capabilityCache.clear();
}
