import * as Y from 'yjs';
import { writable, get } from 'svelte/store';
import { request, WorkspaceError, registerWorkspaceDisposer, type Scope, type ArtifactKind, type Meta, type Review } from './bridge';
import { Told } from './said';
import { inPieces, load, room, settled } from './pieces';
import { noteWaiting, OFFICE_DATABASE, sendSoon, waitingFiles } from './waiting';

export interface PrivateDraft {kind:'cell'|'review';text:string;context:Record<string,unknown>;updatedAt:number;}
export interface LocalArtifact {
    schema:1;key:string;scopeId:string;id:string;kind:ArtifactKind;format:string;title:string;
    update:Uint8Array;pending:Record<string,Uint8Array>;meta:Meta|null;reviews:Review[];
    updatedAt:number;sourceKey?:string;presentationSession?:string;original?:{name:string;type:string;blob:Blob};
    /** When this device created it (absent on records from before it was kept, and on documents opened from a share). */
    createdAt?:number;
    /** Private editing buffers, never included in a network update. */
    drafts?:Record<string,PrivateDraft>;
}
let database:Promise<IDBDatabase>|null=null;
function db():Promise<IDBDatabase>{
    if(database)return database;
    database=new Promise<IDBDatabase>((resolve,reject)=>{
        const open=indexedDB.open(OFFICE_DATABASE,1);
        open.onupgradeneeded=()=>{const store=open.result.createObjectStore('artifacts',{keyPath:'key'});store.createIndex('scope','scopeId');open.result.createObjectStore('private-notes',{keyPath:'key'});};
        open.onerror=()=>reject(open.error);
        open.onblocked=()=>reject(new Error('Another Wabi window must close its older workspace database.'));
        open.onsuccess=()=>{open.result.onversionchange=()=>{open.result.close();database=null;};resolve(open.result);};
    }).catch(error=>{database=null;throw error;});
    return database;
}
function key(scopeId:string,id:string){return `${scopeId}\u0000${id}`;}
export async function readLocal(scope:Scope,id:string):Promise<LocalArtifact|null>{
    const database=await db();return new Promise((resolve,reject)=>{const tx=database.transaction('artifacts','readonly');const r=tx.objectStore('artifacts').get(key(scope.scopeId,id));r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>reject(r.error);});
}
/** What this device still has of a shared file: the owner's own draft of a frozen one, or something the server doesn't have yet. */
export type Waiting='unpublished'|'unsent';
function waits({meta,pending}:Pick<LocalArtifact,'meta'|'pending'>):Waiting|null{
    if(!meta||!Object.keys(pending).length)return null;
    return meta.mode==='snapshot'&&meta.role==='owner'?'unpublished':'unsent';
}
export type LocalRow=Pick<LocalArtifact,'id'|'title'|'updatedAt'|'sourceKey'>&{waiting:Waiting|null};
export async function listLocal(scope:Scope,kind:ArtifactKind):Promise<LocalRow[]>{
    const database=await db(),rows=await new Promise<LocalRow[]>((resolve,reject)=>{
        const rows:LocalRow[]=[];
        const tx=database.transaction('artifacts','readonly');const r=tx.objectStore('artifacts').index('scope').openCursor(IDBKeyRange.only(scope.scopeId));
        r.onsuccess=()=>{const cursor=r.result;if(!cursor){resolve(rows.sort((a,b)=>b.updatedAt-a.updatedAt));return;}const row=cursor.value as LocalArtifact;if(row.kind===kind)rows.push({id:row.id,title:row.title,updatedAt:row.updatedAt,sourceKey:row.sourceKey,waiting:waits(row)});cursor.continue();};r.onerror=()=>reject(r.error);
    });
    // Yesterday's page in another window keeps no list of what waits.
    const known=waitingFiles(scope.scopeId),missed=rows.filter(row=>row.waiting==='unsent'&&!known.includes(row.id));
    for(const {id}of missed)noteWaiting(scope.scopeId,id,true);
    if(missed.length&&navigator.onLine)sendSoon();
    return rows;
}
/** All that is begun in one file and not sent yet. It has to hold the largest single one, and others beside it. */
const MAX_DRAFTS=24*1024*1024;
async function persist(input:LocalArtifact,add:Record<string,Uint8Array>,ack:string[],draftChanges:Record<string,PrivateDraft|null>={}):Promise<LocalArtifact>{
    const database=await db();return new Promise((resolve,reject)=>{
        const tx=database.transaction('artifacts','readwrite'),store=tx.objectStore('artifacts');let output:LocalArtifact;
        const read=store.get(input.key);
        read.onsuccess=()=>{try {
            const old=read.result as LocalArtifact|undefined;
            if(input.key!==key(input.scopeId,input.id)||old&&(old.scopeId!==input.scopeId||old.id!==input.id||old.kind!==input.kind))throw new Error('Workspace identity mismatch');
            const update=old?Y.mergeUpdates([old.update,input.update]):input.update;
            if(update.byteLength>12*1024*1024)throw new Told('Workspace exceeds local storage limit. Export a recovery copy.','office.trouble.too_large',{max:12});
            const pending={...(old?.pending||{}),...add};for(const id of ack)delete pending[id];
            const drafts={...(old?.drafts||{})};
            for(const [id,draft]of Object.entries(draftChanges)){if(draft===null)delete drafts[id];else drafts[id]=draft;}
            if(Object.keys(drafts).length>100||JSON.stringify(drafts).length>MAX_DRAFTS)throw new Error('Private recovery buffers are full. Export or resolve older drafts before continuing.');
            const newer=old?.meta&&(!input.meta||old.meta.revision>input.meta.revision)?old:input;
            output={...input,update,pending,meta:newer.meta,reviews:newer.reviews,drafts,original:input.original||old?.original,createdAt:input.createdAt??old?.createdAt};store.put(output);
        }catch(error){tx.abort();reject(error);}};
        tx.oncomplete=()=>{noteWaiting(output.scopeId,output.id,waits(output)==='unsent');resolve(output);};tx.onerror=()=>reject(tx.error||new Error('Local workspace save failed'));tx.onabort=()=>reject(tx.error||new Error('Local workspace save was interrupted'));
    });
}
export async function readPrivateNotes(scope:Scope,id:string):Promise<Record<string,string>>{
    const database=await db();return new Promise((resolve,reject)=>{const r=database.transaction('private-notes','readonly').objectStore('private-notes').get(key(scope.scopeId,id));r.onsuccess=()=>resolve(r.result?.notes||{});r.onerror=()=>reject(r.error);});
}
export async function savePrivateNote(scope:Scope,id:string,slide:string,text:string){
    if(text.length>32000)throw new Error('Speaker note limit exceeded');
    const database=await db();await new Promise<void>((resolve,reject)=>{const tx=database.transaction('private-notes','readwrite'),store=tx.objectStore('private-notes');const r=store.get(key(scope.scopeId,id));r.onsuccess=()=>store.put({key:key(scope.scopeId,id),notes:{...(r.result?.notes||{}),[slide]:text}});tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('Notes save interrupted'));});
}
export function to64(bytes:Uint8Array){let text='';for(let i=0;i<bytes.length;i+=16384)text+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(text);}
export function from64(value:string){if(typeof value!=='string'||value.length>18*1024*1024)throw new Error('Invalid or oversized workspace response');return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}
export function editText(text:Y.Text,value:string,origin:unknown){
    const old=text.toString();if(old===value)return;
    let start=0,endOld=old.length,endNew=value.length;
    while(start<endOld&&start<endNew&&old[start]===value[start])start++;
    if(start&&/[\uD800-\uDBFF]/.test(old[start-1]))start--;
    while(endOld>start&&endNew>start&&old[endOld-1]===value[endNew-1]){endOld--;endNew--;}
    if(endOld<old.length&&/[\uDC00-\uDFFF]/.test(old[endOld])){endOld++;endNew++;}
    text.doc!.transact(()=>{if(endOld>start)text.delete(start,endOld-start);if(endNew>start)text.insert(start,value.slice(start,endNew));},origin);
}
/** Why work isn't going out, or isn't being kept. ArtifactShell has the words for each. */
export type Trouble='refused'|'hour'|'full'|'protected'|'readonly'|'later'|'signin'|'gone'|'changed'|'device';
/** `error` is what the server or the browser said: for the log, not for the screen. */
interface Problem {trouble:Trouble;error:unknown;}
export interface SessionState {tick:number;status:string;waiting:Waiting|null;trouble:Trouble|null;error:unknown;meta:Meta|null;reviews:Review[];drafts:Record<string,PrivateDraft>;}
interface SyncResponse {meta:Meta;delta:string;reviews:Review[];accepted?:boolean;/** What the server has, if asked for it. */state?:string;}
/** Only the owner writes in a frozen file, and they decide when the others see it. */
const mayWrite=(meta:Meta|null)=>!meta||meta.role==='owner'||meta.role==='editor'&&meta.mode==='live';
/** Somebody's hour is used up, or the disk. The line is fine, so what others write still comes in, and the same goes in later. */
const FULL:Record<string,Trouble>={too_much_written:'hour',server_full:'full'};
const fullness=(error:unknown):Trouble|undefined=>error instanceof WorkspaceError&&error.code?FULL[error.code]:undefined;
/** The server only has no room for it at the moment. */
export const atLimit=(error:unknown)=>!!fullness(error);
/** One question to the server: what is new there? With `send`, changes go along. */
async function converse(scope:Scope,record:LocalArtifact,vector:Uint8Array,send:{publish:boolean;update:Uint8Array}|null,signal?:AbortSignal):Promise<SyncResponse>{
    // Many pieces on a fast line: "too many requests" only means "in a moment".
    const ask=async(body:Record<string,unknown>)=>{
        for(let again=0;;again++)try{return await request<SyncResponse>(scope,`/artifacts/${record.id}/sync`,{vector:to64(vector),...body},undefined,signal);}
        catch(error){if(!(error instanceof WorkspaceError)||error.status!==429||fullness(error)||again===5)throw error;await new Promise(resolve=>setTimeout(resolve,SOON*(again+1)));}
    };
    if(!send)return ask({});
    // Another window may store more meanwhile. That isn't part of what goes out here.
    const meta=record.meta!,whole=record.update,offer=(update:Uint8Array)=>ask({update:to64(update),generation:meta.generation,publish:send.publish,baseSequence:meta.sequence});
    try{return await offer(send.update);}
    catch(error){
        if(!(error instanceof WorkspaceError)||error.status!==424)throw error;
        // The change builds on something the server doesn't have. Then everything it lacks goes along.
        const {state}=await ask({state:true});if(state===undefined)throw error;
        return offer(settled(whole,from64(state)));
    }
}
function sameFile(record:LocalArtifact,response:SyncResponse){if(response.meta.id!==record.id||response.meta.kind!==record.kind)throw new WorkspaceError(502,'Server returned a different workspace.');}
/** What would go out, and under which rules. */
const offerOf=({pending,meta}:LocalArtifact)=>JSON.stringify([Object.keys(pending),meta!.role,meta!.generation,meta!.protectedRanges]);
/** The server understood and said no. Asking the same again changes nothing. */
const answered=(error:unknown)=>!!fullness(error)||error instanceof WorkspaceError&&error.status>=400&&error.status<500&&![408,425,429].includes(error.status);
/** It read these changes and doesn't want them. */
const refused=(error:unknown)=>answered(error)&&!fullness(error)&&![401,404,409].includes((error as WorkspaceError).status);
const tooLate=(error:unknown)=>error instanceof WorkspaceError&&error.status===409;
/** Pauses between two questions to the server, in milliseconds. */
const SOON=1200,HIDDEN=6000,LONGEST=30_000,ROOM_AGAIN=60_000,SAME_AGAIN=5*60_000;
/**
 * Changes this server said no to. It takes or refuses them as one, so they wait together, and the others'
 * changes keep coming in meanwhile. `offer` is what was sent and under which rules: the same goes out again
 * only at `again`, something else at `next`, and both at once when a server comes back.
 */
