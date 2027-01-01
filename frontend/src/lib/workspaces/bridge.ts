import { get, writable } from 'svelte/store';
import { mobileTabQueue } from '$lib/mobileTabQueue';
import { captureNotebookOwner, notebookOwner } from '$lib/notes/scope';
import { getServerUrl, activeServerUrl } from '$lib/serverUrl';
import { getAuthToken, onSignedOutHere } from '$lib/authSession';
import { tryRefresh } from '$lib/api/authRefresh';

export type ArtifactKind = 'document' | 'sheets' | 'present';
export type Tool = 'documents' | 'sheets' | 'present' | 'audience';
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export interface ProtectedRange {id:string;sheetId:string;rows:string[];columns:string[];label:string;}
export interface Meta {
    id:string;kind:ArtifactKind;format:string;title:string;mode:'live'|'snapshot';
    generation:number;accessRevision:number;sequence:number;revision:number;
    ownerUserId:number;role:Role;grants:Record<string,Role>|null;
    channelId:string|null;channelRole:Role;updatedAt:number;protectedRanges?:ProtectedRange[];
    /** The server can delete comments, and counts only those still open. One from before counts all of them. */
    reviewDelete?:boolean;
}
export interface Review {id:string;authorUserId:number;authorName:string;kind:'comment'|'suggestion';body:string;anchor:string|null;proposal:string|null;state:string;createdAt:number;parentId?:string|null;}
export interface Target {id?:string;sessionId?:string;anchor?:string;source?:{title:string;content:string;format:string;sourceKey:string};shareMode?:'snapshot'|'live';}
export const targets=writable<Partial<Record<Tool,Target>>>({});

// A handoff may contain private Reader text. It must not survive a server,
// account or logout transition and seed a document in the next identity.
let lastOwner:string|null|undefined;
let lastServer:string|undefined;
notebookOwner.subscribe(value=>{
    const owner=value.owner?.scopeId??null;
    if(lastOwner!==undefined&&owner!==lastOwner)targets.set({});
    lastOwner=owner;
});
activeServerUrl.subscribe(server=>{
    if(lastServer!==undefined&&server!==lastServer)targets.set({});
    lastServer=server;
});
onSignedOutHere(()=>targets.set({}));

/** The workspace view each office tab belongs to: a joined presentation is part of Present. */
export type OfficeView = 'documents' | 'sheets' | 'present';
export const OFFICE_TOOL_VIEW: Readonly<Record<Tool, OfficeView>> = {documents:'documents',sheets:'sheets',present:'present',audience:'present'};
/** One name per place on every platform (design contract §8.2); `audience` is the "Presentation" crumb. */
export const OFFICE_TAB_LABEL: Readonly<Record<Tool, string>> = {documents:'Documents',sheets:'Sheets',present:'Present',audience:'Presentation'};
/** The addon id of a tool's tab (`addon:` + this is the queue token). */
export function workspaceTabId(tool:Tool):`workspace-${Tool}` {return `workspace-${tool}`;}
/**
 * Register a tool's addon tab when it is absent and return its addon id. It neither
 * navigates, activates the tab nor touches `targets`.
 */
export function ensureWorkspaceTab(tool:Tool):string {
    const id=workspaceTabId(tool);
    if(!get(mobileTabQueue.addonTabs).some(tab=>tab.id===id))mobileTabQueue.registerAddonTab({id,label:OFFICE_TAB_LABEL[tool],shortLabel:OFFICE_TAB_LABEL[tool]});
    return id;
}
/**
 * Prepare a fresh entry into a tool from the workspace navigation and return its addon id:
 * exactly `openWorkspace(tool)` minus the `wabi:navigate` dispatch and the activation, which
 * the navigation owns (so choosing Documents from the folio does not navigate twice).
 * The editor mounts anew on every entry and applies `targets[tool]`; a handoff target is
 * one-shot, so it is cleared here. Otherwise the last handoff would replay: a Share dialog
 * opening by itself, an import preview, a deleted Reader document re-created.
 */
