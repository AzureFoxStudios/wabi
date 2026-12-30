// A household budget as an Excel file, written by LibreOffice: days, money, percent, a time, column widths, a joined
// title, colors, a color rule, a note, and a function Wabi doesn't know. The file lies in scripts/fixtures; after a
// change here, make it again on a computer with LibreOffice:
//
//     node scripts/household-file.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOUSEHOLD = fileURLToPath(new URL('./fixtures/household.xlsx', import.meta.url));

/** LibreOffice writes `file` in another format into `folder`. */
export function convert(file, to, folder) {
	const profile = mkdtempSync(join(tmpdir(), 'office-profile-'));
	try { execFileSync('soffice', [`-env:UserInstallation=file://${profile}`, '--headless', '--convert-to', to, '--outdir', folder, file], { stdio: 'pipe', timeout: 120_000 }); }
	finally { rmSync(profile, { recursive: true, force: true }); }
}

const text = (value, style = '', extra = '') => `<table:table-cell office:value-type="string"${style && ` table:style-name="${style}"`}${extra}><text:p>${value}</text:p></table:table-cell>`;
const number = (value, style = '', formula = '') => `<table:table-cell office:value-type="float" office:value="${value}"${style && ` table:style-name="${style}"`}${formula && ` table:formula="of:=${formula}"`}/>`;
const day = (value) => `<table:table-cell office:value-type="date" office:date-value="${value}" table:style-name="day"/>`;
const none = (count = 1) => `<table:table-cell table:number-columns-repeated="${count}"/>`;
const row = (...cells) => `<table:table-row>${cells.join('')}</table:table-row>`;
const width = (name) => `<table:table-column table:style-name="${name}"/>`;
const spent = [['2026-12-01', 'Rent', 640], ['2026-12-05', 'Food', 215.4], ['2026-12-12', 'Bus', 38], ['2026-12-30', 'Phone', 19.99]];

const SOURCE = `<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" xmlns:calcext="urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
<office:styles><style:style style:name="Default" style:family="table-cell"/><style:style style:name="Much" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#ffc7ce"/><style:text-properties fo:color="#9c0006"/></style:style></office:styles>
<office:automatic-styles>
<number:date-style style:name="n-day" number:automatic-order="false"><number:day number:style="long"/><number:text>/</number:text><number:month number:style="long"/><number:text>/</number:text><number:year number:style="long"/></number:date-style>
<number:currency-style style:name="n-dollar"><number:currency-symbol number:language="en" number:country="US">$</number:currency-symbol><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:currency-style>
<number:currency-style style:name="n-baht"><number:currency-symbol number:language="th" number:country="TH">฿</number:currency-symbol><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:currency-style>
<number:percentage-style style:name="n-share"><number:number number:decimal-places="1" number:min-decimal-places="1" number:min-integer-digits="1"/><number:text>%</number:text></number:percentage-style>
<number:time-style style:name="n-time"><number:hours number:style="long"/><number:text>:</number:text><number:minutes number:style="long"/></number:time-style>
<style:style style:name="narrow" style:family="table-column"><style:table-column-properties style:column-width="1.0in"/></style:style>
<style:style style:name="wide" style:family="table-column"><style:table-column-properties style:column-width="2.2in"/></style:style>
<style:style style:name="title" style:family="table-cell"><style:table-cell-properties fo:background-color="#1f4e79"/><style:paragraph-properties fo:text-align="center"/><style:text-properties fo:font-weight="bold" fo:color="#ffffff"/></style:style>
<style:style style:name="head" style:family="table-cell"><style:table-cell-properties fo:border="0.5pt solid #000000"/><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="day" style:family="table-cell" style:data-style-name="n-day"/>
<style:style style:name="dollar" style:family="table-cell" style:data-style-name="n-dollar"><style:map style:condition="cell-content()&gt;500" style:apply-style-name="Much" style:base-cell-address="Household.C3"/></style:style>
<style:style style:name="total" style:family="table-cell" style:data-style-name="n-dollar"><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="baht" style:family="table-cell" style:data-style-name="n-baht"/>
<style:style style:name="share" style:family="table-cell" style:data-style-name="n-share"/>
<style:style style:name="time" style:family="table-cell" style:data-style-name="n-time"/>
</office:automatic-styles>
<office:body><office:spreadsheet>
<table:table table:name="Household">${width('narrow')}${width('wide')}${width('narrow')}${width('narrow')}${width('wide')}
${row(text('Household, December', 'title', ' table:number-columns-spanned="4" table:number-rows-spanned="1"'), '<table:covered-table-cell table:number-columns-repeated="3"/>')}
${row(text('Day', 'head'), text('What for', 'head'), text('Amount', 'head'), text('Share', 'head'))}
${spent.map(([date, what, amount], index) => row(day(date), text(what), number(amount, 'dollar'), number(amount / 913.39, 'share', `[.C${index + 3}]/[.C$7]`))).join('\n')}
${row(none(), text('Total', 'head'), number(913.39, 'total', 'SUM([.C3:.C6])'), number(1, 'share', 'SUM([.D3:.D6])'), `<table:table-cell office:value-type="string" table:formula="of:=COM.MICROSOFT.BAHTTEXT([.C7])"/>`)}
${row(none(), text('Next talk about it at'), `<table:table-cell office:value-type="time" office:time-value="PT12H30M00S" table:style-name="time"><office:annotation><text:p>after lunch</text:p></office:annotation></table:table-cell>`)}
</table:table>
<table:table table:name="In baht">${width('wide')}${width('narrow')}
${row(text('One dollar is'), number(32.5, 'baht'))}
${row(text('All of it'), number(29685.175, 'baht', '[$Household.C7]*[.B1]'))}
</table:table>
</office:spreadsheet></office:body></office:document>`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const folder = mkdtempSync(join(tmpdir(), 'household-'));
	try {
		writeFileSync(join(folder, 'household.fods'), SOURCE);
		convert(join(folder, 'household.fods'), 'xlsx:Calc MS Excel 2007 XML', folder);
		mkdirSync(dirname(HOUSEHOLD), { recursive: true });
		copyFileSync(join(folder, 'household.xlsx'), HOUSEHOLD);
	} finally { rmSync(folder, { recursive: true, force: true }); }
}
