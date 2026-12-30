/**
 * Formulas on their way in from an Excel file and out into one.
 *
 * In: a file can name cells ("Budget") or columns of a table ("Costs[Amount]"). Wabi has neither, so
 * they are written out as the cells they stand for.
 *
 * Out: a formula leaves as a formula only if it is made of functions known to calculate and nothing
 * else. One that reaches the internet or another program would send the numbers away as soon as
 * somebody opens the file, so it leaves as text, whoever put it into the spreadsheet.
 */
import { EACH } from './calculate';
import { FORMULA_FUNCTIONS, columnName, renderFormula, type CellVersion, type Expr, type WorkbookSnapshot } from './formula';

/**
 * Functions Wabi doesn't calculate and Excel does, all of them inside the file. A new name is only added
 * after a look at what the function does: nothing that fetches, starts or links belongs here. INDIRECT is
 * missing on purpose: it can make a link out of text, and LibreOffice follows one to the internet.
 */
export const HARMLESS = new Set(`ACCRINT ACCRINTM ACOS ACOSH ACOT ACOTH ADDRESS AGGREGATE AMORDEGRC AMORLINC ARABIC AREAS ARRAYTOTEXT ASC ASIN ASINH ATAN ATAN2 ATANH AVEDEV AVERAGEA
	BAHTTEXT BASE BESSELI BESSELJ BESSELK BESSELY BETA.DIST BETA.INV BETADIST BETAINV BIN2DEC BIN2HEX BIN2OCT BINOM.DIST BINOM.DIST.RANGE BINOM.INV BINOMDIST BITAND BITLSHIFT BITOR BITRSHIFT BITXOR
	BYCOL BYROW CEILING.MATH CEILING.PRECISE CHIDIST CHIINV CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHITEST CHOOSECOLS CHOOSEROWS COMBIN COMBINA COMPLEX CONFIDENCE CONFIDENCE.NORM CONFIDENCE.T
	CONVERT CORREL COSH COT COTH COUPDAYBS COUPDAYS COUPDAYSNC COUPNCD COUPNUM COUPPCD COVAR COVARIANCE.P COVARIANCE.S CRITBINOM CSC CSCH CUMIPMT CUMPRINC
	DAVERAGE DAYS360 DB DBCS DCOUNT DCOUNTA DDB DEC2BIN DEC2HEX DEC2OCT DECIMAL DELTA DEVSQ DGET DISC DMAX DMIN DOLLAR DOLLARDE DOLLARFR DPRODUCT DROP DSTDEV DSTDEVP DSUM DURATION DVAR DVARP
	EFFECT ENCODEURL ERF ERF.PRECISE ERFC ERFC.PRECISE ERROR.TYPE EXPAND EXPON.DIST EXPONDIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FACTDOUBLE FDIST FINV FISHER FISHERINV FIXED FLOOR.MATH FLOOR.PRECISE
	FORECAST FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT FREQUENCY FTEST FVSCHEDULE GAMMA GAMMA.DIST GAMMA.INV GAMMADIST GAMMAINV GAMMALN GAMMALN.PRECISE GAUSS
	GEOMEAN GESTEP GETPIVOTDATA GROUPBY GROWTH HARMEAN HEX2BIN HEX2DEC HEX2OCT HSTACK HYPGEOM.DIST HYPGEOMDIST IMABS IMAGINARY IMARGUMENT IMCONJUGATE IMCOS IMCOSH IMCOT IMCSC IMCSCH IMDIV IMEXP IMLN IMLOG10 IMLOG2
	IMPOWER IMPRODUCT IMREAL IMSEC IMSECH IMSIN IMSINH IMSQRT IMSUB IMSUM IMTAN INTERCEPT INTRATE IPMT IRR ISFORMULA ISO.CEILING ISOMITTED ISPMT ISREF JIS KURT LAMBDA LEFTB LENB LET LINEST LOGEST LOGINV
	LOGNORM.DIST LOGNORM.INV LOGNORMDIST MAKEARRAY MAP MAXA MDETERM MDURATION MIDB MINA MINVERSE MIRR MMULT MODE.MULT MULTINOMIAL MUNIT NEGBINOM.DIST NEGBINOMDIST NETWORKDAYS.INTL NOMINAL NORM.DIST NORM.INV
	NORM.S.DIST NORM.S.INV NORMDIST NORMINV NORMSDIST NORMSINV NUMBERVALUE OCT2BIN OCT2DEC OCT2HEX ODDFPRICE ODDFYIELD ODDLPRICE ODDLYIELD PDURATION PEARSON PERCENTILE.EXC PERCENTOF PERCENTRANK PERCENTRANK.EXC
	PERCENTRANK.INC PERMUT PERMUTATIONA PHI PHONETIC PIVOTBY POISSON POISSON.DIST PPMT PRICE PRICEDISC PRICEMAT PROB QUARTILE.EXC QUOTIENT RANDARRAY RANK.AVG RATE RECEIVED REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST
	REPLACEB RIGHTB ROMAN RRI RSQ SCAN SEARCHB SEC SECH SERIESSUM SHEET SHEETS SINGLE SINH SKEW SKEW.P SLN SLOPE SQRTPI STANDARDIZE STDEVA STDEVPA STEYX SYD T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TAKE TANH
	TBILLEQ TBILLPRICE TBILLYIELD TDIST TEXTAFTER TEXTBEFORE TEXTSPLIT TINV TOCOL TOROW TREND TRIMMEAN TRIMRANGE TTEST TYPE UNICODE USDOLLAR VALUETOTEXT VARA VARPA VDB VSTACK WEIBULL WEIBULL.DIST WORKDAY.INTL WRAPCOLS WRAPROWS
	XIRR XMATCH XNPV YEARFRAC YIELD YIELDDISC YIELDMAT Z.TEST ZTEST`.split(/\s+/));
