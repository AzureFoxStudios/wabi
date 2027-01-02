import * as Y from 'yjs';
import {asImported,cellKey,heads,literal,parseFormula,renderFormula,shiftFormula,type Axis,type CellVersion,type Expr,type WorkbookSnapshot,type Scalar} from './formula';
import {CF_MAX_RULES,validateCfRule,type CfRule} from './conditional';
import {numberText} from './numbers';
import {OWN_SIGN,timeText} from './typing';
import {text} from './values';
import {admitColorRule,admitFormula,admitRoom,admitStyle,takesTimes,coveredBy,placesIn,type Corners} from './sharedLimits';
import {Told} from './told';
export interface CellStyle {
    bold?:boolean;italic?:boolean;underline?:boolean;format?:'general'|'number'|'percent'|'currency'|'text'|'date'|'time'|'datetime';
    align?:'left'|'center'|'right';fill?:string;color?:string;wrap?:boolean;border?:boolean;precision?:number;currency?:string;
    /** How the Excel file writes this number, kept for the next file. It only counts while it says the same as `format` (codeOf). */
    code?:string;
}
export type YSheet=Y.Map<unknown>;
export interface CellTarget {row:string;column:string;}
const uid=()=>crypto.randomUUID();
function map<T>(parent:Y.Map<unknown>,name:string):Y.Map<T>{const value=parent.get(name);if(!(value instanceof Y.Map))throw new Error(`Workbook is missing ${name}`);return value as Y.Map<T>;}
export function sheets(data:Y.Map<unknown>){return map<YSheet>(data,'sheets');}
export function axes(sheet:YSheet,kind:'rows'|'columns'):Axis[]{return Array.from(map<Axis>(sheet,kind),([id,value])=>({...value,id})).filter(value=>!value.removed).sort((a,b)=>a.position-b.position||a.id.localeCompare(b.id));}
/**
 * The sheets people see. One person can undo a new sheet while somebody else removes the only other one, and then none
 * would be left: the first one with something in it shows again.
 */
export function orderedSheets(data:Y.Map<unknown>){
    const all=Array.from(sheets(data),([id,value])=>({id,value})).sort((a,b)=>Number(a.value.get('position'))-Number(b.value.get('position'))||a.id.localeCompare(b.id)),shown=all.filter(item=>!item.value.get('removed'));
    return shown.length?shown:[all.find(({value})=>!neverUsed(value))??all[0]].filter(Boolean);
}
/** That one would be gone again as soon as there is another, so it is brought back for good first. */
function keepLast(data:Y.Map<unknown>){for(const{value}of orderedSheets(data))if(value.get('removed'))value.set('removed',false);}
export function activeSheet(data:Y.Map<unknown>,id:string){const sheet=sheets(data).get(id);if(!sheet||sheet.get('removed')&&!orderedSheets(data).some(item=>item.id===id))throw new Told('office.sheets.sheet_gone');return sheet;}
export function initialize(data:Y.Map<unknown>){data.set('schema',1);data.set('sheets',new Y.Map<YSheet>());addSheet(data,'Sheet 1',100,20);}
export function addSheet(data:Y.Map<unknown>,name:string,rows=100,columns=20){
    const collection=sheets(data);if(collection.size>=20)throw new Told('office.sheets.most_sheets',{count:20});
    if(!Number.isInteger(rows)||!Number.isInteger(columns)||rows>10000||columns>256||rows<1||columns<1)throw new Error('Sheet exceeds supported grid dimensions.');
    const sheet=new Y.Map<unknown>(),id=uid();collection.set(id,sheet);sheet.set('name',name.trim().slice(0,100)||'Sheet');sheet.set('position',collection.size);
    for(const key of ['rows','columns','ops','styles','structureEdits'])sheet.set(key,new Y.Map());
    for(let i=0;i<rows;i++){const id=uid();map<Axis>(sheet,'rows').set(id,{id,position:i});}
    for(let i=0;i<columns;i++){const id=uid();map<Axis>(sheet,'columns').set(id,{id,position:i});}
    return{id,sheet};
}
/** Nothing in it but its rows and columns: no cell, look, width, rule or anything a newer app keeps there. Somebody offline may still have written in it. */
const neverUsed=(sheet:YSheet)=>[...sheet.keys()].every(key=>['name','position','removed','rows','columns','ops','styles','structureEdits'].includes(key))&&['ops','styles'].every(part=>map(sheet,part).size===0)&&[...map<string>(sheet,'structureEdits').values()].every(what=>what==='rename')&&!axes(sheet,'columns').some(column=>'width' in column);
/**
 * Somebody else may have written in it by the time it is undone. So it is made first, hidden as a removed one is,
 * and what Undo takes back is only that it shows. Rows and columns do the same.
 */
