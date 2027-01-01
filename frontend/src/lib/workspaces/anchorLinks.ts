// References as they stand in a link: no document has to be open to read one. The app takes only this file with it at
// the start; anchors.ts finds the place in a document and brings yjs (40 kB).
/** Bounded references. Quotes are private review context, never part of a URL. */
export type Anchor =
    | {v:1;kind:'text';start:number[];end:number[];quote:string;length:number}
    | {v:1;kind:'range';sheetId:string;rows:string[];columns:string[];label:string}
    | {v:1;kind:'slide';slideId:string;label:string}
    | {v:1;kind:'object';slideId:string;objectId:string;label:string};
const identity=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const bytes=(value:unknown):value is number[]=>Array.isArray(value)&&value.length>0&&value.length<=128&&value.every(n=>Number.isInteger(n)&&n>=0&&n<=255);
function ids(value:unknown):value is string[]{return Array.isArray(value)&&value.length>0&&value.length<=40&&value.every(identity)&&new Set(value).size===value.length;}
export function parseAnchor(raw:string|null|undefined):Anchor|null {
    if(!raw||raw.length>4096)return null;
    try {
        const value=JSON.parse(raw);
        if(!value||value.v!==1)return null;
        if(value.kind==='text'&&bytes(value.start)&&bytes(value.end)&&typeof value.quote==='string'&&value.quote.length<=512&&Number.isSafeInteger(value.length)&&value.length>=0&&value.length<=1048576)return{v:1,kind:'text',start:value.start,end:value.end,quote:value.quote,length:value.length};
        if(value.kind==='range'&&identity(value.sheetId)&&ids(value.rows)&&ids(value.columns)&&typeof value.label==='string'&&value.label.length<=200)return{v:1,kind:'range',sheetId:value.sheetId,rows:value.rows,columns:value.columns,label:value.label};
        if(value.kind==='object'&&identity(value.slideId)&&identity(value.objectId)&&typeof value.label==='string'&&value.label.length<=200)return{v:1,kind:'object',slideId:value.slideId,objectId:value.objectId,label:value.label};
        if(value.kind==='slide'&&identity(value.slideId)&&typeof value.label==='string'&&value.label.length<=200)return{v:1,kind:'slide',slideId:value.slideId,label:value.label};
    }catch{/* Legacy free-text anchors stay non-executable labels. */}
    return null;
}
export function encodeAnchor(anchor:Anchor):string {const raw=JSON.stringify(anchor);if(!parseAnchor(raw))throw new Error('The selected reference is too large. Select a smaller range.');return raw;}
export function rangeAnchor(sheetId:string,rows:string[],columns:string[],label:string):string {return encodeAnchor({v:1,kind:'range',sheetId,rows,columns,label:label.slice(0,200)});}
export function objectAnchor(slideId:string,objectId:string,label:string):string{return encodeAnchor({v:1,kind:'object',slideId,objectId,label:label.slice(0,200)});}
export function slideAnchor(slideId:string,label:string):string {return encodeAnchor({v:1,kind:'slide',slideId,label:label.slice(0,200)});}
/** A copied URL may leave this channel. Do not encode quotes or private titles. */
export function linkAnchor(raw:string|null|undefined):string|undefined {
    const anchor=parseAnchor(raw);if(!anchor)return undefined;
    return encodeAnchor(anchor.kind==='text'?{...anchor,quote:''}:{...anchor,label:''});
}