export function enterWorkspaceTab(tool:Tool):string {
    targets.update(value=>({...value,[tool]:{}}));
    return ensureWorkspaceTab(tool);
}
export function openWorkspace(tool:Tool,target:Target={}) {
    window.dispatchEvent(new CustomEvent('wabi:navigate',{detail:{view:'chat',preserveRightPanel:true}}));
    targets.update(value=>({...value,[tool]:target}));
    mobileTabQueue.openAddonTab(ensureWorkspaceTab(tool));
}
export function workspaceLink(server:string,id:string,kind:ArtifactKind,anchor?:string){
    const url=new URL(server);url.searchParams.set('workspaceArtifact',id);url.searchParams.set('workspaceKind',kind);
    if(anchor)url.searchParams.set('workspaceAnchor',anchor);
    return url.toString();
}
export function presentationLink(server:string,id:string){const url=new URL(server);url.searchParams.set('workspaceSession',id);return url.toString();}
export interface Scope {scopeId:string;server:string;isCurrent:()=>boolean;}
export async function captureScope():Promise<Scope>{
    const owner=await captureNotebookOwner();const server=getServerUrl().replace(/\/$/,'');
    if(!owner.isCurrent())throw new WorkspaceError(401,'Account changed while opening the workspace.');
    return {scopeId:owner.scopeId,server,isCurrent:()=>owner.isCurrent()&&getServerUrl().replace(/\/$/,'')===server};
}
/** `code` names a limit that was reached (limitRefusal.ts). */
export class WorkspaceError extends Error {constructor(public status:number,message:string,public code?:string){super(message);}}

export async function request<T>(scope:Scope,path:string,body?:unknown,method?:string,signal?:AbortSignal):Promise<T>{
    const current=()=>{if(!scope.isCurrent())throw new WorkspaceError(401,'Account or server changed. Local work is retained.');};
    current();
    const controller=new AbortController();
    const cancel=()=>controller.abort(signal?.reason);
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    const text=body===undefined?undefined:JSON.stringify(body);
    // Pictures take their time on a weak line: a second more for every 6 KB.
    const timer=setTimeout(()=>controller.abort(new DOMException('Workspace request timed out; local work is retained.','TimeoutError')),45_000+(text?.length??0)/6);
    const send=()=>{
        const token=getAuthToken(scope.server);
        if(!token)throw new WorkspaceError(401,'Sign in to share work. Local editing remains available.');
        // Something small still arrives when the window closes behind it. Browsers don't allow that for more than 64 KB.
        const keepalive=typeof document!=='undefined'&&document.hidden&&!!text&&text.length<30_000;
        return fetch(`${scope.server}/api/workspace${path}`,{method:method||(body===undefined?'GET':'POST'),headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},body:text,keepalive,signal:controller.signal});
    };
    try {
        let response=await send();
        // A device that slept wakes up with a sign-in that ran out. It is renewed once.
        if(response.status===401&&await tryRefresh(scope.server)){current();response=await send();}
        current();
        const limit=32*1024*1024;
        if(Number(response.headers.get('content-length'))>limit)throw new WorkspaceError(413,'Workspace response exceeds the supported size.');
        const reader=response.body?.getReader();let text='';
        if(reader){
            const decoder=new TextDecoder();let bytes=0;
            try {while(true){const item=await reader.read();if(item.done)break;bytes+=item.value.byteLength;if(bytes>limit){await reader.cancel();throw new WorkspaceError(413,'Workspace response exceeds the supported size.');}text+=decoder.decode(item.value,{stream:true});}text+=decoder.decode();}
            finally {reader.releaseLock();}
        }else{text=await response.text();if(text.length>limit)throw new WorkspaceError(413,'Workspace response exceeds the supported size.');}
        // Parsing is asynchronous relative to identity changes, too.
        current();
        let value:Record<string,unknown>;
        try {value=JSON.parse(text);if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();}
        catch {throw new WorkspaceError(response.ok?502:response.status,'Server did not return workspace data.');}
        current();
        if(!response.ok)throw new WorkspaceError(response.status,String(typeof value.error==='string'?value.error:typeof value.message==='string'?value.message:`Workspace request failed (${response.status})`).slice(0,2000),typeof value.code==='string'?value.code:undefined);
        return value as T;
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
}
const disposers=new Map<ArtifactKind,Set<()=>Promise<void>>>();
export function registerWorkspaceDisposer(kind:ArtifactKind,fn:()=>Promise<void>){let set=disposers.get(kind);if(!set)disposers.set(kind,set=new Set());set.add(fn);return()=>set!.delete(fn);}
export async function closeWorkspaceKind(kind:ArtifactKind){for(const fn of [...(disposers.get(kind)||[])])await fn();}
export interface AudienceSlide{id:string;title:string;body:string;layout:string;image:string|null;design?:import('./scene').SlideDesign;}
export interface AudienceState{id:string;controller:number;canControl:boolean;generation:number;sequence:number;slideId:string;edition:string;slides:AudienceSlide[]|null;sourceSequence:number;blank:boolean;paused:boolean;ended:boolean;aspect:number;controllerConnected?:boolean;controllerLost?:boolean;pointer?:{x:number;y:number;slideId:string}|null;}
export function workspaceToolFromTab(tab:string|null|undefined):Tool|null {
    const id=tab?.startsWith('addon:workspace-')?tab.slice('addon:workspace-'.length):'';
    return ['documents','sheets','present','audience'].includes(id)?id as Tool:null;
}
