import {ARITY} from './formulaFunctions';
import type {CellStyle} from './model';
/** A deliberately bounded calculation contract. Unsupported expressions stay errors, never zero. */
export type Scalar=string|number|boolean|null;
export interface Ref {type:'ref';sheet:string;row:string;column:string;absoluteRow:boolean;absoluteColumn:boolean;}
/**
 * A:A and 1:1 are ranges that say `whole`: they grow with the sheet. Their corners still name the first and last
 * cell of the day they were written, so a page that knows nothing of `whole` calculates that range.
 */
export type Expr={type:'value';value:Scalar}|Ref|{type:'range';from:Ref;to:Ref;whole?:'columns'|'rows'}|{type:'unary';op:string;value:Expr}|{type:'binary';op:string;left:Expr;right:Expr}|{type:'call';name:string;args:Expr[]};
export interface Axis {id:string;position:number;removed?:boolean;}
export interface CellVersion {id:string;cell:string;input:string;parents:string[];expression?:Expr;parseError?:string;literal?:Scalar;cached?:Scalar;imported?:boolean;/** The number format that came with what was typed. Somebody else's bold may win over it in `styles`. */shows?:Pick<CellStyle,'format'|'currency'|'precision'>;}
export interface SheetSnapshot {id:string;name:string;rows:Axis[];columns:Axis[];cells:Record<string,CellVersion[]>;}
export interface WorkbookSnapshot {sheets:SheetSnapshot[];}
export class FormulaError extends Error{constructor(readonly code:string){super(code);}}
const fail=(code:string):never=>{throw new FormulaError(code);};
export const cellKey=(row:string,column:string)=>`${row}|${column}`;
export function columnName(index:number){let value=index+1,result='';while(value>0){value--;result=String.fromCharCode(65+value%26)+result;value=Math.floor(value/26);}return result;}
export function columnIndex(name:string){let value=0;for(const c of name.toUpperCase())value=value*26+c.charCodeAt(0)-64;return value-1;}
export function heads(versions:CellVersion[]){const superseded=new Set(versions.flatMap(v=>v.parents));return versions.filter(v=>!superseded.has(v.id)).sort((a,b)=>a.id.localeCompare(b.id));}
/** The functions of the first version: every server takes them in a shared sheet (sharedLimits.ts). */
export const FIRST_FUNCTIONS=['SUM','AVERAGE','MIN','MAX','COUNT','COUNTA','IF','AND','OR','ROUND','COUNTIF','SUMIF','ABS','NOT','CONCAT'];
/** Every function the calculator knows. The autocomplete catalog is tested against this set. */
export const FORMULA_FUNCTIONS=new Set(Object.keys(ARITY));
/** Merged cells of a sheet, and cells under one of them. */
export const MOST_MERGES=1000,LARGEST_MERGE=20_000;
interface Token{kind:string;text:string;}
function tokenize(input:string):Token[]{const result:Token[]=[];let at=0;while(at<input.length){const rest=input.slice(at);const space=/^\s+/.exec(rest);if(space){at+=space[0].length;continue;}let m:RegExpExecArray|null;
    if((m=/^"(?:[^"]|"")*"/.exec(rest)))result.push({kind:'string',text:m[0]});
    else if((m=/^(?:'(?:[^']|'')+'!|[\p{L}_][\p{L}\p{M}\p{N}_ ]*!|)(?:\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[1-9]\d*:\$?[1-9]\d*)(?![A-Za-z0-9_.(:$!])/u.exec(rest)))result.push({kind:'whole',text:m[0]});
    else if((m=/^(?:'(?:[^']|'')+'!|[\p{L}_][\p{L}\p{M}\p{N}_ ]*!|)\$?[A-Za-z]{1,4}\$?[1-9]\d*/u.exec(rest))&&!/^[A-Za-z0-9_(]/.test(rest.slice(m[0].length)))result.push({kind:'ref',text:m[0]});
    else if((m=/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)))result.push({kind:'number',text:m[0]});
    else if((m=/^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest)))result.push({kind:'name',text:m[0].toUpperCase()});
    else if((m=/^(?:<>|<=|>=|[+\-*/^&=<>(),:%])/.exec(rest)))result.push({kind:m[0],text:m[0]});
    else throw new FormulaError('#UNSUPPORTED!');at+=m![0].length;if(result.length>512)throw new FormulaError('#LIMIT!');
}return result;}
/**
 * How strongly an operator holds on to what stands next to it, as in Excel: everything of one strength runs
 * from left to right, powers too, and a sign belongs to its number before the power does. -2^2 is 4.
 */
const STRENGTH:Record<string,number>={'=':1,'<>':1,'<':1,'>':1,'<=':1,'>=':1,'&':2,'+':3,'-':3,'*':4,'/':4,'^':5},SIGN=6;
/**
 * `known`: the references in the order they are written, for text that is older than the rows and columns of today.
 * `also`: functions Wabi can't work out and still reads, so a formula from a file stays one and moves along with its cells.
 */