interface Refusal extends Problem {offer:string;wait:number;next:number;again:number;}
const liveSessions=new Map<string,ArtifactSession>();
const openings=new Map<string,Promise<ArtifactSession>>();
/** The last offer of each file that its server said no to, and until when a closed file keeps it to itself. `full`: it only had no room. */
const turnedDown=new Map<string,{offer:string;until:number;full:boolean}>();
/** Every window hears what another one stored. */
const COMMITTED='wabi-workspace-committed';
const channel=()=>typeof BroadcastChannel==='undefined'?null:new BroadcastChannel(COMMITTED);
export function onCommitted(listener:()=>void):()=>void{const bus=channel();if(bus)bus.onmessage=listener;return()=>bus?.close();}

/** Something begun and not sent yet. A suggested wording is a whole document, kept twice: as it was, and as it should be. */
const MAX_PRIVATE=8*1024*1024;
export class ArtifactSession {
    readonly doc=new Y.Doc();readonly origin={};
    readonly state=writable<SessionState>({tick:0,status:'Loading',waiting:null,trouble:null,error:null,meta:null,reviews:[],drafts:{}});
    readonly undo:Y.UndoManager;
    private localEpoch=0;private persistedEpoch=0;private persistedMeta='';
    private added:Record<string,Uint8Array>={};private acked:string[]=[];
    private draftChanges:Record<string,PrivateDraft|null>={};
    private saving:Promise<void>=Promise.resolve();private syncing:Promise<void>|null=null;
    private closing:Promise<boolean>|null=null;
    private saveTimer:ReturnType<typeof setTimeout>|null=null;private poll:ReturnType<typeof setTimeout>|null=null;
    private polling=false;private closed=false;private references=1;
    /** The last portion went through and there are more. */
    private more=false;
    /** What went wrong at the last exchange, until one goes through. */
    private problem:Problem|null=null;private refusal:Refusal|null=null;private failures=0;
    private abort=new AbortController();private bus:BroadcastChannel|null=null;private unregister:()=>void=()=>{};
    constructor(readonly scope:Scope,public record:LocalArtifact){
        if(record.update.length)Y.applyUpdate(this.doc,record.update,'initial');
        this.doc.getText('title');this.doc.getText('body');this.doc.getMap('data');
        this.undo=new Y.UndoManager([this.doc.getText('body'),this.doc.getText('title'),this.doc.getMap('data')],{trackedOrigins:new Set([this.origin]),captureTimeout:400});
        this.doc.on('update',this.changed);
        this.bus=channel();
        if(this.bus)this.bus.onmessage=event=>{if(event.data===record.key&&!this.closed&&scope.isCurrent())void this.reloadCommitted();};
        this.unregister=registerWorkspaceDisposer(record.kind,async()=>{if(!(await this.close(true)))throw new Error('Save failed. Export recovery before disabling this addon.');});
        window.addEventListener('beforeunload',this.beforeUnload);window.addEventListener('online',this.backOnline);document.addEventListener('visibilitychange',this.glance);
        this.persistedMeta=JSON.stringify(record.meta);this.show();if(record.meta)this.startPolling();
    }
    get id(){return this.record.id;}
    get title(){return this.doc.getText('title').toString();}
    get body(){return this.doc.getText('body');}
    get data(){return this.doc.getMap<unknown>('data');}
    get editable(){return mayWrite(this.record.meta);}
    get drafts(){const drafts={...(this.record.drafts||{})};for(const[id,draft]of Object.entries(this.draftChanges)){if(draft===null)delete drafts[id];else drafts[id]=draft;}return drafts;}
    get isClosed(){return this.closed;}
    private get waiting(){return waits({meta:this.record.meta,pending:{...this.record.pending,...this.added}});}
    retain(){if(this.closed||this.closing)throw new Error('Workspace is closing; reopen it after saving completes.');this.references++;return this;}
    async settled(){if(this.closing)await this.closing;}
    /** Capture raw cell/review input before blur, navigation, disable or reload. */
    stageDraft(id:string,draft:PrivateDraft|null){
        if(this.closed)throw new Error('Workspace is closed');
        if(draft&&JSON.stringify(draft).length>MAX_PRIVATE)throw new Error('Private editing buffer exceeds its size limit.');
        this.draftChanges[id]=draft;this.localEpoch++;
        this.state.update(value=>({...value,tick:value.tick+1,drafts:this.drafts,status:'Saving on this device…'}));
        this.scheduleSave();
    }
    private beforeUnload=(event:BeforeUnloadEvent)=>{
        if(this.localEpoch!==this.persistedEpoch||Object.keys(this.added).length||Object.keys(this.draftChanges).length){event.preventDefault();event.returnValue='';void this.flush().catch(()=>{});}
    };
    private scheduleSave(){if(this.saveTimer)clearTimeout(this.saveTimer);this.saveTimer=setTimeout(()=>void this.flush().catch(()=>{}),120);}
    private changed=(update:Uint8Array,origin:unknown)=>{
        if(this.closed)return;
        if(origin!=='storage')this.localEpoch++;
        if(!['initial','remote','storage'].includes(String(origin)))for(const piece of inPieces(update))this.added[crypto.randomUUID()]=piece;
        this.state.update(value=>({...value,tick:value.tick+1,status:Object.keys(this.added).length?'Saving on this device…':value.status}));this.scheduleSave();
    };
    /** `notSaved`: why this device could not keep the work just now. */
    private show(notSaved?:unknown){
        const waiting=this.waiting,offline=!navigator.onLine,frozen=this.record.meta?.mode==='snapshot'&&this.record.meta.role==='editor';
        const problem:Problem|null=notSaved?{trouble:'device',error:notSaved}:this.problem??this.refusal??(waiting&&!this.editable&&!frozen?{trouble:'readonly',error:null}:null);
        const trouble=problem?.trouble==='later'&&offline?null:problem?.trouble??null;
        const shared=waiting==='unpublished'?'Saved here · not published yet':offline&&(waiting||this.failures>0)?'Offline · changes saved here':waiting?'Saved here · waiting to sync':'Synced to this server';
        this.state.update(value=>({tick:value.tick,waiting,meta:this.record.meta,reviews:this.record.reviews,drafts:this.drafts,trouble,error:problem?.error??null,status:trouble?'Needs attention':this.record.meta?shared:'Saved on this device'}));
    }
    private async reloadCommitted(){
        try {const record=await readLocal(this.scope,this.id);if(!record||!this.scope.isCurrent()||this.closed)return;
            Y.applyUpdate(this.doc,record.update,'storage');
            if(!this.record.meta||(record.meta&&record.meta.revision>=this.record.meta.revision)){this.record.meta=record.meta;this.record.reviews=record.reviews;}
            // What waits is part of what is stored. One without the other would tick off work that never went out.
            this.record.update=record.update;this.record.pending=record.pending;this.record.drafts=record.drafts;this.show();
        }catch(error){this.show(error);}
    }
    flush():Promise<void>{
        if(this.saveTimer){clearTimeout(this.saveTimer);this.saveTimer=null;}
        const action=async()=>{
            if(this.closed)return;
            const added={...this.added},ack=[...this.acked],draftChanges={...this.draftChanges};
            const epoch=this.localEpoch,metadata=JSON.stringify(this.record.meta);
            if(epoch===this.persistedEpoch&&!Object.keys(added).length&&!ack.length&&!Object.keys(draftChanges).length&&metadata===this.persistedMeta)return;
            const input={...this.record,title:this.title,update:Y.encodeStateAsUpdate(this.doc),updatedAt:Date.now()};
            try {
                const saved=await persist(input,added,ack,draftChanges);
                this.persistedEpoch=epoch;this.persistedMeta=JSON.stringify(saved.meta);
                for(const id of Object.keys(added))delete this.added[id];
                for(const[id,draft]of Object.entries(draftChanges))if(this.draftChanges[id]===draft)delete this.draftChanges[id];
                this.acked=this.acked.filter(id=>!ack.includes(id));this.record=saved;
                Y.applyUpdate(this.doc,saved.update,'storage');this.bus?.postMessage(saved.key);this.show();
            }catch(error){this.show(error);throw error;}
        };
        const result=this.saving.catch(()=>{}).then(action);this.saving=result;return result;
    }
    private accept(response:SyncResponse,ack:string[]){
        if(this.closed||!this.scope.isCurrent())throw new WorkspaceError(401,'Workspace context changed; pending changes were retained.');
        sameFile(this.record,response);
        Y.applyUpdate(this.doc,from64(response.delta),'remote');
        if(!this.record.meta||response.meta.revision>=this.record.meta.revision){this.record.meta=response.meta;this.record.reviews=response.reviews;}
        this.acked.push(...ack);
    }
    async rememberPresentation(id:string):Promise<void>{
        if(this.closed||!this.scope.isCurrent()||this.record.kind!=='present'||!/^[0-9a-f-]{36}$/i.test(id))throw new Error('Invalid presentation association');
        this.record.presentationSession=id;this.localEpoch++;await this.flush();
    }
    async publish(mode:'snapshot'|'live'){
        if(this.record.meta){await this.sync(true);return;}
        await this.flush();const ids=Object.keys(this.record.pending);
        const response=await request<SyncResponse>(this.scope,'/artifacts',{id:this.id,kind:this.record.kind,format:this.record.format,mode,update:to64(settled(Y.encodeStateAsUpdate(this.doc)))},undefined,this.abort.signal);
        this.accept(response,response.accepted?ids:[]);await this.flush();this.startPolling();
    }
    /** Somebody asked for it: everything waiting goes out, also what was refused before. */
    async sync(publish=false):Promise<void>{
        // Publishing means what stood here when somebody asked. What another window writes meanwhile stays a draft, however long it takes.
        if(publish)await this.flush();
        const taken=publish?{update:this.record.update,pending:{...this.record.pending}}:null;
        while(this.syncing){const through=await this.syncing.then(()=>true,()=>false);if(through&&!publish&&this.waiting!=='unsent')return;}
        do await this.exchange(publish,true,taken);while(this.more);
        this.pollIn(SOON);
    }
    /** How the file stands on the server now, also while it refuses a change from here. What was under way may still be from before. */
    async look():Promise<void>{
        await this.syncing?.catch(()=>{});
        const refusal=this.refusal,ask=()=>this.syncing??this.exchange(false,false);
        // Refused just now: from here on that change is held back, and the question gets its answer.
        await ask().catch((error)=>{if(this.refusal===refusal)throw error;return ask();});
    }
    private exchange(publish:boolean,asked=true,taken:Pick<LocalArtifact,'update'|'pending'>|null=null):Promise<void>{
        const action=async()=>{
            this.more=false;
            if(this.closed||this.closing||!this.record.meta)return;
            if(!this.scope.isCurrent()){this.stopPolling();return;}
            await this.flush();
            const still=(pending:LocalArtifact['pending'])=>Object.fromEntries(Object.entries(pending).filter(([id])=>id in this.record.pending));
            const file=():LocalArtifact=>taken?{...this.record,update:taken.update,pending:still(taken.pending)}:this.record;
            const ready=()=>Object.keys(file().pending).length>0&&this.editable&&(this.record.meta!.mode==='live'||publish);
            // `look`: somebody froze the file, opened it up again or published from another device. How it stands now comes first.
            // `together`: a piece was refused, and what makes it right may be in the next one.
            let sending=false,look=false,together=!!this.refusal&&!fullness(this.refusal.error);
            for(let late=0;;){
                const what=file(),offer=offerOf(what);
                const held=!asked&&!!this.refusal&&Date.now()<(offer===this.refusal.offer?this.refusal.again:this.refusal.next);
                sending=ready()&&!held&&!look;
                const next=sending?load(what,together||what.meta!.mode!=='live',await room(this.scope,what.pending)):null,more=!!next&&next.ids.length<Object.keys(what.pending).length;
                try{this.accept(await converse(this.scope,what,Y.encodeStateVector(this.doc),next&&{publish,update:next.update},this.abort.signal),next?.ids??[]);this.more=more;}
                catch(error){
                    if(more&&!together&&refused(error)){together=true;continue;}
                    if(sending&&tooLate(error)&&late++<3){look=true;continue;}
                    this.failed(error,asked,sending?offer:null);throw error;
                }
                if(!look||!ready())break;
                look=false;
            }
            // It was away and is back, perhaps as a newer one that takes what the old one refused. One lost question isn't that.
            if(this.refusal&&this.failures>1)this.refusal.next=this.refusal.again=0;
            if(sending||!ready()){this.refusal=null;turnedDown.delete(this.record.key);}
            this.problem=null;this.failures=0;await this.flush();this.show();
        };
        return this.syncing=action().finally(()=>{this.syncing=null;});
    }
    private failed(error:unknown,asked:boolean,offer:string|null){
        if(error instanceof DOMException&&error.name==='AbortError')return;
        const status=error instanceof WorkspaceError?error.status:0,meta=this.record.meta!;
        const full=fullness(error),trouble:Trouble=full?full:!answered(error)?'later':status===401?'signin':status===404?'gone':status===409?'changed':status!==403?'refused':
            meta.role==='editor'&&this.record.kind==='sheets'&&meta.protectedRanges?.length?'protected':'readonly';
        if(offer!==null&&['refused','protected','readonly','hour','full'].includes(trouble)&&meta.mode==='live'){
            // A large picture would go over the line again each time, so the pauses get longer.
            const wait=full?Math.min(SAME_AGAIN,atLimit(this.refusal?.error)?this.refusal!.wait*2:ROOM_AGAIN):Math.min(LONGEST,(this.refusal?.wait??SOON/2)*2),now=Date.now(),again=now+(full?wait:SAME_AGAIN);
            // Too much at once only becomes more with the next change.
            this.refusal={offer,trouble,error,wait,next:status===413||full?again:now+wait,again};
            turnedDown.set(this.record.key,{offer,until:again,full:!!full});
        }else if(full)return this.show();// Publishing: whoever pressed the button hears it, and presses again.
        else this.failures++;
        // A lost question or two on a weak line is no news; the next one is on its way. So is a new sign-in.
        if(!['later','signin'].includes(trouble)||asked||this.failures>2)this.problem={trouble,error};
        this.show();
    }
    startPolling(){
        if(this.closed||this.closing||!this.record.meta||this.polling)return;this.polling=true;this.pollIn(100);
    }
    private pollIn(wait:number){
        if(this.poll)clearTimeout(this.poll);this.poll=null;if(!this.polling||this.closed)return;
        this.poll=setTimeout(async()=>{
            // Error and durable outbox remain visible.
            await(this.syncing??this.exchange(false,false)).catch(()=>{});
            this.pollIn(this.more?0:Math.max(document.hidden?HIDDEN:SOON,this.failures?Math.min(LONGEST,SOON*2**this.failures):0));
        },wait);
    }
    private backOnline=()=>{this.pollIn(100);};
    /** Somebody looks away, perhaps for good: the last words go out now. Somebody comes back: they see what the others did. */
    private glance=()=>{
        if(!document.hidden)this.pollIn(100);
        else if(this.polling&&!this.syncing&&!this.failures&&this.waiting==='unsent')void this.exchange(false,false).catch(()=>{});
    };
    stopPolling(){this.polling=false;if(this.poll)clearTimeout(this.poll);this.poll=null;}
    async access(grants:Record<string,string>,channelId:string|null,channelRole:string,mode:string,expectedRevision:number){
        if(!this.record.meta)throw new Error('Publish first');
        const response=await request<{meta:Meta}>(this.scope,`/artifacts/${this.id}/access`,{grants,channelId,channelRole,mode,expectedRevision},undefined,this.abort.signal);
        if(this.closed)return;this.record.meta=response.meta;await this.flush();this.startPolling();
    }
    async review(action:Record<string,unknown>){
        const response=await request<{meta:Meta;reviews:Review[]}>(this.scope,`/artifacts/${this.id}/reviews`,action,undefined,this.abort.signal);
        if(this.closed)return;this.record.meta=response.meta;this.record.reviews=response.reviews;await this.flush();
        // The comment is on the server. If the rest doesn't go through now, the notice says so.
        await(this.syncing??this.exchange(false,false)).catch(()=>{});
    }
    recovery(){return JSON.stringify({...this.record,drafts:this.drafts,update:to64(Y.encodeStateAsUpdate(this.doc)),pending:Object.fromEntries(Object.entries({...this.record.pending,...this.added}).map(([id,bytes])=>[id,to64(bytes)])),original:undefined},null,2);}
    async close(force=false):Promise<boolean>{
        if(this.closed)return true;if(this.closing)return this.closing;
        if(!force&&--this.references>0)return true;
        this.stopPolling();this.abort.abort();
        const finish=async()=>{
            try {await this.syncing?.catch(()=>{});await this.flush();}
            catch {this.references=0;this.abort=new AbortController();return false;}
            this.closed=true;if(this.saveTimer)clearTimeout(this.saveTimer);
            this.doc.off('update',this.changed);this.bus?.close();this.unregister();window.removeEventListener('beforeunload',this.beforeUnload);window.removeEventListener('online',this.backOnline);document.removeEventListener('visibilitychange',this.glance);
            this.undo.destroy();this.doc.destroy();if(liveSessions.get(this.record.key)===this)liveSessions.delete(this.record.key);
            // The last words follow. Nobody waits for that at the door.
            if(this.waiting==='unsent'&&navigator.onLine&&this.scope.isCurrent())sendSoon();
            return true;
        };
        // It couldn't be kept on this device, so the file stays open and goes on.
        this.closing=finish().finally(()=>{this.closing=null;if(!this.closed)this.startPolling();});return this.closing;
    }
}
export async function createArtifact(scope:Scope,kind:ArtifactKind,title:string,seed:(doc:Y.Doc)=>void,format='native',sourceKey?:string,original?:LocalArtifact['original']){
    if(!scope.isCurrent())throw new Error('Account changed before creating the document.');
    const id=crypto.randomUUID(),doc=new Y.Doc();let update:Uint8Array;
    try {doc.getText('title').insert(0,title.trim().slice(0,200)||'Untitled');doc.getText('body');doc.getMap('data');seed(doc);update=Y.encodeStateAsUpdate(doc);}
    finally {doc.destroy();}
    const record:LocalArtifact={schema:1,key:key(scope.scopeId,id),scopeId:scope.scopeId,id,kind,format,title,update,pending:{},meta:null,reviews:[],updatedAt:Date.now(),createdAt:Date.now(),sourceKey,original};
    const saved=await persist(record,{[crypto.randomUUID()]:update},[]);
    if(!scope.isCurrent())throw new Error('Account changed; the draft was preserved under its original account.');
    const session=new ArtifactSession(scope,saved);liveSessions.set(record.key,session);return session;
}
export async function openArtifact(scope:Scope,id:string,kind:ArtifactKind):Promise<ArtifactSession>{
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw new Error('Invalid workspace ID');
    if(!scope.isCurrent())throw new Error('Account changed');
    const k=key(scope.scopeId,id),opening=openings.get(k);
    if(opening){const session=await opening;if(!scope.isCurrent())throw new Error('Account changed');if(session.record.kind!==kind)throw new Error('Wrong workspace type');await session.settled();if(!session.isClosed)return session.retain();}
    const active=liveSessions.get(k);
    if(active){await active.settled();if(!active.isClosed&&active.scope.isCurrent()){if(active.record.kind!==kind)throw new Error('Wrong workspace type');return active.retain();}}
    const load=async()=>{
        let record=await readLocal(scope,id);
        if(!record){
            const response=await request<SyncResponse>(scope,`/artifacts/${id}/sync`,{vector:''});
            if(response.meta.kind!==kind||response.meta.id!==id)throw new Error('Wrong workspace identity or type');
            record={schema:1,key:k,scopeId:scope.scopeId,id,kind,format:response.meta.format,title:response.meta.title,update:from64(response.delta),pending:{},meta:response.meta,reviews:response.reviews,updatedAt:Date.now()};record=await persist(record,{},[]);
        }
        if(record.kind!==kind||record.key!==k||record.scopeId!==scope.scopeId)throw new Error('Wrong local workspace identity');
        if(!scope.isCurrent())throw new Error('Account changed');
        const session=new ArtifactSession(scope,record);liveSessions.set(k,session);return session;
    };
    const promise=load();openings.set(k,promise);
    try {return await promise;}finally{if(openings.get(k)===promise)openings.delete(k);}
}
const maySend=(meta:Meta)=>meta.mode==='live'&&mayWrite(meta);
/** Sends what a closed file still holds. What is stored on this device is enough for that; nothing opens. */
async function deliver(scope:Scope,id:string):Promise<void>{
    const k=key(scope.scopeId,id);
    // An open file sends by itself.
    if(liveSessions.has(k)||openings.has(k))return;
    let record=await readLocal(scope,id);
    if(!record||waits(record)!=='unsent'){noteWaiting(scope.scopeId,id,false);return;}
    // After a no, or in a frozen file, how things stand now comes first: the owner may have changed their mind.
    const before=turnedDown.get(k);let together=!!before&&!before.full;
    for(let look=!maySend(record.meta!)||!!before,late=0;;){
        const offer=offerOf(record),known=turnedDown.get(k);
        if(!look&&known?.offer===offer&&Date.now()<known.until)return;
        const next=look?null:load(record,together,await room(scope,record.pending)),more=!!next&&next.ids.length<Object.keys(record.pending).length;
        let response:SyncResponse;
        try{response=await converse(scope,record,Y.encodeStateVectorFromUpdate(record.update),next&&{publish:false,update:next.update});sameFile(record,response);}
        catch(error){
            if(!look&&tooLate(error)&&late++<3){look=true;continue;}
            if(more&&!together&&refused(error)){together=true;continue;}
            if(!look&&answered(error)&&(error as WorkspaceError).status!==401)turnedDown.set(k,{offer,until:Date.now()+(fullness(error)?ROOM_AGAIN:SAME_AGAIN),full:!!fullness(error)});
            throw error;
        }
        record=await persist({...record,title:look||more?record.title:response.meta.title,update:Y.mergeUpdates([record.update,from64(response.delta)]),meta:response.meta,reviews:response.reviews},{},next?.ids??[]);
        const bus=channel();bus?.postMessage(k);bus?.close();
        if(!look){turnedDown.delete(k);together=false;}
        if(waits(record)!=='unsent'||!maySend(response.meta)||liveSessions.has(k)||openings.has(k))return;
        look=false;
    }
}
let delivering:Promise<unknown>=Promise.resolve();
/** Files that didn't get through last time. They go last, so a big one on a weak line doesn't hold up the small ones. */
const stuck=new Set<string>();
const noConnection=(error:unknown)=>error instanceof TypeError||error instanceof DOMException&&error.name==='TimeoutError'||error instanceof WorkspaceError&&error.status===401;
/** Sends what closed files still hold, one after the other and in one window only. True: something still waits. */
export function sendWaiting(scope:Scope):Promise<boolean>{
    const work=async()=>{
        for(const id of waitingFiles(scope.scopeId).sort((a,b)=>Number(stuck.has(a))-Number(stuck.has(b)))){
            if(!scope.isCurrent())return false;
            // One file that doesn't get through doesn't hold up the next. Without a connection none does.
            try{await deliver(scope,id);stuck.delete(id);}
            catch(error){stuck.add(id);if(noConnection(error))break;}
        }
        return waitingFiles(scope.scopeId).length>0;
    };
    const turn=delivering.then(()=>navigator.locks?navigator.locks.request('wabi-office-outbox',work):work());
    delivering=turn.catch(()=>{});return turn;
}
/** The files of every account on this device that hold something their server doesn't have. */
export async function allWaiting():Promise<Pick<LocalArtifact,'scopeId'|'id'>[]>{
    const database=await db();return new Promise((resolve,reject)=>{
        const rows:Pick<LocalArtifact,'scopeId'|'id'>[]=[],r=database.transaction('artifacts','readonly').objectStore('artifacts').openCursor();
        r.onsuccess=()=>{const cursor=r.result;if(!cursor){resolve(rows);return;}const row=cursor.value as LocalArtifact;if(waits(row)==='unsent')rows.push({scopeId:row.scopeId,id:row.id});cursor.continue();};r.onerror=()=>reject(r.error);
    });
}
export async function makePrivateCopy(session:ArtifactSession):Promise<ArtifactSession>{
    await session.flush();const update=settled(Y.encodeStateAsUpdate(session.doc)),title=`${session.title.slice(0,185)} — copy`;
    const copy=await createArtifact(session.scope,session.record.kind,title,doc=>{Y.applyUpdate(doc,update);editText(doc.getText('title'),title,'initial');},session.record.format,undefined,session.record.original);
    // Private notes stay on this device and retain their own permission boundary.
    if(session.record.kind==='present'){
        try {const notes=await readPrivateNotes(session.scope,session.id);for(const [slide,text]of Object.entries(notes))await savePrivateNote(copy.scope,copy.id,slide,text);}
        catch(error){await copy.close();throw error;}
    }
    return copy;
}
export { download } from './fileExport';
export {Y};
