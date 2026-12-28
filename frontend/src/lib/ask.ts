/**
 * Ask for one thing in a dialog, instead of window.prompt: a line of text, or one of a list.
 *
 *   const name = await askText({ title: 'Rename layout', label: 'Name', value: current });
 *   const album = await askChoice({ title: 'Choose an album', choices });
 *
 * - Resolves null on Cancel, Esc or the scrim, and when the dialog cannot be shown.
 * - One at a time: a new request supersedes the open one, which resolves null.
 * - For yes or no use $lib/confirm. Never use window.confirm / alert / prompt: the desktop app
 *   replaces window.confirm with one that answers later, so `if (!window.confirm(...))` never
 *   stops anything there (ask.test.ts guards this).
 */
export interface AskTextOptions {
	title: string;
	/** Name of the field. Left out, the title names it. */
	label?: string;
	/** One sentence under the title. */
	body?: string;
	value?: string;
	placeholder?: string;
	confirm: string;
	cancel: string;
	maxLength?: number;
	/** Several lines (pasted JSON, a quote). */
	multiline?: boolean;
	/** Text to copy by hand when the clipboard is not available. */
	readonly?: boolean;
	/** An empty answer is an answer (clearing a nickname). */
	allowEmpty?: boolean;
}

export interface AskChoice {
	value: string;
	label: string;
	detail?: string;
}

export interface AskChoiceOptions {
	title: string;
	body?: string;
	choices: AskChoice[];
	cancel: string;
}

export type AskDialogProps = {
	title: string;
	body?: string;
	text?: AskTextOptions;
	choices?: AskChoice[];
	cancel: string;
	onanswer: (answer: string | null) => void;
};

type Mounted = { destroy(): void };
export type AskMount = (props: AskDialogProps) => Mounted | Promise<Mounted>;

const defaultMount: AskMount = async (props) => {
	if (typeof document === 'undefined') throw new Error('ask needs a document');
	const [{ mount, unmount }, { default: AskDialog }] = await Promise.all([
		import('svelte'),
		import('./components/AskDialog.svelte')
	]);
	// The dialog portals itself; the host only anchors the instance.
	const instance = mount(AskDialog, { target: document.createElement('div'), props, renderer: undefined });
	return { destroy: () => void unmount(instance) };
};

let mountDialog: AskMount = defaultMount;

/** Test seam: swap how the dialog is shown. Pass null to restore the real dialog. */
export function setAskMount(next: AskMount | null): void {
	mountDialog = next ?? defaultMount;
}

let supersede: (() => void) | null = null;

function show(props: Omit<AskDialogProps, 'onanswer'>): Promise<string | null> {
	supersede?.();
	return new Promise((resolve) => {
		let settled = false;
		let mounted: Mounted | null = null;
		const cancel = () => finish(null);
		function finish(answer: string | null): void {
			if (settled) return;
			settled = true;
			if (supersede === cancel) supersede = null;
			mounted?.destroy();
			resolve(answer);
		}
		supersede = cancel;
		Promise.resolve()
			.then(() => mountDialog({ ...props, onanswer: finish }))
			.then((handle) => {
				if (settled) handle.destroy();
				else mounted = handle;
			})
			.catch((error) => {
				console.error('[ask] could not show the dialog', error);
				finish(null);
			});
	});
}

/** A line of text, trimmed. Null when nothing was given, unless `allowEmpty`. */
export async function askText(options: AskTextOptions): Promise<string | null> {
	const answer = await show({ title: options.title, body: options.body, text: options, cancel: options.cancel });
	if (answer === null) return null;
	const text = answer.trim();
	return text || options.allowEmpty ? text : null;
}

/** The `value` of the row that was picked. */
export function askChoice(options: AskChoiceOptions): Promise<string | null> {
	return show({ title: options.title, body: options.body, choices: options.choices, cancel: options.cancel });
}