/** Functions younger than the file format: the file writes them with a prefix. */
const YOUNG = new Set(`AGGREGATE ACOT ACOTH ARABIC ARRAYTOTEXT BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR BYCOL BYROW CEILING.MATH CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT
	CHISQ.TEST CHOOSECOLS CHOOSEROWS COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL DROP ENCODEURL ERF.PRECISE ERFC.PRECISE EXPAND EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT
	F.TEST FLOOR.MATH FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS GROUPBY HSTACK HYPGEOM.DIST IFNA IFS IMCOSH IMCOT IMCSC
	IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAKEARRAY MAP MAXIFS MINIFS MODE.MULT MODE.SNGL MUNIT NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE
	PDURATION PERCENTILE.EXC PERCENTILE.INC PERCENTOF PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI PIVOTBY POISSON.DIST QUARTILE.EXC QUARTILE.INC RANDARRAY RANK.AVG RANK.EQ REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST RRI SCAN SEC SECH
	SEQUENCE SHEET SHEETS SINGLE SKEW.P SORTBY STDEV.P STDEV.S SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TAKE TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TOCOL TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VAR.P VAR.S
	VSTACK WEIBULL.DIST WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR Z.TEST`.split(/\s+/));
/** These two carry a second one. */
const YOUNGEST = new Set(['FILTER', 'SORT']);
/** Young functions an OpenDocument file calls by the plain name; the others carry their maker. */
const OPEN = new Set(`ACOT ACOTH ARABIC BASE BINOM.DIST.RANGE BITAND BITLSHIFT BITOR BITRSHIFT BITXOR COMBINA COT COTH CSC CSCH DAYS DECIMAL FORMULATEXT GAMMA GAUSS IFNA IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA ISOWEEKNUM MUNIT NUMBERVALUE
	PDURATION PERMUTATIONA PHI RRI SEC SECH SHEET SHEETS SKEW.P UNICHAR UNICODE XOR`.split(/\s+/));
/** Old in Excel, and still its maker's in an OpenDocument file. */
const MAKERS = new Set(['BAHTTEXT', 'CEILING.PRECISE', 'FLOOR.PRECISE', 'ISO.CEILING', 'NETWORKDAYS.INTL', 'WORKDAY.INTL']);
const inFile = (name: string, format: string) => (format === 'ods' ? ((YOUNG.has(name) && !OPEN.has(name)) || YOUNGEST.has(name) || MAKERS.has(name) ? `COM.MICROSOFT.${name}` : name === 'FORMULATEXT' ? 'FORMULA' : name) : YOUNGEST.has(name) ? `_xlfn._xlws.${name}` : YOUNG.has(name) ? `_xlfn.${name}` : name);

