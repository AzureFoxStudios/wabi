// Loaded only by the browser smoke check via the local Vite server. Keep the
// real Lore control and form. No credentials, files or external service needed.
import { mount, unmount } from 'svelte';
import LoreHistoryBrowser from '$lib/components/lore/LoreHistoryBrowser.svelte';

export function openHistory() {
	const target = document.createElement('dialog');
	target.style.cssText = 'width:90vw;height:70vh;background:var(--w-bg);color:var(--w-text)';
	document.body.append(target);
	target.showModal();
	let submissions = 0;
	const files = ['old/docs/notes.md', 'docs/notes.md', 'docs/introduction.md'].map(path => ({ path, size: 42 }));
	const view = mount(LoreHistoryBrowser, { target, renderer: undefined, props: {
		revisions: [], files, channelId: 1, isActive: () => target.open,
		getToken() { submissions++; throw new Error('No Lore service in the completion fixture'); }
	} });
	return async () => {
		await unmount(view);
		target.close();
		target.remove();
		return submissions;
	};
}