export function newSheet(data:Y.Map<unknown>,name:string,origin:unknown):string{
    let made!:{id:string;sheet:YSheet};admitRoom(data,Array(500).fill(name));
    data.doc!.transact(()=>{
        // An undone sheet still takes up a place. When all are taken, one nobody ever used is taken again.
        const spare=sheets(data).size>=20?[...sheets(data)].find(([,sheet])=>sheet.get('removed')===true&&neverUsed(sheet)):undefined;
        if(spare){made={id:spare[0],sheet:spare[1]};made.sheet.set('name',name.trim().slice(0,100)||'Sheet');made.sheet.set('position',Math.max(0,...orderedSheets(data).map(item=>Number(item.value.get('position'))||0))+1);}
        else{made=addSheet(data,name);made.sheet.set('removed',true);}
        // A formula that is only a text here may name a sheet that is gone. It would mean this one now.
        if(namedInText(data,String(made.sheet.get('name'))))structure(made.sheet,'rename')();
    });
    data.doc!.transact(()=>{keepLast(data);made.sheet.set('removed',false);},origin);
    return made.id;
}
/** Formulas of a file that are only a text here go on naming the sheets as they were called. Whether one of them holds one of these names. */
const namedInText=(data:Y.Map<unknown>,...names:string[])=>{const wanted=names.map(name=>name.toLocaleLowerCase().replaceAll("'","''"));return[...sheets(data).values()].some(sheet=>[...map<CellVersion>(sheet,'ops').values()].some(op=>{if(op.expression||!op.input.startsWith('=')||!op.input.includes('!'))return false;const text=op.input.toLocaleLowerCase();return wanted.some(name=>text.includes(name));}));};
export function renameSheet(data:Y.Map<unknown>,id:string,name:string,origin:unknown){
    const sheet=activeSheet(data,id),title=name.trim().slice(0,100);if(!title)throw new Told('office.sheets.sheet_needs_name');
    if(orderedSheets(data).some(item=>item.id!==id&&String(item.value.get('name')).toLocaleLowerCase()===title.toLocaleLowerCase()))throw new Told('office.sheets.sheet_name_taken');
    const record=title!==sheet.get('name')&&namedInText(data,String(sheet.get('name')),title)?structure(sheet,'rename'):null;data.doc!.transact(()=>{sheet.set('name',title);record?.();},origin);
}
export function reorderSheet(data:Y.Map<unknown>,id:string,direction:-1|1,origin:unknown){
    const list=orderedSheets(data),index=list.findIndex(item=>item.id===id),other=list[index+direction];if(index<0||!other)return;
    data.doc!.transact(()=>{[list[index],list[index+direction]]=[list[index+direction],list[index]];list.forEach((item,index)=>item.value.set('position',index));},origin);
}
export function removeSheet(data:Y.Map<unknown>,id:string,origin:unknown){const sheet=activeSheet(data,id);if(orderedSheets(data).length<2)throw new Told('office.sheets.last_sheet');data.doc!.transact(()=>sheet.set('removed',true),origin);}
export function restoreSheet(data:Y.Map<unknown>,id:string,origin:unknown){const sheet=sheets(data).get(id);if(!sheet)throw new Error('Retained sheet was not found.');data.doc!.transact(()=>{keepLast(data);sheet.set('removed',false);},origin);}
const current=(op:CellVersion,id:string):CellVersion=>op.expression?{...op,id,expression:asImported(op)}:{...op,id};
export function snapshot(data:Y.Map<unknown>):WorkbookSnapshot {
    return{sheets:orderedSheets(data).map(({id,value})=>{
        const cells:Record<string,CellVersion[]>={};for(const[opId,op]of map<CellVersion>(value,'ops'))(cells[op.cell]||=[]).push(current(op,opId));
        return{id,name:String(value.get('name')||'Sheet'),rows:axes(value,'rows'),columns:axes(value,'columns'),cells};
    })};
}
export function versions(sheet:YSheet,row:string,column:string){const cell=cellKey(row,column);return heads(Array.from(map<CellVersion>(sheet,'ops'),([id,value])=>current(value,id)).filter(value=>value.cell===cell));}
export function inputOf(version:CellVersion|undefined,book:WorkbookSnapshot,sheetId:string){return version?.expression?renderFormula(version.expression,book,sheetId):version?.input||'';}
export function setCell(data:Y.Map<unknown>,sheetId:string,row:string,column:string,input:string,origin:unknown,prepared?:{expression?:Expr;literal?:Scalar;cached?:Scalar;imported?:boolean},expectedParents?:string[],look?:CellStyle){
    if(input.length>8192)throw new Told('office.sheets.cell_long',{count:8192});const sheet=activeSheet(data,sheetId);
    if(!axes(sheet,'rows').some(item=>item.id===row)||!axes(sheet,'columns').some(item=>item.id===column))throw new Told('office.sheets.cell_gone');
    const ops=map<CellVersion>(sheet,'ops');if(ops.size>=200000)throw new Told('office.sheets.history_full');
    let expression=prepared?.expression,parseError:string|undefined;
    if(input.startsWith('=')&&!expression&&prepared?.literal===undefined){try{expression=parseFormula(input,snapshot(data),sheetId);}catch(error){parseError=error instanceof Error?error.message:'#UNSUPPORTED!';}}
    admitFormula(data,expression);const style=look&&checkStyle(data,look);
    const id=uid(),version:CellVersion={id,cell:cellKey(row,column),input,parents:expectedParents??versions(sheet,row,column).map(value=>value.id),...(expression?{expression}:{}),...(parseError?{parseError}:{}),...(prepared||{}),...(style?.format&&style.format!=='general'&&takesTimes(data)?{shows:{format:style.format,...(style.currency?{currency:style.currency}:{}),...(style.precision===undefined?{}:{precision:style.precision})}}:{})};
    admitRoom(data,[version,style??null]);data.doc!.transact(()=>{ops.set(id,version);if(style)map<CellStyle>(sheet,'styles').set(version.cell,style);},origin);
}
/** `look`: how the cell looks from now on, all of it; without it the cell keeps its look. */
export interface Change extends CellTarget{input:string;look?:CellStyle;/** What is known already and carries along; `input` is its text. */keep?:Pick<CellVersion,'expression'|'cached'|'imported'|'literal'|'parseError'|'shows'>;}
/** Cells that travel together. A big paste goes out in steps, because a weak line can't carry it in one piece. */
const STEP=200;
/** Preflight the whole batch: Yjs transactions do not roll back thrown errors. */
export function setCells(data:Y.Map<unknown>,sheetId:string,changes:Change[],origin:unknown){
    const sheet=activeSheet(data,sheetId),ops=map<CellVersion>(sheet,'ops');
    if(changes.length>20000||ops.size+changes.length>200000)throw new Told('office.sheets.history_full');
    const rows=new Set(axes(sheet,'rows').map(row=>row.id)),columns=new Set(axes(sheet,'columns').map(column=>column.id));
    const book=snapshot(data),current=book.sheets.find(sheet=>sheet.id===sheetId)!,prepared:CellVersion[]=[],styles=map<CellStyle>(sheet,'styles'),looks=new Map<string,CellStyle>();
    for(const change of changes){
        if(!rows.has(change.row)||!columns.has(change.column)||change.input.length>8192)throw new Error('A target or value is invalid; nothing was changed.');
        const id=uid(),cell=cellKey(change.row,change.column),version:CellVersion={id,cell,input:change.input,parents:heads(current.cells[cell]||[]).map(item=>item.id)};
        if(change.keep)Object.assign(version,change.keep);
        else if(change.input.startsWith('=')){try{version.expression=parseFormula(change.input,book,sheetId);}catch(e){version.parseError=e instanceof Error?e.message:'#UNSUPPORTED!';}}
        admitFormula(data,version.expression);prepared.push(version);
        if(change.look&&(Object.keys(change.look).length||styles.has(cell)))looks.set(cell,checkStyle(data,change.look,true));
    }
    if(new Set(prepared.map(version=>version.cell)).size!==prepared.length)throw new Error('Batch contains duplicate target cells; nothing was changed.');
    if(styles.size+[...looks.keys()].filter(cell=>!styles.has(cell)).length>200000)throw new Told('office.sheets.history_full');
    admitRoom(data,[prepared,[...looks.values()]]);
    // A cell and its look travel together.
    for(let from=0;from<prepared.length;from+=STEP)data.doc!.transact(()=>{for(const version of prepared.slice(from,from+STEP)){ops.set(version.id,version);const look=looks.get(version.cell);if(look)styles.set(version.cell,look);}},origin);
}
export function paste(data:Y.Map<unknown>,sheetId:string,startRow:number,startColumn:number,values:string[][],origin:unknown){
    const sheet=activeSheet(data,sheetId),rows=axes(sheet,'rows'),columns=axes(sheet,'columns');
    if(!Number.isInteger(startRow)||!Number.isInteger(startColumn)||startRow<0||startColumn<0||startRow+values.length>rows.length||values.some(row=>startColumn+row.length>columns.length))throw new Error('Add enough rows and columns before pasting; nothing was changed.');
    const changes=values.flatMap((row,r)=>row.map((input,c)=>({row:rows[startRow+r].id,column:columns[startColumn+c].id,input})));setCells(data,sheetId,changes,origin);
}
function structure(sheet:YSheet,operation:string){const history=map<string>(sheet,'structureEdits');if(history.size>=20000)throw new Told('office.sheets.history_full');return()=>history.set(uid(),operation);}
/** Cells were cut and pasted: a formula of a file that is only a text here no longer points at the right ones. */
export function noteMove(data:Y.Map<unknown>,sheetId:string,origin:unknown){const record=structure(activeSheet(data,sheetId),'move');data.doc!.transact(record,origin);}
export function insertAxis(data:Y.Map<unknown>,sheetId:string,kind:'rows'|'columns',index:number,origin:unknown){
    const sheet=activeSheet(data,sheetId),list=axes(sheet,kind),target=map<Axis>(sheet,kind);
    if(!Number.isInteger(index)||index<0||index>list.length)throw new Error('Invalid insertion position.');
    if(list.length>=(kind==='rows'?10000:256)||target.size>=(kind==='rows'?12000:512))throw new Told('office.sheets.grid_full',{rows:10000,columns:256});
    const previous=list[index-1]?.position??((list[0]?.position||0)-2),next=list[index]?.position??previous+2,position=(previous+next)/2;
    if(!Number.isFinite(position)||position===previous||position===next)throw new Told('office.sheets.history_full');
    const id=uid(),record=structure(sheet,'insert');admitRoom(data,[id,position]);data.doc!.transact(()=>target.set(id,{id,position,removed:true}));data.doc!.transact(()=>{target.set(id,{id,position});record();},origin);return id;
}
export function removeAxis(data:Y.Map<unknown>,sheetId:string,kind:'rows'|'columns',id:string,origin:unknown){
    const sheet=activeSheet(data,sheetId),target=map<Axis>(sheet,kind),before=target.get(id);if(!before||before.removed)return;
    if(axes(sheet,kind).length<=1)throw new Told('office.sheets.last_axis');const record=structure(sheet,'remove');data.doc!.transact(()=>{target.set(id,{...before,removed:true});record();},origin);
}
/**
 * Which rows a color rule names once the rows lie in this order: those that then stand at the first and the last
 * place it covers now. Sorting puts other rows between its old corners, and it would lose the rest of them. A joined cell goes along with its row.
 */
