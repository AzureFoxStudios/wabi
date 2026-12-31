// Minor-unit decimals per rail. Must match the Rust addon crates:
// payments-crypto chain decimals (USDC/USDT 6, BTC 8, XMR 12); fiat defaults
// to 2 via Intl below (EUR/USD/THB).
const SPECIAL_CURRENCY_MINOR_UNITS: Record<string, number> = {
	BTC: 8,
	XMR: 12,
	USDC: 6,
	USDT: 6
};

function normalizeCurrencyCode(currency: string | null | undefined): string {
	return String(currency || '').trim().toUpperCase();
}

export function getCurrencyMinorUnit(currency: string | null | undefined): number {
	const normalized = normalizeCurrencyCode(currency);
	if (normalized in SPECIAL_CURRENCY_MINOR_UNITS) {
		return SPECIAL_CURRENCY_MINOR_UNITS[normalized];
	}
	if (!normalized) {
		return 2;
	}
	try {
		return new Intl.NumberFormat(undefined, {
			style: 'currency',
			currency: normalized
		}).resolvedOptions().maximumFractionDigits;
	} catch {
		return 2;
	}
}

/** The ways to write an amount: the whole part, then what comes after the cents mark. */
const AMOUNTS = [
	/^([1-9]\d{0,2}(?:[\s'’]\d{3})+)(?:[.,](\d+))?$/, // 1 250,50 and 1'250.50
	/^([1-9]\d{0,2}(?:,\d{2,3})*,\d{3})(?:\.(\d+))?$/, // 1,250.50 and 1,250 and 1,00,000
	/^([1-9]\d{0,2}(?:\.\d{3})+),(\d+)$/, // 1.250,50
	/^([1-9]\d{0,2}(?:\.\d{3})+)$/, // 1.250.000 and 1.250
	/^(\d*)(?:[.,](\d+))?$/ // 1250 and 12,50 and .50
];

/** One mark and three digits: a thousand and more, or one and a quarter. */
const ONE_GROUP = /^[1-9]\d{0,2}([.,])\d{3}$/;

/** An amount as people type it: its digits, with a dot before the cents. Null when it could mean two things, because a wrong guess costs money. */
function readTypedAmount(typed: string, minorUnit: number): string | null {
	const amount = typed.trim().replace(/[.,]$/, '');
	// There are never three digits of cents, but a coin has that many places. Wabi and wallets write them behind a dot.
	const mark = minorUnit > 2 && ONE_GROUP.exec(amount)?.[1];
	if (mark) return mark === '.' ? amount : null;
	const [, whole = '', cents = ''] = AMOUNTS.map((form) => form.exec(amount)).find(Boolean) ?? [];
	return whole || cents ? `${whole.replace(/\D/g, '') || '0'}${cents && '.'}${cents}` : null;
}

/** The amount without the code or the sign of its own currency. Another currency's sign stays, and then it is no amount. */
function withoutCurrency(typed: string, currency: string | null | undefined): string {
	const code = normalizeCurrencyCode(currency);
	const marks = [code, code === 'BTC' ? '₿' : ''];
	try {
		marks.push(new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((part) => part.type === 'currency')?.value ?? '');
	} catch { /* No currency of a country: it has its code. */ }
	const upper = typed.toUpperCase();
	for (const mark of marks.map((mark) => mark.toUpperCase()).filter(Boolean)) {
		if (upper.startsWith(mark)) return typed.slice(mark.length);
		if (upper.endsWith(mark)) return typed.slice(0, -mark.length);
	}
	return typed;
}

/** The typed amount in the smallest unit of the currency; 0 when it is none. */
export function parseMajorAmountInput(value: string, currency: string | null | undefined): number {
	const minorUnit = getCurrencyMinorUnit(currency);
	const amount = readTypedAmount(withoutCurrency(String(value || '').trim(), currency), minorUnit);
	if (!amount) return 0;

	const [wholePartRaw, fractionPartRaw = ''] = amount.split('.');
	const wholePart = wholePartRaw.replace(/^0+(?=\d)/, '') || '0';
	const truncatedFraction = fractionPartRaw.slice(0, minorUnit);
	const paddedFraction = truncatedFraction.padEnd(minorUnit, '0');
	const combined = `${wholePart}${paddedFraction}`.replace(/^0+(?=\d)/, '') || '0';
	const parsed = Number(combined);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function formatMinorAsDecimalString(
	amountMinor: number,
	currency: string | null | undefined,
	trimTrailingZeros: boolean
): string {
	const minorUnit = getCurrencyMinorUnit(currency);
	const absolute = Math.abs(Math.trunc(amountMinor));
	if (minorUnit === 0) {
		return `${amountMinor < 0 ? '-' : ''}${absolute.toString()}`;
	}

	const divisor = 10 ** minorUnit;
	const whole = Math.floor(absolute / divisor);
	let fraction = String(absolute % divisor).padStart(minorUnit, '0');
	if (trimTrailingZeros) {
		fraction = fraction.replace(/0+$/, '');
	}
	return `${amountMinor < 0 ? '-' : ''}${whole.toString()}${fraction ? `.${fraction}` : ''}`;
}

export function minorToMajorInput(amountMinor: number, currency: string | null | undefined): string {
	if (!Number.isFinite(amountMinor)) return '';
	return formatMinorAsDecimalString(amountMinor, currency, true);
}

export function formatMinorAmount(amountMinor: number, currency: string | null | undefined): string {
	const normalizedCurrency = normalizeCurrencyCode(currency);
	if (!Number.isFinite(amountMinor)) {
		return normalizedCurrency || '';
	}
	if (normalizedCurrency === 'BTC') {
		return `${formatMinorAsDecimalString(amountMinor, normalizedCurrency, true)} BTC`.trim();
	}

	const minorUnit = getCurrencyMinorUnit(normalizedCurrency);
	const value = amountMinor / 10 ** minorUnit;
	try {
		return new Intl.NumberFormat(undefined, {
			style: 'currency',
			currency: normalizedCurrency || 'USD',
			maximumFractionDigits: Math.max(2, minorUnit),
			minimumFractionDigits: minorUnit === 0 ? 0 : Math.min(minorUnit, 2)
		}).format(value);
	} catch {
		return `${formatMinorAsDecimalString(amountMinor, normalizedCurrency, true)} ${normalizedCurrency}`.trim();
	}
}
