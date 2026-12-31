/**
 * Excel says how a number looks with a code: `#,##0.00`, `dd/mm/yyyy`, `[$€-407] #,##0`. This file
 * reads such codes and writes them. A code that comes from a file stays with its cell and goes back
 * into the next file, also where Wabi shows the number more plainly.
 */
import type { CellStyle } from './model';
import { numberText } from './numbers';

/** The longest code a cell keeps. */
export const LONGEST_CODE = 100;
export const canKeep = (code: string) => code.length <= LONGEST_CODE && !/[\u0000-\u001f]/.test(code);
/** Signs that stand for one currency. The others (kr, R$, $) need their country or their three letters. */
const SIGNS: [string, string][] = [
	['R$', 'BRL'], ['HK$', 'HKD'], ['NT$', 'TWD'], ['US$', 'USD'], ['CA$', 'CAD'], ['A$', 'AUD'], ['NZ$', 'NZD'], ['MX$', 'MXN'], ['S$', 'SGD'],
	['€', 'EUR'], ['£', 'GBP'], ['฿', 'THB'], ['₹', 'INR'], ['₩', 'KRW'], ['₫', 'VND'], ['₱', 'PHP'], ['₽', 'RUB'], ['₺', 'TRY'], ['₴', 'UAH'], ['₪', 'ILS'],
	['zł', 'PLN'], ['Kč', 'CZK'], ['Ft', 'HUF'], ['RM', 'MYR'], ['Rp', 'IDR'], ['CN¥', 'CNY'], ['¥', 'JPY'], ['￥', 'JPY'], ['$', 'USD']
];
/** Countries whose $, ¥ or kr means something else than the list above says. */
const COUNTRIES: Record<string, string> = {
	CN: 'CNY', JP: 'JPY', CA: 'CAD', AU: 'AUD', NZ: 'NZD', SG: 'SGD', HK: 'HKD', TW: 'TWD', MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', DK: 'DKK', NO: 'NOK', SE: 'SEK', CH: 'CHF', ZA: 'ZAR'
};
/** Windows' numbers for the languages that stand beside a sign of money. Newer files write the language itself. */
export const LANGUAGES: Record<string, string> = {
	'409': 'en-US', '809': 'en-GB', '41e': 'th-TH', '411': 'ja-JP', '804': 'zh-CN', '1009': 'en-CA', c0c: 'fr-CA', c09: 'en-AU', '1409': 'en-NZ', '4809': 'en-SG', '1004': 'zh-SG', c04: 'zh-HK', '404': 'zh-TW',
	'80a': 'es-MX', '2c0a': 'es-AR', '340a': 'es-CL', '240a': 'es-CO', '406': 'da-DK', '414': 'nb-NO', '814': 'nn-NO', '41d': 'sv-SE', '807': 'de-CH', '100c': 'fr-CH', '1c09': 'en-ZA', '407': 'de-DE', '40c': 'fr-FR', c0a: 'es-ES',
	'410': 'it-IT', '4009': 'en-IN', '412': 'ko-KR', '42a': 'vi-VN', '3409': 'en-PH', '419': 'ru-RU', '41f': 'tr-TR', '422': 'uk-UA', '40d': 'he-IL', '416': 'pt-BR', '415': 'pl-PL', '405': 'cs-CZ', '40e': 'hu-HU', '421': 'id-ID', '43e': 'ms-MY'
};

/** What a code says, without texts in quotes, colours and fill characters, which can hold any letter. */
function bare(code: string): string {
	return code.replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
}
function currencyIn(code: string): string | null {
	const marked = /\[\$([^\]-]*)(?:-([0-9a-z-]+))?\]/i.exec(code);
	if (marked) {
		const [, said, country = ''] = marked, word = said.trim();
		if (!word) return null; // Only a language: [$-409]d mmm yyyy
		if (/^[A-Z]{3}$/.test(word)) return word;
		const land = (LANGUAGES[country.toLowerCase().replace(/^0+/, '').slice(-4)] ?? country).split('-').at(-1)!.toUpperCase(), sign = SIGNS.find(([text]) => word === text)?.[1];
		// A € is a € in every country. $ and ¥ belong to several.
		return (!sign || /^[$¥￥]$/.test(word) ? COUNTRIES[land] : undefined) ?? sign ?? null;
	}
	const said = code.replace(/_.|\*./g, '').replace(/\\(.)/g, '$1').replace(/\[[^\]]*\]/g, ''), letters = /(?<![A-Za-z])([A-Z]{3})(?![A-Za-z])/.exec(said.replace(/General/gi, ''));
	return SIGNS.find(([text]) => said.includes(text))?.[1] ?? (letters && /"[^"]*[A-Z]{3}/.test(code) && CURRENCIES.has(letters[1]) ? letters[1] : null);
}
const CURRENCIES = new Set('USD THB EUR GBP JPY AUD BRL CAD CHF CNY CZK DKK HKD HUF IDR ILS INR KRW MXN MYR NOK NZD PHP PLN SEK SGD TRY TWD VND ZAR ARS CLP COP PEN'.split(' '));

