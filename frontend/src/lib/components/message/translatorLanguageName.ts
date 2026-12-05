// Kept free of imports so message rendering does not pull in the translator runtime or API.

function normalizeCode(value: unknown): string {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(trimmed) ? trimmed : '';
}
/**
 * Display name of a translator language code in the Wabi interface language ("th" → "Thai",
 * or "tailandés" in Spanish). Falls back to the code itself when the runtime has no name.
 */
export function translatorLanguageName(code: string | undefined, uiLocale: string | null | undefined): string {
	const normalized = normalizeCode(code);
	if (!normalized) return '';
	try {
		const names = new Intl.DisplayNames([uiLocale || 'en', 'en'], { type: 'language' });
		const name = names.of(normalized);
		if (name && name.toLowerCase() !== normalized.toLowerCase()) return name;
	} catch {
		// Unknown code or no Intl.DisplayNames: show the code.
	}
	return normalized;
}
