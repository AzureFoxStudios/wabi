import { Told } from '../said';
import * as Y from 'yjs';
import type { ArtifactSession } from '../session';
import { cleanDesign, cleanSceneObject, scenePalette, type SceneObject, type SceneKind, type SceneTheme, type SlideDesign } from '../scene';
function collection(root:Y.Map<unknown>):Y.Map<Y.Map<unknown>> {
    const value=root.get('slides');
    if(!(value instanceof Y.Map))throw new Error('Unsupported deck data');
    return value;
}
function editText(text:Y.Text,value:string,_origin:unknown):void {
    const before=text.toString();let prefix=0,suffix=0;
    while(prefix<before.length&&prefix<value.length&&before[prefix]===value[prefix])prefix++;
    while(suffix<before.length-prefix&&suffix<value.length-prefix&&before[before.length-1-suffix]===value[value.length-1-suffix])suffix++;
    if(before.length-prefix-suffix)text.delete(prefix,before.length-prefix-suffix);
    const middle=value.slice(prefix,value.length-suffix);if(middle)text.insert(prefix,middle);
}

export type ScenePreset = 'blank'|'title'|'body'|'caption'|'comparison'|'grid'|'table'|'chart';
/** What a new thing on a slide says until somebody types; the screen passes it in the person's own language. */
export const SEEDS={title:'Presentation title',body:'Add the main points here.',caption:'Image caption',left:'Left comparison',right:'Right comparison',text:'New text',item:'Item',value:'Value',first:'First',second:'Second'};
export type Seeds=typeof SEEDS;
const twoRows=(seeds:Seeds)=>`${seeds.first}\t12\n${seeds.second}\t20`;
const defaults = (kind:SceneKind, theme:SceneTheme, seeds:Seeds):Omit<SceneObject,'id'> => ({kind,x:.1,y:.1,w:.8,h:.18,z:0,text:kind==='text'?seeds.text:'',image:null,fill:kind==='rect'||kind==='ellipse'?scenePalette[theme].accent:'transparent',color:scenePalette[theme].foreground,fontSize:24,align:'left',fit:'contain',cropX:.5,cropY:.5});
export function readDesign(root:Y.Map<unknown>, slideId:string):SlideDesign|null {
    const source=collection(root).get(slideId)?.get('design');
    if(!(source instanceof Y.Map))return null;
    if([...source.keys()].some(key=>!['theme','objects'].includes(key)))throw new Error('Unsupported or private design metadata.');
    const objects=source.get('objects');
    if(!(objects instanceof Y.Map))throw new Error('Slide objects are damaged; export recovery before replacing them.');
    const visible=[];
    for(const[id,value]of objects.entries()){
        if(!(value instanceof Y.Map))throw new Error('Invalid native slide object.');
        const raw=value.toJSON();const {removed,...fields}=raw;
        if(removed!==undefined&&typeof removed!=='boolean')throw new Error('Invalid slide object removal state.');
        const object=cleanSceneObject({...fields,id});
        if(!removed)visible.push(object);
    }
    return cleanDesign({theme:source.get('theme'),objects:visible});
}
function objectMap(object:SceneObject):Y.Map<unknown>{
    const map=new Y.Map<unknown>();
    for(const[key,value]of Object.entries(object)){
        if(key==='id')continue;
        if(key==='text'){const text=new Y.Text();text.insert(0,String(value));map.set(key,text);}else map.set(key,value);
    }
    return map;
}
export function setDesign(root:Y.Map<unknown>,slideId:string,design:SlideDesign){
    const safe=cleanDesign(design),slide=collection(root).get(slideId);
    if(!slide)throw new Told('Slide no longer exists.', 'office.slides.object_gone');
    const map=new Y.Map<unknown>(),objects=new Y.Map<Y.Map<unknown>>();
    for(const object of safe.objects)objects.set(object.id,objectMap(object));
    map.set('theme',safe.theme);map.set('objects',objects);slide.set('design',map);slide.set('layout','canvas');
}
export function presetDesign(preset:ScenePreset,title:string,body:string,theme:SceneTheme='paper',seeds:Seeds=SEEDS):SlideDesign{
    const objects:SceneObject[]=[];
    const add=(kind:SceneKind,patch:Partial<SceneObject>)=>objects.push({...defaults(kind,theme,seeds),id:crypto.randomUUID(),z:objects.length,...patch});
    if(preset==='blank')return{theme,objects};
    add('text',{text:title||seeds.title,x:.07,y:.05,w:.86,h:.16,fontSize:36,align:preset==='title'?'center':'left'});
    if(preset==='title')add('text',{text:body,x:.15,y:.4,w:.7,h:.35,fontSize:28,align:'center'});
    if(preset==='body')add('text',{text:body||seeds.body,x:.08,y:.27,w:.84,h:.65});
    if(preset==='caption'){add('image',{x:.1,y:.23,w:.8,h:.53});add('text',{text:body||seeds.caption,x:.1,y:.8,w:.8,h:.15,fontSize:20,align:'center'});}
    if(preset==='comparison'){add('text',{text:body||seeds.left,x:.07,y:.28,w:.4,h:.64});add('text',{text:seeds.right,x:.53,y:.28,w:.4,h:.64});}
    if(preset==='grid')for(let i=0;i<4;i++)add('image',{x:i%2?.52:.07,y:i<2?.25:.61,w:.41,h:.31});
    if(preset==='table'||preset==='chart')add(preset,{text:preset==='table'?`${seeds.item}\t${seeds.value}\n${twoRows(seeds)}`:twoRows(seeds),x:.08,y:.27,w:.84,h:.65,fontSize:24});
    return cleanDesign({theme,objects});
}
function writable(session:ArtifactSession){if(!session.editable||session.isClosed||!session.scope.isCurrent())throw new Told('Editing is not permitted in this workspace.', 'office.slides.read_only');}
export function addSceneObject(session:ArtifactSession,slideId:string,kind:SceneKind,seeds:Seeds=SEEDS):string{
    writable(session);const design=readDesign(session.data,slideId);if(!design)throw new Error('Choose a native layout first.');
    const source=collection(session.data).get(slideId)!.get('design') as Y.Map<unknown>,objects=source.get('objects') as Y.Map<Y.Map<unknown>>;
    if(objects.size>=64)throw new Told('This release supports 64 stored objects per slide, including recoverable removed objects.', 'office.slides.most_objects', { max: 64 });
    const object:SceneObject={...defaults(kind,design.theme,seeds),id:crypto.randomUUID(),z:Math.max(0,...design.objects.map(o=>o.z))+1};
    if(kind==='image'||kind==='chart'||kind==='table')object.h=.5;
    if(kind==='table'||kind==='chart')object.text=twoRows(seeds);
    session.doc.transact(()=>objects.set(object.id,objectMap(cleanSceneObject(object))),session.origin);
    return object.id;
}
export function patchSceneObject(session:ArtifactSession,slideId:string,id:string,patch:Partial<SceneObject>){
    writable(session);const design=readDesign(session.data,slideId),before=design?.objects.find(o=>o.id===id);if(!before)throw new Told('Object was removed; the edit was not applied to another object.', 'office.slides.object_gone');
    const next=cleanSceneObject({...before,...patch,id});
    const source=collection(session.data).get(slideId)!.get('design') as Y.Map<unknown>,objects=source.get('objects') as Y.Map<Y.Map<unknown>>,map=objects.get(id)!;
    session.doc.transact(()=>{for(const key of Object.keys(patch) as (keyof SceneObject)[]){if(key==='id')continue;if(key==='text'){const text=map.get('text');if(!(text instanceof Y.Text))throw new Error('Object text is not editable.');editText(text,next.text,session.origin);}else map.set(key,next[key]);}},session.origin);
}
export function removeSceneObject(session:ArtifactSession,slideId:string,id:string){
    writable(session);const source=collection(session.data).get(slideId)?.get('design');if(!(source instanceof Y.Map))return;const objects=source.get('objects');if(!(objects instanceof Y.Map))return;
    const object=objects.get(id);if(object instanceof Y.Map)session.doc.transact(()=>object.set('removed',true),session.origin);
}
export function setSceneTheme(session:ArtifactSession,slideId:string,theme:SceneTheme){
    writable(session);if(!Object.hasOwn(scenePalette,theme))throw new Error('Unknown theme');
    const design=readDesign(session.data,slideId);if(!design)return;const source=collection(session.data).get(slideId)!.get('design') as Y.Map<unknown>,objects=source.get('objects') as Y.Map<Y.Map<unknown>>;
    session.doc.transact(()=>{source.set('theme',theme);for(const object of design.objects){const map=objects.get(object.id)!;if(object.color===scenePalette[design.theme].foreground)map.set('color',scenePalette[theme].foreground);if(object.fill===scenePalette[design.theme].accent)map.set('fill',scenePalette[theme].accent);}},session.origin);
}