export function parseFormula(input:string,book:WorkbookSnapshot,sheetId:string,known?:Ref[],also?:ReadonlySet<string>):Expr{
    if(input.length>8192)throw new FormulaError('#LIMIT!');const tokens=tokenize(input.slice(1));let at=0,depth=0,next=0;
    const peek=()=>tokens[at]?.kind;const take=(kind?:string)=>{const token=tokens[at++];if(!token||(kind&&token.kind!==kind))throw new FormulaError('#PARSE!');return token;};
    function reference(text:string,defaultSheet=sheetId):Ref{if(known)return known[next++]??fail('#REF!');const split=text.lastIndexOf('!');let id=defaultSheet,address=text;if(split>=0){let name=text.slice(0,split);if(name.startsWith("'"))name=name.slice(1,-1).replaceAll("''","'");const matches=book.sheets.filter(s=>s.name.toLowerCase()===name.toLowerCase());if(matches.length!==1)throw new FormulaError('#REF!');id=matches[0].id;address=text.slice(split+1);}const m=/^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(address);const sheet=book.sheets.find(s=>s.id===id);if(!m||!sheet)throw new FormulaError('#REF!');const row=sheet.rows[Number(m[4])-1],column=sheet.columns[columnIndex(m[2])];if(!row||!column)throw new FormulaError('#REF!');return{type:'ref',sheet:id,row:row.id,column:column.id,absoluteRow:!!m[3],absoluteColumn:!!m[1]};}
    /** The first and the last cell there is now: `$1` and `$100` behind the letters, `$A` and `$T` before the numbers. */
    function whole(text:string):Expr{
        const cut=text.lastIndexOf('!')+1,[a,b]=text.slice(cut).split(':'),columns=/[A-Za-z]/.test(a),from=reference(text.slice(0,cut)+(columns?`${a}$1`:`$A${a}`)),sheet=book.sheets.find(item=>item.id===from.sheet);
        return{type:'range',from,to:reference(columns?`${b}$${sheet?.rows.length||1}`:`$${columnName((sheet?.columns.length||1)-1)}${b}`,from.sheet),whole:columns?'columns':'rows'};
    }
    function expression(min=0):Expr{if(++depth>48)throw new FormulaError('#LIMIT!');let left:Expr;const token=take();
        if(token.kind==='+'||token.kind==='-')left={type:'unary',op:token.kind,value:expression(SIGN)};
        else if(token.kind==='('){left=expression();take(')');}
        else if(token.kind==='number')left={type:'value',value:Number(token.text)};
        else if(token.kind==='string')left={type:'value',value:token.text.slice(1,-1).replaceAll('""','"')};
        else if(token.kind==='whole')left=whole(token.text);
        // Q1:Q3!B2 is one cell on several sheets.
        else if(token.kind==='ref'){if(peek()===':'&&!token.text.includes('!')&&tokens[at+1]?.text.includes('!'))throw new FormulaError('#UNSUPPORTED!');const from=reference(token.text);if(peek()===':'){take(':');left={type:'range',from,to:reference(take('ref').text,from.sheet)};}else left=from;}
        else if(token.kind==='name'&&['TRUE','FALSE'].includes(token.text)&&peek()!=='(')left={type:'value',value:token.text==='TRUE'};
        else if(token.kind==='name'&&(FORMULA_FUNCTIONS.has(token.text)||also?.has(token.text))){take('(');const args:Expr[]=[];if(peek()!==')'){do{args.push(peek()===','||peek()===')'?{type:'value',value:null}:expression());if(peek()!==',')break;take(',');}while(args.length<128);}take(')');left={type:'call',name:token.text,args};}
        else throw new FormulaError('#UNSUPPORTED!');
        while(peek()==='%'){take('%');left={type:'binary',op:'/',left,right:{type:'value',value:100}};}
        while(peek()&&STRENGTH[peek()!]>=min){const op=take().kind;left={type:'binary',op,left,right:expression(STRENGTH[op]+1)};}
        depth--;return left;
    }
    const result=expression();if(at!==tokens.length||known&&next!==known.length)throw new FormulaError('#PARSE!');return result;
}
const referencesIn=(e:Expr):Ref[]=>e.type==='ref'?[e]:e.type==='range'?[e.from,e.to]:e.type==='unary'?referencesIn(e.value):e.type==='binary'?[...referencesIn(e.left),...referencesIn(e.right)]:e.type==='call'?e.args.flatMap(referencesIn):[];
const reread=new WeakMap<Expr,Expr>();
/**
 * Wabi used to read -2^2 and 2^3^2 its own way, also in files that come from Excel. Those are read again from the
 * text in the file, with the references they hold now. What somebody typed into Wabi keeps the number they saw.
 */
