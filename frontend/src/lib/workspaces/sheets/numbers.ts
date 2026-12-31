/** Numbers the way people read them. Computers keep 0.1+0.2 as 0.30000000000000004; a sheet must not. */

/** Two numbers this close (relative to their size) differ only because computers count in halves. */
export const TINY = 2 ** -50;

/** The number people see: 15 digits, as in Excel. 0.1+0.2 is 0.3 here. */
export const seen = (x: number) => Number(x.toPrecision(15));

export function sameNumber(a: number, b: number) {
	if (a === b) return true;
	if (Number.isInteger(a) && Number.isInteger(b)) return false;
	return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * TINY || seen(a) === seen(b);
}

/** Moves the decimal point without calculating, so 1.005 becomes 100.5 and not 100.49999999999999. */
export function movePoint(x: number, places: number) {
	const [digits, exponent = '0'] = String(x).split('e');
	return Number(`${digits}e${Number(exponent) + places}`);
}

/** ROUND, ROUNDUP and ROUNDDOWN: halves go away from zero, on the number people see. */
export function roundTo(x: number, digits: number, how: 'nearest' | 'up' | 'down') {
	const places = Math.trunc(digits);
	const moved = movePoint(seen(Math.abs(x)), places);
	if (!Number.isFinite(moved)) return x;
	const whole = how === 'nearest' ? Math.round(moved) : how === 'up' ? Math.ceil(moved) : Math.floor(moved);
	return Math.sign(x) * movePoint(whole, -places);
}

/** A number as text: up to 15 digits, very large and very small ones as 1E+21 and 1E-07. */
export function numberText(x: number) {
	const text = String(Number.isInteger(x) ? x : seen(x));
	const m = /^(.*)e([+-])(\d+)$/.exec(text);
	return m ? `${m[1]}E${m[2]}${m[3].padStart(2, '0')}` : text;
}