/** Several objects at once, in ONE Yjs transaction so one undo reverses the whole edit. Everything is checked before anything is written. */
export function patchSceneObjects(session:ArtifactSession,slideId:string,patches:{id:string;patch:Partial<SceneObject>}[]){
    writable(session);if(!patches.length)return;
    const design=readDesign(session.data,slideId);if(!design)throw new Error('Choose a native layout first.');
    const source=collection(session.data).get(slideId)!.get('design') as Y.Map<unknown>,objects=source.get('objects') as Y.Map<Y.Map<unknown>>;
    const planned=patches.map(({id,patch})=>{
        const before=design.objects.find(o=>o.id===id);if(!before)throw new Told('Object was removed; the edit was not applied to another object.', 'office.slides.object_gone');
        return {id,patch,next:cleanSceneObject({...before,...patch,id}),map:objects.get(id)!};
    });
    session.doc.transact(()=>{for(const{patch,next,map}of planned)for(const key of Object.keys(patch) as (keyof SceneObject)[]){if(key==='id')continue;if(key==='text'){const text=map.get('text');if(!(text instanceof Y.Text))throw new Error('Object text is not editable.');editText(text,next.text,session.origin);}else map.set(key,next[key]);}},session.origin);
}
export function removeSceneObjects(session:ArtifactSession,slideId:string,ids:string[]){
    writable(session);const source=collection(session.data).get(slideId)?.get('design');if(!(source instanceof Y.Map))return;const objects=source.get('objects');if(!(objects instanceof Y.Map))return;
    const found=ids.map(id=>objects.get(id)).filter((o):o is Y.Map<unknown>=>o instanceof Y.Map);
    if(found.length)session.doc.transact(()=>{for(const object of found)object.set('removed',true);},session.origin);
}
/** Adds copies (ids and stacking are assigned here, in the given order, on top) in one transaction; returns the new ids. */
export function addSceneObjects(session:ArtifactSession,slideId:string,items:Omit<SceneObject,'id'|'z'>[]):string[]{
    writable(session);if(!items.length)return[];
    const design=readDesign(session.data,slideId);if(!design)throw new Error('Choose a native layout first.');
    const source=collection(session.data).get(slideId)!.get('design') as Y.Map<unknown>,objects=source.get('objects') as Y.Map<Y.Map<unknown>>;
    if(objects.size+items.length>64)throw new Told('This release supports 64 stored objects per slide, including recoverable removed objects.', 'office.slides.most_objects', { max: 64 });
    const top=Math.max(0,...design.objects.map(o=>o.z));
    const made=items.map((item,index)=>cleanSceneObject({...item,id:crypto.randomUUID(),z:top+1+index}));
    session.doc.transact(()=>{for(const object of made)objects.set(object.id,objectMap(object));},session.origin);
    return made.map(o=>o.id);
}
