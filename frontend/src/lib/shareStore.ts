import type { ObjectRefRecord } from './objectRefRegistry';

/**
 * "Share to channel" from anywhere: a forum post, a wiki page, a gallery work, a place. The dialog
 * is loaded and mounted on first use, as confirm.ts does, so no layout has to host it (and a panel
 * in a window of its own can share too).
 */
export type ShareMount = (props: { record: ObjectRefRecord; onclose: () => void; overlayZIndex: string }) => Promise<() => void>;

/** Over the full-window viewers a work can be shared from. */
const SHARE_Z = 'calc(var(--z-lightbox, 12000) + 5)';

const mountShare: ShareMount = async (props) => {
	const [{ mount, unmount }, { default: ShareToChannelModal }] = await Promise.all([import('svelte'), import('./components/ShareToChannelModal.svelte')]);
	// BaseModal portals itself to <body>; the host only anchors the component.
	const instance = mount(ShareToChannelModal, { target: document.createElement('div'), props, renderer: undefined });
	return () => void unmount(instance);
};

let show: ShareMount = mountShare;
let closeOpen: (() => void) | null = null;

/** Test seam: swap how the dialog is shown. Pass null to restore the real one. */
export function setShareMount(next: ShareMount | null): void {
	show = next ?? mountShare;
}

export function openShareModal(record: ObjectRefRecord): void {
	closeOpen?.();
	let closed = false;
	let destroy: (() => void) | null = null;
	const close = () => {
		if (closed) return;
		closed = true;
		if (closeOpen === close) closeOpen = null;
		destroy?.();
	};
	closeOpen = close;
	show({ record, onclose: close, overlayZIndex: SHARE_Z }).then(
		(done) => { if (closed) done(); else destroy = done; },
		(error) => { console.error('[share] could not show the dialog', error); close(); }
	);
}

export function closeShareModal(): void {
	closeOpen?.();
}
