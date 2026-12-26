import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

const isTauri = !!process.env.TAURI_ENV_PLATFORM;
const isStatic = !!process.env.STATIC_BUILD;

const adapter = isTauri || isStatic
	? (await import('@sveltejs/adapter-static')).default({
			fallback: 'index.html'
		})
	: (await import('@sveltejs/adapter-node')).default();

/** @type {import('@sveltejs/kit').Config} */
const config = {
	// Styles are plain CSS and go through PostCSS once Svelte has compiled them. Before that, a
	// `<style>{text}</style>` in the markup (Login.svelte) would be read as CSS as well.
	preprocess: vitePreprocess({ script: true, style: false }),
	kit: {
		adapter,
		...(isTauri
			? { prerender: { entries: [] } }
			: {
					serviceWorker: { register: true }
				})
	}
};

export default config;