export function asImported(version:CellVersion):Expr|undefined{
    const stored=version.expression;if(!stored||!version.imported||!version.input.includes('^'))return stored;
    let expr=reread.get(stored);if(!expr){try{expr=parseFormula(version.input,{sheets:[]},'',referencesIn(stored));}catch{expr=stored;}reread.set(stored,expr);}return expr;
}
const numbered=new WeakMap<Axis[],Map<string,number>>();
/** Where a row or column lies, without looking through all of them for every formula. */
function placeOf(list:Axis[]|undefined,id:string):number{if(!list)return -1;let found=numbered.get(list);if(!found||found.size!==list.length)numbered.set(list,found=new Map(list.map((axis,i)=>[axis.id,i])));const place=found.get(id);return place!==undefined&&list[place]?.id===id?place:list.findIndex(axis=>axis.id===id);}
export function renderFormula(expr:Expr,book:WorkbookSnapshot,currentSheet:string):string{
    function ref(r:Ref){const sheet=book.sheets.find(s=>s.id===r.sheet),row=placeOf(sheet?.rows,r.row),column=placeOf(sheet?.columns,r.column);if(!sheet||row<0||column<0)return '#REF!';return(r.sheet===currentSheet?'':`'${sheet.name.replaceAll("'","''")}'!`)+(r.absoluteColumn?'$':'')+columnName(column)+(r.absoluteRow?'$':'')+(row+1);}
    /** 'Other'!A1:B2 names its sheet once, as people type it. */
    function block(from:string,to:string):string{const cut=from.lastIndexOf('!')+1;return `${from}:${cut&&from!=='#REF!'&&to.startsWith(from.slice(0,cut))?to.slice(cut):to}`;}
    function whole(e:Expr&{type:'range'}):string{
        const columns=e.whole==='columns',sheet=book.sheets.find(s=>s.id===e.from.sheet),at=(r:Ref)=>columns?placeOf(sheet?.columns,r.column):placeOf(sheet?.rows,r.row);
        const name=(r:Ref)=>((columns?r.absoluteColumn:r.absoluteRow)?'$':'')+(columns?columnName(at(r)):at(r)+1);
        return !sheet||at(e.from)<0||at(e.to)<0?'#REF!':(sheet.id===currentSheet?'':`'${sheet.name.replaceAll("'","''")}'!`)+`${name(e.from)}:${name(e.to)}`;
    }
    // Brackets only where they change the meaning: "=A1*10" comes back as typed, not as "=(A1*10)". Powers get
    // them too where people read them in more than one way: "=-2^2" comes back as "=(-2)^2".
    const strength=(e:Expr)=>e.type==='binary'?STRENGTH[e.op]:e.type==='unary'?SIGN:99;
    function print(e:Expr):string{switch(e.type){case'value':return typeof e.value==='string'?`"${e.value.replaceAll('"','""')}"`:e.value===null?'0':String(e.value).toUpperCase();case'ref':return ref(e);case'range':return e.whole?whole(e):block(ref(e.from),ref(e.to));
        case'unary':{const operand=print(e.value);return e.op+(strength(e.value)<SIGN?`(${operand})`:operand);}
        case'binary':{const p=STRENGTH[e.op],left=print(e.left),right=print(e.right),unclear=e.op==='^'&&strength(e.left)<=SIGN;return(strength(e.left)<p||unclear?`(${left})`:left)+e.op+(strength(e.right)<=p?`(${right})`:right);}
        case'call':return `${e.name}(${e.args.map(arg=>arg.type==='value'&&arg.value===null?'':print(arg)).join(',')})`;}}
    return '='+print(expr);
}
export function shiftFormula(expr:Expr,book:WorkbookSnapshot,dr:number,dc:number):Expr{
    const shift=(r:Ref):Ref=>{const sheet=book.sheets.find(s=>s.id===r.sheet);const ri=sheet?.rows.findIndex(x=>x.id===r.row)??-1,ci=sheet?.columns.findIndex(x=>x.id===r.column)??-1;return{...r,row:sheet?.rows[ri+(r.absoluteRow?0:dr)]?.id||'deleted',column:sheet?.columns[ci+(r.absoluteColumn?0:dc)]?.id||'deleted'};};
    switch(expr.type){case'ref':return shift(expr);case'range':return{...expr,from:shift(expr.from),to:shift(expr.to)};case'unary':return{...expr,value:shiftFormula(expr.value,book,dr,dc)};case'binary':return{...expr,left:shiftFormula(expr.left,book,dr,dc),right:shiftFormula(expr.right,book,dr,dc)};case'call':return{...expr,args:expr.args.map(e=>shiftFormula(e,book,dr,dc))};default:return expr;}
}
export function literal(input:string):Scalar{if(input==='')return null;if(input.startsWith("'"))return input.slice(1);if(/^(?:true|false)$/i.test(input))return input.toLowerCase()==='true';if(/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(input)){const n=Number(input);if(Number.isFinite(n))return n;}return input;}
/**
 * A CSV file came in with every column as text, so its numbers are texts too. An Excel file knows the difference:
 * it has numbers of its own or formulas, and what is text in there is meant.
 */
export const onlyText = (sheet: SheetSnapshot) =>
	!Object.values(sheet.cells).some((versions) => versions.some(({ imported, literal: kept, input }) => imported && (typeof kept === 'number' || typeof kept === 'boolean' || (kept === undefined && input.startsWith('=')))));
