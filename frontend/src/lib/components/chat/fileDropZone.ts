/**
 * One way for a conversation view to take dropped files: the channel stream (Chat) and both DM
 * views use it, so a file dragged from the desktop is staged in that view's composer.
 *
 * - Only drags that carry files are handled. Text and in-app drags (channel rows, cards) pass.
 * - A drop zone nested inside the view (the whiteboard, a Lore upload area) that already took
 *   the event keeps it: this never overrides or repeats what an inner handler accepted.
 * - While the view has nowhere to put files (`accepts` is false) the drag is refused with the
 *   "not allowed" cursor, which also keeps the browser from opening the file over the app.
 */
export type FileDropOptions = {
	/** False while the view cannot stage files, for example a DM whose composer is held back. */
	accepts?: () => boolean;
	/** True while files are dragged over a view that accepts them; drives the drop overlay. */
	onActive: (active: boolean) => void;
	onFiles: (files: File[]) => void | Promise<void>;
};

export type FileDragEvent = {
	dataTransfer: { types: ArrayLike<string>; files?: ArrayLike<File> | null; dropEffect?: string } | null;
	defaultPrevented: boolean;
	preventDefault(): void;
	stopPropagation(): void;
};

export function createFileDropHandlers(read: () => FileDropOptions) {
	let depth = 0;
	let active = false;
	const carriesFiles = (event: FileDragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
	const accepts = () => read().accepts?.() ?? true;
	const setActive = (next: boolean) => {
		if (next === active) return;
		active = next;
		read().onActive(next);
	};
	const claim = (event: FileDragEvent) => {
		event.preventDefault();
		event.stopPropagation();
	};
	return {
		enter(event: FileDragEvent) {
			if (!carriesFiles(event)) return;
			const taken = event.defaultPrevented;
			depth += 1;
			if (!taken) claim(event);
			setActive(!taken && accepts());
		},
		leave(event: FileDragEvent) {
			if (!carriesFiles(event)) return;
			depth = Math.max(0, depth - 1);
			if (depth === 0) setActive(false);
		},
		over(event: FileDragEvent) {
			if (!carriesFiles(event) || event.defaultPrevented) return;
			claim(event);
			if (event.dataTransfer) event.dataTransfer.dropEffect = accepts() ? 'copy' : 'none';
		},
		drop(event: FileDragEvent) {
			if (!carriesFiles(event)) return;
			const taken = event.defaultPrevented;
			depth = 0;
			setActive(false);
			if (taken) return;
			claim(event);
			if (!accepts()) return;
			const files = Array.from(event.dataTransfer?.files ?? []);
			if (files.length > 0) void read().onFiles(files);
		}
	};
}

/** Svelte action: `use:fileDropZone={{ accepts, onActive, onFiles }}` on the view's root. */
export function fileDropZone(node: HTMLElement, options: FileDropOptions) {
	let current = options;
	const handlers = createFileDropHandlers(() => current);
	const listeners: Array<[string, (event: DragEvent) => void]> = [
		['dragenter', handlers.enter],
		['dragleave', handlers.leave],
		['dragover', handlers.over],
		['drop', handlers.drop]
	];
	for (const [type, listener] of listeners) node.addEventListener(type, listener as EventListener);
	return {
		update(next: FileDropOptions) {
			current = next;
		},
		destroy() {
			for (const [type, listener] of listeners) node.removeEventListener(type, listener as EventListener);
		}
	};
}
