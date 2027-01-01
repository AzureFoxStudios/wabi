/**
 * Ctrl K and the keys pressed while the jump palette is still loading. In a file of its own because
 * the sign-in page listens for them too; the index itself comes with the palette.
 */
import { isPaletteShortcut } from './jumpPalette';

// ------------------------------------------------------------------------------------- shortcut

export interface PaletteKeyContext {
	/** The palette is open (Ctrl K closes it). */
	open: boolean;
	/** The app shell is mounted, so a result has somewhere to go. */
	appReady: boolean;
	/**
	 * Another modal dialog is open; the palette does not open over it. A function is called only
	 * once the key is known to be Ctrl K, so ordinary typing never queries the document.
	 */
	modalOpen?: boolean | (() => boolean);
	/**
	 * macOS: Ctrl K in a text field is the system "delete to the end of the line", so there only
	 * ⌘K opens the palette. Ctrl K still opens it from anywhere else.
	 */
	mac?: boolean;
}

type ShortcutEvent = Parameters<typeof isPaletteShortcut>[0] & {
	defaultPrevented?: boolean;
	target?: EventTarget | null;
};

/** An editor that binds Ctrl K itself marks its root with this attribute and keeps the key. */
export const KEEPS_PALETTE_SHORTCUT = 'data-keeps-ctrl-k';

function keepsShortcut(target: EventTarget | null | undefined): boolean {
	const element = target as { closest?: (selector: string) => unknown } | null | undefined;
	return Boolean(element && typeof element.closest === 'function' && element.closest(`[${KEEPS_PALETTE_SHORTCUT}]`));
}

/** Input types that edit a line of text (where macOS binds Ctrl K). */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

/** A field the caret types into: a textarea, a text-like input, or editable content. */
export function isTextEntry(target: EventTarget | null | undefined): boolean {
	const element = target as { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined;
	if (!element || typeof element !== 'object') return false;
	if (element.isContentEditable) return true;
	const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
	if (tag === 'TEXTAREA') return true;
	return tag === 'INPUT' && TEXT_INPUT_TYPES.has(String(element.type ?? '').toLowerCase());
}

/**
 * What a keydown means for the palette: 'toggle' or null. Ctrl K works everywhere, text fields
 * included, and gives way only where the key is already taken: a focused editor that handled it
 * (`defaultPrevented`) or declares it (`data-keeps-ctrl-k`), and a macOS text field, where Ctrl K
 * deletes to the end of the line (⌘K is the palette there).
 */
export function paletteKeyAction(event: ShortcutEvent, context: PaletteKeyContext): 'toggle' | null {
	if (!isPaletteShortcut(event)) return null;
	if (event.defaultPrevented || keepsShortcut(event.target)) return null;
	if (context.open) return 'toggle';
	if (context.mac && event.ctrlKey && !event.metaKey && isTextEntry(event.target)) return null;
	if (!context.appReady) return null;
	const modal = typeof context.modalOpen === 'function' ? context.modalOpen() : context.modalOpen;
	return modal ? null : 'toggle';
}

// ------------------------------------------------------------------------------------- key buffer

/** A key pressed while the palette was open but did not hold focus (its code still loading). */
export interface PendingPaletteKey {
	key: string;
	shiftKey: boolean;
}

/** Keys the palette acts on besides the characters typed into its query. */
const PALETTE_KEYS: ReadonlySet<string> = new Set(['Backspace', 'Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp']);

type BufferEvent = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> & {
	isComposing?: boolean;
	defaultPrevented?: boolean;
};

/**
 * While the palette is open but focus is elsewhere (its code is still loading, or focus slipped
 * out of the dialog), what a keydown should do, decided in the capture phase so the page never
 * sees it: 'close' for Esc, 'queue' for what the palette replays once its field has focus (typed
 * characters, Backspace, Enter, Tab and the moving keys), or null to leave the key alone.
 */
export function bufferedPaletteKey(event: BufferEvent, context: { open: boolean; paletteHasFocus: boolean }): 'close' | 'queue' | null {
	if (!context.open || context.paletteHasFocus) return null;
	if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return null;
	if (event.key === 'Escape') return 'close';
	if (event.key.length === 1 || PALETTE_KEYS.has(event.key)) return 'queue';
	return null;
}
