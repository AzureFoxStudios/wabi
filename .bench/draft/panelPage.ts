import { mount, unmount } from 'svelte';
import { arrivedPanel, loadPanel } from '$lib/panelLoaders';
import PanelWindowFrame from '$lib/components/windowing/PanelWindowFrame.svelte';
import type { WorkspacePanelManifest } from '$lib/workspacePanels';
import { joinPage } from './panelPages';
import { neverAPhone } from './ownWindow';

/** Draws a panel into a window of its own. Resolves when it can be read. */
export async function showPanel(panel: WorkspacePanelManifest, size: { width: number; height: number }, ondock: () => void): Promise<Window | null> {
	const page = window.open('about:blank', `panel-${crypto.randomUUID()}`, `popup=yes,width=${size.width},height=${size.height}`);
	if (!page) return null;
	const marks: Record<string, number> = { opened: performance.now() };
	let stop: (() => void) | null = null;
	const draw = async (): Promise<void> => {
		page.document.documentElement.setAttribute('data-panel-window', '');
		const joined = joinPage(page);
		marks.dressed = performance.now();
		void joined.ready.then(() => { marks.styled = performance.now(); });
		const code = panel.component === 'users' ? null : arrivedPanel(panel.component) ?? loadPanel(panel.component);
		const app = mount(PanelWindowFrame, { target: page.document.body, props: { panel, page: page.document, ondock } });
		marks.mounted = performance.now();
		const aPhoneNever = neverAPhone(page.document);
		stop = () => { stop = null; aPhoneNever(); joined.stop(); void unmount(app); };
		page.addEventListener('pagehide', () => {
			stop?.();
			// Loaded again and not closed: the window is blank and still this one's.
			setTimeout(() => { if (!page.closed) void draw(); }, 50);
		}, { once: true });
		await Promise.all([joined.ready, code]);
	};
	await draw();
	marks.done = performance.now();
	(window as unknown as Record<string, unknown>).__panelMarks = marks;
	addEventListener('pagehide', () => page.close(), { once: true });
	return page;
}
