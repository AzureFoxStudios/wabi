// Trial builds only: lets the scripts reach the drawn window, and opens the debugging port on Windows. Run at the top of the checkout.
import { readFileSync, writeFileSync } from 'node:fs';
const change = (path, pairs) => { let text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n'); for (const [from, to] of pairs) { if (text.split(from).length !== 2) throw new Error(`${path}: ${from}`); text = text.replace(from, () => to); } writeFileSync(path, text); };
change('frontend/src/lib/windowing/panelPage.ts', [
	['	if (!page) return null;\n', `	if (!page) return null;
	const trial = window as unknown as Record<string, any>, marks: Record<string, number> = { pressed: trial.__clicked, asked: trial.__asked, opened: performance.now() };
	trial.__panel = { page, label, marks, end: () => close() };
`],
	['	const native = isDesktopTauri(), colour', '	(window as unknown as Record<string, number>).__asked = performance.now();\n	const native = isDesktopTauri(), colour'],
	['		const { ready, stop } = joinPage(page);\n', '		const { ready, stop } = joinPage(page!); marks.dressed = performance.now(); void ready.then(() => { marks.styled = performance.now(); });\n'],
	['		await ready;\n', '		marks.mounted = performance.now(); void tick().then(() => { marks.settled = performance.now(); void page!.document.body.offsetHeight; marks.laidout = performance.now(); page!.requestAnimationFrame(() => { marks.picture = performance.now(); page!.requestAnimationFrame(() => { marks.painted = performance.now(); }); }); });\n		await ready;\n']
]);
writeFileSync('frontend/src/lib/windowing/panelPage.ts', `${readFileSync('frontend/src/lib/windowing/panelPage.ts', 'utf8')}\nif (typeof window !== 'undefined') window.addEventListener?.('click', () => { (window as unknown as Record<string, number>).__clicked = performance.now(); }, true);\nif (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__bare = async () => { const { invoke } = await import('@tauri-apps/api/core'); await invoke('announce_panel_window', { title: 'bare', place: { width: 460, height: 720 } }); return openBlank('popup=yes'); };\nif (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__blank = async () => { const { invoke } = await import('@tauri-apps/api/core'); const from = performance.now(); await invoke('announce_panel_window', { title: 'blank', place: { width: 460, height: 720 } }); const one = openBlank('popup=yes')!; const there = performance.now() - from; return new Promise((done) => one.requestAnimationFrame(() => { const first = performance.now() - from; one.requestAnimationFrame(() => { done([there, first, performance.now() - from].map(Math.round)); one.close(); }); })); };\n`);
change('src-tauri/src/pop_out.rs', [['        builder\n            .on_new_window(', `        #[cfg(windows)]
        let builder = match std::env::var("PANEL_TRIAL_ARGS") {
            Ok(args) => builder.additional_browser_args(&args),
            Err(_) => builder,
        };
        builder
            .on_new_window(`]]);
