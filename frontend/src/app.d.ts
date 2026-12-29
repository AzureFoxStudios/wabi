/// <reference types="@sveltejs/kit" />

declare global {
	const __WABI_CLIENT_BUILD__: { version: string; sourceRevision: string | null };
	/** The newest change notes in this build, by name (vite.config.ts). */
	const __WABI_NEWEST_CHANGES__: string;
	const __WABI_SW_VERSION__: string;
	const __WABI_IS_TAURI__: boolean;
}

export {};
