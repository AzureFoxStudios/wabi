/**
 * Formulas and their right results. The tests run all of them, and scripts/sheet-answers.ts lets
 * LibreOffice work out the same ones and lists where it says something else. Excel's way is Wabi's way:
 * where LibreOffice is known to differ, `libreOffice` holds its answer and `because` the reason.
 *
 * Nobody here has Excel. Its side comes from Microsoft's descriptions of the functions: not tried.
 *
 * `cells` is what somebody types; the formulas stand in column Z of the same sheet.
 */
export type Answer = string | number | boolean;
export interface Row { formula: string; is: Answer; libreOffice?: Answer; because?: string }
export interface Group { name: string; cells?: Record<string, string>; rows: Row[] }

const rows = (...list: ([string, Answer] | [string, Answer, Answer, string])[]): Row[] =>
	list.map(([formula, is, libreOffice, because]) => (because === undefined ? { formula, is } : { formula, is, libreOffice, because }));

export const ANSWERS: Group[] = [
	{
		name: 'Order of operations',
		cells: { A1: '3', A2: '-3', B1: '10' },
		rows: rows(
			['=1+2*3', 7], ['=(1+2)*3', 9], ['=10-4-3', 3], ['=100/10/5', 2], ['=2*3^2', 18],
			['=-2^2', 4], ['=0-2^2', -4], ['=-(2^2)', -4], ['=-A1^2', 9], ['=A2^2', 9], ['=5-A1^2', -4], ['=2^-1', 0.5], ['=-2^-2', 0.25],
			['=2^3^2', 64], ['=2^(3^2)', 512], ['=2^2^2^2', 256],
			['=50%', 0.5], ['=200*10%', 20], ['=-50%', -0.5], ['=2^200%', 4], ['=10%^2', 0.01], ['=B1%', 0.1], ['=100+10%', 100.1],
			['=1+1&2+2', '24'], ['="a"&1+1', 'a2'], ['=1+1=2', true], ['=1<2=TRUE', true], ['=3-1&""="2"', true],
			['=--"5"', 5], ['=-A2', 3], ['=+A1', 3], ['=+"abc"', 'abc'], ['=2*-3', -6], ['=1--1', 2]
		)
	},
	{
		name: 'Empty cells',
		cells: { B1: '0', B2: "'", B3: '=""', B4: 'FALSE', C1: '5' },
		rows: rows(
			['=A1=""', true], ['=A1=0', true], ['=A1=FALSE', true], ['=A1=A2', true], ['=A1<>""', false], ['=A1<>0', false],
			['=A1<1', true], ['=A1>-1', true], ['=A1<"a"', true], ['=""=0', false], ['=B3=""', true], ['=B3=0', false], ['=B1=""', false],
			['=A1', 0], ['=A1+5', 5], ['=A1&"x"', 'x'], ['=IF(A1="","empty","filled")', 'empty'], ['=IF(A1=0,"zero","more")', 'zero'], ['=IF(A1,1,2)', 2],
			['=IF(B3="","empty","filled")', 'empty'], ['=ISBLANK(A1)', true], ['=ISBLANK(B3)', false], ['=ISNUMBER(A1)', false], ['=LEN(A1)', 0],
			['=A1*C1', 0], ['=C1/A1', '#DIV/0!'], ['=B3+1', '#VALUE!'], ['=IF(TRUE,A1)', 0], ['=NOT(A1)', true]
		)
	},
	{
		name: 'Numbers the way people write them',
		cells: {
			A1: '1,200.00', A2: '800', A3: '1,000', B1: '50%', B2: '.5', B3: '$5', C1: '2024-02-01', C2: '2024-06-05', D1: '10', D2: '20',
			E1: '00123', E2: "'640", E3: '4000 1234 5678 9010', E4: 'Room 5'
		},
		rows: rows(
			['=SUM(A1:A3)', 3000], ['=COUNTIF(A1:A3,">500")', 3], ['=SUMIF(A1:A3,">900")', 2200], ['=A1>5000', false], ['=A1>A2', true], ['=MAX(A1:A3)', 1200],
			['=A1=1200', true], ['=MATCH(1000,A1:A3,0)', 3], ['=RANK(A3,A1:A3)', 2], ['=ISNUMBER(A1)', true],
			['=B1=B2', true], ['=IF(B1>0.6,"over","fine")', 'fine'], ['=B1*D2', 10], ['=B3+1', 6], ['=SUM(B1:B3)', 6],
			['=IF(C1<TODAY(),"overdue","ok")', 'overdue'], ['=C2-C1', 125], ['=SUMIF(C1:C2,">=2024-03-01",D1:D2)', 20], ['=COUNTIF(C1:C2,"<2024-03-01")', 1], ['=MONTH(C2)', 6],
			['=ISTEXT(E1)', true], ['=LEN(E1)', 5], ['=ISTEXT(E2)', true], ['=E2>1000', true], ['=ISTEXT(E3)', true], ['=SUM(E1:E4)', 0]
		)
	},
	{
		name: 'Comparing',
		cells: { A1: 'Apple', A2: 'apple', A3: 'Banana', A4: '10', A5: '9', A6: 'TRUE', A7: 'ไทย', A8: 'ไทย' },
		rows: rows(
			['=A1=A2', true], ['=A1<>A2', false], ['="ABC"="abc"', true], ['=A1<A3', true], ['="b">"A"', true], ['="B">"a"', true], ['="a"<"b"', true],
			['=A4>A5', true], ['="10"<"9"', true], ['=10<"9"', true], ['="a">1000', true], ['=TRUE>"zzz"', true, false, 'Excel puts yes/no behind every text'], ['=TRUE>1', true, false, 'For LibreOffice a yes/no is a number'], ['=TRUE=1', false, true, 'For LibreOffice a yes/no is a number'], ['="5"=5', false],
			['=A7=A8', true], ['=A7<>A1', true], ['="É"="é"', true], ['="e"="é"', false], ['=EXACT("a","A")', false], ['=EXACT("a","a")', true]
		)
	},
	{
		name: 'Tiny leftovers',
		cells: { A1: '0.1', A2: '0.2', A3: '0.3', B1: '1.1', B2: '1.2', B3: '1.3' },
		rows: rows(
			['=0.1+0.2=0.3', true], ['=A1+A2=A3', true], ['=0.1+0.2>0.3', false], ['=0.1+0.2<=0.3', true], ['=0.1+0.2<>0.3', false],
			['=1-0.9-0.1', 0], ['=1-0.9=0.1', true], ['=A1+A2-A3', 0], ['=1.1*3=3.3', true], ['=SUM(A1:A2)=A3', true],
			['=4.35*100=435', true], ['=1.4-1.3=0.1', false, true, 'LibreOffice forgives the 16th digit after a subtraction; Excel compares 15'],
			['=ROUND(1.005,2)', 1.01], ['=ROUND(2.675,2)', 2.68], ['=ROUND(1.45,1)', 1.5],
			['=ROUND(-2.5,0)', -3], ['=ROUND(2.5,0)', 3], ['=ROUND(1234.567,-2)', 1200], ['=ROUND(1250,-2)', 1300], ['=ROUND(1.15,1)', 1.2], ['=ROUND(8.325,2)', 8.33],
			['=ROUNDUP(1.1*3,1)', 3.3], ['=ROUNDUP(-3.2,0)', -4], ['=ROUNDDOWN(-3.99,1)', -3.9],
		)
	},
	{
		// Wabi gives what somebody expects who works it out on paper. What Excel says here isn't known: it may
		// show a leftover (0.1 for the first) or find nothing.
		name: 'Tiny leftovers, Excel not known',
		cells: { A1: '0.1', A2: '0.2', A3: '0.3' },
		rows: rows(['=MOD(0.3,0.1)', 0], ['=MOD(1,0.1)', 0], ['=SUM(0.1,0.2,-0.3)', 0], ['=MATCH(0.1+0.2,A1:A3,0)', 3], ['=COUNTIF(A1:A3,0.1+0.2)', 1],
			['=INT((0.1+0.7)*10)', 8], ['=ROUNDDOWN(2.3*100,0)', 230], ['=CEILING(0.3,0.1)', 0.3], ['=FLOOR(0.7,0.1)', 0.7])
	},
	{
		name: 'Numbers and text',
		cells: { A1: "'5", A2: "'12%", A3: "'1,234.5", A4: 'abc', A5: 'TRUE' },
		rows: rows(
			['=A1+1', 6], ['="5"*"4"', 20], ['=A4+1', '#VALUE!'], ['=A5+1', 2], ['=TRUE+TRUE', 2], ['=""+1', '#VALUE!'],
			['=A2*100', 12], ['=A3*2', 2469],
			['=VALUE("12.5")', 12.5], ['=VALUE("50%")', 0.5], ['=VALUE("1,234.5")', 1234.5], ['=VALUE("abc")', '#VALUE!'],
			['=1/3&""', '0.333333333333333'], ['=0.1+0.2&""', '0.3'], ['=TRUE&""', 'TRUE', '1', 'For LibreOffice a yes/no is a number'], ['=1000000&""', '1000000'], ['=-0.5&""', '-0.5'],
			['=LEN(12.5)', 4], ['=1/0&"x"', '#DIV/0!'], ['=0^0', '#NUM!', 1, 'LibreOffice calls 0^0 one'], ['=POWER(0,0)', '#NUM!', 1, 'LibreOffice calls 0^0 one'], ['=(-8)^0.5', '#NUM!'], ['=10^400', '#NUM!'], ['=-0', 0]
		)
	},
	{
		name: 'Adding up',
		cells: { A1: '10', A2: 'x', A3: '20', A4: 'TRUE', A5: '=""', A7: "'30", A8: '0', C1: '=1/0', C2: '1' },
		rows: rows(
			['=SUM(A1:A8)', 30, 31, 'LibreOffice counts a yes/no in a cell too'], ['=SUM(A1,A3,5)', 35], ['=SUM(TRUE,2)', 3], ['=SUM("3",2)', 5, '#VALUE!', 'LibreOffice adds up no numbers in quotes'], ['=SUM("x",2)', '#VALUE!'], ['=SUM(A7)', 0], ['=SUM(A6:A6)', 0], ['=SUM(C1:C2)', '#DIV/0!'],
			['=AVERAGE(A1:A8)', 10, 7.75, 'LibreOffice counts a yes/no in a cell too'], ['=AVERAGE(A2)', '#DIV/0!'], ['=MIN(A1:A8)', 0], ['=MAX(A1:A8)', 20], ['=MAX(A2)', 0], ['=MIN(A6:A6)', 0],
			['=COUNT(A1:A8)', 3, 4, 'LibreOffice counts a yes/no in a cell too'], ['=COUNT(C1:C2)', 1], ['=COUNT(1,"2","x",TRUE)', 3], ['=COUNTA(A1:A8)', 7], ['=COUNTA(C1:C2)', 2], ['=COUNTA(A5)', 1], ['=COUNTA(A6)', 0],
			['=PRODUCT(A1,A3)', 200], ['=PRODUCT(A2)', 0], ['=MEDIAN(A1:A8)', 10, 5.5, 'LibreOffice counts a yes/no in a cell too'], ['=LARGE(A1:A8,1)', 20], ['=SMALL(A1:A8,1)', 0], ['=RANK(10,A1:A8)', 2], ['=RANK(10,A1:A8,1)', 2, 3, 'LibreOffice counts a yes/no in a cell too'],
			['=SUM(IF(A1>5,A1:A3))', 30], ['=SUM(A3:A1)', 30]
		)
	},
	{
		name: 'Yes and no',
		cells: { A1: 'TRUE', A2: 'FALSE', A3: 'x', A5: '0', A6: '7', B1: '=1/0' },
		rows: rows(
			['=AND(A1,A2)', false], ['=AND(A1,A3,A4)', true], ['=OR(A2,A3,A4)', false], ['=AND(A3:A4)', '#VALUE!'], ['=OR(A4)', '#VALUE!'], ['=OR(A5:A6)', true], ['=AND(1,2)', true], ['=AND("TRUE",1)', true, '#VALUE!', 'LibreOffice reads no words here'],
			['=AND("x",TRUE)', '#VALUE!'], ['=AND(FALSE,B1)', '#DIV/0!'], ['=NOT(0)', true], ['=NOT("x")', '#VALUE!'], ['=XOR(TRUE,TRUE)', false], ['=XOR(A1:A4)', true],
			['=IF(A3,1,2)', '#VALUE!'], ['=IF("",1,2)', '#VALUE!'], ['=IF("TRUE",1,2)', 1], ['=IF(A6,1,2)', 1], ['=IF(FALSE,1)', false], ['=IF(TRUE,1,B1)', 1], ['=IF(B1,1,2)', '#DIV/0!'],
			['=IFERROR(B1,"no")', 'no'], ['=IFERROR(5,"no")', 5], ['=IFERROR(A4,"no")', 0], ['=IFNA(B1,"no")', '#DIV/0!'], ['=IFS(A2,1,A1,2)', 2], ['=IFS(A2,1)', '#N/A'],
			['=SWITCH(2,1,"a",2,"b")', 'b'], ['=SWITCH("B","a",1,"b",2)', 2], ['=SWITCH(3,1,"a","other")', 'other'], ['=SWITCH(3,1,"a")', '#N/A'],
			['=ISERROR(B1)', true], ['=ISNA(B1)', false], ['=ISTEXT(A3)', true], ['=ISNUMBER(A6)', true], ['=ISNUMBER("5")', false]
		)
	},
	{
		name: 'Conditions with numbers',
		cells: { A1: '1', A2: '5', A3: '9', A4: 'x', A6: "'5", A7: '=""', A8: '0', B1: '10', B2: '20', B3: '30', B4: '40', B5: '50', B6: 'y', B7: '70', B8: '80' },
		rows: rows(
			['=COUNTIF(A1:A8,"<5")', 2], ['=COUNTIF(A1:A8,"<=5")', 3], ['=COUNTIF(A1:A8,">0")', 3], ['=COUNTIF(A1:A8,">=0")', 4], ['=COUNTIF(A1:A8,5)', 2, 1, 'Excel finds a number that is written as text too'], ['=COUNTIF(A1:A8,"5")', 2], ['=COUNTIF(A1:A8,"=5")', 2],
			['=COUNTIF(A1:A8,"<>5")', 6], ['=COUNTIF(A1:A8,0)', 1], ['=COUNTIF(A1:A8,"="&0)', 1], ['=COUNTIF(A1:A8,"<"&A2)', 2], ['=COUNTIF(A1:A8,A5)', 1],
			['=SUMIF(A1:A8,">1",B1:B8)', 50], ['=SUMIF(A1:A8,">1")', 14], ['=SUMIF(A1:A8,"x",B1:B8)', 40], ['=SUMIF(A1:A8,5,B1:B8)', 20], ['=SUMIF(A1:A8,">1",B1)', 50], ['=SUMIF(A1:A3,">1",B2:B8)', 70],
			['=AVERAGEIF(A1:A8,">1",B1:B8)', 25], ['=AVERAGEIF(A1:A8,">1")', 7], ['=AVERAGEIF(A1:A8,">100")', '#DIV/0!'],
			['=COUNTIFS(A1:A8,">0",B1:B8,">10")', 2], ['=SUMIFS(B1:B8,A1:A8,">0",A1:A8,"<9")', 30], ['=SUMIFS(B1:B8,A1:A8,">0")', 60], ['=SUMIFS(B1:B7,A1:A8,">0")', '#VALUE!'],
			['=AVERAGEIFS(B1:B8,A1:A8,">=5")', 25], ['=MAXIFS(B1:B8,A1:A8,"<9")', 80], ['=MINIFS(B1:B8,A1:A8,"<9")', 10], ['=MAXIFS(B1:B8,A1:A8,"<-9")', 0]
		)
	},
	{
		name: 'Conditions with text',
		cells: { A1: 'Apple', A2: 'apple pie', A3: 'Pineapple', A4: 'pear', A6: '=""', A7: 'a*b', A8: '7', B1: '1', B2: '2', B3: '4', B4: '8', B5: '16', B6: '32', B7: '64', B8: '128', C2: '=1/0', C3: 'ok' },
		rows: rows(
			['=COUNTIF(A1:A8,"apple")', 1], ['=COUNTIF(A1:A8,"APPLE")', 1], ['=COUNTIF(A1:A8,"App*")', 2], ['=COUNTIF(A1:A8,"*apple")', 2], ['=COUNTIF(A1:A8,"*apple*")', 3], ['=COUNTIF(A1:A8,"p??r")', 1], ['=COUNTIF(A1:A8,"a~*b")', 1], ['=COUNTIF(A1:A8,"*")', 6, 7, 'LibreOffice finds the number too; in Excel * is for text'],
			['=COUNTIF(A1:A8,"<>apple")', 7], ['=COUNTIF(A1:A8,"<>App*")', 6], ['=COUNTIF(A1:A8,"")', 2], ['=COUNTIF(A1:A8,"=")', 1], ['=COUNTIF(A1:A8,"<>")', 7],
			['=COUNTIF(A1:A4,">b")', 2], ['=COUNTIF(A1:A4,"<=apple")', 1],
			['=SUMIF(A1:A8,"App*",B1:B8)', 3], ['=SUMIF(A1:A8,"<>App*",B1:B8)', 252], ['=SUMIF(A1:A8,"",B1:B8)', 48], ['=SUMIFS(B1:B8,A1:A8,"*pple*",B1:B8,">1")', 6], ['=COUNTIFS(A1:A8,"*apple*",A1:A8,"<>*pie")', 2],
			['=COUNTIF(C2:C3,"#DIV/0!")', 1], ['=COUNTIF(C2:C3,"ok")', 1], ['=COUNTIF(C2:C3,"<>ok")', 1]
		)
	},
	{
		name: 'Looking things up',
		cells: {
			A1: 'Anna', A2: 'ben', A3: 'Cleo', A4: 'Dan', B1: '10', B2: '20', B3: '30', C1: '1', C2: '2', C3: '3', C4: '4', D1: '0', D2: '50', D3: '75', D4: '90', E1: 'F', E2: 'C', E3: 'B', E4: 'A',
			F1: '=1/0', F2: 'Ben', F3: "'5", F4: '5'
		},
		rows: rows(
			['=VLOOKUP("Ben",A1:C4,2,FALSE)', 20], ['=VLOOKUP("cleo",A1:C4,3,FALSE)', 3], ['=VLOOKUP("Dan",A1:C4,2,FALSE)', 0], ['=VLOOKUP("Dan",A1:C4,2,FALSE)=""', true], ['=VLOOKUP("Eve",A1:C4,2,FALSE)', '#N/A'], ['=VLOOKUP("C*",A1:C4,2,FALSE)', 30],
			['=VLOOKUP("Ben",A1:C4,4,FALSE)', '#REF!', '#VALUE!', 'LibreOffice writes its own errors into the file as #VALUE!'], ['=VLOOKUP("Ben",A1:C4,0,FALSE)', '#VALUE!'], ['=VLOOKUP(80,D1:E4,2)', 'B'], ['=VLOOKUP(50,D1:E4,2,TRUE)', 'C'], ['=VLOOKUP(-1,D1:E4,2)', '#N/A'], ['=VLOOKUP(500,D1:E4,2)', 'A'],
			['=MATCH("BEN",A1:A4,0)', 2], ['=MATCH(80,D1:D4,1)', 3], ['=MATCH(80,D1:D4)', 3], ['=MATCH(7,C1:C4,0)', '#N/A'], ['=MATCH("Ben",F1:F4,0)', 2], ['=MATCH(5,F1:F4,0)', 4], ['=MATCH("5",F1:F4,0)', 3],
			['=INDEX(A1:C4,2,3)', 2], ['=INDEX(A1:A4,3)', 'Cleo'], ['=INDEX(A1:C1,2)', 10], ['=INDEX(A1:C4,5,1)', '#REF!'], ['=SUM(INDEX(A1:C4,0,3))', 10], ['=SUM(INDEX(A1:C4,2,0))', 22], ['=INDEX(B1:B4,MATCH("cleo",A1:A4,0))', 30],
			['=XLOOKUP("Ben",A1:A4,B1:B4)', 20], ['=XLOOKUP("Eve",A1:A4,B1:B4,"nobody")', 'nobody'], ['=XLOOKUP(80,D1:D4,E1:E4,"",-1)', 'B'], ['=XLOOKUP(80,D1:D4,E1:E4,"",1)', 'A'], ['=XLOOKUP("D*",A1:A4,C1:C4,"",2)', 4], ['=XLOOKUP("Eve",A1:A4,B1:B4)', '#N/A'],
			['=HLOOKUP("Anna",A1:C4,2,FALSE)', 'ben'], ['=ROWS(A1:C4)', 4], ['=COLUMNS(A1:C4)', 3], ['=ROW(B3)', 3], ['=COLUMN(B3)', 2]
		)
	},
	{
		name: 'Text',
		cells: { A1: 'Hello World', A2: '  too   many  ', A3: 'ภาษาไทย' },
		rows: rows(
			['=LEFT(A1,5)', 'Hello'], ['=RIGHT(A1,5)', 'World'], ['=MID(A1,7,3)', 'Wor'], ['=LEN(A1)', 11], ['=LEN(A3)', 7], ['=UPPER(A1)', 'HELLO WORLD'], ['=LOWER(A1)', 'hello world'], ['=PROPER("jOHN o\'neil-smith")', "John O'Neil-Smith"], ['=TRIM(A2)', 'too many'],
			['=FIND("o",A1)', 5], ['=FIND("o",A1,6)', 8], ['=FIND("O",A1)', '#VALUE!'], ['=SEARCH("O",A1)', 5], ['=SEARCH("w*d",A1)', 7], ['=SUBSTITUTE(A1,"o","0")', 'Hell0 W0rld'], ['=SUBSTITUTE(A1,"o","0",2)', 'Hello W0rld'], ['=SUBSTITUTE("aaaa","aa","b",2)', 'aab'], ['=REPT("ab",3)', 'ababab'],
			['=CONCAT(A1,"!",1,TRUE)', 'Hello World!1TRUE', 'Hello World!11', 'For LibreOffice a yes/no is a number'], ['=TEXTJOIN(", ",TRUE,"a","","b")', 'a, b'], ['=TEXTJOIN(", ",FALSE,"a","","b")', 'a, , b'],
			['=TEXT(1234.5,"#,##0.00")', '1,234.50'], ['=TEXT(0.256,"0%")', '26%'], ['=TEXT(5,"000")', '005'], ['=TEXT(-1234.5,"#,##0")', '-1,235'], ['=TEXT(1.005,"0.00")', '1.01'], ['=TEXT(45292,"yyyy-mm-dd")', '2024-01-01'], ['=TEXT(45292,"dd/mm/yyyy")', '01/01/2024']
		)
	},
	{
		name: 'Dates and other numbers',
		rows: rows(
			['=DATE(2024,2,29)', 45351], ['=DATE(2024,13,1)', 45658], ['=DATE(2024,3,0)', 45351], ['=YEAR(45351)', 2024], ['=MONTH(45351)', 2], ['=DAY(45351)', 29], ['=WEEKDAY(45351)', 5], ['=WEEKDAY(45351,2)', 4],
			['=EDATE(DATE(2024,1,31),1)', 45351], ['=EOMONTH(DATE(2024,2,1),0)', 45351], ['=DATEDIF(DATE(2020,2,29),DATE(2024,2,28),"Y")', 3], ['=DATEDIF(DATE(2024,1,15),DATE(2024,3,14),"M")', 1], ['=DATE(2024,3,1)-DATE(2024,2,1)', 29],
			['=MOD(10,3)', 1], ['=MOD(-3,2)', 1], ['=MOD(3,-2)', -1], ['=MOD(5,0)', '#DIV/0!'], ['=INT(-3.1)', -4], ['=ABS(-5)', 5], ['=SIGN(-4)', -1], ['=SQRT(16)', 4], ['=SQRT(-1)', '#NUM!', '#VALUE!', 'LibreOffice writes its own errors into the file as #VALUE!'], ['=POWER(2,10)', 1024],
			['=CEILING(2.5,1)', 3], ['=FLOOR(2.5,1)', 2], ['=CEILING(-2.5,-2)', -4], ['=CEILING(2.5,-1)', '#NUM!', '#VALUE!', 'LibreOffice writes its own errors into the file as #VALUE!'], ['=STDEV(2,4,4,4,5,5,7,9)', 2.13808993529940], ['=MODE(1,2,2,3,3)', 2], ['=MODE(1,2,3)', '#N/A', '#VALUE!', 'LibreOffice writes its own errors into the file as #VALUE!']
		)
	}
];