/** The code of a file as Wabi's own look. What Wabi can't show stays a plain number and keeps its code. */
export function lookOfCode(code: unknown): Pick<CellStyle, 'format' | 'precision' | 'currency' | 'code'> {
	if (typeof code !== 'string' || !code || /^general$/i.test(code.trim())) return {};
	const kept = canKeep(code) ? { code } : {};
	const first = code.split(';')[0], plain = bare(first), precision = Math.min(10, /\.([0#?]+)/.exec(plain)?.[1].length ?? 0);
	if (code.trim() === '@') return { format: 'text' };
	if (/[yd]/i.test(plain) || /m{3,}/i.test(plain)) return { format: /[hs]/i.test(plain) ? 'datetime' : 'date', ...kept };
	if (/[hs]/i.test(plain) || /\[m+\]/i.test(plain)) return { format: 'time', ...kept };
	if (plain.includes('%')) return { format: 'percent', precision, ...kept };
	const currency = currencyIn(first);
	if (currency) return { format: 'currency', precision, currency, ...kept };
	// Thousands behind a comma (0,) or a fraction (# ?/?) would show another number than Excel does.
	if (/^[\s#0,.()+\-?]*$/.test(plain) && /[0#?]/.test(plain) && !/,\s*(?:$|[).])/.test(plain) && !/^0{2,}(?![,.])/.test(plain) && !/["\\]/.test(first.replace(/\\[\s\-()]|"[\s\-()]*"/g, ''))) return { format: 'number', precision, ...kept };
	return kept;
}

const SHOWN: Record<string, string> = { USD: '[$$-409]', EUR: '[$€-2]\\ ', GBP: '[$£-809]', THB: '[$฿-41E]', JPY: '[$¥-411]', CNY: '[$¥-804]', INR: '[$₹-4009]', KRW: '[$₩-412]', VND: '[$₫-42A]\\ ', PHP: '[$₱-3409]', RUB: '[$₽-419]\\ ', TRY: '[$₺-41F]', UAH: '[$₴-422]', ILS: '[$₪-40D]\\ ' };
/** Whether the code of the file still says what the cell looks like. Somebody may have picked another format since, also on an older page. */
function stillSays({ code, format, precision, currency }: CellStyle): boolean {
	const said = lookOfCode(code);
	return said.code === code && said.format === format && said.precision === precision && said.currency === currency;
}
/** The code that lets another program show this value as Wabi does. */
export function codeOf(style: CellStyle, value?: unknown): string {
	if (style.code && stillSays(style)) return style.code;
	const decimals = (most: number, scale = 1) => {
		const said = style.precision ?? (typeof value === 'number' && Number.isFinite(value) ? Math.min(most, /\.(\d+)$/.exec(numberText(Number((value * scale).toFixed(most))))?.[1].length ?? 0) : 0);
		return said > 0 ? `.${'0'.repeat(Math.min(10, said))}` : '';
	};
	switch (style.format) {
		case 'number': return `#,##0${decimals(4)}`;
		case 'percent': return `0${decimals(2, 100)}%`;
		case 'currency': {
			const currency = /^[A-Z]{3}$/.test(style.currency ?? '') ? style.currency! : 'USD';
			// Wabi shows two decimals unless told otherwise; yen, won and dong have none.
			const places = style.precision ?? (['JPY', 'KRW', 'VND'].includes(currency) ? 0 : 2);
			return `${SHOWN[currency] ?? `[$${currency}]\\ `}#,##0${places ? `.${'0'.repeat(places)}` : ''}`;
		}
		case 'date': return 'd mmm yyyy';
		case 'time': return typeof value === 'number' && Math.round(Math.abs(value) * 86400) % 60 ? '[h]:mm:ss' : '[h]:mm';
		case 'datetime': return 'd mmm yyyy h:mm';
		case 'text': return '@';
		default: return 'General';
	}
}