export function cornersAfter(sheet:YSheet,ids:string[],corners:Corners):Corners {
    const covers=coveredBy(placesIn(sheet),corners),rows=axes(sheet,'rows'),first=rows.findIndex(row=>covers('rows',row.id)),last=rows.findLastIndex(row=>covers('rows',row.id));
    // All its rows were removed, and a removed row keeps an old number: over two of them it would color what then stands between.
    return first<0?{...corners,r1:corners.r0}:{...corners,r0:ids[first],r1:ids[last]};
}
export function reorderRows(data:Y.Map<unknown>,sheetId:string,ids:string[],origin:unknown){
    const sheet=activeSheet(data,sheetId),list=axes(sheet,'rows'),named=new Set(ids);
    if(ids.length!==list.length||named.size!==ids.length||list.some(row=>!named.has(row.id)))throw new Told('office.sheets.rows_changed');
    const rows=map<Axis>(sheet,'rows'),record=structure(sheet,'reorder'),moved=[...sheet.entries()].filter((entry):entry is [string,Corners]=>!entry[0].startsWith('merge:')&&typeof (entry[1] as Partial<Corners>|null)?.r0==='string').map(([key,value])=>[key,value,cornersAfter(sheet,ids,value)] as const);
    data.doc!.transact(()=>{ids.forEach((id,position)=>rows.set(id,{...rows.get(id)!,position}));for(const[key,before,after]of moved)if(before.r0!==after.r0||before.r1!==after.r1)sheet.set(key,after);record();},origin);
}
/** Whether somebody gave this column a width, or the file it came from. */
export const hasWidth=(sheet:YSheet,id:string)=>typeof (map<Axis&{width?:number}>(sheet,'columns').get(id))?.width==='number';
/** How wide a column has to be for this number, in pixels. All its digits are equally wide. */
export const numberWidth=(text:string,letters=1)=>Math.min(260,Math.ceil([...text].length*8*letters)+20);
export function columnWidth(sheet:YSheet,id:string):number {const width=(map<Axis&{width?:number}>(sheet,'columns').get(id))?.width;return typeof width==='number'&&Number.isFinite(width)?Math.max(60,Math.min(600,width)):100;}
export function setColumnWidth(data:Y.Map<unknown>,sheetId:string,id:string,width:number,origin:unknown){
    const sheet=activeSheet(data,sheetId),columns=map<Axis&{width?:number}>(sheet,'columns'),before=columns.get(id);
    if(!before||before.removed||!Number.isInteger(width)||width<60||width>600)throw new Told('office.sheets.width_range');admitRoom(data,before);data.doc!.transact(()=>columns.set(id,{...before,width}),origin);
}
export function styleOf(sheet:YSheet,row:string,column:string):CellStyle{return map<CellStyle>(sheet,'styles').get(cellKey(row,column))||{};}
/**
 * How a cell looks, with what is typed in it. A look is one piece, and the last one wins: somebody's bold can push out the
 * format another person's 30/12/2026 brought along at the same moment. That one is with the entry too.
 */
