import { writable } from 'svelte/store';
import { getTauriPlatform, isDesktopTauri } from '$lib/tauri-platform';
import { createFileExporter, exportFileName, MAX_NATIVE_EXPORT_BYTES, type ExportPorts, type ExportState } from './fileExportCore';

// Status contains no path, title, document content, account ID or retained Blob.
export const workspaceExportState=writable<ExportState>({phase:'idle',message:''});
const ports:ExportPorts={
    desktop:isDesktopTauri,
    native:async input=>{
        // A window of its own has no right to save; the main window asks for it.
        const {isDetachedWindow,saveThroughMain}=await import('$lib/detachedSession');
        if(isDetachedWindow())return saveThroughMain(input);
        // The save window belongs to the main one. Nobody sees it while that is minimised.
        const [{overMain},{invoke}]=await Promise.all([import('$lib/windowing/panelWindows'),import('@tauri-apps/api/core')]);
        return overMain(()=>invoke('workspace_export_file',{input}));
    },
    browser:(name,blob)=>{
        const url=URL.createObjectURL(blob),link=document.createElement('a');
        try {link.href=url;link.download=name;link.hidden=true;document.body.appendChild(link);link.click();}
        // Some browsers ask the person first, and need the address until there is an answer.
        finally {link.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000);}
    },
    digest:async buffer=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),byte=>byte.toString(16).padStart(2,'0')).join(''),
    state:state=>workspaceExportState.set(state)
};
const exporter=createFileExporter(ports);
const onAndroid=():boolean=>getTauriPlatform()==='android';

/** Save a file of a community through the same save window. The workspace's own
 * status line stays as it is; the caller tells the person. What is too big for
 * the save window goes to the downloads folder. */
export async function saveToComputer(name:string,blob:Blob):Promise<ExportState['phase']> {
    // The Android app has no save window, and a download ends nowhere there. The share sheet can
    // save too. It does not say what became of the file, so there is nothing to tell the person.
    if(onAndroid()){
        const {openAndroidShareSheet}=await import('$lib/share/androidShare');
        await openAndroidShareSheet({files:[new File([blob],exportFileName(name),{type:blob.type})]});
        return 'cancelled';
    }
    const quiet={...ports,desktop:()=>ports.desktop()&&blob.size<=MAX_NATIVE_EXPORT_BYTES,state:()=>{}};
    return (await createFileExporter(quiet).save(name,blob)).phase;
}

/** Compatible with existing workspace export actions; never leaves an unhandled
 * rejection. Native errors stay visible and do not trigger a second download. */
export function download(name:string,source:string|Blob,type='application/json'):void {
    if(exporter.busy)return;
    const saving=onAndroid()?saveToComputer(name,typeof source==='string'?new Blob([source],{type}):source):exporter.save(name,source,type);
    void saving.catch(()=>{
        workspaceExportState.set({phase:'error',message:'failed'});
    });
}
export function dismissExportStatus(){if(!exporter.busy)workspaceExportState.set({phase:'idle',message:''});}
