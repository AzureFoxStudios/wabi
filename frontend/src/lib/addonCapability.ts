/** What GET /api/addons says about one add-on, and the shape the app uses. One mapping for everybody who asks. */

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
