import { expect, test } from 'bun:test';
import { getAvailableLocales } from './index';

const page = await Bun.file(new URL('../../app.html', import.meta.url)).text();
const script = page.split('<script>').find((part) => part.includes("const has = ["))!.split('</script>')[0];

/** Runs the script of the page for a device with these languages. Returns what is stored afterwards. */
function start(languages: string[], stored: string | null = null): string | null {
	const storage = { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } };
	new Function('localStorage', 'navigator', script)(storage, { languages, language: languages[0] });
	return stored;
}

test('the page knows every language Wabi has', () => {
	const list = JSON.parse(/const has = (\[.*?\]);/.exec(script)![1].replaceAll("'", '"'));
	expect(list.sort()).toEqual(getAvailableLocales().map(({ code }) => code).sort());
});

test('a first visit takes the first language of the device that Wabi has', () => {
	expect(start(['es-MX', 'en-US'])).toBe('es');
	expect(start(['de-DE', 'th-TH', 'en'])).toBe('th');
	expect(start(['en-GB', 'es'])).toBe('en');
	expect(start(['de-DE', 'fr'])).toBe(null);
});

test('whoever was here before keeps their language', () => {
	expect(start(['th-TH'], 'en')).toBe('en');
	expect(start(['en-US'], 'es')).toBe('es');
});
