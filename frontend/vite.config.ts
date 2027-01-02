import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, type Plugin } from 'vite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { appMessages, doorMessages, firstVisitChunks } from './scripts/first-visit-build';
import { uiSizeCss } from './scripts/ui-size-css';
import { NEXT, isChangeNotePath, releaseDay } from '../shared/changeNotes';

const clientVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const candidateRevision = process.env.WABI_SOURCE_REVISION ?? '';
const clientRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(candidateRevision) ? candidateRevision : null;

/** The newest folder of change notes and those that wait, by name: Settings shows a dot without loading them. */
function newestChanges(): string {
	const top = new URL('../changes/', import.meta.url);
	if (!existsSync(top)) return '';
	const folders = readdirSync(top).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
	const waiting = folders.includes(NEXT) ? readdirSync(new URL(`${NEXT}/`, top)).filter((name) => isChangeNotePath(`changes/${NEXT}/${name}`)).sort() : [];
	return [folders.filter((name) => releaseDay(name)).at(-1) ?? '', ...waiting].join(' ').trim();
}

const isTauri = process.env.TAURI_ENV_PLATFORM ? true : false;
const browserTargets = ['edge88', 'firefox78', 'chrome87', 'safari13.1'];

// Sheets and Present ship in every build unless a build opts out; each user still switches them on.
const workspaceSelection = new Set((process.env.WABI_WORKSPACE_ADDONS || 'all').split(',').map(v => v.trim()));
if ([...workspaceSelection].some(v => !['none', 'all', 'sheets', 'present'].includes(v))) throw new Error('WABI_WORKSPACE_ADDONS must be none, all, sheets, present, or sheets,present');
const workspacePackaged = { sheets: workspaceSelection.has('all') || workspaceSelection.has('sheets'), present: workspaceSelection.has('all') || workspaceSelection.has('present') };
const workspaceEntry = (name: 'sheets' | 'present') => fileURLToPath(new URL(workspacePackaged[name] ? `./src/lib/workspaces/${name}/addon.ts` : './src/lib/workspaces/addonUnavailable.ts', import.meta.url));

interface WorkspaceChunkEvidence {
    file: string;
    kind: 'bundle' | 'worker';
    bytes: number;
    gzipBytes: number;
    entry: boolean;
    imports: string[];
    dynamicImports: string[];
    modules: string[];
}
const workspaceWorkers = new Map<string, WorkspaceChunkEvidence>();
function workspaceBundleEvidence(kind: 'bundle' | 'worker'): Plugin {
    return {
        name: `wabi-workspace-${kind}-evidence`,
        apply: 'build',
        generateBundle(_options, bundle) {
            const chunks: WorkspaceChunkEvidence[] = Object.entries(bundle).flatMap(([file, output]) => output.type === 'chunk' ? [{
                file,
                kind,
                bytes: Buffer.byteLength(output.code),
                gzipBytes: gzipSync(output.code).byteLength,
                entry: output.isEntry,
                imports: output.imports,
                dynamicImports: output.dynamicImports,
                // Absence checks are meaningful only over the complete module
                // inventory, not a prefiltered list of expected dependencies.
                modules: Object.keys(output.modules)
            }] : []);
            if (kind === 'worker') {
                for (const chunk of chunks) workspaceWorkers.set(chunk.file, chunk);
                return;
            }
            const assets = Object.entries(bundle).flatMap(([file, output]) => output.type === 'asset' ? [{
                file,
                bytes: typeof output.source === 'string' ? Buffer.byteLength(output.source) : output.source.byteLength
            }] : []);
            this.emitFile({
                type: 'asset',
                fileName: 'wabi-workspace-bundle.json',
                source: JSON.stringify({ schema: 1, packaged: workspacePackaged, chunks: [...chunks, ...workspaceWorkers.values()], assets }, null, 2)
            });
        }
    };
}

export default defineConfig({
	resolve: { alias: { '@wabi/workspace-sheets': workspaceEntry('sheets'), '@wabi/workspace-present': workspaceEntry('present') } },
	css: { postcss: { plugins: [uiSizeCss] } },
	worker: { format: 'es', plugins: () => [workspaceBundleEvidence('worker')] },
	// Tauri requires specific builder config
	build: {
		target: isTauri ? 'ES2021' : ['ES2020', ...browserTargets],
		// Vite 8 uses Lightning CSS, whose targets must be browsers rather than ES versions.
		cssTarget: browserTargets,
		minify: !process.env.TAURI_DEBUG, // esbuild minify (terser broke Svelte store runtime in SPA client bundle)
		// AudioWorklet processors referenced via `new URL(..., import.meta.url)`
		// must stay real files. Below the default 4KB threshold Vite inlines
		// assets as base64 data: URLs, and addModule() loads them under the
		// page's script-src CSP — which wabi.chat's does not allow, so Firefox
		// aborted every load and dropped every incoming audio frame
		// (2026-09-03 no-audio incident). Never inline worklet modules; all
		// other assets keep the default 4KB behavior (undefined = default).
		// The previews in the theme picker stay files too, however small: written into the stylesheet they would
		// travel with everybody's first visit.
		assetsInlineLimit: (filePath: string) => (filePath.includes('worklet') || /\/looks\/art\/[^/]+\.webp/.test(filePath) ? false : undefined)
	},
	// Bundled ahead, the address of pdf.js's worker file is lost on the development server.
	optimizeDeps: { exclude: ['pdfjs-dist'] },
	server: {
		// Plain localhost only. If you need a public URL, set PUBLIC_URL env
		// var to your own domain — don't hardcode ngrok or any other tunnel.
		allowedHosts: [
			'localhost',
			'127.0.0.1',
			process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).hostname : null
		].filter(Boolean) as string[],
		// In dev the frontend expects the local wabi-server on its default
		// port. Set VITE_SOCKET_URL in the environment to point elsewhere.
		// (frontend/src/lib/serverUrl.ts picks this up.)
		host: '0.0.0.0',
		port: 5173
	},
	define: {
		'process.env': {},
		'__WABI_SW_VERSION__': JSON.stringify('12'),
		'__WABI_WORKSPACE_PACKAGED__': JSON.stringify(workspacePackaged),
		'__WABI_IS_TAURI__': JSON.stringify(isTauri),
		'__WABI_NEWEST_CHANGES__': JSON.stringify(newestChanges()),
		'__WABI_CLIENT_BUILD__': JSON.stringify({ version: clientVersion, sourceRevision: clientRevision })
	},
	plugins: [
        workspaceBundleEvidence('bundle'),
        doorMessages(),
        appMessages(),
        // The desktop app reads its files from its own disk and has a chunk rule of its own (scripts/build-tauri.mjs).
        !isTauri && firstVisitChunks(),
        sveltekit(),
		{
			name: 'wabi-build-identity',
			apply: 'build',
			generateBundle() {
				this.emitFile({ type: 'asset', fileName: 'wabi-client-build.json', source: JSON.stringify({ schemaVersion: 1, component: 'wabi-frontend', version: clientVersion, sourceRevision: clientRevision }, null, 2) });
			}
		}
		// PWA handled by static/sw.js — no vite-plugin-pwa dependency
	]
});
