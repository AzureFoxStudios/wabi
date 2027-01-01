import * as Y from 'yjs';
import { encodeAnchor, parseAnchor } from './anchorLinks';

export { linkAnchor, objectAnchor, parseAnchor, rangeAnchor, slideAnchor, type Anchor } from './anchorLinks';

export function textAnchor(text:Y.Text,from:number,to:number):string|null {
    if(!text.doc||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<=from||to>text.length)return null;
    return encodeAnchor({v:1,kind:'text',start:Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text,from,0))),end:Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text,to,-1))),quote:text.toString().slice(from,to).slice(0,512),length:to-from});
}
export function textPosition(doc:Y.Doc,raw:string):{from:number;to:number}|null {
    const anchor=parseAnchor(raw);if(anchor?.kind!=='text')return null;
    try {
        const start=Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Uint8Array.from(anchor.start)),doc);
        const end=Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Uint8Array.from(anchor.end)),doc);
        const body=doc.getText('body');
        if(!start||!end||start.type!==body||end.type!==body||end.index<=start.index)return null;
        return{from:start.index,to:end.index};
    }catch{return null;}
}
/** `label` is the name the selection had for whoever made it; without one, `kind` names a sentence (office.reference.*). */
export interface Described {kind:'whole'|'old'|'passage'|'cells'|'object'|'slide';label:string;missing:boolean;quote?:string}
export function describeAnchor(doc:Y.Doc,raw:string|null|undefined):Described {
    const anchor=parseAnchor(raw);if(!anchor)return{kind:raw?'old':'whole',label:'',missing:false};
    if(anchor.kind==='text')return{kind:'passage',label:'',missing:!textPosition(doc,raw!),quote:anchor.quote||undefined};
    const data=doc.getMap('data');
    if(anchor.kind==='slide'||anchor.kind==='object'){
        const slides=data.get('slides');const slide=slides instanceof Y.Map?slides.get(anchor.slideId):null;
        if(anchor.kind==='object'){const design=slide instanceof Y.Map?slide.get('design'):null;const objects=design instanceof Y.Map?design.get('objects'):null;const object=objects instanceof Y.Map?objects.get(anchor.objectId):null;return{kind:'object',label:anchor.label,missing:!(slide instanceof Y.Map)||!!slide.get('removed')||!(object instanceof Y.Map)||!!object.get('removed')};}
        return{kind:'slide',label:anchor.label,missing:!(slide instanceof Y.Map)||Boolean(slide.get('removed'))};
    }
    const sheets=data.get('sheets');const sheet=sheets instanceof Y.Map?sheets.get(anchor.sheetId):null;
    if(!(sheet instanceof Y.Map)||sheet.get('removed'))return{kind:'cells',label:anchor.label,missing:true};
    const rows=sheet.get('rows'),columns=sheet.get('columns');
    const exists=(axis:unknown,id:string)=>{if(!(axis instanceof Y.Map))return false;const item=axis.get(id);return !!item&&!item.removed;};
    return{kind:'cells',label:anchor.label,missing:anchor.rows.some(id=>!exists(rows,id))||anchor.columns.some(id=>!exists(columns,id))};
}
