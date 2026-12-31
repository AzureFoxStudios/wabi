export const MAX_NATIVE_EXPORT_BYTES = 32 * 1024 * 1024;
export interface NativeExportInput { protocol: 1; suggestedName: string; bytesBase64: string; byteLength: number; }
export type NativeExportReply = { status:'cancelled' } | { status:'saved'; bytesWritten:number; directorySynced:boolean; sha256:string };
/** The sentences in the language files: office.exported.* */
export type Exported = 'downloading'|'too_big'|'asking'|'cancelled'|'saved'|'saved_loosely'|'unsure'|'failed';
export type ExportState = { phase:'idle'|'saving'|'saved'|'cancelled'|'download-requested'|'error'|'uncertain'; message:Exported|'' };
export interface ExportPorts {
    desktop:()=>boolean;
    native:(input:NativeExportInput)=>Promise<unknown>;
    browser:(name:string,blob:Blob)=>void;
    digest:(bytes:ArrayBuffer)=>Promise<string>;
    state:(state:ExportState)=>void;
}
export function exportFileName(name:string):string {
    const value=name.replace(/[\u0000-\u001f\u007f/\\:<>"|?*\u202a-\u202e\u2066-\u2069]/gu,'_').trim();
    return value || 'Wabi-export.bin';
}
function encode(bytes:Uint8Array):string {
    const chunks:string[]=[];
    for(let at=0;at<bytes.length;at+=16384) chunks.push(String.fromCharCode(...bytes.subarray(at,at+16384)));
    return btoa(chunks.join(''));
}
/** One explicit user action; never retry, auto-download or retain export bytes. */
export function createFileExporter(ports:ExportPorts) {
    let busy=false;
    return {
        get busy(){return busy;},
        async save(name:string,source:string|Blob,type='application/json'):Promise<ExportState> {
            if(busy) throw new Error('Another export is already in progress. Finish or cancel its dialog first.');
            busy=true;
            const finish=(phase:ExportState['phase'],message:Exported)=>{const result={phase,message};ports.state(result);return result;};
            let invoked=false;
            try {
                const blob=typeof source==='string'?new Blob([source],{type}):source;
                const filename=exportFileName(name);
                if(!ports.desktop()) {
                    ports.browser(filename,blob);
                    return finish('download-requested','downloading');
                }
                if(blob.size>MAX_NATIVE_EXPORT_BYTES) return finish('error','too_big');
                finish('saving','asking');
                const buffer=await blob.arrayBuffer();
                const expectedDigest=await ports.digest(buffer);
                const input:NativeExportInput={protocol:1,suggestedName:filename,bytesBase64:encode(new Uint8Array(buffer)),byteLength:blob.size};
                invoked=true;
                const result=await ports.native(input) as NativeExportReply;
                if(result?.status==='cancelled')return finish('cancelled','cancelled');
                if(result?.status!=='saved'||result.bytesWritten!==blob.size||result.sha256!==expectedDigest||typeof result.directorySynced!=='boolean') {
                    return finish('uncertain','unsure');
                }
                return finish('saved',result.directorySynced?'saved':'saved_loosely');
            } catch(error) {
                // Native error strings may hold paths; they stay out of shared views.
                console.error('[office] export',error);
                return finish(invoked?'uncertain':'error',invoked?'unsure':'failed');
            } finally {busy=false;}
        }
    };
}