/* ---- In ---- */

export interface Table { sheet: string; top: number; left: number; bottom: number; columns: string[]; heads: number; totals: number }
/** What the names of a file stand for, in capitals. `local`: names of one sheet, which go first there. */
export interface Names { all: Map<string, string>; local: Map<string, Map<string, string>>; tables: Map<string, Table> }
const quoted = (sheet: string) => `'${sheet.replaceAll("'", "''")}'`;
const PLACE = /^(?:'(?:[^']|'')+'|[^\s'!()[\]:;,"]+)!(?:\$[A-Z]{1,3}\$\d+(?::\$[A-Z]{1,3}\$\d+)?|\$[A-Z]{1,3}:\$[A-Z]{1,3}|\$\d+:\$\d+)$/i;
/** A name can stand for cells or for a value. Everything else is left alone, also Data!B1 without its $: that means another cell wherever the name is used. */
export function nameStandsFor(text: string): string | null {
	const said = text.trim();
	if (PLACE.test(said) && !/[[\]]/.test(said)) return said;
	return /^-?\d+(?:\.\d+)?%?$/.test(said) || /^"(?:[^"]|"")*"$/.test(said) ? `(${said})` : null;
}
/** Costs[Amount], Costs[[#This Row],[Amount]], Costs[#All]: `inner` is what stands in the brackets. */
function tableCells(table: Table, inner: string, row: number): string | null {
	const text = inner.trim(), said: string[] = [];
	let across = false;
	if (text.startsWith('[')) {
		for (const part of text.matchAll(/\[((?:'.|[^[\]'])*)\]/g)) said.push(part[1].trim());
		across = /\]\s*:\s*\[/.test(text);
	} else if (text.startsWith('@')) {
		said.push('#This Row');
		if (text.length > 1) said.push(text.slice(1).replace(/^\[|\]$/g, ''));
	} else if (text) said.push(text);
	const special = said.filter((part) => part.startsWith('#')).map((part) => part.toLowerCase()), columns = said.filter((part) => !part.startsWith('#')).map((part) => part.replace(/'(.)/g, '$1').toLowerCase());
	const found = columns.map((name) => table.columns.findIndex((column) => column.toLowerCase() === name));
	if (found.includes(-1) || found.length > (across ? 2 : 1)) return null;
	const first = table.top + table.heads, last = table.bottom - table.totals;
	let from = first, to = last;
	for (const part of special) {
		if (part === '#this row') {
			if (row < first || row > last) return null;
			from = to = row;
		} else if (part === '#headers') { if (!table.heads) return null; from = Math.min(table.top, special.length > 1 ? from : table.top); to = special.length > 1 ? to : table.top; }
		else if (part === '#totals') { if (!table.totals) return null; to = table.bottom; if (special.length === 1) from = table.bottom; }
		else if (part === '#all') { from = table.top; to = table.bottom; }
		else if (part !== '#data') return null;
	}
	const left = table.left + (found.length ? Math.min(...found) : 0), right = table.left + (found.length ? Math.max(...found) : table.columns.length - 1);
	const a = `$${columnName(left)}$${from + 1}`, b = `$${columnName(right)}$${to + 1}`;
	return `${quoted(table.sheet)}!${a === b ? a : `${a}:${b}`}`;
}
/** A formula as the file writes it, in words Wabi reads. What it can't write out stays, and then the formula doesn't parse. */
export function writtenOut(formula: string, sheet: string, row: number, names: Names): string {
	let out = '', at = 0;
	const skipQuotes = (sign: string) => {
		let end = at + 1;
		while (end < formula.length && (formula[end] !== sign || formula[end + 1] === sign)) end += formula[end] === sign ? 2 : 1;
		return end + 1;
	};
	while (at < formula.length) {
		const char = formula[at];
		if (char === '"' || char === "'") {
			const end = skipQuotes(char);
			out += formula.slice(at, end);
			at = end;
			continue;
		}
		if (formula.startsWith('#N/A', at)) {
			out += 'NA()';
			at += 4;
			continue;
		}
		const word = /^[\p{L}_][\p{L}\p{M}\p{N}_.?]*/u.exec(formula.slice(at, at + 300))?.[0];
		if (!word) {
			// A number like 1E5 must not end up as a name.
			const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?/i.exec(formula.slice(at, at + 40))?.[0] ?? char;
			out += number;
			at += number.length;
			continue;
		}
		const before = formula[at - 1], after = formula[at + word.length];
		at += word.length;
		if (after === '(') out += word.replace(/^(?:_xlfn\.)?(?:_xlws\.)?/i, '');
		// Q1:Q3!B2 is the same cell on several sheets. It stays as it is, because Wabi can't read it.
		else if (after === '!') out += before === ':' ? word : quoted(word);
		else if (after === '[') {
			let depth = 0, end = at;
			do {
				if (formula[end] === "'") end++;
				else if (formula[end] === '[') depth++;
				else if (formula[end] === ']') depth--;
				end++;
			} while (depth && end < formula.length);
			const table = names.tables.get(word.toUpperCase());
			out += (table && tableCells(table, formula.slice(at + 1, end - 1), row)) ?? word + formula.slice(at, end);
			at = end;
		} else {
			const name = word.toUpperCase(), address = before === '$' || before === ':' || before === '!' || after === '$' || after === ':' || /^[A-Z]{1,3}\d+$/.test(name);
			const table = names.tables.get(name);
			out += (address ? null : names.local.get(sheet)?.get(name) ?? names.all.get(name) ?? (table && tableCells(table, '', row))) ?? word;
		}
	}
	return out;
}
/** A text or the name of a sheet, whichever begins first: each may hold the other's sign. */
const QUOTED = /"(?:[^"]|"")*"|'(?:[^']|'')*'/g;
/** The functions a formula calls, as they stand in its text. Excel reads one with a space before its bracket too. */
export const functionsNamed = (formula: string): string[] => [...formula.replace(QUOTED, ' ').matchAll(/([\p{L}_][\p{L}\p{M}\p{N}_.]*)\s*\(/gu)].map(([, name]) => name.toUpperCase());

/* ---- Out ---- */

const OPERATORS = new Set(['=', '<>', '<', '>', '<=', '>=', '&', '+', '-', '*', '/', '^']);
/** Whether every part of a stored formula is one that only calculates. Anybody may have written what is stored. */
export function onlyCalculates(expr: Expr): boolean {
	switch (expr.type) {
		case 'value': return expr.value === null || ['string', 'number', 'boolean'].includes(typeof expr.value);
		case 'ref': case 'range': return true;
		case 'unary': return ['+', '-'].includes(expr.op) && onlyCalculates(expr.value);
		case 'binary': return OPERATORS.has(expr.op) && onlyCalculates(expr.left) && onlyCalculates(expr.right);
		case 'call': return (FORMULA_FUNCTIONS.has(expr.name) || HARMLESS.has(expr.name)) && expr.args.every(onlyCalculates);
		default: return false;
	}
}
/** Work on whole ranges at once, which Excel does only where the file says so. */
const ALWAYS = new Set(['SUMPRODUCT', 'LOOKUP', 'MMULT']), GIVES_SEVERAL = new Set(['UNIQUE', 'FILTER', 'SORT', 'SORTBY', 'SEQUENCE', 'TRANSPOSE', 'RANDARRAY', 'FREQUENCY', 'MINVERSE', 'TEXTSPLIT', 'VSTACK', 'HSTACK', 'TAKE', 'DROP', 'TOCOL', 'TOROW', 'CHOOSECOLS', 'CHOOSEROWS', 'WRAPCOLS', 'WRAPROWS', 'EXPAND', 'MODE.MULT', 'LINEST', 'LOGEST', 'TREND', 'GROWTH']);
export function worksOnRanges(expr: Expr, inside = false): boolean {
	const several = (part: Expr): boolean => part.type === 'range' || (part.type === 'unary' && several(part.value)) || (part.type === 'binary' && (several(part.left) || several(part.right)))
		|| (part.type === 'call' && (GIVES_SEVERAL.has(part.name) || (['ROW', 'COLUMN'].includes(part.name) && part.args[0]?.type === 'range') || (EACH[part.name] ?? []).some((i) => part.args[i] && several(part.args[i]))));
	switch (expr.type) {
		case 'unary': return (!inside && several(expr.value)) || worksOnRanges(expr.value, inside);
		case 'binary': return (!inside && (several(expr.left) || several(expr.right))) || worksOnRanges(expr.left, inside) || worksOnRanges(expr.right, inside);
		case 'call': {
			if (GIVES_SEVERAL.has(expr.name) || (!inside && several(expr))) return true;
			const within = expr.name === 'IF' ? false : inside || ALWAYS.has(expr.name);
			return expr.args.some((part) => worksOnRanges(part, within));
		}
		default: return false;
	}
}
const renamed = (expr: Expr, format: string): Expr => {
	switch (expr.type) {
		case 'unary': return { ...expr, value: renamed(expr.value, format) };
		case 'binary': return { ...expr, left: renamed(expr.left, format), right: renamed(expr.right, format) };
		case 'call': return { ...expr, name: inFile(expr.name, format), args: expr.args.map((part) => renamed(part, format)) };
		default: return expr;
	}
};
/**
 * A formula Wabi couldn't read stays as the text of the file. It goes back as a formula if nothing in it
 * can reach outside, and only while no row or column has moved: its text wouldn't have moved along.
 */
function textOnlyCalculates(input: string, sheets: string[]): boolean {
	const known = new Set(sheets.map((name) => name.toLowerCase()));
	let fine = true;
	const rest = input.slice(1).replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'!?/g, (part) => {
		if (part.startsWith('"')) return '""';
		fine &&= part.endsWith('!') && part.slice(1, -2).replaceAll("''", "'").toLowerCase().split(':').every((name) => known.has(name));
		return '';
	}).replace(/#(?:N\/A|NULL!|DIV\/0!|VALUE!|NAME\?|NUM!)/g, '0');
	if (!fine || !/^[\p{L}\p{M}\p{N}_.$:,;()+\-*/^&=<>%{}"!@#\s]*$/u.test(rest) || /#(?!\s*(?:[),;+\-*/^&=<>%]|$))/.test(rest)) return false;
	for (const { 1: word, 2: after, index } of rest.matchAll(/([\p{L}_][\p{L}\p{M}\p{N}_.]*)\s*([(!:]?)/gu)) {
		const name = word.toUpperCase().replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, '');
		if (/^_XLPM\.[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) continue; // LET and LAMBDA name their own parts.
		if (after === '(' ? FORMULA_FUNCTIONS.has(name) || HARMLESS.has(name) : after === '!' ? known.has(word.toLowerCase()) : ['TRUE', 'FALSE'].includes(name) || /^[A-Z]{1,3}\d+$/.test(name)) continue;
		// Letters alone are a column in A:A and $A$1; anywhere else they are a name, and the names of the file are gone.
		if (/^[A-Z]{1,3}$/.test(name) && (after === ':' || /[$:]\s*$/.test(rest.slice(0, index)) || rest[index + word.length] === '$')) continue;
		if (after === ':' && known.has(word.toLowerCase())) continue; // January:March!B2
		return false;
	}
	return true;
}
/** The text of a file with the names its functions have there: writtenOut took the prefix off. */
const namedForFile = (formula: string) => formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|([\p{L}_][\p{L}\p{M}\p{N}_.]*)(?=\s*\()/gu, (all, name?: string) => (name && !/^_xlpm\./i.test(name) ? inFile(name.toUpperCase().replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, ''), 'xlsx') : all));
/** What becomes of a formula in a file: a formula again, its last result, or text that does nothing. */
export type Leaves = { formula: string; ranges: boolean } | 'result' | 'text';
export function leavesAs(version: CellVersion, book: WorkbookSnapshot, sheetId: string, format: string, moved: boolean): Leaves {
	if (version.expression) return onlyCalculates(version.expression) ? { formula: renderFormula(renamed(version.expression, format), book, sheetId).slice(1), ranges: version.expression.type === 'range' || worksOnRanges(version.expression) } : 'text';
	const known = functionsNamed(version.input).map((name) => name.replace(/^(?:_XLFN\.)?(?:_XLWS\.)?/, ''));
	if (known.some((name) => !FORMULA_FUNCTIONS.has(name) && !HARMLESS.has(name) && !name.startsWith('_XLPM.'))) return 'text';
	if (version.cached === undefined) return 'text';
	return format === 'xlsx' && !moved && textOnlyCalculates(version.input, book.sheets.map((sheet) => sheet.name)) ? { formula: namedForFile(version.input.slice(1)), ranges: false } : 'result';
}