export function shownLook(own:CellStyle,cell:CellVersion[]|undefined):CellStyle{
    if(own.format!==undefined||!cell)return own;const now=heads(cell);return now.length===1&&now[0].shows?{...own,...now[0].shows}:own;
}
/** A look as this spreadsheet can keep it, or the reason why not. */
function checkStyle(data:Y.Map<unknown>,patch:CellStyle,along=false):CellStyle{
    if(patch.fill&&!/^#[0-9a-f]{6}$/i.test(patch.fill))throw new Error('Use a six-digit hexadecimal fill color.');
    if(patch.color&&!/^#[0-9a-f]{6}$/i.test(patch.color))throw new Error('Use a six-digit hexadecimal text color.');
    if(patch.precision!==undefined&&(!Number.isInteger(patch.precision)||patch.precision<0||patch.precision>10))throw new Told('office.sheets.decimals_range');
    if(patch.currency!==undefined&&!/^[A-Z]{3}$/.test(patch.currency))throw new Error('Use a three-letter currency code.');
    if(patch.code!==undefined&&patch.code.length>100)throw new Error('This number code is too long.');
    return admitStyle(data,patch,along);
}
export function setStyle(data:Y.Map<unknown>,sheetId:string,cells:CellTarget[],patch:CellStyle,origin:unknown){
    const sheet=activeSheet(data,sheetId),styles=map<CellStyle>(sheet,'styles'),rows=new Set(axes(sheet,'rows').map(row=>row.id)),columns=new Set(axes(sheet,'columns').map(column=>column.id));
    if(cells.length>20000||styles.size+cells.filter(cell=>!styles.has(cellKey(cell.row,cell.column))).length>200000)throw new Error('Formatting range exceeds the supported limit.');
    if(cells.some(cell=>!rows.has(cell.row)||!columns.has(cell.column)))throw new Error('A formatting target was removed.');
    const admitted=checkStyle(data,patch);admitRoom(data,cells.map(()=>admitted));
    data.doc!.transact(()=>{for(const cell of cells){const key=cellKey(cell.row,cell.column);styles.set(key,{...(styles.get(key)||{}),...admitted});}},origin);
}
/** Conditional-formatting rules live on the sheet map as flat `cf:<id>` keys (no nested map to race on). */
const CF_PREFIX='cf:';
export function cfRules(sheet:YSheet):CfRule[]{
    const rules:CfRule[]=[];for(const[key,value]of sheet.entries())if(key.startsWith(CF_PREFIX)&&value&&typeof value==='object')rules.push(value as CfRule);
    return rules.sort((a,b)=>a.order-b.order||a.id.localeCompare(b.id));
}
export function addCfRule(data:Y.Map<unknown>,sheetId:string,input:Omit<CfRule,'id'|'order'>,origin:unknown){
    const sheet=activeSheet(data,sheetId);validateCfRule(input);admitColorRule(data);
    const rows=new Set(axes(sheet,'rows').map(row=>row.id)),columns=new Set(axes(sheet,'columns').map(column=>column.id));
    if(![input.r0,input.r1].every(id=>rows.has(id))||![input.c0,input.c1].every(id=>columns.has(id)))throw new Told('office.sheets.rule_gone');
    const existing=cfRules(sheet);if(existing.length>=CF_MAX_RULES)throw new Told('office.sheets.most_rules',{count:CF_MAX_RULES});
    const rule:CfRule={...input,id:uid(),order:existing.reduce((top,item)=>Math.max(top,item.order),-1)+1};
    admitRoom(data,rule);data.doc!.transact(()=>sheet.set(CF_PREFIX+rule.id,rule),origin);return rule;
}
export function removeCfRule(data:Y.Map<unknown>,sheetId:string,id:string,origin:unknown){
    const sheet=activeSheet(data,sheetId);if(!sheet.has(CF_PREFIX+id))return;data.doc!.transact(()=>sheet.delete(CF_PREFIX+id),origin);
}
export function fill(data:Y.Map<unknown>,sheetId:string,from:{r:number;c:number},to:{r:number;c:number},origin:unknown){
    const book=snapshot(data),sheet=book.sheets.find(sheet=>sheet.id===sheetId);if(!sheet)throw new Error('Sheet unavailable.');
    if(!sheet.rows[from.r]||!sheet.columns[from.c]||!sheet.rows[to.r]||!sheet.columns[to.c])throw new Error('Fill target is outside the grid.');
    const source=heads(sheet.cells[cellKey(sheet.rows[from.r].id,sheet.columns[from.c].id)]||[]);if(source.length!==1)throw new Told('office.sheets.conflict_first');
    const value=source[0],expression=value.expression?shiftFormula(value.expression,book,to.r-from.r,to.c-from.c):undefined;
    setCell(data,sheetId,sheet.rows[to.r].id,sheet.columns[to.c].id,expression?renderFormula(expression,book,sheetId):value.input,origin,expression?{expression}:value.literal!==undefined?{literal:value.literal}:undefined);
}
export function cachedResultIsStale(data:Y.Map<unknown>){for(const{value}of orderedSheets(data)){if(map<string>(value,'structureEdits').size)return true;for(const op of map<CellVersion>(value,'ops').values())if(!op.imported&&op.cached===undefined)return true;}return false;}
export function recoverRemoved(sheet:YSheet){const rows=new Set(axes(sheet,'rows').map(row=>row.id)),columns=new Set(axes(sheet,'columns').map(column=>column.id));return Array.from(map<CellVersion>(sheet,'ops').values()).filter(value=>{const[row,column]=value.cell.split('|');return !rows.has(row)||!columns.has(column);});}
const intl=new Map<string,Intl.NumberFormat|Intl.DateTimeFormat>();
/** Intl's formatters are slow to make and a grid asks for hundreds at once. */
function made<T extends Intl.NumberFormat|Intl.DateTimeFormat>(key:string,make:()=>T):T{let found=intl.get(key);if(!found){if(intl.size>200)intl.clear();intl.set(key,found=make());}return found as T;}
/** A value as the person reads it. `tag`: how they write numbers and days, like en-GB. */
export function formatValue(value:Scalar,style:CellStyle,tag='en-US'):string{
    if(typeof value!=='number')return text(value);
    const precision=style.precision===undefined?undefined:Math.max(0,Math.min(10,style.precision));
    const digits=precision===undefined?{}:{minimumFractionDigits:precision,maximumFractionDigits:precision};
    const number=(options:Intl.NumberFormatOptions)=>made(`${tag} ${JSON.stringify(options)}`,()=>new Intl.NumberFormat(tag,{numberingSystem:'latn',...options})).format(value);
    switch(style.format){
        case'number':return number({maximumFractionDigits:4,...digits});
        case'percent':return number({style:'percent',maximumFractionDigits:2,...digits});
        case'currency':{const currency=/^[A-Z]{3}$/.test(style.currency||'')?style.currency!:'USD';return number({style:'currency',currency,...(OWN_SIGN.has(currency)?{currencyDisplay:'narrowSymbol' as const}:{}),...digits});}
        case'time':return Math.abs(value)>2000000?'#DATE!':timeText(value);
        case'date':case'datetime':{
            // Rounded to the second first, so a minute before midnight stays on its day. The month is a word: 3/4 is two days.
            const seconds=Math.round(value*86400),day=Math.floor(seconds/86400);if(!Number.isFinite(value)||Math.abs(value)>2000000)return'#DATE!';
            const date=new Date(Date.UTC(1899,11,30)+day*86400000);if(Number.isNaN(date.valueOf()))return'#DATE!';
            const shown=made(`${tag} day`,()=>new Intl.DateTimeFormat(tag,{year:'numeric',month:'short',day:'numeric',timeZone:'UTC',calendar:'gregory',numberingSystem:'latn'})).format(date);
            return style.format==='date'?shown:`${shown} ${timeText((seconds-day*86400)/86400)}`;
        }
        default:{const plain=numberText(value);return made(`${tag} plain`,()=>new Intl.NumberFormat(tag,{numberingSystem:'latn'})).format(0.5).includes(',')?plain.replace('.',','):plain;}
    }
}
export {Y,cellKey,heads,literal};
