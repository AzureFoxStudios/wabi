<script lang="ts">
    import SuggestionList from '$lib/suggestions/SuggestionList.svelte';
    let suggestionList = $state<SuggestionList>();
    import {onDestroy,tick} from 'svelte';
    import Icon from '$lib/components/ui/Icon.svelte';
    import Menu from '$lib/components/ui/Menu.svelte';
    import Notice from '$lib/components/ui/Notice.svelte';
    import Tooltip from '$lib/components/ui/Tooltip.svelte';
    import type {IconName} from '$lib/components/ui/icons';
    import type {MenuEntry} from '$lib/components/context-menu/ContextMenu.svelte';
    import {toast} from '$lib/toast';
    import {confirmAction} from '$lib/confirm';
    import {_} from '$lib/i18n';
    import './sheets.css';
    import {download,Y,type ArtifactSession,type PrivateDraft} from '../session';
    import {request,type Meta,type ProtectedRange} from '../bridge';
    import {parseAnchor,rangeAnchor} from '../anchors';
    import {orderedSheets,snapshot,sheets,setCell,setCells,setStyle,styleOf,cfRules,addCfRule,removeCfRule,formatValue,newSheet as addSheet,renameSheet,reorderSheet,removeSheet,restoreSheet,insertAxis,removeAxis,cornersAfter,reorderRows,columnWidth,setColumnWidth,fill,recoverRemoved,cachedResultIsStale,cellKey,heads,inputOf,type CellStyle,type CellTarget,type Change} from './model';
    import {CF_OPS,cfResolve,cfStyleAt,cfSummary,type CfOp,type CfRule} from './conditional';
    import {columnName,literal,type CellVersion,type Scalar,type WorkbookSnapshot} from './formula';
    import type {Calculation} from './calculate';
    import {MOST_PIECES,references,sortRows,stretches,takesSeveral} from './viewRows';
    import {SheetWorker} from './workerClient';
    import {commitDirection,endTarget,homeTarget,jumpTarget,nextInRange,pageTarget,parseAddress,stepTo,type Direction,type Pos} from './gridNav';
    import {accept as acceptName,callAt,signatureParts,suggest} from './autocomplete';
    import {FUNCTION_CATALOG,type FunctionInfo} from './functionCatalog';
    import {arrowAction,canPoint,liveSpan,pointInsert,type EditMode,type PointSpan} from './pointMode';
    import {cycleAbsolute,shiftFormulaText} from './refText';
    import {carried,followMove,followOrder,type Followed,type Place} from './follow';
    import {asOneStep,rehearse} from './rehearsal';
    import {hasFormulas,type Move} from './moves';
    import {fillValues} from './fillSeries';
    import {findCells,replaceInput,stepHit,type FindCell,type FindOptions} from './sheetFind';
    import {autoSumRange,excelSerial,explainError} from './cellHelpers';
    import {coveredBy,limitTo,NotTaken,placesIn,protectedUnder,whatIsLeft,THINGS,type Corners,type Places} from './sharedLimits';
    import {askTakes,rememberedTakes} from './serverRules';
    import {MAX_CLIP_CELLS,WABI_CELLS_MIME,fillPlacements,parseClip,parseTsv,placeClip,valuesToTsv,type CellClip,type Placement} from './clipboard';
    let {session,onselection,onactivesheet,focusAnchor}:{session:ArtifactSession;onselection?:(anchor:string|null)=>void;onactivesheet?:(id:string)=>void;focusAnchor?:string|null}=$props();
    const sessionState=session.state;
    let sheetId=$state(''),selectedRow=$state(''),selectedColumn=$state(''),endRow=$state(''),endColumn=$state('');
    let filter=$state(''),sort=$state<'none'|'asc'|'desc'>('none'),sortColumn=$state(''),scrollTop=$state(0),viewportHeight=$state(600);
    let grid:HTMLDivElement,formulaInput:HTMLInputElement;
    let cellEditor=$state<HTMLTextAreaElement>();
    let draft=$state(''),editing=$state(false),error=$state(''),chart=$state<'none'|'bar'|'line'|'pie'>('none');
    // The cell editor lives in the cell (Excel's Enter/Edit modes); the formula bar is a second view of the same draft.
    let editMode=$state<EditMode>('enter'),editSurface=$state<'cell'|'bar'>('bar'),caret=$state(0),suggestHidden=$state(false);
    let pointSpan:PointSpan|null=null,pointAnchor:Pos|null=null,pointCursor:Pos|null=null,pointDragging=false,dragSelecting=false,pointerHandled=false,dragTop=0;
    let dragging=$state(false);
    let pointCells=$state<{r0:number;r1:number;c0:number;c1:number}|null>(null),popup=$state<{left:number;top:number}|null>(null);
    const suggestId='sheet-suggest-'+crypto.randomUUID();
    let nameText=$state(''),nameFocused=false,liveWidth=$state<{id:string;width:number}|null>(null);
    let cellMenuAnchor=$state<HTMLElement|null>(null),cellMenuOpen=$state(false);
    // Enter and Tab inside a selection of several cells move the active cell within it while the selection stays; the
    // selection's own corner (selectedRow/Column) is untouched, and any change to the selection puts the active cell back.
    let inner=$state<{row:string;column:string}|null>(null);
    const activeRow=$derived(inner?.row??selectedRow),activeColumn=$derived(inner?.column??selectedColumn);
    $effect(()=>{void selectedRow;void selectedColumn;void endRow;void endColumn;void sheetId;inner=null;});
    let dragPoint:{x:number;y:number}|null=null,dragFrame=0,fillDragging=false;
    let fillHandle=$state<{left:number;top:number}|null>(null),fillPreview=$state<{r0:number;r1:number;c0:number;c1:number;direction:'down'|'right'}|null>(null);
    let findOpen=$state(false),findReplace=$state(false),findQuery=$state(''),findWith=$state(''),findCase=$state(false),findWhole=$state(false),findInput=$state<HTMLInputElement>();
    let editingTarget:{sheet:string;row:string;column:string;parents:string[]}|null=null;
    let bufferId='cell:'+crypto.randomUUID();
    let protectionOpen=$state(false),protectBusy=$state(false),recoveryOpen=$state(false),freeze=$state(true);
    let calculations=$state<Calculation>({values:{},errors:{}}),calculating=$state(false),dataEpoch=$state(0);
    let calculationId=0,calculationTimer:ReturnType<typeof setTimeout>|undefined,disposed=false;
    let lastAnchor:string|null=null,lastFocused:string|null|undefined,lastSheet='';
    const changed=()=>dataEpoch++;
    session.doc.on('update',changed);
    const engine=new SheetWorker();
    const available=$derived.by(()=>{dataEpoch;return orderedSheets(session.data);});
    const book=$derived.by(()=>{dataEpoch;return snapshot(session.data);});
    const current=$derived(book.sheets.find(sheet=>sheet.id===sheetId)||book.sheets[0]);
    const ysheet=$derived(current?sheets(session.data).get(current.id):undefined);
    const editable=$derived.by(()=>{$sessionState.meta;return session.editable;});
    const protections=$derived($sessionState.meta?.protectedRanges||[]);
    const cellDrafts=$derived(Object.entries($sessionState.drafts).filter(([,entry])=>entry.kind==='cell'));
    const removedSheets=$derived.by(()=>{
        dataEpoch;
        const entries=Array.from(sheets(session.data),([id,sheet])=>({id,name:String(sheet.get('name')),removed:sheet.get('removed')}));
        const shown=new Set(orderedSheets(session.data).map(({id})=>id));return entries.filter(sheet=>sheet.removed&&!shown.has(sheet.id));
    });
    // Rows are 28px (40 on touch screens, so a finger can pick one).
    const baseRow=typeof window!=='undefined'&&window.matchMedia?.('(pointer: coarse)').matches?40:28;
    const rowHeight=$derived.by(()=>{dataEpoch;const styles=ysheet?.get('styles');return styles instanceof Y.Map&&Array.from(styles.values()).some(style=>(style as CellStyle).wrap)?72:baseRow;});
    const rows=$derived.by(()=>{
        if(!current)return[];let result=current.rows;
        if(filter){const query=filter.toLocaleLowerCase();result=result.filter(row=>current.columns.some(column=>value(row.id,column.id).toLocaleLowerCase().includes(query)));}
        // The column stays the one that was chosen: the rows don't jump when somebody clicks another cell.
        if(sort!=='none'&&current.columns.some(column=>column.id===sortColumn))result=sortRows(result,row=>({value:raw(row.id,sortColumn),failed:!!calculations.errors[`${current.id}/${cellKey(row.id,sortColumn)}`]}),sort==='desc');return result;
    });
    const first=$derived(Math.max(0,Math.floor(scrollTop/rowHeight)-5));
    const last=$derived(Math.min(rows.length,first+Math.ceil(viewportHeight/rowHeight)+12));
    const visible=$derived(rows.slice(first,last));
    const selectedVersions=$derived(current?heads(current.cells[cellKey(activeRow,activeColumn)]||[]):[]);
    const selection=$derived.by(()=>{
        if(!current)return[];
        const a=rows.findIndex(row=>row.id===selectedRow),b=rows.findIndex(row=>row.id===(endRow||selectedRow));
        const c=current.columns.findIndex(column=>column.id===selectedColumn),d=current.columns.findIndex(column=>column.id===(endColumn||selectedColumn));
        if(Math.min(a,b,c,d)<0)return[];const result:CellTarget[]=[];
        for(let r=Math.min(a,b);r<=Math.max(a,b);r++)for(let x=Math.min(c,d);x<=Math.max(c,d);x++)result.push({row:rows[r].id,column:current.columns[x].id});return result;
    });
    const selectedSet=$derived(new Set(selection.map(cell=>cellKey(cell.row,cell.column))));
    const selectionProtected=$derived(selection.some(cell=>isProtected(cell.row,cell.column)));
    const selectedStyle=$derived.by(()=>{dataEpoch;return ysheet?styleOf(ysheet,activeRow,activeColumn):{} as CellStyle;});
    const allowSelected=$derived(editable&&!selectionProtected);
    const suggestions=$derived(editing&&!suggestHidden?suggest(draft,caret,FUNCTION_CATALOG):[]);
    const callHint=$derived.by(()=>{
        if(!editing)return null;const call=callAt(draft,caret),info=call?FUNCTION_CATALOG.find(item=>item.name===call.name):undefined;
        return call&&info?{info,parts:signatureParts(info.signature,call.argIndex)}:null;
    });
    // Anchor the suggestion list and argument hint under whichever editor is open.
    $effect(()=>{
        const shown=editing && !suggestions.length && callHint!==null;void editSurface;
        if(!shown){popup=null;return;}
        void tick().then(()=>{const el=editorEl();if(!el)return;const box=el.getBoundingClientRect();popup={left:box.left,top:box.bottom+2};});
    });
    // Whatever ends an edit (Enter, Esc, a click elsewhere, the formula bar) also ends point mode.
    $effect(()=>{if(!editing){resetPoint();suggestHidden=false;suggestionList?.reset();}});
    function isProtected(row:string,column:string){return $sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===current?.id&&range.rows.includes(row)&&range.columns.includes(column));}
    function permitted(cells:CellTarget[]){if(!editable)throw new Error('This workbook is read-only.');if(cells.some(cell=>isProtected(cell.row,cell.column)))throw new Error('This selection includes an owner-protected cell. Make a private copy or ask the owner to remove protection.');}
    /** Formulas that change along with what somebody does. All of them or none: a protected one can't stay behind and count something else. */
    function maySend(followed:Followed,open:Parameters<typeof cellAt>[0][]){
        if(open.length)throw new Error($_('office.sheets.formula_open',{values:{cell:cellAt(open[0])}}));
        if($sessionState.meta&&$sessionState.meta.role!=='owner'&&[...followed].some(([sheet,cells])=>cells.some(({row,column})=>protections.some(range=>range.sheetId===sheet&&range.rows.includes(row)&&range.columns.includes(column)))))throw new Error($_('office.sheets.protected_formula'));
        if([...followed.values()].some(cells=>cells.length>20000))throw new Error('Batch exceeds the supported edit-history limit; nothing was changed.');
        for(const[sheet,cells]of followed)for(const{row,column,input}of cells)if(input.length>8192)throw new Error($_('office.sheets.formula_too_long',{values:{cell:cellAt({sheet,row,column})}}));
        return followed;
    }
    const sendAlong=(data:typeof session.data,followed:Followed)=>{for(const[sheet,cells]of followed)setCells(data,sheet,cells,session.origin);};
    function attempt(fn:()=>void){error='';try{fn();}catch(e){error=say(e);}}
    // ---- a shared spreadsheet holds only what its server takes (see sharedLimits.ts) ----
    let asking=false;
    async function askServer(){
        if(asking)return;asking=true;
        try{const takes=await askTakes(session.scope);if(!disposed)limitTo(session.data,takes);}catch{/* What it said last time holds. */}finally{asking=false;}
    }
    const isShared=$derived(!!$sessionState.meta);
    $effect(()=>{if(isShared){limitTo(session.data,rememberedTakes(session.scope.server));void askServer();}});
    /** What went wrong, in words. The server may have been updated a minute ago: it is asked again, for the next try. */
    function say(e:unknown):string{
        if(!(e instanceof NotTaken))return e instanceof Error?e.message:String(e);
        if(e.what==='long')return $_('office.sheets.formula_long');
        if(e.what==='full')return $_('office.sheets.too_large');
        void askServer();const what=e.what==='functions'?e.name:$_(THINGS[e.what]);
        return $_(e.answered?'office.sheets.server_older':'office.sheets.server_silent',{values:{what}});
    }
    $effect(()=>{if(current&&!current.rows.some(row=>row.id===selectedRow)){selectedRow=current.rows[0]?.id||'';endRow='';}if(current&&!current.columns.some(column=>column.id===selectedColumn)){selectedColumn=current.columns[0]?.id||'';endColumn='';}});
    $effect(()=>{if(!editing&&current)draft=selectedVersions.length===1?inputOf(selectedVersions[0],book,current.id):'';});
    /** Formulas that show another result because somebody cut and pasted here. It stays until it is read or the move is undone. */
    let told=$state.raw<{sheet:string;cell:string;move:string;places:Place[]}[]>([]);
    const comparing=new Set<SheetWorker>();
    const othersNow=$derived.by(()=>{
        const sheets=new Map(book.sheets.map(sheet=>[sheet.id,sheet])),there=({sheet,row,column}:Place)=>sheets.get(sheet)?.cells[cellKey(row,column)]?.some(({expression})=>expression);
        const all=told.filter(({sheet,cell,move})=>sheets.get(sheet)?.cells[cell]?.some(({id})=>id===move)).flatMap(({places})=>places).filter(there);
        return[...new Map(all.map(place=>[[place.sheet,place.row,place.column].join('|'),place])).values()];
    });
    /** Each move by a worker of its own: the one that calculates the sheet drops what is no longer the newest. */
    function compare(move:Move){
        if(!hasFormulas(move.before))return;
        const [{sheet,row,column}]=move.to,cell=cellKey(row,column),version=heads(move.after.sheets.find(({id})=>id===sheet)?.cells[cell]||[])[0]?.id,worker=new SheetWorker();if(!version)return;
        comparing.add(worker);
        void worker.run<Place[]>('compare',move).then(places=>{if(!disposed&&places.length)told=[...told,{sheet,cell,move:version,places}];}).catch(e=>{if(!disposed)console.error('[sheets] comparing',e);}).finally(()=>{comparing.delete(worker);worker.close();});
    }
    $effect(()=>{
        const source=book,id=++calculationId;if(calculationTimer)clearTimeout(calculationTimer);calculating=true;
        calculationTimer=setTimeout(()=>{void engine.run<Calculation>('calculate',source).then(result=>{if(!disposed&&id===calculationId){calculations=result;calculating=false;}}).catch(e=>{if(!disposed&&id===calculationId){error=e.message;calculating=false;}});},180);
    });
    $effect(()=>{
        let anchor:string|null=null;
        if(current&&selection.length){const rs=[...new Set(selection.map(cell=>cell.row))],cs=[...new Set(selection.map(cell=>cell.column))];if(rs.length<=40&&cs.length<=40){try{anchor=rangeAnchor(current.id,rs,cs,`${current.name}: ${columnName(current.columns.findIndex(column=>column.id===cs[0]))}${current.rows.findIndex(row=>row.id===rs[0])+1}`);}catch{/* Large ranges still support ordinary editing. */}}}
        if(anchor!==lastAnchor){lastAnchor=anchor;onselection?.(anchor);}if(current&&lastSheet!==current.id){lastSheet=current.id;onactivesheet?.(current.id);}
    });
    $effect(()=>{
        const raw=focusAnchor;if(!raw||raw===lastFocused)return;const anchor=parseAnchor(raw);if(anchor?.kind!=='range')return;lastFocused=raw;
        if(!commit())return;filter='';sort='none';sheetId=anchor.sheetId;selectedRow=anchor.rows[0];selectedColumn=anchor.columns[0];endRow=anchor.rows.at(-1)||'';endColumn=anchor.columns.at(-1)||'';
        const target=book.sheets.find(sheet=>sheet.id===anchor.sheetId),index=target?.rows.findIndex(row=>row.id===selectedRow)??-1;if(index>=0&&grid){grid.scrollTop=index*rowHeight;scrollTop=grid.scrollTop;grid.focus();}
    });
    onDestroy(()=>{disposed=true;session.doc.off('update',changed);calculationId++;if(calculationTimer)clearTimeout(calculationTimer);engine.close();for(const worker of comparing)worker.close();});
    function value(row:string,column:string):string{
        if(!current||!ysheet)return'';const key=`${current.id}/${cellKey(row,column)}`,versions=heads(current.cells[cellKey(row,column)]||[]);
        if(versions.length>1)return'#CONFLICT!';if(calculations.errors[key])return versions[0]?.cached!==undefined?`${String(versions[0].cached??'')} ${cachedResultIsStale(session.data)?'STALE':'†'}`:calculations.errors[key];
        return formatValue(calculations.values[key]??typed(versions[0]),styleOf(ysheet,row,column));
    }
    /** A typed (non-formula) value shows at once, before the calculator answers or if it cannot. */
    function typed(version:CellVersion|undefined):Scalar{
        if(!version)return null;if(version.literal!==undefined)return version.literal;
        return version.input.startsWith('=')?null:literal(version.input);
    }
    function beginEdit(){if(!editable||!current||isProtected(activeRow,activeColumn))return;if(!editingTarget){editingTarget={sheet:current.id,row:activeRow,column:activeColumn,parents:selectedVersions.map(version=>version.id)};bufferId='cell:'+crypto.randomUUID();}editing=true;}
    function stage(value:string){draft=value;if(!editingTarget)beginEdit();if(!editingTarget)return;const target=editingTarget;attempt(()=>session.stageDraft(bufferId,{kind:'cell',text:value,context:{...target},updatedAt:Date.now()}));}
    // The owner froze the file or took the access away in the middle of a cell: what was typed waits under "Recover cell drafts".
    $effect(()=>{if(editing&&!editable){editing=false;editingTarget=null;}});
    function commit():boolean{
        if(!editing)return true;if(!editingTarget)return false;const target=editingTarget;
        try{
            if(!editable)throw new Error('Editing permission changed. The unsubmitted cell draft is retained privately.');
            if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===target.sheet&&range.rows.includes(target.row)&&range.columns.includes(target.column)))throw new Error('This cell is now protected. The draft is retained privately.');
            setCell(session.data,target.sheet,target.row,target.column,draft,session.origin,undefined,target.parents);
            session.stageDraft(bufferId,null);editing=false;editingTarget=null;error='';return true;
        }catch(e){error=say(e);return false;}
    }
    function cancelEdit(){if(!editingTarget)return;attempt(()=>{session.stageDraft(bufferId,null);editing=false;editingTarget=null;draft=selectedVersions.length===1&&current?inputOf(selectedVersions[0],book,current.id):'';grid?.focus();});}
    function choose(row:string,column:string,extend=false):boolean{if(!commit())return false;grid?.focus();inner=null;if(extend){endRow=row;endColumn=column;}else{selectedRow=row;selectedColumn=column;endRow='';endColumn='';}return true;}
    function startEdit(){void openEditor('edit');}

    // ---- the cell editor: Excel's Enter, Edit and Point modes ----
    // The editor sits in the cell. The formula bar is a second view of the same draft: click into it and the
    // cell editor hands over; both write through stage(), so drafts, protection and conflict rules are unchanged.
    const editorEl=()=>editSurface==='cell'&&cellEditor?cellEditor:formulaInput;
    function syncCaret(){caret=editorEl()?.selectionStart??draft.length;}
    async function setDraftAt(text:string,from:number,to=from){stage(text);await tick();const el=editorEl();if(!el)return;el.setSelectionRange(from,to);caret=from;}
    /** F2 and double click open in Edit mode, caret at the end. Typing opens in Enter mode with the typed character. */
    async function openEditor(mode:EditMode,seed?:string){
        if(!allowSelected)return;beginEdit();if(!editing)return;
        editSurface='cell';editMode=mode;suggestHidden=false;suggestionList?.reset();resetPoint();
        if(seed!==undefined)stage(seed);
        await tick();const el=cellEditor;if(!el)return;
        el.focus();el.setSelectionRange(el.value.length,el.value.length);syncCaret();
    }
    function resetPoint(){pointSpan=null;pointAnchor=null;pointCursor=null;pointCells=null;}
    // Typing or deleting ends point mode (the next click starts a new reference); our own reference writes go through setDraftAt, not here.
    function cellInput(event:Event){stage((event.currentTarget as HTMLInputElement).value);resetPoint();suggestHidden=false;suggestionList?.reset();syncCaret();}
    function cellBlur(event:FocusEvent){
        if(event.relatedTarget===formulaInput){editSurface='bar';editMode='edit';return;}
        if(!document.hasFocus())return;
        commit();
    }
    function takeSuggestion(info:FunctionInfo){const next=acceptName(draft,caret,info.name);suggestionList?.reset();resetPoint();void setDraftAt(next.text,next.caret);}
    function arrowDirection(key:string):Direction|null{return key==='ArrowUp'?'up':key==='ArrowDown'?'down':key==='ArrowLeft'?'left':key==='ArrowRight'?'right':null;}
    /** Keys inside either editor. Tab accepts a function suggestion; Enter and Tab otherwise commit and move, as in Excel. */
    function editorKeydown(event:KeyboardEvent){
        if(event.isComposing||event.keyCode===229)return;
        const el=event.currentTarget as HTMLInputElement|HTMLTextAreaElement,key=event.key,at=el.selectionStart??draft.length;
        // Keep Enter as spreadsheet commit. Tab accepts the active function.
        if(key!=='Enter' && suggestions.length && suggestionList?.handleKey(event))return;
        if(key==='Escape'){event.preventDefault();cancelEdit();return;}
        // Alt+Enter starts a new line inside the cell, as in Excel.
        if(key==='Enter'&&event.altKey&&el===cellEditor){event.preventDefault();const end=el.selectionEnd??at;void setDraftAt(draft.slice(0,at)+'\n'+draft.slice(end),at+1);return;}
        if(key==='Enter'||key==='Tab'){event.preventDefault();if(commitAndMoveInRange(key,event.shiftKey))return;commitAndMove(commitDirection(key,event.shiftKey));return;}
        if(key==='F2'){event.preventDefault();editMode=editMode==='enter'?'edit':'enter';resetPoint();return;}
        if(key==='F4'){event.preventDefault();const result=cycleAbsolute(draft,el.selectionStart??0,el.selectionEnd??0);if(result)void setDraftAt(result.text,result.selStart,result.selEnd);return;}
        const direction=arrowDirection(key);
        if(direction&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
            const action=arrowAction(editMode,draft,at,!!liveSpan(draft,pointSpan));
            if(action==='caret')return;
            event.preventDefault();
            if(action==='point')pointMove(direction,event.shiftKey);else commitAndMove(direction);
        }
    }
    function activePos():Pos{return{r:Math.max(0,rows.findIndex(item=>item.id===activeRow)),c:Math.max(0,(current?.columns??[]).findIndex(item=>item.id===activeColumn))};}
    function focusPos():Pos{return{r:Math.max(0,rows.findIndex(item=>item.id===(endRow||selectedRow))),c:Math.max(0,(current?.columns??[]).findIndex(item=>item.id===(endColumn||selectedColumn)))};}
    function ensureVisible(r:number){if(!grid)return;const top=r*rowHeight;if(top<grid.scrollTop)grid.scrollTop=top;else if(top>grid.scrollTop+grid.clientHeight-96)grid.scrollTop=top-grid.clientHeight+96;}
    function selectPos(pos:Pos,extend=false){if(!current)return;const row=rows[pos.r],column=current.columns[pos.c];if(row&&column&&choose(row.id,column.id,extend)){ensureVisible(pos.r);void tick().then(()=>grid?.querySelector<HTMLElement>(extend?'td.edge-b.edge-r':'td.active')?.scrollIntoView({block:'nearest',inline:'nearest'}));}}
    const multiCell=()=>!!bounds&&(bounds.r1>bounds.r0||bounds.c1>bounds.c0);
    function setActiveWithin(pos:Pos){
        if(!current)return;const row=rows[pos.r],column=current.columns[pos.c];if(!row||!column)return;
        inner=row.id===selectedRow&&column.id===selectedColumn?null:{row:row.id,column:column.id};
        ensureVisible(pos.r);void tick().then(()=>grid?.querySelector<HTMLElement>('td.active')?.scrollIntoView({block:'nearest',inline:'nearest'}));
    }
    function moveWithinRange(key:'Enter'|'Tab',shift:boolean):boolean{if(!bounds||!multiCell())return false;setActiveWithin(nextInRange(bounds,activePos(),key,shift));return true;}
    function commitAndMoveInRange(key:'Enter'|'Tab',shift:boolean):boolean{
        if(!bounds||!multiCell())return false;
        const from=activePos();if(!commit())return true;
        setActiveWithin(nextInRange(bounds,from,key,shift));grid?.focus();return true;
    }
    function commitAndMove(direction:Direction){
        if(!current)return;const from=activePos();if(!commit())return;
        selectPos(stepTo(from,direction,rows.length,current.columns.length));grid?.focus();
    }
    /** Arrow keys while a formula wants a reference move a highlighted cell and write its address. */
    function pointMove(direction:Direction,extend:boolean){
        if(!current)return;
        const next=stepTo(pointCursor??activePos(),direction,rows.length,current.columns.length);
        pointCursor=next;if(!extend||!pointAnchor)pointAnchor=next;
        ensureVisible(next.r);writePoint();
    }
    /** The rows somebody sees from `a` to `b`, by their number in the sheet. */
    const sheetRowsOf=(a:number,b:number)=>rows.slice(Math.min(a,b),Math.max(a,b)+1).map(row=>sheetRow.get(row.id)!);
    function writePoint(){
        if(!pointAnchor||!pointCursor)return;
        const at=editorEl()?.selectionStart??draft.length,picked=sheetRowsOf(pointAnchor.r,pointCursor.r),pieces=stretches(picked).length;
        // Rows that lie apart in the sheet are written one by one, where the formula takes several ranges.
        const span=liveSpan(draft,pointSpan);
        if(pieces>1&&(pieces>MOST_PIECES||!takesSeveral(draft,span?.start??at,span?.end??at))){
            // Not the first of them alone either: that would be a number nobody asked for.
            if(span){pointSpan=null;pointCells=null;void setDraftAt(draft.slice(0,span.start)+draft.slice(span.end),span.start);}
            error=$_('office.sheets.rows_apart');return;
        }
        error='';
        const result=pointInsert(draft,at,references(picked,Math.min(pointAnchor.c,pointCursor.c),Math.max(pointAnchor.c,pointCursor.c)),pointSpan);
        pointSpan=result.span;
        pointCells={r0:Math.min(pointAnchor.r,pointCursor.r),r1:Math.max(pointAnchor.r,pointCursor.r),c0:Math.min(pointAnchor.c,pointCursor.c),c1:Math.max(pointAnchor.c,pointCursor.c)};
        void setDraftAt(result.text,result.caret);
    }
    // ---- the mouse: click and drag to select; while a formula wants a reference, click and drag write it ----
    /** Inside an open editor the mouse and the clipboard belong to the text. */
    const inEditor=(event:Event)=>event.target instanceof HTMLInputElement||event.target instanceof HTMLTextAreaElement;
    /** Whether the formula being typed goes on with a cell. */
    const wantsCell=()=>editing&&draft.startsWith('=')&&(!!liveSpan(draft,pointSpan)||canPoint(draft,editorEl()?.selectionStart??draft.length));
    function cellPointerDown(event:PointerEvent,r:number,c:number,rowId:string,columnId:string){
        if(inEditor(event))return;
        pointerHandled=event.pointerType==='mouse';
        if(!pointerHandled||event.button!==0)return;
        if(editing){
            if(wantsCell()){
                event.preventDefault();
                const pos={r,c};
                if(event.shiftKey&&pointAnchor&&liveSpan(draft,pointSpan))pointCursor=pos;else{pointAnchor=pos;pointCursor=pos;}
                pointDragging=true;writePoint();startDragLoop(event);return;
            }
        }
        dragSelecting=choose(rowId,columnId,event.shiftKey);
        if(dragSelecting)startDragLoop(event);
    }
    // One animation-frame loop serves every drag in the grid (selecting, writing a formula's range, the fill handle): it
    // scrolls when the pointer nears an edge, then reads the cell under the pointer, so the range keeps growing while the
    // mouse is held still at the edge, as in Excel.
    function startDragLoop(event:PointerEvent){dragPoint={x:event.clientX,y:event.clientY};dragTop=grid.getBoundingClientRect().top;dragging=true;if(!dragFrame)dragFrame=requestAnimationFrame(dragLoop);}
    function dragTrack(event:PointerEvent){if(dragSelecting||pointDragging||fillDragging)dragPoint={x:event.clientX,y:event.clientY};}
    function dragLoop(){
        dragFrame=0;
        if((!dragSelecting&&!pointDragging&&!fillDragging)||!dragPoint||!grid)return;
        const box=grid.getBoundingClientRect(),edge=36,left=box.left+52,top=box.top+rowHeight;
        const speed=(distance:number)=>Math.min(24,Math.max(4,Math.round((edge-distance)/2)));
        let dx=0,dy=0;
        if(dragPoint.x<left+edge)dx=-speed(dragPoint.x-left);else if(dragPoint.x>box.right-edge)dx=speed(box.right-dragPoint.x);
        if(dragPoint.y<top+edge)dy=-speed(dragPoint.y-top);else if(dragPoint.y>box.bottom-edge)dy=speed(box.bottom-dragPoint.y);
        if(dx||dy){grid.scrollLeft+=dx;grid.scrollTop+=dy;}
        dragTo(dragPoint);
        dragFrame=requestAnimationFrame(dragLoop);
    }
    /**
     * The range reaches to the cell under this point. A message above the grid can push it down in the middle of a
     * drag; the drag stays with the cells it is on.
     */
    function dragTo(point:{x:number;y:number}){
        const box=grid.getBoundingClientRect(),x=Math.min(Math.max(point.x,box.left+54),box.right-14),y=Math.min(Math.max(point.y+box.top-dragTop,box.top+rowHeight+2),box.bottom-14);
        const cell=document.elementFromPoint(x,y)?.closest<HTMLElement>('td[data-row]');
        if(cell){
            const rowId=cell.dataset.row!,columnId=cell.dataset.col!,r=rowIndex.get(rowId),c=colIndex.get(columnId);
            if(r!==undefined&&c!==undefined){
                if(pointDragging){if(pointCursor?.r!==r||pointCursor?.c!==c){pointCursor={r,c};writePoint();}}
                else if(fillDragging)fillPreview=fillExtent(r,c);
                else if(endRow!==rowId||endColumn!==columnId){endRow=rowId;endColumn=columnId;}
            }
        }
    }
    function endDrag(event?:PointerEvent){
        // A quick drag is over before a frame came: the cell somebody let go on still belongs to it.
        if(event?.type==='pointerup'&&dragPoint&&grid&&(dragSelecting||pointDragging||fillDragging))dragTo({x:event.clientX,y:event.clientY});
        if(fillDragging)finishFill();
        dragSelecting=false;pointDragging=false;fillDragging=false;dragPoint=null;dragging=false;
        if(dragFrame){cancelAnimationFrame(dragFrame);dragFrame=0;}
    }
    // ---- the fill handle: drag the selection's corner down or across to repeat or continue it ----
    $effect(()=>{
        void bounds;void scrollTop;void dataEpoch;void tableWidth;void liveWidth;void editing;
        void tick().then(()=>{
            const corner=grid?.querySelector<HTMLElement>('td.edge-b.edge-r');
            if(!corner||!grid||!bounds||editing||!allowSelected){fillHandle=null;return;}
            const box=corner.getBoundingClientRect(),host=grid.getBoundingClientRect();
            fillHandle={left:box.right-host.left+grid.scrollLeft,top:box.bottom-host.top+grid.scrollTop};
        });
    });
    function fillExtent(r:number,c:number){
        const b=bounds;if(!b)return null;
        if(r>b.r1&&(c<=b.c1||r-b.r1>=c-b.c1))return{r0:b.r1+1,r1:r,c0:b.c0,c1:b.c1,direction:'down' as const};
        if(c>b.c1)return{r0:b.r0,r1:b.r1,c0:b.c1+1,c1:c,direction:'right' as const};
        return null;
    }
    function fillStart(event:PointerEvent){
        if(event.button!==0||!bounds)return;
        event.preventDefault();event.stopPropagation();
        fillDragging=true;fillPreview=null;startDragLoop(event);
    }
    function finishFill(){
        const preview=fillPreview,b=bounds;fillDragging=false;fillPreview=null;
        if(!preview||!b||!current)return;
        attempt(()=>{
            const sheet=current!,limits={rows:sheet.rows.length,columns:sheet.columns.length},placements:Placement[]=[];
            const input=(r:number,c:number)=>cellInputText(rows[r].id,sheet.columns[c].id);
            if(preview.direction==='down'){
                for(let c=b.c0;c<=b.c1;c++){
                    const source:string[]=[];for(let r=b.r0;r<=b.r1;r++)source.push(input(r,c));
                    fillValues(source,preview.r1-b.r1).forEach((filled,index)=>{const r=b.r1+1+index;placements.push({r,c,input:shiftFormulaText(filled.input,filled.shift?rowOf(r)-rowOf(r-filled.shift):0,0,limits)});});
                }
            }else{
                for(let r=b.r0;r<=b.r1;r++){
                    const source:string[]=[];for(let c=b.c0;c<=b.c1;c++)source.push(input(r,c));
                    fillValues(source,preview.c1-b.c1).forEach((filled,index)=>placements.push({r,c:b.c1+1+index,input:shiftFormulaText(filled.input,0,filled.shift,limits)}));
                }
            }
            if(placements.length>MAX_CLIP_CELLS)throw new Error(`Fill up to ${MAX_CLIP_CELLS.toLocaleString()} cells at once.`);
            const changes=placements.map(place=>({row:rows[place.r].id,column:sheet.columns[place.c].id,input:place.input}));
            permitted(changes);setCells(session.data,sheet.id,changes,session.origin);
            // The selection grows to include what was filled; the anchor moves to its top-left so it can grow either way.
            selectedRow=rows[b.r0].id;selectedColumn=sheet.columns[b.c0].id;
            endRow=rows[preview.direction==='down'?preview.r1:b.r1].id;endColumn=sheet.columns[preview.direction==='right'?preview.c1:b.c1].id;
        });
    }
    // ---- find and replace (Ctrl+F, Ctrl+H) ----
    const findOptions=$derived<FindOptions>({query:findQuery,caseSensitive:findCase,wholeCell:findWhole});
    const findHits=$derived.by(()=>{
        if(!findOpen||!findQuery||!current)return[];
        dataEpoch;const cells:FindCell[]=[];
        for(const[key,versions]of Object.entries(current.cells)){
            if(!heads(versions).some(version=>version.input!==''))continue;
            const[rowId,columnId]=key.split('|'),r=rowIndex.get(rowId),c=colIndex.get(columnId),text=cellInputText(rowId,columnId);
            if(r!==undefined&&c!==undefined&&text)cells.push({r,c,input:text});
        }
        return findCells(cells,findOptions);
    });
    const findKeys=$derived(new Set(findHits.map(hit=>cellKey(rows[hit.r]?.id??'',current?.columns[hit.c]?.id??''))));
    const findPosition=$derived.by(()=>{const here=activePos();return findHits.findIndex(hit=>hit.r===here.r&&hit.c===here.c);});
    async function openFind(replace:boolean){findOpen=true;findReplace=replace;await tick();findInput?.focus();findInput?.select();}
    function closeFind(){findOpen=false;grid?.focus();}
    // Selecting a cell focuses the grid; while stepping through matches the caret must stay in the find bar.
    function keepFocus(action:()=>void){const focused=document.activeElement as HTMLElement|null;action();if(focused?.closest('.sheet-find'))focused.focus();}
    function findStepTo(forward:boolean){if(!findHits.length)return;const index=stepHit(findHits,activePos(),forward);if(index>=0)keepFocus(()=>selectPos(findHits[index]));}
    async function onFindInput(){
        await tick();if(!findHits.length)return;
        const here=activePos(),index=stepHit(findHits,{r:here.r,c:here.c-1},true);if(index>=0)selectPos(findHits[index]);
        findInput?.focus();
    }
    function replaceChanges(hits:Pos[]){
        const changes:(CellTarget&{input:string})[]=[];
        for(const hit of hits){const row=rows[hit.r].id,column=current!.columns[hit.c].id,next=replaceInput(cellInputText(row,column),findOptions,findWith);if(next!==null)changes.push({row,column,input:next});}
        return changes;
    }
    function replaceCurrent(){
        if(!current)return;
        attempt(()=>{
            const here=activePos(),hit=findHits.find(item=>item.r===here.r&&item.c===here.c);
            if(hit){const changes=replaceChanges([hit]);permitted(changes);setCells(session.data,current!.id,changes,session.origin);}
            void tick().then(()=>findStepTo(true));
        });
    }
    function replaceAllHits(){
        if(!current)return;
        attempt(()=>{
            const changes=replaceChanges(findHits);
            if(!changes.length)return;
            if(changes.length>MAX_CLIP_CELLS)throw new Error(`Replace up to ${MAX_CLIP_CELLS.toLocaleString()} cells at once.`);
            permitted(changes);setCells(session.data,current!.id,changes,session.origin);
            toast(`Replaced in ${changes.length} cell${changes.length===1?'':'s'}.`,{tone:'info'});
        });
    }
    function findKeydown(event:KeyboardEvent){
        if(event.isComposing)return;
        if(event.key==='Enter'){event.preventDefault();if((event.currentTarget as HTMLElement).getAttribute('aria-label')==='Replace with')replaceCurrent();else findStepTo(!event.shiftKey);}
        else if(event.key==='Escape'){event.preventDefault();closeFind();}
    }
    function cellClick(event:MouseEvent,rowId:string,columnId:string){
        if(inEditor(event))return;
        if(pointerHandled){pointerHandled=false;return;}
        // A finger writes the cell into the formula too.
        if(wantsCell()){pointAnchor=pointCursor={r:rowIndex.get(rowId)??0,c:colIndex.get(columnId)??0};writePoint();return;}
        choose(rowId,columnId,event.shiftKey);
    }
    function selectColumn(index:number,extend=false){
        if(!current||!rows.length||!current.columns[index]||!commit())return;grid?.focus();
        const id=current.columns[index].id;selectedRow=rows[0].id;endRow=rows.at(-1)!.id;
        if(extend&&selectedColumn)endColumn=id;else{selectedColumn=id;endColumn=id;}
    }
    function selectRow(index:number,extend=false){
        if(!current||!rows[index]||!commit())return;grid?.focus();
        const id=rows[index].id;selectedColumn=current.columns[0].id;endColumn=current.columns.at(-1)!.id;
        if(extend&&selectedRow)endRow=id;else{selectedRow=id;endRow=id;}
    }
    function selectAll(){if(!current||!rows.length||!commit())return;grid?.focus();selectedRow=rows[0].id;selectedColumn=current.columns[0].id;endRow=rows.at(-1)!.id;endColumn=current.columns.at(-1)!.id;}
    /** One of several versions of the active cell wins, as it was: with its kind, and with the result an imported formula brought along. */
    function keepVersion({input,expression,literal,cached,imported}:CellVersion){
        attempt(()=>{
            if(!current)return;permitted([{row:activeRow,column:activeColumn}]);
            const whole={...(expression?{expression}:{}),...(literal!==undefined?{literal}:{}),...(cached!==undefined?{cached}:{}),...(imported?{imported}:{})};
            setCell(session.data,current.id,activeRow,activeColumn,input,session.origin,whole);
        });
    }
    // ---- the name box: type a cell or range and press Enter to go there ----
    $effect(()=>{if(!nameFocused)nameText=cellName;});
    function goToName(){
        if(!current)return;const target=parseAddress(nameText,current.rows.length,current.columns.length);
        if(!target){error=`"${nameText.trim()}" is not a cell or range on this sheet.`;nameText=cellName;return;}
        const inView=(pos:Pos):Pos=>({r:rows.findIndex(row=>row.id===current!.rows[pos.r].id),c:pos.c});
        const from=inView(target.from),to=target.to?inView(target.to):null;
        if(from.r<0||(to&&to.r<0)){error='That cell is hidden by your filter.';nameText=cellName;return;}
        error='';selectPos(from);if(to)selectPos(to,true);grid?.focus();
    }
    function nameKeydown(event:KeyboardEvent){
        if(event.key==='Enter'){event.preventDefault();goToName();}
        else if(event.key==='Escape'){event.preventDefault();nameText=cellName;grid?.focus();}
    }
    // ---- column width: drag a header's right edge (a live preview, saved once on release); double click fits the text ----
    const widthOf=(id:string)=>liveWidth?.id===id?liveWidth.width:ysheet?columnWidth(ysheet,id):100;
    // A fixed-layout table must be told its width, or the browser squeezes every column to fit the window.
    const tableWidth=$derived(52+(current?.columns??[]).reduce((sum,column)=>sum+widthOf(column.id),0));
    function resizeStart(event:PointerEvent,columnId:string){
        if(event.button!==0||!editable)return;
        event.preventDefault();event.stopPropagation();
        const handle=event.currentTarget as HTMLElement,startX=event.clientX,startWidth=widthOf(columnId);
        handle.setPointerCapture(event.pointerId);
        const move=(e:PointerEvent)=>{liveWidth={id:columnId,width:Math.max(60,Math.min(600,Math.round(startWidth+e.clientX-startX)))};};
        const done=(e:PointerEvent)=>{
            handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',done);handle.removeEventListener('pointercancel',done);
            const next=liveWidth;liveWidth=null;
            if(next&&e.type==='pointerup'&&next.width!==startWidth)attempt(()=>setColumnWidth(session.data,current!.id,columnId,next.width,session.origin));
        };
        handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',done);handle.addEventListener('pointercancel',done);
    }
    function autoFit(columnId:string){
        if(!current||!editable)return;const context=document.createElement('canvas').getContext('2d');if(!context)return;
        context.font=getComputedStyle(grid).font||'13px sans-serif';
        let widest=context.measureText(columnName(current.columns.findIndex(column=>column.id===columnId))).width;
        for(const row of current.rows.slice(0,2000)){const text=value(row.id,columnId);if(text)widest=Math.max(widest,context.measureText(text).width);}
        const width=Math.max(60,Math.min(600,Math.ceil(widest+24)));
        attempt(()=>setColumnWidth(session.data,current!.id,columnId,width,session.origin));
    }
    // ---- the cell menu: right click, the Menu key or Shift+F10 ----
    function openCellMenu(event:MouseEvent,rowId:string,columnId:string){
        if(inEditor(event))return;
        event.preventDefault();
        if(!selectedSet.has(cellKey(rowId,columnId))&&!choose(rowId,columnId))return;
        cellMenuAnchor=event.currentTarget as HTMLElement;cellMenuOpen=true;
    }
    function insertAt(kind:'rows'|'columns',offset:0|1){
        if(!current)return;
        attempt(()=>{
            if(!commit())throw new Error('Resolve the current cell edit first.');permitted([]);
            const list=kind==='rows'?current!.rows:current!.columns,id=kind==='rows'?selectedRow:selectedColumn;
            insertAxis(session.data,current!.id,kind,list.findIndex(item=>item.id===id)+offset,session.origin);
        });
    }
    const cellMenuItems=$derived.by(():MenuEntry[]=>[
        {id:'cm-cut',label:'Cut',icon:'copy',shortcut:'Ctrl X',disabled:!allowSelected,onSelect:()=>{grid?.focus();document.execCommand('cut');}},
        {id:'cm-copy',label:'Copy',icon:'copy',shortcut:'Ctrl C',onSelect:()=>{grid?.focus();document.execCommand('copy');}},
        {id:'cm-sep-1',type:'separator',label:''},
        {id:'cm-row-above',label:'Insert row above',icon:'rowAdd',disabled:!editable,onSelect:()=>insertAt('rows',0)},
        {id:'cm-row-below',label:'Insert row below',icon:'rowAdd',disabled:!editable,onSelect:()=>insertAt('rows',1)},
        {id:'cm-column-left',label:'Insert column left',icon:'columnAdd',disabled:!editable,onSelect:()=>insertAt('columns',0)},
        {id:'cm-column-right',label:'Insert column right',icon:'columnAdd',disabled:!editable,onSelect:()=>insertAt('columns',1)},
        {id:'cm-sep-2',type:'separator',label:''},
        {id:'cm-delete-row',label:'Delete row',icon:'trash',disabled:!editable,onSelect:()=>axis('rows',true)},
        {id:'cm-delete-column',label:'Delete column',icon:'trash',disabled:!editable,onSelect:()=>axis('columns',true)},
        {id:'cm-sep-3',type:'separator',label:''},
        {id:'cm-fill-down',label:'Fill down',icon:'arrowRight',shortcut:'Ctrl D',disabled:!allowSelected,onSelect:()=>fillBlock('down')},
        {id:'cm-clear',label:'Clear contents',icon:'x',shortcut:'Delete',disabled:!allowSelected,onSelect:clearSelection}
    ]);
    // ---- Ctrl+; (today's date) and Alt+= (AutoSum), and the plain-language hint on an error cell ----
    function cellTitle(row:string,column:string):string{const shown=value(row,column),hint=explainError(shown);return hint?`${shown}: ${hint}`:shown;}
    function insertToday(){
        if(!current)return;
        attempt(()=>{
            const target=[{row:activeRow,column:activeColumn}];permitted(target);
            setCell(session.data,current!.id,activeRow,activeColumn,String(excelSerial(new Date())),session.origin);
            setStyle(session.data,current!.id,target,{format:'date'},session.origin);
        });
    }
    function autoSum(){
        if(!current||!allowSelected)return;
        const sheet=current,range=autoSumRange(pos=>typeof raw(rows[pos.r]?.id??'',sheet.columns[pos.c]?.id??'')==='number',activePos());
        if(!range){error='There are no numbers above or to the left to add up.';return;}
        const picked=sheetRowsOf(range.from.r,range.to.r);if(stretches(picked).length>MOST_PIECES){error=$_('office.sheets.rows_apart');return;}
        error='';void openEditor('enter',`=SUM(${references(picked,range.from.c,range.to.c)})`);
    }
    const isFilled=(pos:Pos)=>{const row=rows[pos.r],column=current?.columns[pos.c];return!!row&&!!column&&!!current&&heads(current.cells[cellKey(row.id,column.id)]||[]).some(version=>version.input!=='');};
    function* filledCells():Iterable<Pos>{
        if(!current)return;
        for(const[key,versions]of Object.entries(current.cells)){
            if(!heads(versions).some(version=>version.input!==''))continue;
            const[rowId,columnId]=key.split('|'),r=rowIndex.get(rowId),c=colIndex.get(columnId);
            if(r!==undefined&&c!==undefined)yield{r,c};
        }
    }
    function style(patch:CellStyle){if(!current)return;attempt(()=>{permitted(selection);setStyle(session.data,current!.id,selection,patch,session.origin);});}
    function restoreBuffer(id:string,entry:PrivateDraft){
        if(editing){error='Apply or cancel the current cell edit before restoring another draft.';return;}
        const target=entry.context;if(typeof target.sheet!=='string'||typeof target.row!=='string'||typeof target.column!=='string'||!Array.isArray(target.parents)||!target.parents.every(parent=>typeof parent==='string')){error='This draft needs recovery export; its cell reference is invalid.';return;}
        const original=book.sheets.find(sheet=>sheet.id===target.sheet);if(!original||!original.rows.some(row=>row.id===target.row)||!original.columns.some(column=>column.id===target.column)){error='The original cell was removed. The draft remains available in recovery export; it will not be placed in a different cell.';return;}
        sheetId=target.sheet;selectedRow=target.row;selectedColumn=target.column;endRow='';endColumn='';filter='';sort='none';bufferId=id;
        editingTarget={sheet:target.sheet,row:target.row,column:target.column,parents:target.parents as string[]};draft=entry.text;editing=true;recoveryOpen=false;formulaInput?.focus();
    }
    // ---- clipboard: values for other apps, formulas for Wabi (see clipboard.ts) ----
    let lastClip:{clip:CellClip;tsv:string;sheet:string;cells:CellTarget[]}|null=null;
    let copied=$state<Set<string>>(new Set());
    function cellInputText(row:string,column:string):string{
        if(!current)return'';const versions=heads(current.cells[cellKey(row,column)]||[]);
        return versions.length===1?inputOf(versions[0],book,current.id):'';
    }
    /** Copy and cut come from the browser's own events, so Ctrl+C, Ctrl+X and the Edit menu all land here. */
    function copyEvent(event:ClipboardEvent,cut=false){
        if(inEditor(event)||!current||!event.clipboardData)return;
        event.preventDefault();
        if(cut&&!allowSelected){error='This selection is read-only or protected, so it cannot be cut.';return;}
        const rowIds=[...new Set(selection.map(cell=>cell.row))],columnIds=[...new Set(selection.map(cell=>cell.column))];
        // Moved, only one of the two entries would arrive.
        if(cut&&selection.some(cell=>heads(current!.cells[cellKey(cell.row,cell.column)]||[]).length>1)){error=$_('office.sheets.cut_conflict');return;}
        if(rowIds.length*columnIds.length>MAX_CLIP_CELLS){error=`Copy up to ${MAX_CLIP_CELLS.toLocaleString()} cells at once.`;return;}
        error='';
        const tsv=valuesToTsv(rowIds.map(row=>columnIds.map(column=>({text:value(row,column),numeric:typeof raw(row,column)==='number'}))));
        const clip:CellClip={v:1,rows:rowIds.length,columns:columnIds.length,cells:rowIds.map(row=>columnIds.map(column=>cellInputText(row,column))),origin:{r:sheetRow.get(rowIds[0])??0,c:colIndex.get(columnIds[0])??0},from:rowIds.map(row=>sheetRow.get(row)??0),cut};
        event.clipboardData.setData('text/plain',tsv);event.clipboardData.setData(WABI_CELLS_MIME,JSON.stringify(clip));
        lastClip={clip,tsv,sheet:current.id,cells:selection.map(cell=>({...cell}))};
        copied=new Set(selection.map(cell=>cellKey(cell.row,cell.column)));
    }
    function paste(event:ClipboardEvent){
        if(!editable||!current||inEditor(event))return;event.preventDefault();
        attempt(()=>{
            if(!commit())throw new Error('Resolve the current cell edit before pasting.');
            const sheet=current!,columns=sheet.columns,plain=event.clipboardData?.getData('text/plain')||'';
            if(plain.length>2*1024*1024)throw new Error('Paste exceeds 2 MB; use file import.');
            const at={r:Math.max(0,rows.findIndex(row=>row.id===selectedRow)),c:Math.max(0,columns.findIndex(column=>column.id===selectedColumn))};
            let clip=parseClip(event.clipboardData?.getData(WABI_CELLS_MIME));
            // Some browsers drop custom clipboard types: our own last copy is recognised by its text.
            if(!clip&&lastClip&&lastClip.tsv===plain)clip=lastClip.clip;
            // What was cut moves once. Pasted again, or in another spreadsheet, it is a copy like any other.
            if(clip?.cut&&!(lastClip?.clip.cut&&lastClip.tsv===plain))clip={...clip,cut:false};
            // What was cut goes as it stands now: somebody may have put a row in since, and its formulas went along.
            const asItWas=snapshot(session.data),cutHome=clip?.cut?asItWas.sheets.find(other=>other.id===lastClip!.sheet):undefined,goal=asItWas.sheets.find(other=>other.id===sheet.id)!;
            // Cut here, pasted on another sheet: the cells leave the first one, and their formulas keep pointing there.
            const cutFrom=cutHome&&cutHome!==goal?cutHome:undefined;
            if(cutFrom&&$sessionState.meta?.role!=='owner'&&lastClip!.cells.some(cell=>protections.some(range=>range.sheetId===cutFrom.id&&range.rows.includes(cell.row)&&range.columns.includes(cell.column))))throw new Error($_('office.sheets.cut_protected'));
            let goes:ReturnType<typeof carried>[]=[];
            if(clip&&cutHome){
                const width=clip.columns,texts=clip.cells;
                goes=lastClip!.cells.map((cell,i)=>{
                    const now=heads(cutHome.cells[cellKey(cell.row,cell.column)]||[]);
                    if(now.length>1)throw new Error($_('office.sheets.cut_conflict'));
                    return now[0]?carried(now[0],asItWas,cutHome,goal):{input:texts[Math.floor(i/width)][i%width]};
                });
                clip={...clip,cells:texts.map((line,r)=>line.map((_text,c)=>goes[r*width+c].input))};
            }
            const placements:Placement[]=clip
                // What was cut is there once, however many cells are selected.
                ?placeClip(clip,at,selection.length>1&&!cutHome?bounds:null,{rows:sheet.rows.length,columns:columns.length},rowOf)
                :parseTsv(plain).flatMap((cells,r)=>cells.map((input,c)=>({r:at.r+r,c:at.c+c,input})));
            if(placements.length>MAX_CLIP_CELLS)throw new Error(`Paste up to ${MAX_CLIP_CELLS.toLocaleString()} cells at once.`);
            if(placements.some(place=>place.r>=rows.length||place.c>=columns.length))throw new Error('Add rows or columns before pasting. Nothing was changed.');
            const wentTo=cutHome?placements.slice(0,lastClip!.cells.length).map(place=>({sheet:sheet.id,row:rows[place.r].id,column:columns[place.c].id})):[];
            // Put down where it came from: nothing has moved.
            if(cutHome===goal&&wentTo.length===placements.length&&wentTo.every((to,i)=>to.row===lastClip!.cells[i].row&&to.column===lastClip!.cells[i].column)){lastClip=null;copied=new Set();return;}
            const changes=new Map<string,Change>();
            // A cut moves the cells: clear where they were first, then write over any overlap. Somebody may have removed a row of them since.
            const there=cutHome&&{rows:new Set(cutHome.rows.map(row=>row.id)),columns:new Set(cutHome.columns.map(column=>column.id))};
            const left=there?lastClip!.cells.filter(cell=>there.rows.has(cell.row)&&there.columns.has(cell.column)):[];
            if(cutHome&&!cutFrom)for(const cell of left)changes.set(cellKey(cell.row,cell.column),{...cell,input:''});
            placements.forEach((place,i)=>{const row=rows[place.r].id,column=columns[place.c].id,keep=goes[i]?.keep;changes.set(cellKey(row,column),{row,column,input:place.input,...(keep?{keep}:{})});});
            const list=[...changes.values()];permitted(list);
            const follow=(now:WorkbookSnapshot)=>followMove(now,lastClip!.sheet,lastClip!.cells,wentTo,asItWas);
            let along=0;
            if(wentTo.length){
                // A formula that is written over by this has no say in it.
                const placed=(cell:{sheet:string;row:string;column:string})=>[cell.sheet,cell.row,cell.column].join('|'),gone=new Set(wentTo.map(placed));for(const cell of lastClip!.cells)gone.delete(placed({sheet:lastClip!.sheet,...cell}));
                const stays=(cell:{sheet:string;row:string;column:string})=>!gone.has(placed(cell)),{formulas,apart,open,twice}=follow(asItWas);
                const followed=maySend(new Map([...formulas].map(([id,cells])=>[id,cells.filter(cell=>stays({sheet:id,row:cell.row,column:cell.column}))])),open.filter(stays)),again=twice.find(stays);
                if(again)throw new Error($_('office.sheets.move_twice',{values:{cell:cellAt(again)}}));
                if(apart.some(stays))throw new Error($_('office.sheets.move_apart'));
                for(const cells of followed.values())along+=cells.length;
            }
            // Tried out first, it is known already.
            let then:Followed|undefined;
            const write=(data:typeof session.data)=>{
                setCells(data,sheet.id,list,session.origin);
                if(cutFrom)setCells(data,cutFrom.id,left.filter(cell=>cutFrom.cells[cellKey(cell.row,cell.column)]).map(cell=>({...cell,input:''})),session.origin);
                if(wentTo.length)sendAlong(data,then??=follow(snapshot(data)).formulas);
            };
            const tried=!!cutFrom||along>0;if(tried)rehearse(session.data,write);
            asOneStep(session.data,session.undo,session.origin,list.length+left.length+along,write,tried);
            if(wentTo.length)compare({before:asItWas,after:snapshot(session.data),from:lastClip!.cells.map(cell=>({sheet:lastClip!.sheet,...cell})),to:wentTo});
            if(cutHome)lastClip=null;
            copied=new Set();
            // The pasted block becomes the selection, as in Excel (one cell over a selection keeps that selection).
            if(!(clip&&clip.rows===1&&clip.columns===1&&selection.length>1)&&placements.length>1){endRow=rows[Math.max(...placements.map(place=>place.r))].id;endColumn=columns[Math.max(...placements.map(place=>place.c))].id;}
        });
    }
    function clearSelection(){if(!current)return;attempt(()=>{permitted(selection);if(selection.length>2000)throw new Error('Clear up to 2,000 cells at once.');setCells(session.data,current!.id,selection.map(cell=>({...cell,input:''})),session.origin);});}
    function keydown(event:KeyboardEvent){
        // The cell editor and the formula bar are inputs with their own handler; the grid only hears the grid.
        if(inEditor(event)||event.isComposing)return;
        const mod=event.ctrlKey||event.metaKey,key=event.key,lower=key.toLowerCase();
        if(event.altKey&&!mod&&key==='='){event.preventDefault();autoSum();return;}
        if(mod&&!event.altKey){
            if(lower==='a'){event.preventDefault();selectAll();return;}
            if((lower==='f'||lower==='h')&&!event.shiftKey){event.preventDefault();void openFind(lower==='h');return;}
            if((lower==='d'||lower==='r')&&!event.shiftKey){event.preventDefault();if(allowSelected)fillBlock(lower==='d'?'down':'right');return;}
            // Excel's number formats: Ctrl+Shift+$ % ! # ~
            if(event.shiftKey&&allowSelected){
                const formats:Record<string,CellStyle>={'$':{format:'currency'},'%':{format:'percent'},'!':{format:'number',precision:2},'#':{format:'date'},'~':{format:'general'}};
                // The produced character on most layouts; the physical key where the browser reports the unshifted digit.
                const byCode:Record<string,string>={Digit4:'$',Digit5:'%',Digit1:'!',Digit3:'#',Backquote:'~'};
                const symbol=Object.hasOwn(formats,key)?key:/^[0-9`]$/.test(key)?byCode[event.code]:undefined;
                if(symbol&&formats[symbol]){event.preventDefault();style(formats[symbol]);return;}
            }
            if(lower==='b'&&allowSelected){event.preventDefault();style({bold:!selectedStyle.bold});return;}
            if(lower==='i'&&allowSelected){event.preventDefault();style({italic:!selectedStyle.italic});return;}
            if(lower==='u'&&allowSelected){event.preventDefault();style({underline:!selectedStyle.underline});return;}
            if(key===';'&&!event.shiftKey&&allowSelected){event.preventDefault();insertToday();return;}
        }
        if(!current)return;
        if(key==='Escape'){if(copied.size)copied=new Set();return;}
        if(key==='ContextMenu'||(event.shiftKey&&key==='F10')){event.preventDefault();const anchor=grid.querySelector<HTMLElement>('td.active');if(anchor){cellMenuAnchor=anchor;cellMenuOpen=true;}return;}
        if(key==='F2'){event.preventDefault();startEdit();return;}
        if(key===' '&&mod){event.preventDefault();selectColumn(activePos().c);return;}
        if(key===' '&&event.shiftKey){event.preventDefault();selectRow(activePos().r);return;}
        const columns=current.columns.length,arrow=arrowDirection(key);
        if(arrow){
            event.preventDefault();
            const from=event.shiftKey?focusPos():activePos();
            selectPos(mod?jumpTarget(isFilled,from,arrow,rows.length,columns):stepTo(from,arrow,rows.length,columns),event.shiftKey);return;
        }
        // Enter and Tab move; they do not edit. F2, double click or typing opens the editor.
        if(key==='Enter'||key==='Tab'){event.preventDefault();if(moveWithinRange(key,event.shiftKey))return;selectPos(stepTo(activePos(),commitDirection(key,event.shiftKey),rows.length,columns));return;}
        if(key==='Home'){event.preventDefault();selectPos(homeTarget(event.shiftKey?focusPos():activePos(),mod),event.shiftKey);return;}
        if(key==='End'&&mod){event.preventDefault();selectPos(endTarget(filledCells()),event.shiftKey);return;}
        if(key==='PageDown'||key==='PageUp'){
            event.preventDefault();
            selectPos(pageTarget(event.shiftKey?focusPos():activePos(),key==='PageDown'?1:-1,Math.floor(grid.clientHeight/rowHeight)-2,rows.length),event.shiftKey);return;
        }
        if(allowSelected&&(key==='Delete'||key==='Backspace')){event.preventDefault();clearSelection();return;}
        if(allowSelected&&key.length===1&&!mod&&!event.altKey){event.preventDefault();void openEditor('enter',key);}
    }
    function axis(kind:'rows'|'columns',remove=false){if(!current)return;attempt(()=>{
        if(!commit())throw new Error('Resolve the current cell edit first.');permitted([]);const id=kind==='rows'?selectedRow:selectedColumn;
        if(remove&&$sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===current!.id&&(kind==='rows'?range.rows:range.columns).includes(id)))throw new Error('This axis contains protected cells.');
        if(remove)removeAxis(session.data,current!.id,kind,id,session.origin);else insertAxis(session.data,current!.id,kind,(kind==='rows'?current!.rows:current!.columns).findIndex(item=>item.id===id)+1,session.origin);
    });}
    /** Ctrl+D and Ctrl+R: copy the top row (or left column) of the selection across the rest; one cell copies from the cell above (or left). */
    function fillBlock(direction:'down'|'right'){
        if(!current||!bounds)return;
        attempt(()=>{
            const b=bounds,sheet=current!,limits={rows:sheet.rows.length,columns:sheet.columns.length},placements:Placement[]=[];
            const input=(r:number,c:number)=>cellInputText(rows[r].id,sheet.columns[c].id);
            if(direction==='down'){
                const single=b.r1===b.r0,from=single?b.r0-1:b.r0;
                if(from<0)throw new Error('There is no row above to fill from.');
                for(let c=b.c0;c<=b.c1;c++){const targets:Pos[]=[];for(let r=single?b.r0:b.r0+1;r<=b.r1;r++)targets.push({r,c});placements.push(...fillPlacements({r:from,c,input:input(from,c)},targets,limits,rowOf));}
            }else{
                const single=b.c1===b.c0,from=single?b.c0-1:b.c0;
                if(from<0)throw new Error('There is no column to the left to fill from.');
                for(let r=b.r0;r<=b.r1;r++){const targets:Pos[]=[];for(let c=single?b.c0:b.c0+1;c<=b.c1;c++)targets.push({r,c});placements.push(...fillPlacements({r,c:from,input:input(r,from)},targets,limits,rowOf));}
            }
            if(!placements.length)return;
            const changes=placements.map(place=>({row:rows[place.r].id,column:sheet.columns[place.c].id,input:place.input}));
            permitted(changes);setCells(session.data,sheet.id,changes,session.origin);
        });
    }
    async function protect(removeId?:string){
        if(!current||!session.record.meta||session.record.meta.role!=='owner'||protectBusy)return;protectBusy=true;error='';
        try{
            await session.sync();const ranges:ProtectedRange[]=removeId?protections.filter(range=>range.id!==removeId):[...protections,{id:crypto.randomUUID(),sheetId:current.id,rows:[...new Set(selection.map(cell=>cell.row))],columns:[...new Set(selection.map(cell=>cell.column))],label:`${current.name}: protected selection`}];
            const response=await request<{meta:Meta}>(session.scope,`/artifacts/${session.id}/protection`,{expectedRevision:session.record.meta!.revision,ranges});
            if(disposed)return;session.record.meta=response.meta;await session.flush();toast('Range protection saved on the server.',{tone:'info'});
        }catch(e){if(!disposed)error=e===$sessionState.error?'':say(e);}finally{if(!disposed)protectBusy=false;}
    }
    const chartData=$derived.by(()=>{if(!current)return[];const rs=[...new Set(selection.map(cell=>cell.row))].slice(0,30),cs=[...new Set(selection.map(cell=>cell.column))];if(cs.length<2)return[];return rs.map(row=>({label:value(row,cs[0]),value:raw(row,cs[1])})).filter((item):item is{label:string;value:number}=>typeof item.value==='number'&&Number.isFinite(item.value));});
    const minimum=$derived(Math.min(0,...chartData.map(item=>item.value))),maximum=$derived(Math.max(1,...chartData.map(item=>item.value)));
    const chartY=(value:number)=>260-(value-minimum)/(maximum-minimum)*220;
    function piePath(index:number){const positive=chartData.map(item=>Math.max(0,item.value)),total=positive.reduce((a,b)=>a+b,0);if(!total)return'';const begin=positive.slice(0,index).reduce((a,b)=>a+b,0)/total*Math.PI*2-Math.PI/2,span=positive[index]/total*Math.PI*2,end=begin+Math.min(span,Math.PI*2-.00001);const x=(angle:number)=>200+110*Math.cos(angle),y=(angle:number)=>140+110*Math.sin(angle);return`M200 140 L${x(begin)} ${y(begin)} A110 110 0 ${end-begin>Math.PI?1:0} 1 ${x(end)} ${y(end)} Z`;}

    // ---- the editor's chrome (design contract §8.8 Sheets) ----
    let toolbar=$state<HTMLDivElement|null>(null);
    let formatOpen=$state(false),chartOpen=$state(true);
    let renamingSheet=$state<string|null>(null);
    let tabMenuAnchor=$state<HTMLElement|null>(null),tabMenuOpen=$state(false),tabMenuSheet=$state('');
    const gridId='sheet-grid-'+crypto.randomUUID();
    const sheetName=(item:{value:Y.Map<unknown>})=>String(item.value.get('name'));
    /** The number of a row in the sheet, from 0. In a sorted or filtered view it is not where the row stands. */
    const sheetRow=$derived(new Map((current?.rows??[]).map((row,index)=>[row.id,index])));
    const cellName=$derived(current&&activeColumn&&activeRow?`${columnName(current.columns.findIndex(column=>column.id===activeColumn))}${(sheetRow.get(activeRow)??-1)+1}`:'');
    const rowIndex=$derived(new Map(rows.map((row,index)=>[row.id,index])));
    const rowOf=(seen:number)=>rows[seen]?sheetRow.get(rows[seen].id)!:seen;
    const colIndex=$derived(new Map((current?.columns||[]).map((column,index)=>[column.id,index])));
    /** The selected range's edges (row and column indexes), for its 1px accent perimeter. */
    const bounds=$derived.by(()=>{
        const a=rowIndex.get(selectedRow),b=rowIndex.get(endRow||selectedRow),c=colIndex.get(selectedColumn),d=colIndex.get(endColumn||selectedColumn);
        if(a===undefined||b===undefined||c===undefined||d===undefined)return null;
        return{r0:Math.min(a,b),r1:Math.max(a,b),c0:Math.min(c,d),c1:Math.max(c,d)};
    });
    const selectedColumns=$derived(new Set(selection.map(cell=>cell.column)));
    const selectedRows=$derived(new Set(selection.map(cell=>cell.row)));
    /** The cell's own value (calculated, else its literal) for the footer and number alignment. */
    function raw(row:string,column:string):Scalar|undefined{
        if(!current)return undefined;const key=`${current.id}/${cellKey(row,column)}`;
        return calculations.counts?.[key]??calculations.values[key]??typed(heads(current.cells[cellKey(row,column)]||[])[0]);
    }
    const numeric=(row:string,column:string)=>typeof raw(row,column)==='number';
    // ---- conditional formatting: shared rules, evaluated for display only ----
    let cfOpen=$state(false),cfOp=$state<CfOp>('gt'),cfA=$state(''),cfB=$state(''),cfUseFill=$state(true),cfUseColor=$state(true),cfFill=$state('#ffc7ce'),cfColor=$state('#9c0006'),cfBold=$state(false);
    const CF_PRESETS=[{label:'Red',fill:'#ffc7ce',color:'#9c0006'},{label:'Yellow',fill:'#ffeb9c',color:'#7a4a00'},{label:'Green',fill:'#c6efce',color:'#006100'},{label:'Blue',fill:'#c9e2f5',color:'#0b3d66'}];
    const cfList=$derived.by(():CfRule[]=>{dataEpoch;return ysheet?cfRules(ysheet):[];});
    const cfPlaces=$derived.by(()=>{dataEpoch;return ysheet?placesIn(ysheet):()=>undefined;});
    const cfResolved=$derived(cfResolve(cfList,cfPlaces));
    const cfArgs=$derived(CF_OPS.find(item=>item.op===cfOp)?.args??0);
    function cfAt(row:string,column:string){
        if(!cfResolved.length||!current)return undefined;
        const key=`${current.id}/${cellKey(row,column)}`,counted=calculations.counts?.[key]!==undefined;
        return cfStyleAt(cfResolved,row,column,raw(row,column),!!calculations.errors[key],counted?String(calculations.values[key]):undefined);
    }
    function cfRangeLabel(rule:Corners){
        const covers=coveredBy(cfPlaces,rule),columns=(current?.columns??[]).filter(column=>covers('columns',column.id));
        const inside=(current?.rows??[]).filter(row=>covers('rows',row.id)).map(row=>sheetRow.get(row.id)!);
        return inside.length&&columns.length?references(inside,colIndex.get(columns[0].id)!,colIndex.get(columns.at(-1)!.id)!):$_('office.sheets.removed_range');
    }
    const selectionCorners=$derived.by(()=>{
        // In a sorted view the first row somebody sees need not be the first one in the sheet.
        const picked=bounds?sheetRowsOf(bounds.r0,bounds.r1):[],first=current?.rows[Math.min(...picked)]?.id,last=current?.rows[Math.max(...picked)]?.id;
        return{r0:first??selectedRow,r1:last??(endRow||selectedRow),c0:selectedColumn,c1:endColumn||selectedColumn};
    });
    /** A colour rule covers a block of the sheet. Rows a sorted or filtered view only shows side by side are none. */
    const selectionApart=$derived(!!bounds&&stretches(sheetRowsOf(bounds.r0,bounds.r1)).length>1);
    const selectionLabel=$derived(bounds?cfRangeLabel(selectionCorners):'');
    /** A rule over a protected cell can hide its number, so it belongs to the owner. The server checks the same. */
    const underRule=(rule:typeof selectionCorners,places:Places)=>!ysheet||$sessionState.meta?.role==='owner'?'':protections.filter(range=>range.sheetId===current?.id).map(range=>protectedUnder(places,rule,whatIsLeft(ysheet,range))).join(';').replace(/^;+$/,'');
    const ownersOnly=(rule:typeof selectionCorners,places:Places)=>underRule(rule,places)!=='';
    const ownersRules=$derived.by(()=>{dataEpoch;const places=ysheet&&placesIn(ysheet);return new Set(places?cfList.filter(rule=>ownersOnly(rule,places)).map(rule=>rule.id):[]);});
    const selectionOwnersOnly=$derived.by(()=>{dataEpoch;return!!ysheet&&ownersOnly(selectionCorners,placesIn(ysheet));});
    function cellAt(place:{sheet:string;row:string;column:string}):string{
        const sheet=book.sheets.find(({id})=>id===place.sheet),name=sheet?`${columnName(sheet.columns.findIndex(({id})=>id===place.column))}${sheet.rows.findIndex(({id})=>id===place.row)+1}`:'';
        return sheet&&sheet.id!==current?.id?`${sheet.name} ${name}`:name;
    }
    async function askApart(all:Parameters<typeof cellAt>[0][],ids:string[],agreed:string){
        const count=all.length,shown=all.slice(0,5).map(cellAt).join(', ')+(count>5?' …':'');
        const yes=await confirmAction({title:$_('office.sheets.order_apart_title'),body:$_('office.sheets.order_apart',{values:{count,cells:shown}}),confirm:$_('office.sheets.order_apart_yes'),cancel:$_('common.cancel')});
        // Somebody may have changed the sheet, or the view, while the question stood there.
        if(yes&&!disposed&&rows.length===ids.length&&rows.every((row,i)=>row.id===ids[i]))applyOrder(agreed);
    }
    /** `agreed`: the formulas the person was told about, as they were then, that will count other rows. */
    function applyOrder(agreed=''){
        attempt(()=>{
            if(!commit()||!current||!ysheet)return;
            const before=placesIn(ysheet),after:Places=(kind,id)=>(kind==='rows'?rowIndex.get(id):undefined)??before(kind,id),ids=rows.map(row=>row.id);
            // Only the owner may give a rule over a protected cell other corners, or other cells.
            const changed=(rule:typeof selectionCorners)=>{const then=cornersAfter(ysheet!,ids,rule),was=underRule(rule,before),is=underRule(then,after);return was!==is||(is!==''&&(then.r0!==rule.r0||then.r1!==rule.r1));};
            if(cfList.some(changed))throw new Error($_('office.sheets.order_protected'));
            const now=snapshot(session.data),sheet=current.id,{formulas,apart,open}=followOrder(now,sheet,ids),followed=maySend(formulas,open);
            const write=(data:typeof session.data)=>{sendAlong(data,followed);reorderRows(data,sheet,ids,session.origin);},cellsOf=new Map(now.sheets.map(({id,cells})=>[id,cells]));
            rehearse(session.data,write);
            const asked=new Map(apart.map(place=>[[place.sheet,place.row,place.column,heads(cellsOf.get(place.sheet)![cellKey(place.row,place.column)])[0].id].join('|'),place])),named=[...asked.keys()].sort().join();
            if(asked.size&&named!==agreed){void askApart([...asked.values()],ids,named);return;}
            asOneStep(session.data,session.undo,session.origin,[...followed.values()].reduce((sum,cells)=>sum+cells.length,0),write,true);sort='none';
        });
    }
    function addRule(){
        attempt(()=>{
            if(!current||!bounds)throw new Error('Select the cells to format first.');
            if(selectionOwnersOnly)throw new Error($_('office.sheets.rule_protected'));
            if(selectionApart)throw new Error($_('office.sheets.rule_rows_apart'));
            addCfRule(session.data,current.id,{...selectionCorners,op:cfOp,a:cfArgs>=1?cfA.trim():undefined,b:cfArgs===2?cfB.trim():undefined,fill:cfUseFill?cfFill:undefined,color:cfUseColor?cfColor:undefined,bold:cfBold||undefined},session.origin);
            cfA='';cfB='';
        });
    }
    /** Sum, average and count of the selection: numbers sum and average; count is filled cells. */
    const stats=$derived.by(()=>{
        if(!current||selection.length<2)return null;let sum=0,numbers=0,count=0;
        for(const cell of selection){const value=raw(cell.row,cell.column);if(value===undefined||value===null||value==='')continue;count++;if(typeof value==='number'&&Number.isFinite(value)){sum+=value;numbers++;}}
        return{count,numbers,sum,average:numbers?sum/numbers:null};
    });
    const number=(value:number)=>new Intl.NumberFormat(undefined,{maximumFractionDigits:4}).format(value);
    /** A cached result from an imported file (Wabi cannot recalculate its formula): say so where it is read. */
    const activeCached=$derived.by(()=>{
        if(!current)return null;const key=`${current.id}/${cellKey(activeRow,activeColumn)}`;
        if(!calculations.errors[key]||selectedVersions[0]?.cached===undefined)return null;
        return cachedResultIsStale(session.data)?'stale':'cached';
    });

    function switchSheet(id:string){if(id===current?.id)return;if(!commit())return;sheetId=id;scrollTop=0;filter='';sort='none';}
    function newSheet(){attempt(()=>{if(!commit())return;sheetId=addSheet(session.data,`Sheet ${available.length+1}`,session.origin);});}
    async function startRename(id:string){if(!editable)return;renamingSheet=id;await tick();toolbar?.closest('.sheets-editor')?.querySelector<HTMLInputElement>('.sheet-tab__rename')?.select();}
    function finishRename(id:string,value:string){renamingSheet=null;const name=value.trim();if(name)attempt(()=>renameSheet(session.data,id,name,session.origin));}
    function removeSheetById(id:string){attempt(()=>{if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===id))throw new Error('This sheet contains protected cells.');if(commit())removeSheet(session.data,id,session.origin);});}
    function openTabMenu(event:MouseEvent,id:string){event.preventDefault();tabMenuSheet=id;tabMenuAnchor=event.currentTarget as HTMLElement;tabMenuOpen=true;}
    const tabMenuItems=$derived<MenuEntry[]>([
        {id:'rename',label:'Rename sheet',icon:'pencil',disabled:!editable,onSelect:()=>void startRename(tabMenuSheet)},
        {id:'left',label:'Move left',icon:'arrowLeft',disabled:!editable,onSelect:()=>attempt(()=>reorderSheet(session.data,tabMenuSheet,-1,session.origin))},
        {id:'right',label:'Move right',icon:'arrowRight',disabled:!editable,onSelect:()=>attempt(()=>reorderSheet(session.data,tabMenuSheet,1,session.origin))},
        {id:'sep',type:'separator',label:''},
        {id:'remove',label:'Remove sheet',icon:'trash',danger:true,disabled:!editable||available.length<2,hint:'Kept for recovery',onSelect:()=>removeSheetById(tabMenuSheet)}
    ]);

    const FORMATS:{value:NonNullable<CellStyle['format']>;label:string}[]=[{value:'general',label:'General'},{value:'number',label:'Number'},{value:'currency',label:'Currency'},{value:'percent',label:'Percent'},{value:'date',label:'Date'},{value:'text',label:'Text'}];
    const formatLabel=$derived(FORMATS.find(item=>item.value===(selectedStyle.format||'general'))?.label??'General');
    const formatItems=$derived<MenuEntry[]>(FORMATS.map(item=>({id:`format-${item.value}`,label:item.label,role:'menuitemradio',checked:(selectedStyle.format||'general')===item.value,disabled:!allowSelected,onSelect:()=>style({format:item.value})})));
    const CURRENCIES=['USD','THB','EUR','GBP','JPY'];
    const currencyItems=$derived<MenuEntry[]>(CURRENCIES.map(code=>({id:`currency-${code}`,label:code,keepCase:true,role:'menuitemradio',checked:(selectedStyle.currency||'USD')===code,disabled:!allowSelected,onSelect:()=>style({currency:code})})));
    const SORTS:{value:'none'|'asc'|'desc';label:string}[]=[{value:'none',label:'Original row order'},{value:'asc',label:'Selected column: ascending'},{value:'desc',label:'Selected column: descending'}];
    const sortItems=$derived<MenuEntry[]>(SORTS.map(item=>({id:`sort-${item.value}`,label:item.label,role:'menuitemradio',checked:sort===item.value,hint:item.value==='none'?undefined:'Your view only',onSelect:()=>{sort=item.value;sortColumn=activeColumn;}})));
    const CHARTS:{value:'none'|'bar'|'line'|'pie';label:string}[]=[{value:'none',label:'No chart'},{value:'bar',label:'Bar chart'},{value:'line',label:'Line chart'},{value:'pie',label:'Pie chart'}];
    const chartItems=$derived<MenuEntry[]>(CHARTS.map(item=>({id:`chart-${item.value}`,label:item.label,role:'menuitemradio',checked:chart===item.value,onSelect:()=>{chart=item.value;chartOpen=true;}})));
    const ALIGNS:{value:'left'|'center'|'right';label:string;icon:IconName}[]=[{value:'left',label:'Align left',icon:'alignLeft'},{value:'center',label:'Align center',icon:'alignCenter'},{value:'right',label:'Align right',icon:'alignRight'}];
    /** Everything the one toolbar has no room for (design contract §8.8): ⋯ Spreadsheet tools. */
    const moreItems=$derived.by(():MenuEntry[]=>{
        const items:MenuEntry[]=[
            {id:'k-cells',type:'kicker',label:'Cells'},
            {id:'wrap',label:'Wrap text',icon:'wrapText',role:'menuitemcheckbox',checked:!!selectedStyle.wrap,disabled:!allowSelected,onSelect:()=>style({wrap:!selectedStyle.wrap})},
            {id:'plain',label:'Clear formatting',icon:'x',disabled:!allowSelected,onSelect:()=>style({bold:false,italic:false,underline:false,fill:'',color:'',border:false,wrap:false,format:'general'})},
            {id:'details',label:'Decimals and column width…',icon:'sliders',onSelect:()=>{formatOpen=true;}},
            {id:'cf',label:cfList.length?`Conditional formatting (${cfList.length})…`:'Conditional formatting…',icon:'fill',onSelect:()=>{cfOpen=true;}},
            {id:'fill-down',label:'Fill down',icon:'arrowRight',disabled:!editable,shortcut:'Ctrl D',onSelect:()=>fillBlock('down')},
            {id:'fill-right',label:'Fill right',icon:'arrowRight',disabled:!editable,shortcut:'Ctrl R',onSelect:()=>fillBlock('right')},
            {id:'copy',label:'Copy range',icon:'copy',shortcut:'Ctrl C',onSelect:()=>{grid?.focus();document.execCommand('copy');}},
            {id:'cut',label:'Cut range',icon:'copy',shortcut:'Ctrl X',disabled:!allowSelected,onSelect:()=>{grid?.focus();document.execCommand('cut');}},
            {id:'sep-1',type:'separator',label:''},
            {id:'k-rows',type:'kicker',label:'Rows and columns'},
            {id:'delete-row',label:'Delete row',icon:'trash',disabled:!editable,onSelect:()=>axis('rows',true)},
            {id:'delete-column',label:'Delete column',icon:'trash',disabled:!editable,onSelect:()=>axis('columns',true)},
            {id:'freeze',label:'Freeze headers',icon:'pin',role:'menuitemcheckbox',checked:freeze,onSelect:()=>{freeze=!freeze;}},
            {id:'sep-2',type:'separator',label:''},
            {id:'k-shared',type:'kicker',label:'For everyone'},
            {id:'apply-order',label:$_('office.sheets.apply_row_order'),icon:'users',disabled:!editable||!!filter||sort==='none',hint:sort==='none'?'Sort your view first':filter?'Clear the filter first':'Reorders the rows for everyone',onSelect:()=>applyOrder()},
            {id:'protect',label:protections.length?`Protected ranges (${protections.length})`:'Protected ranges…',icon:'lock',seal:true,onSelect:()=>{protectionOpen=true;}}
        ];
        if(cellDrafts.length||(ysheet&&recoverRemoved(ysheet).length)||removedSheets.length)items.push({id:'sep-3',type:'separator',label:''},{id:'k-recover',type:'kicker',label:'Recovery'});
        if(cellDrafts.length)items.push({id:'drafts',label:`Recover cell drafts (${cellDrafts.length})`,icon:'history',onSelect:()=>{recoveryOpen=true;}});
        if(ysheet&&recoverRemoved(ysheet).length)items.push({id:'removed',label:'Export removed content',icon:'download',hint:'Removed rows and columns',onSelect:()=>download('removed-sheet-content.json',JSON.stringify(recoverRemoved(ysheet!),null,2))});
        for(const item of removedSheets)items.push({id:`restore-${item.id}`,label:`Restore ${item.name}`,keepCase:true,icon:'undo',disabled:!editable,onSelect:()=>attempt(()=>{if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===item.id))throw new Error($_('office.sheets.restore_protected'));restoreSheet(session.data,item.id,session.origin);})});
        return items;
    });

    // The toolbar is one tab stop (design contract §10): arrow keys move between its controls,
    // Tab moves on to the formula bar and the grid. The filter field keeps its own stop.
    function roving(){return toolbar?Array.from(toolbar.querySelectorAll<HTMLElement>('[data-rove]')).filter(element=>!(element as HTMLButtonElement).disabled):[];}
    function settleRoving(focused?:HTMLElement){
        const items=roving();if(!items.length)return;const keep=focused&&items.includes(focused)?focused:items.find(item=>item.tabIndex===0)||items[0];
        for(const item of items)item.tabIndex=item===keep?0:-1;
    }
    function toolbarKeydown(event:KeyboardEvent){
        const target=event.target as HTMLElement;if(!target.hasAttribute('data-rove'))return;
        const items=roving(),index=items.indexOf(target);if(index<0)return;
        let next=-1;if(event.key==='ArrowRight')next=(index+1)%items.length;else if(event.key==='ArrowLeft')next=(index-1+items.length)%items.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=items.length-1;
        if(next<0)return;event.preventDefault();settleRoving(items[next]);items[next].focus();
    }
    $effect(()=>{allowSelected;editable;sort;filter;void tick().then(()=>settleRoving());});
    const PIE=['var(--w-accent)','var(--w-seal)','var(--w-online)','var(--w-sig)','color-mix(in srgb, var(--w-accent) 50%, var(--w-bg))','color-mix(in srgb, var(--w-seal) 50%, var(--w-bg))','color-mix(in srgb, var(--w-online) 50%, var(--w-bg))','color-mix(in srgb, var(--w-sig) 50%, var(--w-bg))'];
</script>

<svelte:window onpointerup={endDrag} onpointercancel={endDrag} onpointermove={dragTrack} />

<div class="sheets-editor">
    <!-- One 44px toolbar (design contract §8.8); the rest is in ⋯ Spreadsheet tools. -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div class="sheet-toolbar" role="toolbar" aria-label="Spreadsheet tools" bind:this={toolbar} onkeydown={toolbarKeydown} onfocusin={event=>settleRoving(event.target as HTMLElement)}>
        <Menu class="w-btn w-btn--quiet sheet-toolbar__format" items={formatItems} label="Number format" heading="Number format" triggerLabel={`Number format: ${formatLabel}`} disabled={!allowSelected} data-rove>
            <span class="sheet-toolbar__format-words">{formatLabel}</span><Icon name="chevDown" size={16} />
        </Menu>
        {#if selectedStyle.format==='currency'}
            <Menu class="w-btn w-btn--quiet" items={currencyItems} label="Currency" heading="Currency" triggerLabel={`Currency: ${selectedStyle.currency||'USD'}`} disabled={!allowSelected} data-rove>
                {selectedStyle.currency||'USD'}<Icon name="chevDown" size={16} />
            </Menu>
        {/if}
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text="Bold" placement="bottom"><button type="button" class="w-ibtn" aria-label="Bold" aria-pressed={!!selectedStyle.bold} disabled={!allowSelected} data-rove onclick={()=>style({bold:!selectedStyle.bold})}><Icon name="bold" /></button></Tooltip>
        <Tooltip text="Italic" placement="bottom"><button type="button" class="w-ibtn" aria-label="Italic" aria-pressed={!!selectedStyle.italic} disabled={!allowSelected} data-rove onclick={()=>style({italic:!selectedStyle.italic})}><Icon name="italic" /></button></Tooltip>
        <Tooltip text="Underline" placement="bottom"><button type="button" class="w-ibtn" aria-label="Underline" aria-pressed={!!selectedStyle.underline} disabled={!allowSelected} data-rove onclick={()=>style({underline:!selectedStyle.underline})}><Icon name="underline" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <span class="sheet-toolbar__group" role="group" aria-label="Alignment">
            {#each ALIGNS as align (align.value)}
                <Tooltip text={align.label} placement="bottom"><button type="button" class="w-ibtn" aria-label={align.label} aria-pressed={(selectedStyle.align||'left')===align.value} disabled={!allowSelected} data-rove onclick={()=>style({align:align.value})}><Icon name={align.icon} /></button></Tooltip>
            {/each}
        </span>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text="Cell fill" placement="bottom">
            <label class="w-ibtn sheet-toolbar__fill" class:disabled={!allowSelected}>
                <Icon name="fill" /><span class="sheet-toolbar__swatch" style:background-color={selectedStyle.fill||'transparent'}></span>
                <input class="sheet-toolbar__color" aria-label="Cell fill color" type="color" value={selectedStyle.fill||'#fff3b0'} disabled={!allowSelected} data-rove oninput={event=>style({fill:event.currentTarget.value})} />
            </label>
        </Tooltip>
        <Tooltip text="Text color" placement="bottom">
            <label class="w-ibtn sheet-toolbar__fill" class:disabled={!allowSelected}>
                <span class="sheet-toolbar__textcolor" style:border-bottom-color={selectedStyle.color||'currentColor'} aria-hidden="true">A</span>
                <input class="sheet-toolbar__color" aria-label="Text color" type="color" value={selectedStyle.color||'#9c0006'} disabled={!allowSelected} data-rove oninput={event=>style({color:event.currentTarget.value})} />
            </label>
        </Tooltip>
        <Tooltip text="Borders" placement="bottom"><button type="button" class="w-ibtn" aria-label="Borders" aria-pressed={!!selectedStyle.border} disabled={!allowSelected} data-rove onclick={()=>style({border:!selectedStyle.border})}><Icon name="borders" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text="Insert row" placement="bottom"><button type="button" class="w-ibtn" aria-label="Insert row" disabled={!editable} data-rove onclick={()=>axis('rows')}><Icon name="rowAdd" /></button></Tooltip>
        <Tooltip text="Insert column" placement="bottom"><button type="button" class="w-ibtn" aria-label="Insert column" disabled={!editable} data-rove onclick={()=>axis('columns')}><Icon name="columnAdd" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <label class="w-field sheet-toolbar__filter"><Icon name="filter" /><input aria-label={$_('office.sheets.filter_my_view')} placeholder={`${$_('office.sheets.filter_my_view')}…`} bind:value={filter} /></label>
        <Menu class="w-ibtn" items={sortItems} label="Sort my view" heading="Sort my view by the selected column" triggerLabel={sort==='none'?'Sort my view':`Sort my view: ${sort==='asc'?'ascending':'descending'}`} aria-pressed={sort!=='none'} data-rove>
            <Icon name="chevUpDown" />
        </Menu>
        <Menu class="w-ibtn" items={chartItems} label="Chart" heading="Chart the selected range" triggerLabel={chart==='none'?'Chart':`Chart: ${chart}`} aria-pressed={chart!=='none'} data-rove>
            <Icon name="chart" />
        </Menu>
        <span class="sheet-toolbar__spacer"></span>
        <Menu class="w-ibtn" items={moreItems} label="Spreadsheet tools" heading="Spreadsheet tools" triggerLabel="More spreadsheet tools" align="end" data-rove>
            <Icon name="more" />
        </Menu>
    </div>

    <!-- The 40px formula bar: name box, fx, the cell's input. Enter applies, Esc cancels. -->
    {#if findOpen}
        <div class="sheet-find" role="search" aria-label="Find in sheet">
            <input class="w-field sheet-find__input" bind:this={findInput} aria-label="Find" placeholder="Find" bind:value={findQuery} oninput={onFindInput} onkeydown={findKeydown} spellcheck="false" autocomplete="off" />
            <span class="sheet-find__count" aria-live="polite">{!findQuery?'':findHits.length===0?'No matches':`${findPosition<0?'–':findPosition+1} of ${findHits.length}`}</span>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label="Previous match" onclick={()=>findStepTo(false)}>Previous</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label="Next match" onclick={()=>findStepTo(true)}>Next</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={findCase} onclick={()=>{findCase=!findCase;}}>Match case</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={findWhole} onclick={()=>{findWhole=!findWhole;}}>Entire cell</button>
            {#if findReplace&&editable}
                <input class="w-field sheet-find__input" aria-label="Replace with" placeholder="Replace with" bind:value={findWith} onkeydown={findKeydown} spellcheck="false" autocomplete="off" />
                <button type="button" class="w-btn w-btn--sm" onclick={replaceCurrent}>Replace</button>
                <button type="button" class="w-btn w-btn--sm" onclick={replaceAllHits}>Replace all</button>
            {/if}
            <button type="button" class="w-ibtn w-ibtn--sm" aria-label="Close find" onclick={closeFind}><Icon name="x" size={14} /></button>
        </div>
    {/if}

    <form class="sheet-formula" onsubmit={event=>{event.preventDefault();commitAndMove('down');}}>
        <input class="sheet-formula__name" aria-label="Name box" title="Type a cell or range, such as B7 or B2:D9, and press Enter" spellcheck="false" autocomplete="off" bind:value={nameText} onfocus={event=>{nameFocused=true;event.currentTarget.select();}} onblur={()=>{nameFocused=false;nameText=cellName;}} onkeydown={nameKeydown} />
        <span class="sheet-formula__fx" aria-hidden="true">fx</span>
        <input class="sheet-formula__input" aria-label="Cell value or formula" bind:this={formulaInput} value={draft} maxlength="8192" spellcheck="false" autocomplete="off" disabled={!editable||(!editing&&selectionProtected)} onfocus={()=>{editSurface='bar';editMode='edit';beginEdit();syncCaret();}} oninput={event=>{stage(event.currentTarget.value);resetPoint();suggestHidden=false;suggestionList?.reset();syncCaret();}} onblur={()=>commit()} onkeydown={editorKeydown} onkeyup={syncCaret} onclick={syncCaret} />
        {#if activeCached}<span class="w-tag sheet-formula__tag" title={activeCached==='stale'?'The saved result from the original file. The workbook changed since, and Wabi cannot recalculate this formula.':'The saved result from the original file. Wabi cannot recalculate this formula.'}>{activeCached==='stale'?'Stale':'Cached'}</span>{/if}
        {#if selectionProtected}<span class="w-seal sheet-formula__protected"><Icon name="lock" />{$_('office.sheets.protected')}</span>{/if}
        {#if editing}<button type="button" class="w-ibtn w-ibtn--sm" aria-label="Cancel cell edit" onpointerdown={event=>event.preventDefault()} onclick={cancelEdit}><Icon name="x" /></button>{/if}
    </form>

    {#if error}
        <div class="sheet-notice"><Notice title={error} text={$_('office.sheets.unchanged')} ondismiss={()=>(error='')} /></div>
    {:else if othersNow.length}
        <div class="sheet-notice"><Notice tone="warn" title={$_('office.sheets.other_results',{values:{count:othersNow.length,cells:othersNow.slice(0,5).map(cellAt).join(', ')+(othersNow.length>5?' …':'')}})} text={$_('office.sheets.other_results_text',{values:{count:othersNow.length}})} ondismiss={()=>(told=[])} /></div>
    {/if}
    {#if selectedVersions.length>1}
        <div class="sheet-notice">
            <Notice tone="warn" title="This cell has competing edits" text="Choose one or enter a replacement; the others stay in saved history.">
                {#snippet actions()}
                    {#each selectedVersions as version (version.id)}<button type="button" class="w-btn w-btn--sm" disabled={!allowSelected} onclick={()=>keepVersion(version)}>{(current&&inputOf(version,book,current.id))||$_('office.sheets.empty_cell')}</button>{/each}
                {/snippet}
            </Notice>
        </div>
    {/if}

    {#if formatOpen}
        <section class="sheet-panel" aria-label="Decimals and column width">
            <label class="sheet-panel__field"><span class="w-label">Decimals</span><input class="w-field" type="number" min="0" max="10" value={selectedStyle.precision??2} disabled={!allowSelected} onchange={event=>style({precision:Number(event.currentTarget.value)})} /></label>
            {#if ysheet}<label class="sheet-panel__field"><span class="w-label">Column width (px)</span><input class="w-field" type="number" min="60" max="600" value={columnWidth(ysheet,selectedColumn)} disabled={!editable} onchange={event=>attempt(()=>setColumnWidth(session.data,current!.id,selectedColumn,Number(event.currentTarget.value),session.origin))} /></label>{/if}
            <button type="button" class="w-ibtn w-ibtn--sm sheet-panel__close" aria-label="Close decimals and column width" onclick={()=>(formatOpen=false)}><Icon name="x" /></button>
        </section>
    {/if}
    {#if protectionOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label="Protected ranges">
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">Protected ranges</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label="Close protected ranges" onclick={()=>(protectionOpen=false)}><Icon name="x" /></button></div>
            <p class="sheet-panel__text">Protected cells stay readable. Only the owner can edit their values or remove protection.</p>
            {#if $sessionState.meta?.role==='owner'}<div><button type="button" class="w-btn w-btn--sm" disabled={protectBusy||!selection.length} onclick={()=>void protect()}>Protect selected range</button></div>{:else if !$sessionState.meta}<p class="sheet-panel__text">Share this workbook before configuring server-enforced range protection.</p>{/if}
            {#each protections as range (range.id)}<p class="sheet-panel__row"><span class="w-seal"><Icon name="lock" />{$_('office.sheets.protected')}</span><span>{range.label} · {range.rows.length} × {range.columns.length}</span>{#if $sessionState.meta?.role==='owner'}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={protectBusy} onclick={()=>void protect(range.id)}>Remove protection</button>{/if}</p>{/each}
        </section>
    {/if}
    {#if cfOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label="Conditional formatting">
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">Conditional formatting</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label="Close conditional formatting" onclick={()=>(cfOpen=false)}><Icon name="x" /></button></div>
            <p class="sheet-panel__text">Colors cells automatically when their value meets a condition. Rules apply for everyone on this sheet and never change a cell's value.</p>
            {#each cfList as rule (rule.id)}<p class="sheet-panel__row"><span class="sheet-cf-swatch" style:background-color={rule.fill||'transparent'} style:color={rule.color||'inherit'} style:font-weight={rule.bold?'700':undefined}>Aa</span><span>{cfRangeLabel(rule)} · {cfSummary(rule)}</span>{#if ownersRules.has(rule.id)}<span class="w-seal"><Icon name="lock" />{$_('office.sheets.protected')}</span>{:else}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!editable} onclick={()=>attempt(()=>removeCfRule(session.data,current!.id,rule.id,session.origin))}>Remove</button>{/if}</p>{/each}
            {#if !cfList.length}<p class="sheet-panel__text">No rules yet.</p>{/if}
            <p class="sheet-panel__text">New rule for <strong>{selectionLabel||'(select cells first)'}</strong>, your current selection.</p>
            <div class="sheet-cf-form">
            <label class="sheet-panel__field"><span class="w-label">When the cell</span><select class="w-field" bind:value={cfOp} disabled={!editable}>{#each CF_OPS as item (item.op)}<option value={item.op}>{item.label}</option>{/each}</select></label>
            {#if cfArgs>=1}<label class="sheet-panel__field"><span class="w-label">{cfArgs===2?'From':'Value'}</span><input class="w-field" bind:value={cfA} disabled={!editable} /></label>{/if}
            {#if cfArgs===2}<label class="sheet-panel__field"><span class="w-label">To</span><input class="w-field" bind:value={cfB} disabled={!editable} /></label>{/if}
            <div class="sheet-cf-presets" role="group" aria-label="Color presets">{#each CF_PRESETS as preset (preset.label)}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!editable} onclick={()=>{cfFill=preset.fill;cfColor=preset.color;cfUseFill=true;cfUseColor=true;}}><span class="sheet-cf-swatch" style:background-color={preset.fill} style:color={preset.color}>Aa</span>{preset.label}</button>{/each}</div>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfUseFill} disabled={!editable} /><span class="w-label">Fill</span><input type="color" aria-label="Rule fill color" bind:value={cfFill} disabled={!editable||!cfUseFill} /></label>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfUseColor} disabled={!editable} /><span class="w-label">Text</span><input type="color" aria-label="Rule text color" bind:value={cfColor} disabled={!editable||!cfUseColor} /></label>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfBold} disabled={!editable} /><span class="w-label">Bold</span></label>
            </div>
            <p class="sheet-panel__text"><span class="sheet-cf-swatch" style:background-color={cfUseFill?cfFill:'transparent'} style:color={cfUseColor?cfColor:'inherit'} style:font-weight={cfBold?'700':undefined}>Preview 1,234</span></p>
            {#if selectionOwnersOnly}<p class="sheet-panel__text">{$_('office.sheets.rule_protected')}</p>{:else if selectionApart&&!dragging}<p class="sheet-panel__text">{$_('office.sheets.rule_rows_apart')}</p>{/if}
            <div><button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={!editable||!bounds||selectionOwnersOnly||selectionApart} onclick={addRule}>Add rule</button></div>
        </section>
    {/if}
    {#if recoveryOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label="Cell draft recovery">
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">Unsubmitted cell drafts</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label="Close cell draft recovery" onclick={()=>(recoveryOpen=false)}><Icon name="x" /></button></div>
            {#each cellDrafts as [id, entry] (id)}<p class="sheet-panel__row"><span class="sheet-panel__draft">{entry.text.slice(0,120)||'(empty cell draft)'}</span><button type="button" class="w-btn w-btn--sm" onclick={()=>restoreBuffer(id,entry)}>Restore cell draft</button></p>{/each}
            <div><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={()=>download('spreadsheet-recovery.wabi.json',session.recovery())}>Export all recovery data</button></div>
        </section>
    {/if}

    <div class="sheet-grid" class:freeze id={gridId} bind:this={grid} tabindex="0" role="region" aria-label="Spreadsheet grid" aria-busy={calculating} onkeydown={keydown} onpaste={paste} oncopy={copyEvent} oncut={event=>copyEvent(event,true)} onscroll={()=>{scrollTop=grid.scrollTop;viewportHeight=grid.clientHeight;}}>
        {#if current}<table role="grid" aria-label={current.name} aria-rowcount={rows.length+1} aria-colcount={current.columns.length+1} aria-multiselectable="true" style:--sheet-row={`${rowHeight}px`} style:width={`${tableWidth}px`}><colgroup><col class="sheet-col-label"/>{#each current.columns as column(column.id)}<col style:width={`${widthOf(column.id)}px`}/>{/each}</colgroup><thead><tr><!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th class="row-label corner" scope="col" title="Select all" onclick={selectAll}><span class="sr-only">Row</span></th>{#each current.columns as column,index(column.id)}<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th scope="col" class:selected-head={selectedColumns.has(column.id)} style:width={`${widthOf(column.id)}px`} onclick={event=>selectColumn(index,event.shiftKey)}>{columnName(index)}<!-- svelte-ignore a11y_no_static_element_interactions --><span class="col-resize" aria-hidden="true" onpointerdown={event=>resizeStart(event,column.id)} onclick={event=>event.stopPropagation()} ondblclick={event=>{event.stopPropagation();autoFit(column.id);}}></span></th>{/each}</tr></thead><tbody>
            {#if first>0}<tr aria-hidden="true"><td colspan={current.columns.length+1} style:height={`${first*rowHeight}px`} class="spacer"></td></tr>{/if}
            {#each visible as row(row.id)}{@const ri=rowIndex.get(row.id)??-1}<tr aria-rowindex={ri+2} style:height={`${rowHeight}px`}><!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th class="row-label" class:selected-head={selectedRows.has(row.id)} scope="row" onclick={event=>selectRow(ri,event.shiftKey)}>{(sheetRow.get(row.id)??-1)+1}</th>{#each current.columns as column(column.id)}{@const cellStyle=ysheet?styleOf(ysheet,row.id,column.id):{}}{@const isNumber=numeric(row.id,column.id)}{@const ci=colIndex.get(column.id)??-1}{@const cf=cfAt(row.id,column.id)}<td role="gridcell" class:edge-t={bounds?.r0===ri} class:edge-b={bounds?.r1===ri} class:edge-l={bounds?.c0===ci} class:edge-r={bounds?.c1===ci} aria-readonly={!editable||isProtected(row.id,column.id)} aria-selected={selectedSet.has(cellKey(row.id,column.id))} class:selected={selectedSet.has(cellKey(row.id,column.id))} class:active={row.id===activeRow&&column.id===activeColumn} class:protected={isProtected(row.id,column.id)} class:bordered={cellStyle.border} class:num={isNumber} style:font-weight={cf?.bold||cellStyle.bold?'700':undefined} style:font-style={cellStyle.italic?'italic':undefined} style:text-decoration={cellStyle.underline?'underline':undefined} style:text-align={cellStyle.align||(isNumber?'right':undefined)} style:background-color={cf?.fill||cellStyle.fill||undefined} style:color={cf?.color||cellStyle.color||(cf?.fill||cellStyle.fill?'#172326':undefined)} style:white-space={cellStyle.wrap?'normal':undefined} style:width={`${widthOf(column.id)}px`} style:max-width={`${widthOf(column.id)}px`} class:copied={copied.has(cellKey(row.id,column.id))} class:found={findKeys.has(cellKey(row.id,column.id))} class:fillpreview={!!fillPreview&&ri>=fillPreview.r0&&ri<=fillPreview.r1&&ci>=fillPreview.c0&&ci<=fillPreview.c1} class:pointed={!!pointCells&&ri>=pointCells.r0&&ri<=pointCells.r1&&ci>=pointCells.c0&&ci<=pointCells.c1} title={cellTitle(row.id,column.id)} oncontextmenu={event=>openCellMenu(event,row.id,column.id)} onpointerdown={event=>cellPointerDown(event,ri,ci,row.id,column.id)} onmousedown={event=>{if(!inEditor(event)&&wantsCell())event.preventDefault();}} data-row={row.id} data-col={column.id} onclick={event=>cellClick(event,row.id,column.id)} ondblclick={event=>{if(!inEditor(event)&&choose(row.id,column.id))startEdit();}}>{#if editing&&editSurface==='cell'&&row.id===activeRow&&column.id===activeColumn}<textarea class="sheet-cell-editor" rows={Math.min(8,draft.split('\n').length)} wrap="off" bind:this={cellEditor} role="combobox" aria-label={`Editing ${cellName}`} aria-autocomplete="list" aria-expanded={suggestions.length>0} aria-controls={suggestId} value={draft} maxlength="8192" spellcheck="false" autocomplete="off" oninput={cellInput} onkeydown={editorKeydown} onkeyup={syncCaret} onclick={syncCaret} onblur={cellBlur}></textarea>{:else}<span style:max-height={`${rowHeight-8}px`}>{value(row.id,column.id)||' '}</span>{/if}</td>{/each}</tr>{/each}
            {#if last<rows.length}<tr aria-hidden="true"><td colspan={current.columns.length+1} style:height={`${(rows.length-last)*rowHeight}px`} class="spacer"></td></tr>{/if}
        </tbody></table>{/if}
        {#if fillHandle&&editable&&!editing}<!-- svelte-ignore a11y_no_static_element_interactions --><span class="fill-handle" aria-hidden="true" title="Drag to fill" style:left={`${fillHandle.left}px`} style:top={`${fillHandle.top}px`} onpointerdown={fillStart}></span>{/if}
    </div>

    {#if chart!=='none'}
        <!-- The chart: a collapsible card below the grid, in the palette's series colours. -->
        <section class="sheet-chart" class:collapsed={!chartOpen} aria-label="Selected range chart">
            <div class="sheet-chart__head">
                <button type="button" class="w-btn w-btn--quiet w-btn--sm sheet-chart__toggle" aria-expanded={chartOpen} onclick={()=>(chartOpen=!chartOpen)}><Icon name={chartOpen?'chevDown':'chevRight'} size={16} />{CHARTS.find(item=>item.value===chart)?.label}</button>
                <span class="sheet-chart__note">{chartData.length?`${chartData.length} rows from the selection`:'Select a label column and a numeric column'}</span>
                <button type="button" class="w-ibtn w-ibtn--sm" aria-label="Remove chart" onclick={()=>(chart='none')}><Icon name="x" /></button>
            </div>
            {#if chartOpen}
                {#if chartData.length}
                    <div class="sheet-chart__body">
                        <svg viewBox="0 0 600 300" role="img" aria-label={`${chart} chart of the selected two-column range`}>
                            {#if chart==='bar'}<line x1="25" y1={chartY(0)} x2="580" y2={chartY(0)} class="sheet-chart__axis"/>{#each chartData as item,index}<rect x={30+index*540/chartData.length} y={Math.min(chartY(0),chartY(item.value))} width={Math.max(2,450/chartData.length)} height={Math.abs(chartY(0)-chartY(item.value))} style:fill={PIE[0]}><title>{item.label}: {item.value}</title></rect>{/each}
                            {:else if chart==='line'}<line x1="25" y1={chartY(0)} x2="580" y2={chartY(0)} class="sheet-chart__axis"/><polyline points={chartData.map((item,index)=>`${30+index*540/Math.max(1,chartData.length-1)},${chartY(item.value)}`).join(' ')} fill="none" style:stroke={PIE[0]} stroke-width="3"/>
                            {:else}{#each chartData as item,index}<path d={piePath(index)} style:fill={PIE[index%PIE.length]} style:stroke="var(--w-bg)"><title>{item.label}: {item.value}</title></path>{/each}{/if}
                        </svg>
                        <ul class="sheet-chart__legend">{#if chart==='pie'}<li class="sheet-chart__hint">Pie slices use positive values only.</li>{/if}{#each chartData as item,index}<li><span class="sheet-chart__key" style:background-color={chart==='pie'?PIE[index%PIE.length]:PIE[0]}></span>{item.label}<span class="sheet-chart__value">{number(item.value)}</span></li>{/each}</ul>
                    </div>
                {:else}
                    <p class="sheet-chart__empty">Select a label column and a numeric column, then choose a chart.</p>
                {/if}
            {/if}
        </section>
    {/if}

    <!-- 32px footer: sheet tabs (double-click renames, right-click for more) and the readout. -->
    <footer class="sheet-footer">
        <div class="sheet-tabs" role="tablist" aria-label="Sheets">
            {#each available as item (item.id)}
                {#if renamingSheet===item.id}
                    <input class="sheet-tab__rename" aria-label="Sheet name" value={sheetName(item)} maxlength="100" onkeydown={event=>{if(event.key==='Enter'){event.preventDefault();finishRename(item.id,event.currentTarget.value);grid?.focus();}else if(event.key==='Escape'){event.preventDefault();renamingSheet=null;grid?.focus();}}} onblur={event=>finishRename(item.id,event.currentTarget.value)} />
                {:else}
                    <button type="button" role="tab" class="sheet-tab" class:active={item.id===current?.id} aria-selected={item.id===current?.id} aria-controls={gridId} tabindex={item.id===current?.id?0:-1} onclick={()=>switchSheet(item.id)} ondblclick={()=>void startRename(item.id)} oncontextmenu={event=>openTabMenu(event,item.id)} onkeydown={event=>{if(event.key==='F2'){event.preventDefault();void startRename(item.id);}else if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){event.preventDefault();tabMenuSheet=item.id;tabMenuAnchor=event.currentTarget;tabMenuOpen=true;}}}>{sheetName(item)}</button>
                {/if}
            {/each}
            <Tooltip text="Add sheet" placement="top"><button type="button" class="w-ibtn w-ibtn--sm" aria-label="Add sheet" disabled={!editable} onclick={newSheet}><Icon name="plus" /></button></Tooltip>
        </div>
        <p class="sheet-stats" aria-live="polite">
            {#if calculating}<span>Calculating…</span>
            {:else if stats}{#if stats.numbers}<span>Sum {number(stats.sum)}</span><span>Avg {number(stats.average??0)}</span>{/if}<span>Count {stats.count}</span>
            {:else}<span>{selection.length===1?cellName:''}</span>{/if}
        </p>
    </footer>
</div>

{#if suggestions.length && editorEl()}
    <SuggestionList field={editorEl()!} controlsId={suggestId} label={$_('expressions.functions')}
        items={suggestions.map(item => ({key: item.name, label: item.name, detail: item.summary}))}
        bind:this={suggestionList} onclose={() => suggestHidden = true} onpick={index => takeSuggestion(suggestions[index])} />
{:else if popup && callHint}
    <div class="sheet-suggest" style:left={popup.left+'px'} style:top={popup.top+'px'} role="presentation" onpointerdown={event=>event.preventDefault()}>
        <p class="sheet-suggest__hint">{callHint.parts.before}<strong>{callHint.parts.current}</strong>{callHint.parts.after}</p>
    </div>
{/if}

{#if cellMenuAnchor}
    <Menu items={cellMenuItems} label="Cell actions" anchor={cellMenuAnchor} bind:open={cellMenuOpen} />
{/if}

{#if tabMenuAnchor}
    <Menu items={tabMenuItems} label="Sheet actions" anchor={tabMenuAnchor} bind:open={tabMenuOpen} heading={available.find(item=>item.id===tabMenuSheet)?sheetName(available.find(item=>item.id===tabMenuSheet)!):'Sheet'} />
{/if}
