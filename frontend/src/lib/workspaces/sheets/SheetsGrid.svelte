<script lang="ts">
    import SuggestionList from '$lib/suggestions/SuggestionList.svelte';
    let suggestionList = $state<SuggestionList>();
    import {onDestroy,tick} from 'svelte';
    import Icon from '$lib/components/ui/Icon.svelte';
    import Menu from '$lib/components/ui/Menu.svelte';
    import SheetChart from './SheetChart.svelte';
    import {addChart,changeChart,chartsOf,drawn,placesOf,removeChart,CHART_KINDS,type ChartKind,type SheetChart as Chart} from './charts';
    import Notice from '$lib/components/ui/Notice.svelte';
    import Tooltip from '$lib/components/ui/Tooltip.svelte';
    import type {IconName} from '$lib/components/ui/icons';
    import type {MenuEntry} from '$lib/components/context-menu/ContextMenu.svelte';
    import ThingDots from '$lib/context-menu/ThingDots.svelte';
    import {held,thing,type Thing} from '$lib/context-menu/thing';
    import {closeMenuOf,showThingMenu} from '$lib/context-menu/openThing';
    import {toast} from '$lib/toast';
    import {confirmAction} from '$lib/confirm';
    import {_,dateLocale} from '$lib/i18n';
    import './sheets.css';
    import {download,Y,type ArtifactSession,type PrivateDraft} from '../session';
    import {request,WorkspaceError,type Meta,type ProtectedRange} from '../bridge';
    import {serverWords} from '../serverWords';
    import {parseAnchor,rangeAnchor} from '../anchors';
    import {axes,orderedSheets,snapshot,sheets,setCell,setCells,setStyle,noteMove,shownLook,styleOf,cfRules,addCfRule,removeCfRule,formatValue,newSheet as addSheet,renameSheet,reorderSheet,removeSheet,restoreSheet,insertAxis,removeAxis,cornersAfter,reorderRows,columnWidth,hasWidth,numberWidth,setColumnWidth,fill,recoverRemoved,cachedResultIsStale,cellKey,heads,inputOf,type CellStyle,type CellTarget,type Change} from './model';
    import {CF_OPS,cfResolve,cfStyleAt,type CfOp,type CfRule} from './conditional';
    import {columnName,literal,parseFormula,shiftFormula,FORMULA_FUNCTIONS,type CellVersion,type Expr,type Scalar,type WorkbookSnapshot} from './formula';
    import {editInput,isoText,resultFormat,saysMoment,understand,wayOf,wayOfList} from './typing';
    import type {Calculation} from './calculate';
    import {MOST_PIECES,references,sortRows,stretches,takesSeveral} from './viewRows';
    import {SheetWorker} from './workerClient';
    import {around,backTo,commitDirection,edgeOf,endTarget,homeTarget,jumpTarget,nextInRange,pageTarget,parseAddress,stepTo,tabbedFrom,type Direction,type Pos,type RangeBounds} from './gridNav';
    import {accept as acceptName,callAt,signatureParts,suggest} from './autocomplete';
    import {FUNCTION_CATALOG,summariesIn,type FunctionInfo} from './functionCatalog';
    import {arrowAction,canPoint,liveSpan,pointInsert,type EditMode,type PointSpan} from './pointMode';
    import {cycleAbsolute,shiftFormulaText} from './refText';
    import {asOneStep,rehearse} from './rehearsal';
    import {hasFormulas,stillOther,toldOf,type Move,type Told as ToldMove} from './moves';
    import {fillValues} from './fillSeries';
    import {carried,followMove,followOrder,followRemoval,type Followed,type Place} from './follow';
    import {findCells,replaceInput,stepHit,type FindCell,type FindOptions} from './sheetFind';
    import {autoSumRange,excelSerial,explainError} from './cellHelpers';
    import {coveredBy,limitTo,NotTaken,placesIn,protectedUnder,takesCharts,takesTimes,whatIsLeft,THINGS,type Corners,type Places} from './sharedLimits';
    import {askTakes,rememberedTakes} from './serverRules';
    import {Told} from './told';
    import {joinCells,joinedCells,splitCells,type Joined} from './merges';
    import {clearPaper,MOST_PRINTED,putOnPaper,type Paper,type PaperCell} from './print';
    import {MAX_CLIP_CELLS,WABI_CELLS_MIME,fillPlacements,parseClip,parseTsv,placeClip,valuesToTsv,type CellClip,type Placement} from './clipboard';
    let {session,onselection,onactivesheet,focusAnchor}:{session:ArtifactSession;onselection?:(anchor:string|null)=>void;onactivesheet?:(id:string)=>void;focusAnchor?:string|null}=$props();
    const sessionState=session.state;
    let sheetId=$state(''),selectedRow=$state(''),selectedColumn=$state(''),endRow=$state(''),endColumn=$state('');
    let filter=$state(''),sort=$state<'none'|'asc'|'desc'>('none'),sortColumn=$state(''),scrollTop=$state(0),viewportHeight=$state(600);
    let grid:HTMLDivElement,formulaInput:HTMLInputElement;
    let cellEditor=$state<HTMLTextAreaElement>();
    let draft=$state(''),editing=$state(false),error=$state('');
    // The cell editor lives in the cell (Excel's Enter/Edit modes); the formula bar is a second view of the same draft.
    let editMode=$state<EditMode>('enter'),editSurface=$state<'cell'|'bar'>('bar'),caret=$state(0),suggestHidden=$state(false);
    let pointSpan:PointSpan|null=null,pointAnchor:Pos|null=null,pointCursor:Pos|null=null,pointDragging=false,dragSelecting=false,pointerHandled=false,dragTop=0;
    let dragging=$state(false);
    let pointCells=$state<{r0:number;r1:number;c0:number;c1:number}|null>(null),popup=$state<{left:number;top:number}|null>(null);
    const suggestId='sheet-suggest-'+crypto.randomUUID();
    let nameText=$state(''),nameFocused=false,liveWidth=$state<{id:string;width:number}|null>(null);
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
        if(!bounds)return[];const result:CellTarget[]=[];
        for(let r=bounds.r0;r<=bounds.r1;r++)for(let c=bounds.c0;c<=bounds.c1;c++)result.push({row:rows[r].id,column:current.columns[c].id});return result;
    });
    const selectedSet=$derived(new Set(selection.map(cell=>cellKey(cell.row,cell.column))));
    const selectionProtected=$derived(selection.some(cell=>isProtected(cell.row,cell.column)));
    /** How a cell looks by itself, with the format its entry brought along. */
    const styleAt=(row:string,column:string):CellStyle=>ysheet?shownLook(styleOf(ysheet,row,column),current?.cells[cellKey(row,column)]):{};
    const selectedStyle=$derived.by(()=>{dataEpoch;return styleAt(activeRow,activeColumn);});
    const allowSelected=$derived(editable&&!selectionProtected);
    const suggestions=$derived(editing&&!suggestHidden?suggest(draft,caret,FUNCTION_CATALOG):[]);
    /** What the functions do, in this person's language. */
    let summaries=$state<Record<string,string>>({});
    $effect(()=>{const language=$dateLocale.slice(0,2);let here=true;summariesIn(language).then(found=>{if(here)summaries=found;},()=>undefined);return()=>{here=false;};});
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
    function permitted(cells:CellTarget[]){if(!editable)throw new Told('office.sheets.read_only');if(cells.some(cell=>isProtected(cell.row,cell.column)))throw new Told('office.sheets.cells_protected');}
    /** Formulas that change along with what somebody does. All of them or none: a protected one can't stay behind and count something else. */
    function maySend(followed:Followed,open:Parameters<typeof cellAt>[0][]){
        if(open.length)throw new Told('office.sheets.formula_open',{cell:cellAt(open[0])});
        if($sessionState.meta&&$sessionState.meta.role!=='owner'&&[...followed].some(([sheet,cells])=>cells.some(({row,column})=>protections.some(range=>range.sheetId===sheet&&range.rows.includes(row)&&range.columns.includes(column)))))throw new Told('office.sheets.protected_formula');
        if([...followed.values()].some(cells=>cells.length>20000))throw new Told('office.sheets.history_full');
        for(const[sheet,cells]of followed)for(const{row,column,input}of cells)if(input.length>8192)throw new Told('office.sheets.formula_too_long',{cell:cellAt({sheet,row,column})});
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
        if(e instanceof Told)return $_(e.key,{values:e.values});
        if(e instanceof WorkspaceError)return $_(serverWords(e),{values:{file:$_('office.trouble.sheets')}});
        if(!(e instanceof NotTaken)){console.error('[sheets]',e);return $_('office.sheets.went_wrong');}
        if(e.what==='long')return $_('office.sheets.formula_long');
        if(e.what==='full')return $_('office.sheets.too_large');
        void askServer();const what=e.what==='functions'?e.name:$_(THINGS[e.what]);
        return $_(e.answered?'office.sheets.server_older':'office.sheets.server_silent',{values:{what}});
    }
    $effect(()=>{if(current&&!current.rows.some(row=>row.id===selectedRow)){selectedRow=current.rows[0]?.id||'';endRow='';}if(current&&!current.columns.some(column=>column.id===selectedColumn)){selectedColumn=current.columns[0]?.id||'';endColumn='';}});
    $effect(()=>{if(!editing&&current)draft=selectedVersions.length===1?asTyped(selectedVersions[0]):'';});
    /** Formulas that show another result because somebody cut and pasted here. It stays until it is read or the move is undone. */
    let told=$state.raw<ToldMove[]>([]);
    const comparing=new Set<SheetWorker>(),othersNow=$derived(stillOther(told,book));
    /** Each move by a worker of its own: the one that calculates the sheet drops what is no longer the newest. */
    function compare(move:Move){
        const mine=hasFormulas(move.before)?toldOf(move):null;if(!mine)return;
        const worker=new SheetWorker();comparing.add(worker);told=[...told,mine];
        void worker.run<Place[]>('compare',move).then(places=>{if(!disposed)told=told.map(one=>one.entry===mine.entry?{...one,places}:one);}).catch(e=>{if(!disposed)console.error('[sheets] comparing',e);}).finally(()=>{comparing.delete(worker);worker.close();});
    }
    $effect(()=>{
        const source=book,id=++calculationId;if(calculationTimer)clearTimeout(calculationTimer);calculating=true;
        calculationTimer=setTimeout(()=>{void engine.run<Calculation>('calculate',source).then(result=>{if(!disposed&&id===calculationId){calculations=result;calculating=false;}}).catch(e=>{if(!disposed&&id===calculationId){console.error('[sheets] calculation',e);error=$_('office.sheets.calculate_failed');calculating=false;}});},180);
    });
    $effect(()=>{
        let anchor:string|null=null;
        if(current&&selection.length){const rs=[...new Set(selection.map(cell=>cell.row))],cs=[...new Set(selection.map(cell=>cell.column))];if(rs.length<=40&&cs.length<=40){try{anchor=rangeAnchor(current.id,rs,cs,`${current.name}: ${columnName(current.columns.findIndex(column=>column.id===cs[0]))}${current.rows.findIndex(row=>row.id===rs[0])+1}`);}catch{/* Large ranges still support ordinary editing. */}}}
        if(anchor!==lastAnchor){lastAnchor=anchor;onselection?.(anchor);}if(current&&lastSheet!==current.id){lastSheet=current.id;onactivesheet?.(current.id);}
    });
    $effect(()=>{
        const raw=focusAnchor;if(!raw||raw===lastFocused)return;const anchor=parseAnchor(raw);if(anchor?.kind!=='range')return;lastFocused=raw;
        if(!commit())return;tabs=null;filter='';sort='none';sheetId=anchor.sheetId;selectedRow=anchor.rows[0];selectedColumn=anchor.columns[0];endRow=anchor.rows.at(-1)||'';endColumn=anchor.columns.at(-1)||'';
        const target=book.sheets.find(sheet=>sheet.id===anchor.sheetId),index=target?.rows.findIndex(row=>row.id===selectedRow)??-1;if(index>=0&&grid){grid.scrollTop=index*rowHeight;scrollTop=grid.scrollTop;grid.focus();}
    });
    onDestroy(()=>{closeMenuOf(grid);disposed=true;session.doc.off('update',changed);calculationId++;if(calculationTimer)clearTimeout(calculationTimer);engine.close();for(const worker of comparing)worker.close();if(onPaper)dropPaper();});
    function value(row:string,column:string):string{
        if(!current||!ysheet)return'';const key=`${current.id}/${cellKey(row,column)}`,versions=heads(current.cells[cellKey(row,column)]||[]);
        if(versions.length>1)return'#CONFLICT!';if(calculations.errors[key])return calculations.errors[key];
        return formatValue(calculations.values[key]??typed(versions[0]),lookAt(row,column),$dateLocale);
    }
    /** Results of an Excel file that Wabi can't work out anew are right until something in here changes. */
    const oldResults=$derived.by(()=>{dataEpoch;return !!calculations.kept&&cachedResultIsStale(session.data);});
    const isOld=(row:string,column:string)=>oldResults&&!!calculations.kept?.[`${current?.id}/${cellKey(row,column)}`];
    /** The cell with the formula that filled this one (UNIQUE and its like). */
    const filledBy=(row:string,column:string):string=>(current&&calculations.filled?.[`${current.id}/${cellKey(row,column)}`]?.slice(current.id.length+1))||'';
    /** How a cell looks. One that a formula filled takes the format of that formula, in the same column. */
    function lookAt(row:string,column:string):CellStyle{
        const own=styleAt(row,column);if(own.format&&own.format!=='general'||!calculations.filled)return own;
        const[from,there]=filledBy(row,column).split('|');if(!ysheet||there!==column)return own;
        const{format,currency,precision}=styleAt(from,column);return{...own,...(format?{format}:{}),...(currency?{currency}:{}),...(precision===undefined?{}:{precision})};
    }
    /** How this person writes numbers and days. */
    const way=$derived(wayOf($dateLocale));
    const times=()=>takesTimes(session.data);
    /** What the editor shows for a cell: 30/12/2026, not the number the day is kept as. */
    function asTyped(version:CellVersion):string{
        const[row,column]=version.cell.split('|');return editInput(inputOf(version,book,current!.id),typed(version),{...styleAt(row,column),...version.shows},way,times());
    }
    /** What somebody typed, as the cell keeps it. A new formula takes the format of what it adds up, unless the cell has one. */
    function understood(text:string,sheetId:string,row:string,column:string,how=way):{input:string;look?:CellStyle}{
        const at=sheets(session.data).get(sheetId),stored=at?styleOf(at,row,column):{},style=shownLook(stored,book.sheets.find(sheet=>sheet.id===sheetId)?.cells[cellKey(row,column)]);
        if(text.startsWith('=')){
            if(style.format&&style.format!=='general')return{input:text};
            try{const format=resultFormat(parseFormula(text,book,sheetId),(ref,whole)=>{
                    const sheet=sheets(session.data).get(ref.sheet);if(!sheet)return{};if(!whole)return styleOf(sheet,ref.row,ref.column);
                    // A whole column has a title on top: the first cell with a format of its own speaks for it.
                    const line=whole==='columns'?axes(sheet,'rows').map(({id})=>styleOf(sheet,id,ref.column)):axes(sheet,'columns').map(({id})=>styleOf(sheet,ref.row,id));
                    return line.find(style=>style.format&&style.format!=='general'&&style.format!=='text')??{};
                });
                const{precision:_before,...rest}=style;
                return format&&(times()||format.format!=='time'&&format.format!=='datetime')?{input:text,look:{...rest,...format}}:{input:text};}catch{return{input:text};}
        }
        const read=understand(text,how,style,times());if(!read.style)return style===stored?{input:read.input}:{input:read.input,look:style};
        // The decimals somebody chose were for the format before.
        const{precision:_before,...rest}=style;return{input:read.input,look:{...rest,...read.style}};
    }
    /** A typed (non-formula) value shows at once, before the calculator answers or if it cannot. */
    function typed(version:CellVersion|undefined):Scalar{
        if(!version)return null;if(version.literal!==undefined)return version.literal;
        return version.input.startsWith('=')?null:literal(version.input);
    }
    /** Whether somebody typed since the cell was opened. */
    let touched=false;
    function beginEdit(){if(!editable||!current||isProtected(activeRow,activeColumn))return;if(!editingTarget){editingTarget={sheet:current.id,row:activeRow,column:activeColumn,parents:selectedVersions.map(version=>version.id)};bufferId='cell:'+crypto.randomUUID();touched=false;}editing=true;}
    function stage(value:string){draft=value;if(!editingTarget)beginEdit();if(!editingTarget)return;touched=true;const target=editingTarget;attempt(()=>session.stageDraft(bufferId,{kind:'cell',text:value,context:{...target},updatedAt:Date.now()}));}
    // The owner froze the file or took the access away in the middle of a cell: what was typed waits under "Recover cell drafts".
    $effect(()=>{if(editing&&!editable){editing=false;editingTarget=null;}});
    /**
     * Looking into a cell changes nothing: "3/4/2026" somebody else typed as text must not become a day because of it,
     * and two entries waiting for a choice must not become an empty cell. Typing 5% again over a 5% that is only a
     * text does. Once more through the reader without typing goes only what didn't work as a formula here, and a number
     * in a cell that is for text now. A formula of a file that Wabi can't work out keeps its last result.
     */
    function untouched({sheet,row,column,parents}:NonNullable<typeof editingTarget>):boolean{
        if(parents.length!==1)return draft==='';
        const version=sheet===current?.id?current.cells[cellKey(row,column)]?.find(version=>version.id===parents[0]):undefined;
        if(!version)return false;const same=draft===asTyped(version),number=typeof typed(version)==='number';
        if(version.parseError)return same&&version.cached!==undefined;
        if(number&&styleAt(row,column).format==='text')return false;
        return !touched||same&&(number||!!version.expression);
    }
    function commit():boolean{
        if(!editing)return true;if(!editingTarget)return false;const target=editingTarget;
        try{
            if(!editable)throw new Told('office.sheets.lost_editing');
            if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===target.sheet&&range.rows.includes(target.row)&&range.columns.includes(target.column)))throw new Told('office.sheets.now_protected');
            if(!untouched(target)){
                const{input,look}=understood(draft,target.sheet,target.row,target.column);
                setCell(session.data,target.sheet,target.row,target.column,input,session.origin,undefined,target.parents,look);
            }
            session.stageDraft(bufferId,null);editing=false;editingTarget=null;error='';return true;
        }catch(e){error=say(e);return false;}
    }
    /** The check mark: keeps what was typed and stays on the cell. */
    function applyEdit(){if(commit())grid?.focus();}
    function cancelEdit(){if(!editingTarget)return;attempt(()=>{session.stageDraft(bufferId,null);editing=false;editingTarget=null;draft=selectedVersions.length===1&&current?asTyped(selectedVersions[0]):'';grid?.focus();});}
    function choose(row:string,column:string,extend=false):boolean{if(!commit())return false;grid?.focus();inner=null;tabs=null;if(extend){endRow=row;endColumn=column;}else{const whole=joinedAt(rowIndex.get(row)??-1,colIndex.get(column)??-1);if(whole){row=rows[whole.r0].id;column=current!.columns[whole.c0].id;}selectedRow=row;selectedColumn=column;endRow='';endColumn='';}return true;}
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
        if(key==='Enter'||key==='Tab'){event.preventDefault();if(commitAndMoveInRange(key,event.shiftKey))return;goOn(key,event.shiftKey);return;}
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
    /** The next cell inside the selection that can be seen: not one under a joined cell. */
    function nextWithin(area:RangeBounds,from:Pos,key:'Enter'|'Tab',shift:boolean):Pos{
        let next=nextInRange(area,from,key,shift);
        for(let tries=(area.r1-area.r0+1)*(area.c1-area.c0+1);tries>0;tries--){const whole=joinedAt(next.r,next.c);if(!whole||(next.r===whole.r0&&next.c===whole.c0))break;next=nextInRange(area,next,key,shift);}
        return next;
    }
    const step=(from:Pos,direction:Direction)=>stepTo(edgeOf(from,joinedAt(from.r,from.c),direction),direction,rows.length,current!.columns.length);
    function moveWithinRange(key:'Enter'|'Tab',shift:boolean):boolean{if(!bounds||!multiCell())return false;setActiveWithin(nextWithin(bounds,activePos(),key,shift));return true;}
    function commitAndMoveInRange(key:'Enter'|'Tab',shift:boolean):boolean{
        if(!bounds||!multiCell())return false;
        const from=activePos();if(!commit())return true;
        setActiveWithin(nextWithin(bounds,from,key,shift));grid?.focus();return true;
    }
    function commitAndMove(direction:Direction){
        if(!current)return;const from=activePos();if(!commit())return;
        selectPos(step(from,direction));grid?.focus();
    }
    /** The column where somebody's Tabs began and the cell the last one reached. Every other way to a cell forgets it. */
    let tabs:{column:string;at:string}|null=null;
    /** Enter and Tab in one cell: on to the next one. After Tabs, Enter goes back under the column where they began, so a list keeps its columns. */
    function goOn(key:'Enter'|'Tab',shift:boolean){
        if(!current)return;
        const from=activePos(),began=tabs?.at===activeRow+activeColumn?current.columns.findIndex(item=>item.id===tabs!.column):-1;
        if(!commit())return;
        // Only now: what was typed can take its row out of a filtered view.
        const next=step(from,commitDirection(key,shift));
        selectPos(key==='Enter'?backTo(from,next,began,joinedAt(next.r,began)):next);grid?.focus();
        if(key==='Tab')tabs={column:current.columns[tabbedFrom(began>=0?began:null,from.c,activePos().c)].id,at:activeRow+activeColumn};
    }
    /** Arrow keys while a formula wants a reference move a highlighted cell and write its address. */
    function pointMove(direction:Direction,extend:boolean){
        if(!current)return;
        const next=step(pointCursor??activePos(),direction);
        pointCursor=next;if(!extend||!pointAnchor)pointAnchor=next;
        ensureVisible(next.r);writePoint();
    }
    /** The rows somebody sees from `a` to `b`, by their number in the sheet. */
    const sheetRowsOf=(a:number,b:number)=>rows.slice(Math.min(a,b),Math.max(a,b)+1).map(row=>sheetRow.get(row.id)!);
    function writePoint(){
        if(!pointAnchor||!pointCursor)return;
        // A joined cell goes by the name of its first one.
        const whole=joinedAt(pointAnchor.r,pointAnchor.c),alone=whole&&whole===joinedAt(pointCursor.r,pointCursor.c)?{r:whole.r0,c:whole.c0}:null,anchor=alone??pointAnchor,cursor=alone??pointCursor;
        const at=editorEl()?.selectionStart??draft.length,picked=sheetRowsOf(anchor.r,cursor.r),pieces=stretches(picked).length;
        // Rows that lie apart in the sheet are written one by one, where the formula takes several ranges.
        const span=liveSpan(draft,pointSpan);
        if(pieces>1&&(pieces>MOST_PIECES||!takesSeveral(draft,span?.start??at,span?.end??at))){
            // Not the first of them alone either: that would be a number nobody asked for.
            if(span){pointSpan=null;pointCells=null;void setDraftAt(draft.slice(0,span.start)+draft.slice(span.end),span.start);}
            error=$_('office.sheets.rows_apart');return;
        }
        error='';
        const result=pointInsert(draft,at,references(picked,Math.min(anchor.c,cursor.c),Math.max(anchor.c,cursor.c)),pointSpan);
        pointSpan=result.span;
        pointCells={r0:Math.min(anchor.r,cursor.r),r1:Math.max(anchor.r,cursor.r),c0:Math.min(anchor.c,cursor.c),c1:Math.max(anchor.c,cursor.c)};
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
    /** A click on a column's letter or a row's number while a formula wants cells writes A:A or 1:1. */
    let headHandled=false;
    /** Puts the whole column or row into the formula that is being written, if it wants one. */
    function pointHead(label:string):boolean{
        if(!wantsCell())return false;
        const at=editorEl()?.selectionStart??draft.length;pointAnchor=null;pointCursor=null;pointCells=null;
        const result=pointInsert(draft,at,`${label}:${label}`,pointSpan);pointSpan=result.span;void setDraftAt(result.text,result.caret);return true;
    }
    /** A mouse button writes it before the editor loses the caret; a finger's tap comes as a click. */
    function headPointerDown(event:PointerEvent,label:string){
        headHandled=event.pointerType==='mouse'&&event.button===0&&pointHead(label);if(headHandled)event.preventDefault();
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
            // A joined cell has none: what it filled would run into its own cells.
            if(!corner||!grid||!bounds||editing||!allowSelected||(!multiCell()&&joinedAt(bounds.r0,bounds.c0))){fillHandle=null;return;}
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
            const held=copier(rows.slice(b.r0,b.r1+1).map(row=>row.id),sheet.columns.slice(b.c0,b.c1+1).map(column=>column.id)),input=(r:number,c:number)=>held.input(rows[r].id,sheet.columns[c].id),look=(r:number,c:number)=>held.look(rows[r].id,sheet.columns[c].id);
            if(preview.direction==='down'){
                for(let c=b.c0;c<=b.c1;c++){
                    const source:string[]=[];for(let r=b.r0;r<=b.r1;r++)source.push(input(r,c));
                    fillValues(source,preview.r1-b.r1,look(b.r0,c).format==='date',text=>saysMoment(text,way)).forEach((filled,index)=>{const r=b.r1+1+index;placements.push({r,c,input:shiftFormulaText(filled.input,filled.shift?rowOf(r)-rowOf(r-filled.shift):0,0,limits),look:look(b.r0+index%source.length,c)});});
                }
            }else{
                for(let r=b.r0;r<=b.r1;r++){
                    const source:string[]=[];for(let c=b.c0;c<=b.c1;c++)source.push(input(r,c));
                    fillValues(source,preview.c1-b.c1,look(r,b.c0).format==='date',text=>saysMoment(text,way)).forEach((filled,index)=>placements.push({r,c:b.c1+1+index,input:shiftFormulaText(filled.input,0,filled.shift,limits),look:look(r,b.c0+index%source.length)}));
                }
            }
            if(placements.length>MAX_CLIP_CELLS)throw new Told('office.sheets.most_cells',{count:MAX_CLIP_CELLS});
            const changes=placements.map(place=>({row:rows[place.r].id,column:sheet.columns[place.c].id,input:place.input,look:place.look}));
            permitted(changes);setCells(session.data,sheet.id,changes,session.origin);
            // The selection grows to include what was filled; the anchor moves to its top-left so it can grow either way.
            selectedRow=rows[b.r0].id;selectedColumn=sheet.columns[b.c0].id;
            endRow=rows[preview.direction==='down'?preview.r1:b.r1].id;endColumn=sheet.columns[preview.direction==='right'?preview.c1:b.c1].id;
        });
    }
    // ---- find and replace (Ctrl+F, Ctrl+H) ----
    const findOptions=$derived<FindOptions>({query:findQuery,caseSensitive:findCase,wholeCell:findWhole});
    /** What the editor would show: somebody who looks for 30/12/2026 doesn't know the number the day is kept as. */
    function findText(row:string,column:string):string{const versions=heads(current?.cells[cellKey(row,column)]||[]);return versions.length===1?asTyped(versions[0]):'';}
    const findHits=$derived.by(()=>{
        if(!findOpen||!findQuery||!current)return[];
        dataEpoch;const cells:FindCell[]=[];
        for(const[key,versions]of Object.entries(current.cells)){
            if(!heads(versions).some(version=>version.input!==''))continue;
            const[rowId,columnId]=key.split('|'),r=rowIndex.get(rowId),c=colIndex.get(columnId),text=findText(rowId,columnId);
            if(r!==undefined&&c!==undefined&&text)cells.push({r,c,input:text,shown:value(rowId,columnId)});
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
        const changes:Change[]=[];
        for(const hit of hits){const row=rows[hit.r].id,column=current!.columns[hit.c].id,next=replaceInput(findText(row,column),findOptions,findWith);if(next!==null)changes.push({row,column,...understood(next,current!.id,row,column)});}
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
            if(changes.length>MAX_CLIP_CELLS)throw new Told('office.sheets.most_cells',{count:MAX_CLIP_CELLS});
            permitted(changes);setCells(session.data,current!.id,changes,session.origin);
            toast($_('office.sheets.replaced',{values:{count:changes.length}}),{tone:'info'});
        });
    }
    function findKeydown(event:KeyboardEvent,replacing=false){
        if(event.isComposing)return;
        if(event.key==='Enter'){event.preventDefault();if(replacing)replaceCurrent();else findStepTo(!event.shiftKey);}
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
    function keepVersion({input,expression,literal,cached,imported,shows}:CellVersion){
        attempt(()=>{
            if(!current)return;permitted([{row:activeRow,column:activeColumn}]);
            const whole={...(expression?{expression}:{}),...(literal!==undefined?{literal}:{}),...(cached!==undefined?{cached}:{}),...(imported?{imported}:{})};
            // Its format comes along: 12:30 stays a time where the other entry was in euros, and a plain 7 is no time.
            const mine=styleAt(activeRow,activeColumn),{format:_format,currency:_currency,precision:_precision,...rest}=mine,theirs=selectedVersions.some(({shows:other})=>other?.format!==undefined&&other.format===mine.format);
            const look=shows?{...rest,...shows}:theirs?{...rest,format:'general' as const}:undefined;
            setCell(session.data,current.id,activeRow,activeColumn,input,session.origin,whole,undefined,look);
        });
    }
    // ---- the name box: type a cell or range and press Enter to go there ----
    $effect(()=>{if(!nameFocused)nameText=cellName;});
    function goToName(){
        if(!current)return;const target=parseAddress(nameText,current.rows.length,current.columns.length);
        if(!target){error=$_('office.sheets.not_a_place',{values:{text:nameText.trim()}});nameText=cellName;return;}
        const inView=(pos:Pos):Pos=>({r:rows.findIndex(row=>row.id===current!.rows[pos.r].id),c:pos.c});
        const from=inView(target.from),to=target.to?inView(target.to):null;
        if(from.r<0||(to&&to.r<0)){error=$_('office.sheets.hidden_by_filter');nameText=cellName;return;}
        error='';selectPos(from);if(to)selectPos(to,true);grid?.focus();
    }
    function nameKeydown(event:KeyboardEvent){
        if(event.key==='Enter'){event.preventDefault();goToName();}
        else if(event.key==='Escape'){event.preventDefault();nameText=cellName;grid?.focus();}
    }
    // ---- column width: drag a header's right edge (a live preview, saved once on release); double click fits the text ----
    // Half a day or half an amount misleads. So a column nobody gave a width is on every screen as wide as its longest
    // number there, in the language it is read in; nothing of that is stored.
    const letters=typeof document==='undefined'?1:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--w-fs'))||1;
    const roomy=$derived.by(()=>{
        const widths=new Map<string,number>();if(!current||!ysheet)return widths;
        const open=new Set(current.columns.filter(({id})=>!hasWidth(ysheet!,id)).map(({id})=>id));let left=5000;
        const see=(cell:string,number:unknown)=>{
            const[row,column]=cell.split('|');if(typeof number!=='number'||!open.has(column))return;
            const look=lookAt(row,column);if((!look.format||look.format==='general')&&String(number).length<10)return;
            widths.set(column,Math.max(widths.get(column)??0,numberWidth(formatValue(number,look,$dateLocale),letters)));left--;
        };
        for(const[cell,versions]of Object.entries(current.cells)){if(left<=0)break;see(cell,calculations.values[`${current.id}/${cell}`]??typed(heads(versions)[0]));}
        for(const id of Object.keys(calculations.filled??{})){if(left<=0)break;if(id.startsWith(current.id+'/'))see(id.slice(current.id.length+1),calculations.values[id]);}
        return widths;
    });
    const widthOf=(id:string)=>liveWidth?.id===id?liveWidth.width:Math.max(ysheet?columnWidth(ysheet,id):100,roomy.get(id)??0);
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
        for(const[index,row]of current.rows.slice(0,2000).entries()){
            // A title over several columns needn't fit into one of them.
            const whole=joined.length?joinedAt(index,colIndex.get(columnId)??-1):undefined;if(whole&&whole.c1>whole.c0)continue;const text=value(row.id,columnId);if(text)widest=Math.max(widest,context.measureText(text).width);}
        const width=Math.max(60,Math.min(600,Math.ceil(widest+24)));
        attempt(()=>setColumnWidth(session.data,current!.id,columnId,width,session.origin));
    }
    // ---- the menu of a cell, a row or a column: right click, a long press, the Menu key or Shift+F10 ----
    const closestTo=(target:EventTarget|null,what:string)=>target instanceof Element?target.closest<HTMLElement>(what):null;
    /** Selects what was asked for, unless it is selected already, and opens its menu. */
    function openMenuOn(target:EventTarget|null,at:{x:number;y:number}):boolean{
        const cell=closestTo(target,'td[data-row]'),row=closestTo(target,'th[data-head-row]')?.dataset.headRow,column=closestTo(target,'th[data-head-col]')?.dataset.headCol;
        if(cell){
            const{row,col}=cell.dataset as{row:string;col:string};
            return(selectedSet.has(cellKey(row,col))||choose(row,col))&&showThingMenu(cellThing('cell'),at,grid,grid);
        }
        if(row){
            const index=rowIndex.get(row)??-1,several=!!bounds&&!!current&&bounds.r1>bounds.r0&&bounds.c0===0&&bounds.c1===current.columns.length-1&&index>=bounds.r0&&index<=bounds.r1;
            if(!several)selectRow(index);return(several||selectedRow===row)&&showThingMenu(cellThing('rows',several),at,grid,grid);
        }
        if(column){
            const index=colIndex.get(column)??-1,several=!!bounds&&bounds.c1>bounds.c0&&bounds.r0===0&&bounds.r1===rows.length-1&&index>=bounds.c0&&index<=bounds.c1;
            if(!several)selectColumn(index);return(several||selectedColumn===column)&&showThingMenu(cellThing('columns',several),at,grid,grid);
        }
        return false;
    }
    function gridContextMenu(event:MouseEvent){
        // With Shift it is the browser's own.
        if(event.defaultPrevented||inEditor(event)||event.shiftKey&&event.button===2||!closestTo(event.target,'td[data-row],th[data-head-row],th[data-head-col]'))return;
        event.preventDefault();openMenuOn(event.target,{x:event.clientX,y:event.clientY});
    }
    function insertAt(kind:'rows'|'columns',offset:0|1){
        if(!current)return;
        attempt(()=>{
            if(!commit())throw new Told('office.sheets.finish_cell');permitted([]);
            const list=kind==='rows'?current!.rows:current!.columns,id=kind==='rows'?selectedRow:selectedColumn;
            insertAxis(session.data,current!.id,kind,list.findIndex(item=>item.id===id)+offset,session.origin);
        });
    }
    /** `of`: what was asked for. The menu of a whole row has nothing about columns. `several` of them stay
     * selected, and then only what goes for all of them is there: inserting and deleting take one at a time. */
    function cellThing(of:'cell'|'rows'|'columns',several=false):Thing{
        const off=allowSelected?undefined:{disabled:true,hint:$_('office.sheets.protected')};
        const insert=(id:string,kind:'rows'|'columns',offset:0|1):MenuEntry=>({id:`cm-${id}`,label:$_(`office.sheets.${id.replace('-','_')}`),icon:kind==='rows'?'rowAdd':'columnAdd',onSelect:()=>insertAt(kind,offset)});
        const copies:MenuEntry={id:'cm-copy',label:$_('office.sheets.copy'),icon:'copy',shortcut:'Ctrl C',onSelect:()=>{grid?.focus();document.execCommand('copy');}};
        return{kind:'cell',title:several?references(sheetRowsOf(bounds!.r0,bounds!.r1),bounds!.c0,bounds!.c1):of==='rows'?String((sheetRow.get(selectedRow)??0)+1):of==='columns'?columnName(colIndex.get(selectedColumn)??0):cellName,actions:()=>({
            own:!editable?[copies]:[
                {id:'cm-cut',label:$_('office.sheets.cut'),icon:'copy',shortcut:'Ctrl X',onSelect:()=>{grid?.focus();document.execCommand('cut');},...off},
                copies,
                {id:'cm-sep-1',type:'separator'},
                ...(several||of==='columns'?[]:[insert('row-above','rows',0),insert('row-below','rows',1)]),
                ...(several||of==='rows'?[]:[insert('column-left','columns',0),insert('column-right','columns',1)]),
                {id:'cm-sep-2',type:'separator'},
                ...(of==='cell'?[joinItem('cm-merge')]:[]),
                ...(of==='rows'?[]:[{id:'cm-fill-down',label:$_('office.sheets.fill_down'),icon:'arrowRight' as const,shortcut:'Ctrl D',onSelect:()=>fillBlock('down'),...off}]),
                {id:'cm-clear',label:$_('office.sheets.clear_contents'),icon:'x',shortcut:'Delete',onSelect:clearSelection,...off}
            ],
            remove:!editable||several?[]:([['rows','delete_row'],['columns','delete_column']]as const).filter(([kind])=>of==='cell'||of===kind)
                .map(([kind,label])=>({asks:'undo'as const,label:$_(`office.sheets.${label}`),run:()=>axis(kind,true)}))
        })};
    }
    // ---- Ctrl+; (today's date) and Alt+= (AutoSum), and the plain-language hint on an error cell ----
    function cellTitle(row:string,column:string):string{const shown=value(row,column),hint=explainError(shown)??(isOld(row,column)?`office.sheets.${calculations.kept?.[`${current?.id}/${cellKey(row,column)}`]==='own'?'saved_result_old':'counts_old'}_help`:null);return hint?`${shown}: ${$_(hint)}`:shown;}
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
        if(!range){error=$_('office.sheets.nothing_to_sum');return;}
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
        if(editing){error=$_('office.sheets.finish_cell');return;}
        const target=entry.context;if(typeof target.sheet!=='string'||typeof target.row!=='string'||typeof target.column!=='string'||!Array.isArray(target.parents)||!target.parents.every(parent=>typeof parent==='string')){error=$_('office.sheets.draft_broken');return;}
        const original=book.sheets.find(sheet=>sheet.id===target.sheet);if(!original||!original.rows.some(row=>row.id===target.row)||!original.columns.some(column=>column.id===target.column)){error=$_('office.sheets.draft_cell_gone');return;}
        sheetId=target.sheet;selectedRow=target.row;selectedColumn=target.column;endRow='';endColumn='';filter='';sort='none';bufferId=id;
        editingTarget={sheet:target.sheet,row:target.row,column:target.column,parents:target.parents as string[]};draft=entry.text;touched=true;editing=true;recoveryOpen=false;formulaInput?.focus();
    }
    // ---- clipboard: values for other apps, formulas for Wabi (see clipboard.ts) ----
    let lastClip:{clip:CellClip;tsv:string;sheet:string;cells:CellTarget[]}|null=null;
    let copied=$state<Set<string>>(new Set());
    function cellInputText(row:string,column:string):string{
        if(!current)return'';const versions=heads(current.cells[cellKey(row,column)]||[]);
        return versions.length===1?inputOf(versions[0],book,current.id):'';
    }
    /** A day goes to other programs as 2026-12-30, which every one of them reads. */
    function forOthers(row:string,column:string):string{
        const number=raw(row,column),format=lookAt(row,column).format;
        return typeof number==='number'&&(format==='date'||format==='datetime')&&number>60?isoText(number,format==='datetime'):value(row,column);
    }
    /**
     * What goes along when these cells are copied or dragged on. What a formula filled goes as its value and looks as it
     * does now, unless the formula itself is among them: that fills the cells again.
     */
    function copier(rowIds:string[],columnIds:string[]){
        const own=(row:string,column:string)=>{const[from,at]=filledBy(row,column).split('|');return!at||rowIds.includes(from)&&columnIds.includes(at);};
        const written=(found:unknown)=>found===null||found===undefined?'':typeof found==='string'&&(found===''||literal(found)!==found||found.startsWith('='))?`'${found}`:String(found).toUpperCase()==='TRUE'||typeof found==='boolean'?String(found).toUpperCase():String(found);
        return{input:(row:string,column:string)=>own(row,column)?cellInputText(row,column):written(raw(row,column)),look:(row:string,column:string):CellStyle=>own(row,column)?styleAt(row,column):lookAt(row,column)};
    }
    /** Copy and cut come from the browser's own events, so Ctrl+C, Ctrl+X and the Edit menu all land here. */
    function copyEvent(event:ClipboardEvent,cut=false){
        if(inEditor(event)||!current||!event.clipboardData)return;
        event.preventDefault();
        if(cut&&!allowSelected){error=$_('office.sheets.cant_cut');return;}
        const rowIds=[...new Set(selection.map(cell=>cell.row))],columnIds=[...new Set(selection.map(cell=>cell.column))];
        // Moved, only one of the two entries would arrive.
        if(cut&&selection.some(cell=>heads(current!.cells[cellKey(cell.row,cell.column)]||[]).length>1)){error=$_('office.sheets.cut_conflict');return;}
        if(rowIds.length*columnIds.length>MAX_CLIP_CELLS){error=$_('office.sheets.most_cells',{values:{count:MAX_CLIP_CELLS}});return;}
        error='';
        const tsv=valuesToTsv(rowIds.map(row=>columnIds.map(column=>({text:forOthers(row,column),numeric:typeof raw(row,column)==='number'}))));
        const held=copier(rowIds,columnIds);
        const clip:CellClip={v:1,rows:rowIds.length,columns:columnIds.length,cells:rowIds.map(row=>columnIds.map(column=>held.input(row,column))),looks:rowIds.map(row=>columnIds.map(column=>held.look(row,column))),origin:{r:sheetRow.get(rowIds[0])??0,c:colIndex.get(columnIds[0])??0},from:rowIds.map(row=>sheetRow.get(row)??0),cut};
        event.clipboardData.setData('text/plain',tsv);event.clipboardData.setData(WABI_CELLS_MIME,JSON.stringify(clip));
        lastClip={clip,tsv,sheet:current.id,cells:selection.map(cell=>({...cell}))};
        copied=new Set(selection.map(cell=>cellKey(cell.row,cell.column)));
    }
    const unknownIn=(expr:Expr):boolean=>expr.type==='call'?!FORMULA_FUNCTIONS.has(expr.name)||expr.args.some(unknownIn):expr.type==='binary'?unknownIn(expr.left)||unknownIn(expr.right):expr.type==='unary'&&unknownIn(expr.value);
    /**
     * What a copy of a cell has besides its text: a text of a file that looks like a number, or a formula Wabi can't
     * work out. The copy counts with other cells, so it has no last result.
     */
    function alsoIn(i:number,place:Placement):Change['keep']{
        const last=lastClip!,from=last.cells[last.cells.length===1?0:i],source=book.sheets.find(sheet=>sheet.id===last.sheet),versions=source&&from?heads(source.cells[cellKey(from.row,from.column)]||[]):[],version=versions[0];
        if(versions.length!==1||inputOf(version,book,last.sheet)!==last.clip.cells.flat()[last.cells.length===1?0:i])return undefined;
        const{literal,expression}=version;
        if(literal!==undefined)return{literal};
        if(!expression||!unknownIn(expression)||last.sheet!==current!.id)return undefined;
        return{expression:shiftFormula(expression,book,rowOf(place.r)-(sheetRow.get(from.row)??0),place.c-(colIndex.get(from.column)??0))};
    }
    function paste(event:ClipboardEvent){
        if(!editable||!current||inEditor(event))return;event.preventDefault();
        attempt(()=>{
            if(!commit())throw new Told('office.sheets.finish_cell');
            const sheet=current!,columns=sheet.columns,plain=event.clipboardData?.getData('text/plain')||'';
            if(plain.length>2*1024*1024)throw new Told('office.sheets.paste_large');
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
            if(cutFrom&&$sessionState.meta?.role!=='owner'&&lastClip!.cells.some(cell=>protections.some(range=>range.sheetId===cutFrom.id&&range.rows.includes(cell.row)&&range.columns.includes(cell.column))))throw new Told('office.sheets.cut_protected');
            let goes:ReturnType<typeof carried>[]=[];
            if(clip&&cutHome){
                const width=clip.columns,texts=clip.cells;
                goes=lastClip!.cells.map((cell,i)=>{
                    const now=heads(cutHome.cells[cellKey(cell.row,cell.column)]||[]);
                    if(now.length>1)throw new Told('office.sheets.cut_conflict');
                    return now[0]?carried(now[0],asItWas,cutHome,goal):{input:texts[Math.floor(i/width)][i%width]};
                });
                clip={...clip,cells:texts.map((line,r)=>line.map((_text,c)=>goes[r*width+c].input))};
            }
            const placements:Placement[]=clip
                // What was cut is there once, however many cells are selected.
                ?placeClip(clip,at,selection.length>1&&!cutHome?bounds:null,{rows:sheet.rows.length,columns:columns.length},rowOf)
                :parseTsv(plain).flatMap((cells,r)=>cells.map((input,c)=>({r:at.r+r,c:at.c+c,input})));
            const foreign=!clip;
            if(placements.length>MAX_CLIP_CELLS)throw new Told('office.sheets.most_cells',{count:MAX_CLIP_CELLS});
            if(placements.some(place=>place.r>=rows.length||place.c>=columns.length))throw new Told('office.sheets.paste_no_room');
            const wentTo=cutHome?placements.slice(0,lastClip!.cells.length).map(place=>({sheet:sheet.id,row:rows[place.r].id,column:columns[place.c].id})):[];
            // Put down where it came from: nothing has moved.
            if(cutHome===goal&&wentTo.length===placements.length&&wentTo.every((to,i)=>to.row===lastClip!.cells[i].row&&to.column===lastClip!.cells[i].column)){lastClip=null;copied=new Set();return;}
            const changes=new Map<string,Change>();
            // A cut moves the cells: clear where they were first, then write over any overlap. Somebody may have removed a row of them since.
            const there=cutHome&&{rows:new Set(cutHome.rows.map(row=>row.id)),columns:new Set(cutHome.columns.map(column=>column.id))};
            const left=there?lastClip!.cells.filter(cell=>there.rows.has(cell.row)&&there.columns.has(cell.column)):[];
            if(cutHome&&!cutFrom)for(const cell of left)changes.set(cellKey(cell.row,cell.column),{...cell,input:'',look:{}});
            const ways=new Map<number,typeof way>();if(foreign)for(const c of new Set(placements.map(place=>place.c)))ways.set(c,wayOfList(placements.filter(place=>place.c===c).map(place=>place.input),way));
            const ours=!!clip&&!!lastClip&&lastClip.tsv===plain;
            placements.forEach((place,i)=>{const row=rows[place.r].id,column=columns[place.c].id,keep=cutHome?goes[i]?.keep:ours?alsoIn(i,place):undefined;changes.set(cellKey(row,column),{row,column,...(foreign?understood(place.input,sheet.id,row,column,ways.get(place.c)):{input:place.input,look:place.look}),...(keep?{keep}:{})});});
            const list=[...changes.values()];permitted(list);
            const follow=(now:WorkbookSnapshot)=>followMove(now,lastClip!.sheet,lastClip!.cells,wentTo,asItWas);
            let along=0;
            if(wentTo.length){
                // A formula that is written over by this has no say in it.
                const placed=(cell:{sheet:string;row:string;column:string})=>[cell.sheet,cell.row,cell.column].join('|'),gone=new Set(wentTo.map(placed));for(const cell of lastClip!.cells)gone.delete(placed({sheet:lastClip!.sheet,...cell}));
                const stays=(cell:{sheet:string;row:string;column:string})=>!gone.has(placed(cell)),{formulas,apart,open,twice}=follow(asItWas);
                const followed=maySend(new Map([...formulas].map(([id,cells])=>[id,cells.filter(cell=>stays({sheet:id,row:cell.row,column:cell.column}))])),open.filter(stays)),again=twice.find(stays);
                if(again)throw new Told('office.sheets.move_twice',{cell:cellAt(again)});
                if(apart.some(stays))throw new Told('office.sheets.move_apart');
                for(const cells of followed.values())along+=cells.length;
            }
            // Tried out first, it is known already.
            let then:Followed|undefined;
            const write=(data:typeof session.data)=>{
                setCells(data,sheet.id,list,session.origin);
                if(cutFrom)setCells(data,cutFrom.id,left.filter(cell=>cutFrom.cells[cellKey(cell.row,cell.column)]).map(cell=>({...cell,input:''})),session.origin);
                if(wentTo.length){noteMove(data,sheet.id,session.origin);sendAlong(data,then??=follow(snapshot(data)).formulas);}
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
    function clearSelection(){if(!current)return;attempt(()=>{permitted(selection);if(selection.length>2000)throw new Told('office.sheets.most_cells',{count:2000});setCells(session.data,current!.id,selection.map(cell=>({...cell,input:''})),session.origin);});}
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
        if(key==='ContextMenu'||(event.shiftKey&&key==='F10')){event.preventDefault();const active=grid.querySelector<HTMLElement>('td.active');if(active)showThingMenu(cellThing('cell'),{below:active},grid,grid);return;}
        if(key==='F2'){event.preventDefault();startEdit();return;}
        if(key===' '&&mod){event.preventDefault();selectColumn(activePos().c);return;}
        if(key===' '&&event.shiftKey){event.preventDefault();selectRow(activePos().r);return;}
        const columns=current.columns.length,arrow=arrowDirection(key);
        if(arrow){
            event.preventDefault();
            const from=event.shiftKey?focusPos():activePos();
            selectPos(mod?jumpTarget(isFilled,from,arrow,rows.length,columns):step(from,arrow),event.shiftKey);return;
        }
        // Enter and Tab move; they do not edit. F2, double click or typing opens the editor.
        if(key==='Enter'||key==='Tab'){event.preventDefault();if(moveWithinRange(key,event.shiftKey))return;goOn(key,event.shiftKey);return;}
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
        if(!commit())throw new Told('office.sheets.finish_cell');permitted([]);const id=kind==='rows'?selectedRow:selectedColumn;
        if(remove&&$sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===current!.id&&(kind==='rows'?range.rows:range.columns).includes(id)))throw new Told('office.sheets.axis_protected');
        if(remove){
            const sheet=current!.id,{formulas,open}=followRemoval(book,sheet,kind,id),followed=maySend(formulas,open),write=(data:typeof session.data)=>{if(axes(sheets(data).get(sheet)!,kind).length>1)sendAlong(data,followed);removeAxis(data,sheet,kind,id,session.origin);};
            if(followed.size)rehearse(session.data,write);
            asOneStep(session.data,session.undo,session.origin,[...followed.values()].reduce((sum,cells)=>sum+cells.length,0),write,followed.size>0);
        }else insertAxis(session.data,current!.id,kind,(kind==='rows'?current!.rows:current!.columns).findIndex(item=>item.id===id)+1,session.origin);
    });}
    /** Ctrl+D and Ctrl+R: copy the top row (or left column) of the selection across the rest; one cell copies from the cell above (or left). */
    function fillBlock(direction:'down'|'right'){
        if(!current||!bounds)return;
        attempt(()=>{
            const b=bounds,sheet=current!,limits={rows:sheet.rows.length,columns:sheet.columns.length},placements:Placement[]=[];
            // The first row or column alone goes on, or the one before a single cell.
            const down=direction==='down',r0=down&&b.r0===b.r1?b.r0-1:b.r0,c0=!down&&b.c0===b.c1?b.c0-1:b.c0;
            const held=copier(rows.slice(Math.max(0,r0),(down?r0:b.r1)+1).map(row=>row.id),sheet.columns.slice(Math.max(0,c0),(down?b.c1:c0)+1).map(column=>column.id)),input=(r:number,c:number)=>held.input(rows[r].id,sheet.columns[c].id),look=(r:number,c:number)=>held.look(rows[r].id,sheet.columns[c].id);
            if(direction==='down'){
                const single=b.r1===b.r0,from=single?b.r0-1:b.r0;
                if(from<0)throw new Told('office.sheets.nothing_above');
                for(let c=b.c0;c<=b.c1;c++){const targets:Pos[]=[];for(let r=single?b.r0:b.r0+1;r<=b.r1;r++)targets.push({r,c});placements.push(...fillPlacements({r:from,c,input:input(from,c),look:look(from,c)},targets,limits,rowOf));}
            }else{
                const single=b.c1===b.c0,from=single?b.c0-1:b.c0;
                if(from<0)throw new Told('office.sheets.nothing_left');
                for(let r=b.r0;r<=b.r1;r++){const targets:Pos[]=[];for(let c=single?b.c0:b.c0+1;c<=b.c1;c++)targets.push({r,c});placements.push(...fillPlacements({r,c:from,input:input(r,from),look:look(r,from)},targets,limits,rowOf));}
            }
            if(!placements.length)return;
            const changes=placements.map(place=>({row:rows[place.r].id,column:sheet.columns[place.c].id,input:place.input,look:place.look}));
            permitted(changes);setCells(session.data,sheet.id,changes,session.origin);
        });
    }
    async function protect(removeId?:string){
        if(!current||!session.record.meta||session.record.meta.role!=='owner'||protectBusy)return;protectBusy=true;error='';
        try{
            await session.sync();const ranges:ProtectedRange[]=removeId?protections.filter(range=>range.id!==removeId):[...protections,{id:crypto.randomUUID(),sheetId:current.id,rows:[...new Set(selection.map(cell=>cell.row))],columns:[...new Set(selection.map(cell=>cell.column))],label:[...current.name].slice(0,50).join('')}];
            const response=await request<{meta:Meta}>(session.scope,`/artifacts/${session.id}/protection`,{expectedRevision:session.record.meta!.revision,ranges});
            if(disposed)return;session.record.meta=response.meta;await session.flush();toast($_('office.sheets.protect_saved'),{tone:'info'});
        }catch(e){if(!disposed)error=e===$sessionState.error?'':say(e);}finally{if(!disposed)protectBusy=false;}
    }
    // ---- charts: they stay with the sheet and follow its cells ----
    /** Whoever only reads, or whose server can't keep charts yet, draws one for themselves; it is gone when they leave. */
    let ownChart=$state<{sheet:string;chart:Chart}|null>(null);
    const keepsCharts=()=>editable&&takesCharts(session.data);
    const charts=$derived.by(()=>{dataEpoch;const kept=ysheet?chartsOf(ysheet):[];return ownChart&&ownChart.sheet===current?.id?[...kept,ownChart.chart]:kept;});
    /** From one selected cell: everything around it that hangs together, as Excel does. */
    function chartCorners(){
        if(!current||!bounds)return null;let{r0,r1,c0,c1}=bounds;
        if(r0===r1&&c0===c1){
            const filled=(r:number,c:number)=>{const found=raw(rows[r]?.id,current!.columns[c]?.id);return found!==undefined&&found!==null&&found!=='';};
            const row=(r:number)=>{for(let c=c0;c<=c1;c++)if(filled(r,c))return true;return false;},column=(c:number)=>{for(let r=r0;r<=r1;r++)if(filled(r,c))return true;return false;};
            for(let grown=true;grown;){grown=false;
                if(r0>0&&row(r0-1)){r0--;grown=true;}if(r1<rows.length-1&&row(r1+1)){r1++;grown=true;}
                if(c0>0&&column(c0-1)){c0--;grown=true;}if(c1<current.columns.length-1&&column(c1+1)){c1++;grown=true;}
            }
        }
        // Sorted the other way round, the first row somebody sees is the last one in the sheet.
        const picked=sheetRowsOf(r0,r1);if(stretches(picked).length>1)throw new Told('office.sheets.chart_rows_apart');
        return{r0:current.rows[Math.min(...picked)].id,r1:current.rows[Math.max(...picked)].id,c0:current.columns[c0].id,c1:current.columns[c1].id};
    }
    function makeChart(kind:ChartKind){
        attempt(()=>{
            if(!commit()||!current)return;const corners=chartCorners();if(!corners)throw new Told('office.sheets.select_first');
            const{series,turned}=drawing(corners),made={kind,...corners,...(series.length?{turned}:{})};
            if(keepsCharts())addChart(session.data,current.id,made,session.origin);
            else ownChart={sheet:current.id,chart:{id:'own',...made,order:Infinity}};
            void tick().then(()=>chartList?.lastElementChild?.scrollIntoView({block:'nearest'}));
        });
    }
    let chartList=$state<HTMLDivElement|null>(null);
    const mayChange=(chart:Chart)=>chart.id==='own'||editable;
    function alterChart(chart:Chart,patch:Partial<Pick<Chart,'kind'|'turned'>>){attempt(()=>{if(chart.id==='own')ownChart={sheet:current!.id,chart:{...chart,...patch}};else changeChart(session.data,current!.id,chart.id,patch,session.origin);});}
    function dropChart(chart:Chart){attempt(()=>{if(chart.id==='own')ownChart=null;else removeChart(session.data,current!.id,chart.id,session.origin);});}
    /** The rows and columns between the corners in the sheet's own order, whatever somebody sorts or filters. */
    function charted(corners:Corners){const covers=coveredBy(cfPlaces,corners);return{rs:current!.rows.filter(row=>covers('rows',row.id)),cs:current!.columns.filter(column=>covers('columns',column.id))};}
    /** A day from a bank's file is a text that counts as a number: 2026-12-30 names a row, it is no amount of 46,386. */
    const isDay=(row:string,column:string)=>['date','datetime'].includes(lookAt(row,column).format??'')||calculations.counts?.[`${current!.id}/${cellKey(row,column)}`]!==undefined&&/^\s*\d{4}-\d{1,2}-\d{1,2}(?!\d)/.test(value(row,column));
    function drawing(corners:Corners,turn?:boolean){
        const{rs,cs}=charted(corners);return drawn(rs.length,cs.length,(r,c)=>raw(rs[r].id,cs[c].id) as Scalar|undefined,(r,c)=>value(rs[r].id,cs[c].id),(r,c)=>isDay(rs[r].id,cs[c].id),turn);
    }
    function chartOf(chart:Chart){
        const{rs,cs}=charted(chart),data=drawing(chart,chart.turned);
        const lookOf=(r:number,c:number)=>lookAt(rs[r].id,cs[c].id),told=(style:CellStyle)=>style.format&&style.format!=='general'&&style.format!=='text';
        // Money is money and a share a share, side by side too. The numbers along the side belong to all of them.
        const looks=data.series.map(({at})=>(data.turned?cs.map((_,c)=>lookOf(at,c)):rs.map((_,r)=>lookOf(r,at))).find(told)??{}),same=looks.every(look=>look.format===looks[0].format&&look.currency===looks[0].currency);
        const whole=(number:number,look:CellStyle)=>look.format==='currency'&&Number.isInteger(number)?{...look,precision:0}:look;
        const format=(number:number,which:number)=>formatValue(number,whole(number,looks[which]??{}),$dateLocale);
        // As many decimals as tell the lines apart, whatever the cells show: 0, 0.5, 1 and not 0, 1, 1.
        const side=(number:number,step:number)=>{
            const look=same&&looks[0]||{},places=placesOf(look.format==='percent'?step*100:step);
            return formatValue(number,!look.format||look.format==='general'?{}:{...look,precision:look.format==='currency'&&places?Math.max(2,places):places},$dateLocale);
        };
        return{data,format,side,range:cfRangeLabel(chart)};
    }

    // ---- the editor's chrome (design contract §8.8 Sheets) ----
    let toolbar=$state<HTMLDivElement|null>(null);
    let formatOpen=$state(false);
    let renamingSheet=$state<string|null>(null);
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
        const area={r0:Math.min(a,b),r1:Math.max(a,b),c0:Math.min(c,d),c1:Math.max(c,d)},whole=joinedAt(area.r0,area.c0);
        // One joined cell is one cell: its first. Whole rows and columns stay what somebody clicked on.
        if(whole&&area.r1<=whole.r1&&area.c1<=whole.c1)return{r0:whole.r0,r1:whole.r0,c0:whole.c0,c1:whole.c0};
        return(area.r0===0&&area.r1===rows.length-1)||(area.c0===0&&area.c1===current!.columns.length-1)?area:around(area,joined);
    });
    /** Cells joined into one. A sorted or filtered view shows every cell for itself, and so does a formula that fills them. */
    const joined=$derived.by(():Joined[]=>{
        dataEpoch;if(!current||!ysheet||sort!=='none'||filter)return[];
        const sheet=current,all=joinedCells(ysheet,sheet.rows,sheet.columns,sheet.cells);if(!all.length||!calculations.filled)return all;
        const filled=Object.keys(calculations.filled).filter(id=>id.startsWith(`${sheet.id}/`)).map(id=>{const[row,column]=id.slice(sheet.id.length+1).split('|');return{r:rowIndex.get(row)??-1,c:colIndex.get(column)??-1};});
        return all.filter(one=>!filled.some(({r,c})=>r>=one.r0&&r<=one.r1&&c>=one.c0&&c<=one.c1));
    });
    function joinedAt(r:number,c:number):Joined|undefined{return joined.find(one=>r>=one.r0&&r<=one.r1&&c>=one.c0&&c<=one.c1);}
    /** Where each column begins, from the left edge of the table; one more for where the last one ends. */
    const columnEdges=$derived.by(()=>{const edges=[52];for(const column of current?.columns??[])edges.push(edges.at(-1)!+widthOf(column.id));return edges;});
    const placeOf=(one:RangeBounds)=>({left:columnEdges[one.c0],top:(one.r0+1)*rowHeight,width:columnEdges[one.c1+1]-columnEdges[one.c0],height:(one.r1-one.r0+1)*rowHeight});
    const activeJoined=$derived(joined.find(one=>rows[one.r0]?.id===activeRow&&current?.columns[one.c0]?.id===activeColumn));
    const joinedInSight=$derived(joined.filter(one=>one.r1>=first&&one.r0<last));
    const joinedHere=$derived(bounds?joined.filter(one=>one.r0<=bounds.r1&&one.r1>=bounds.r0&&one.c0<=bounds.c1&&one.c1>=bounds.c0):[]);
    function toggleJoined(){
        attempt(()=>{
            if(!current||!bounds||!commit())return;permitted(selection);
            if(joinedHere.length){splitCells(session.data,current.id,joinedHere.map(one=>one.id),session.origin);return;}
            if(sort!=='none'||filter)throw new Told('office.sheets.merge_own_order');
            if(selection.slice(1).some(cell=>{const found=raw(cell.row,cell.column);return found!==undefined&&found!==null&&found!=='';}))throw new Told('office.sheets.merge_not_empty');
            joinCells(session.data,current.id,selectionCorners,session.origin);
            endRow='';endColumn='';
        });
    }
    const joinItem=(id:string):MenuEntry=>({id,label:$_(joinedHere.length?'office.sheets.unmerge':'office.sheets.merge'),icon:'table',disabled:!allowSelected||(!joinedHere.length&&!multiCell()),onSelect:toggleJoined});
    // ---- on paper, or as a PDF: this sheet as it is seen here, sorted and filtered too ----
    let editor=$state<HTMLDivElement>();
    let onPaper=false,windowOpened=false,paperTimer:ReturnType<typeof setTimeout>|undefined;
    function forPaper():Paper{
        const sheet=current,look=ysheet;if(!sheet||!look)throw new Told('office.sheets.sheet_gone');
        let r1=-1,c1=-1;const upTo=(r:number|undefined,c:number|undefined)=>{if(r!==undefined&&c!==undefined){r1=Math.max(r1,r);c1=Math.max(c1,c);}};
        const place=(key:string)=>{const[row,column]=key.split('|');return{row,column,r:rowIndex.get(row),c:colIndex.get(column)};};
        for(const key of[...Object.keys(sheet.cells),...Object.keys(calculations.filled??{}).filter(id=>id.startsWith(`${sheet.id}/`)).map(id=>id.slice(sheet.id.length+1))]){const at=place(key);if(value(at.row,at.column)!=='')upTo(at.r,at.c);}
        for(const one of joined)if(value(rows[one.r0].id,sheet.columns[one.c0].id)!=='')upTo(one.r1,one.c1);
        // An empty box to fill in by hand belongs to it; a column coloured all the way down doesn't make blank pages.
        const near={r:r1+20,c:c1+5},styles=look.get('styles');
        if(r1>=0&&styles instanceof Y.Map)for(const[key,style]of styles as Y.Map<CellStyle>)if(style.fill||style.border){const at=place(key);if(at.r!==undefined&&at.c!==undefined&&at.r<=near.r&&at.c<=near.c)upTo(at.r,at.c);}
        if((r1+1)*(c1+1)>MOST_PRINTED)throw new Told('office.sheets.print_large',{count:MOST_PRINTED});
        const columns=sheet.columns.slice(0,c1+1);
        return{widths:columns.map(({id})=>widthOf(id)),joined:joined.filter(one=>one.r0<=r1&&one.c0<=c1).map(one=>({...one,r1:Math.min(one.r1,r1),c1:Math.min(one.c1,c1)})),
            rows:rows.slice(0,r1+1).map(row=>columns.map((column):PaperCell|undefined=>{
                const text=value(row.id,column.id),own=lookAt(row.id,column.id),rule=cfAt(row.id,column.id);
                if(!text&&!own.fill&&!own.border&&!rule?.fill)return undefined;
                return{text,number:numeric(row.id,column.id),old:isOld(row.id,column.id),look:rule?{...own,fill:rule.fill||own.fill,color:rule.color||own.color,bold:rule.bold||own.bold}:own};
            }))};
    }
    function dropPaper(){clearTimeout(paperTimer);paperTimer=undefined;onPaper=false;clearPaper();}
    function fillPaper(){
        clearTimeout(paperTimer);paperTimer=undefined;
        const paper=forPaper(),drawings=[...chartList?.children??[]].filter(chart=>chart.querySelector('svg.sheet-chart__drawing'));
        if(!paper.rows.length&&!drawings.length)throw new Told('office.sheets.print_empty');
        putOnPaper(paper,drawings);onPaper=true;
    }
    /** Whether Ctrl+P means this sheet: not when the person is in the chat next to it, or in a document, or Discord covers it.
        Not `onScreen`: for the paper the app steps aside, and the sheet has no place on the screen then. */
    function isMine(){
        const at=document.activeElement,here=editor?.closest('.wabi-workspace');if(!here||getComputedStyle(here).visibility==='hidden')return false;
        return!at||at===document.body?!document.querySelector('.document-sheet'):here.contains(at);
    }
    export async function print(){
        if(!commit())return;await tick();
        // Never yesterday's numbers on paper.
        for(let left=100;calculating&&left;left--)await new Promise(done=>setTimeout(done,100));
        if(disposed)return;
        attempt(()=>{
            if(calculating)throw new Told('office.sheets.print_busy');
            fillPaper();
            // The browser suggests the title of the page as the name of the PDF.
            const before=document.title,name=available.length>1?`${session.title}, ${current!.name}`:session.title;
            document.title=name;windowOpened=false;
            try{window.print?.();}finally{setTimeout(()=>{if(document.title===name)document.title=before;},1000);}
            // An app without a print window does nothing at all, not even an error.
            setTimeout(()=>{if(!windowOpened&&!disposed){dropPaper();error=$_('office.sheets.print_missing');}},1000);
        });
    }
    /** Also when somebody prints from the menu of the browser. */
    function beforePrint(){
        windowOpened=true;if(onPaper&&!paperTimer)return;
        if(isMine())attempt(fillPaper);else if(onPaper)dropPaper();
    }
    /** A phone says it is done while its print window still draws, so the copy stays a while. */
    function afterPrint(){if(onPaper){clearTimeout(paperTimer);paperTimer=setTimeout(dropPaper,60_000);}}
    function printKey(event:KeyboardEvent){
        if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='p'&&!event.defaultPrevented&&isMine()){event.preventDefault();void print();}
    }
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
    const CF_PRESETS=[{key:'office.sheets.red',fill:'#ffc7ce',color:'#9c0006'},{key:'office.sheets.yellow',fill:'#ffeb9c',color:'#7a4a00'},{key:'office.sheets.green',fill:'#c6efce',color:'#006100'},{key:'office.sheets.blue',fill:'#c9e2f5',color:'#0b3d66'}];
    const cfList=$derived.by(():CfRule[]=>{dataEpoch;return ysheet?cfRules(ysheet):[];});
    const cfPlaces=$derived.by(()=>{dataEpoch;return ysheet?placesIn(ysheet):()=>undefined;});
    const cfResolved=$derived(cfResolve(cfList,cfPlaces));
    const cfArgs=$derived(CF_OPS.find(item=>item.op===cfOp)?.args??0);
    function cfAt(row:string,column:string){
        if(!cfResolved.length||!current)return undefined;
        const found=raw(row,column);
        return cfStyleAt(cfResolved,row,column,found,!!calculations.errors[`${current.id}/${cellKey(row,column)}`],typeof found==='number'?value(row,column):undefined);
    }
    function cfRangeLabel(rule:Corners){
        const covers=coveredBy(cfPlaces,rule),columns=(current?.columns??[]).filter(column=>covers('columns',column.id));
        const inside=(current?.rows??[]).filter(row=>covers('rows',row.id)).map(row=>sheetRow.get(row.id)!);
        return inside.length&&columns.length?references(inside,colIndex.get(columns[0].id)!,colIndex.get(columns.at(-1)!.id)!):$_('office.sheets.removed_range');
    }
    /** What a rule looks for: “cell is greater than 5”. */
    function ruleText(rule:CfRule){
        const spec=CF_OPS.find(item=>item.op===rule.op);if(!spec)return'';
        const condition=$_(spec.key),covers=coveredBy(cfPlaces,rule),looks=ysheet?(current?.rows??[]).filter(row=>covers('rows',row.id)).slice(0,200).map(row=>styleOf(ysheet!,row.id,rule.c0)):[];
        // The way the cells show it: a day is a day here too.
        const look=looks.find(style=>style.format&&style.format!=='general')??{},letters=['contains','notcontains','begins','ends'].includes(rule.op);
        const shown=(text='')=>!letters&&text.trim()&&Number.isFinite(Number(text))?formatValue(Number(text),look,$dateLocale):text;
        return spec.args===0?$_('office.sheets.rule_plain',{values:{condition}}):spec.args===1?$_('office.sheets.rule_one',{values:{condition,value:shown(rule.a)}}):$_('office.sheets.rule_two',{values:{condition,from:shown(rule.a),to:shown(rule.b)}});
    }
    const selectionCorners=$derived.by(()=>{
        // In a sorted view the first row somebody sees need not be the first one in the sheet.
        const picked=bounds?sheetRowsOf(bounds.r0,bounds.r1):[],first=current?.rows[Math.min(...picked)]?.id,last=current?.rows[Math.max(...picked)]?.id;
        return{r0:first??selectedRow,r1:last??(endRow||selectedRow),c0:bounds?current!.columns[bounds.c0].id:selectedColumn,c1:bounds?current!.columns[bounds.c1].id:selectedColumn};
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
            if(cfList.some(changed))throw new Told('office.sheets.order_protected');
            const goesTo=current.rows.map(row=>rowIndex.get(row.id)??-1);
            if(joinedCells(ysheet,current.rows,current.columns,current.cells).some(({r0,r1})=>goesTo.slice(r0,r1+1).some((place,i)=>place!==goesTo[r0]+i)))throw new Told('office.sheets.order_joined');
            // What a formula fills into the rows below it starts again wherever the formula ends up, beside other rows than now.
            if(Object.entries(calculations.filled??{}).some(([to,from])=>to.startsWith(current!.id+'/')&&to.split('|')[0]!==from.split('|')[0]))throw new Told('office.sheets.order_filled');
            const now=snapshot(session.data),sheet=current.id,{formulas,apart,open}=followOrder(now,sheet,ids),followed=maySend(formulas,open);
            const write=(data:typeof session.data)=>{sendAlong(data,followed);reorderRows(data,sheet,ids,session.origin);},cellsOf=new Map(now.sheets.map(({id,cells})=>[id,cells]));
            rehearse(session.data,write);
            const asked=new Map(apart.map(place=>[[place.sheet,place.row,place.column,heads(cellsOf.get(place.sheet)![cellKey(place.row,place.column)])[0].id].join('|'),place])),named=[...asked.keys()].sort().join();
            if(asked.size&&named!==agreed){void askApart([...asked.values()],ids,named);return;}
            if(ownChart?.sheet===current.id)ownChart={...ownChart,chart:{...ownChart.chart,...cornersAfter(ysheet,ids,ownChart.chart)}};
            asOneStep(session.data,session.undo,session.origin,[...followed.values()].reduce((sum,cells)=>sum+cells.length,0),write,true);sort='none';
        });
    }
    /** 30/12/2026, 5 % and 1,5 mean the same in a rule as in a cell. The rules about letters keep what was typed. */
    function ruleValue(text:string):string{
        if(['contains','notcontains','begins','ends'].includes(cfOp))return text.trim();
        const{input}=understand(text,way,{},times());return Number.isFinite(Number(input))?input.trim():text.trim();
    }
    function addRule(){
        attempt(()=>{
            if(!current||!bounds)throw new Told('office.sheets.select_first');
            if(selectionOwnersOnly)throw new Told('office.sheets.rule_protected');
            if(selectionApart)throw new Told('office.sheets.rule_rows_apart');
            addCfRule(session.data,current.id,{...selectionCorners,op:cfOp,a:cfArgs>=1?ruleValue(cfA):undefined,b:cfArgs===2?ruleValue(cfB):undefined,fill:cfUseFill?cfFill:undefined,color:cfUseColor?cfColor:undefined,bold:cfBold||undefined},session.origin);
            cfA='';cfB='';
        });
    }
    /** Sum, average and count of the selection: numbers sum and average; count is filled cells. */
    const stats=$derived.by(()=>{
        if(!current||selection.length<2)return null;let sum=0,numbers=0,count=0;
        for(const cell of selection){const value=raw(cell.row,cell.column);if(value===undefined||value===null||value==='')continue;count++;if(typeof value==='number'&&Number.isFinite(value)){sum+=value;numbers++;}}
        return{count,numbers,sum,average:numbers?sum/numbers:null};
    });
    const number=(value:number)=>new Intl.NumberFormat($dateLocale,{maximumFractionDigits:4,numberingSystem:'latn'}).format(value);
    /** The address of the formula that fills the selected cell; somebody may wonder why the line above is empty. */
    const activeFilled=$derived.by(()=>{const[row,column]=filledBy(activeRow,activeColumn).split('|');return column?`${columnName(colIndex.get(column)??0)}${(sheetRow.get(row)??0)+1}`:'';});
    /** A result from an imported file, or one that counts with it: say so where it is read. */
    const activeCached=$derived.by(()=>{
        if(!current)return null;const key=`${current.id}/${cellKey(activeRow,activeColumn)}`;
        const kept=calculations.kept?.[key];if(kept==='own')return oldResults?'saved_result_old':'saved_result';
        return kept&&oldResults?'counts_old':null;
    });

    function switchSheet(id:string){if(id===current?.id)return;if(!commit())return;sheetId=id;scrollTop=0;filter='';sort='none';}
    function newSheet(){attempt(()=>{if(!commit())return;sheetId=addSheet(session.data,$_('office.sheets.sheet_new_name',{values:{number:available.length+1}}),session.origin);});}
    async function startRename(id:string){if(!editable)return;renamingSheet=id;await tick();toolbar?.closest('.sheets-editor')?.querySelector<HTMLInputElement>('.sheet-tab__rename')?.select();}
    function finishRename(id:string,value:string){renamingSheet=null;const name=value.trim();if(name)attempt(()=>renameSheet(session.data,id,name,session.origin));}
    function removeSheetById(id:string){attempt(()=>{if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===id))throw new Told('office.sheets.sheet_protected');if(commit())removeSheet(session.data,id,session.origin);});}
    const sheetThing=(id:string,name:string):Thing=>({kind:'sheet',title:name,actions:()=>{
        if(!editable)return{};
        const at=available.findIndex(item=>item.id===id);
        return{
            rename:{run:()=>startRename(id),label:$_('office.sheets.sheet_rename')},
            own:[
                {id:'left',label:$_('office.sheets.sheet_left'),icon:'arrowLeft',hidden:at<1,onSelect:()=>attempt(()=>reorderSheet(session.data,id,-1,session.origin))},
                {id:'right',label:$_('office.sheets.sheet_right'),icon:'arrowRight',hidden:at===available.length-1,onSelect:()=>attempt(()=>reorderSheet(session.data,id,1,session.origin))}
            ],
            remove:{asks:'undo',label:$_('office.sheets.sheet_remove'),off:available.length<2&&$_('office.sheets.last_sheet'),hint:$_('office.sheets.sheet_remove_hint'),run:()=>removeSheetById(id)}
        };
    }});

    const FORMATS:{value:NonNullable<CellStyle['format']>;key:string}[]=[{value:'general',key:'office.sheets.format_general'},{value:'number',key:'office.sheets.format_number'},{value:'currency',key:'office.sheets.format_currency'},{value:'percent',key:'office.sheets.format_percent'},{value:'date',key:'office.sheets.format_date'},{value:'time',key:'office.sheets.format_time'},{value:'datetime',key:'office.sheets.format_datetime'},{value:'text',key:'office.sheets.format_text'}];
    const formatLabel=$derived($_((FORMATS.find(item=>item.value===selectedStyle.format)??FORMATS[0]).key));
    const formatItems=$derived<MenuEntry[]>(FORMATS.map(item=>({id:`format-${item.value}`,label:$_(item.key),role:'menuitemradio',checked:(selectedStyle.format||'general')===item.value,disabled:!allowSelected,onSelect:()=>style({format:item.value})})));
    const CURRENCIES=['USD','THB','EUR','GBP','JPY'];
    const currencyItems=$derived<MenuEntry[]>([...new Set([...CURRENCIES,...(selectedStyle.currency?[selectedStyle.currency]:[])])].map(code=>({id:`currency-${code}`,label:code,keepCase:true,role:'menuitemradio',checked:(selectedStyle.currency||'USD')===code,disabled:!allowSelected,onSelect:()=>style({currency:code})})));
    const SORTS:{value:'none'|'asc'|'desc';key:string}[]=[{value:'none',key:'office.sheets.sort_none'},{value:'asc',key:'office.sheets.sort_up'},{value:'desc',key:'office.sheets.sort_down'}];
    const sortItems=$derived<MenuEntry[]>(SORTS.map(item=>({id:`sort-${item.value}`,label:$_(item.key),role:'menuitemradio',checked:sort===item.value,hint:item.value==='none'?undefined:$_('office.sheets.your_view_only'),onSelect:()=>{sort=item.value;sortColumn=activeColumn;}})));
    const chartItems=$derived<MenuEntry[]>(CHART_KINDS.map(kind=>({id:`chart-${kind}`,label:$_(`office.sheets.chart_${kind}`),disabled:!current,onSelect:()=>makeChart(kind)})));
    const ALIGNS:{value:'left'|'center'|'right';key:string;icon:IconName}[]=[{value:'left',key:'office.sheets.align_left',icon:'alignLeft'},{value:'center',key:'office.sheets.align_center',icon:'alignCenter'},{value:'right',key:'office.sheets.align_right',icon:'alignRight'}];
    /** Everything the one toolbar has no room for (design contract §8.8): ⋯ Spreadsheet tools. */
    const moreItems=$derived.by(():MenuEntry[]=>{
        const items:MenuEntry[]=[
            {id:'k-cells',type:'kicker',label:$_('office.sheets.kicker_cells')},
            {id:'wrap',label:$_('office.sheets.wrap'),icon:'wrapText',role:'menuitemcheckbox',checked:!!selectedStyle.wrap,disabled:!allowSelected,onSelect:()=>style({wrap:!selectedStyle.wrap})},
            joinItem('merge'),
            {id:'plain',label:$_('office.sheets.clear_formatting'),icon:'x',disabled:!allowSelected,onSelect:()=>style({bold:false,italic:false,underline:false,fill:'',color:'',border:false,wrap:false,format:'general'})},
            {id:'details',label:`${$_('office.sheets.decimals_and_width')}…`,icon:'sliders',onSelect:()=>{formatOpen=true;}},
            {id:'cf',label:`${cfList.length?$_('office.sheets.colors_title_count',{values:{count:cfList.length}}):$_('office.sheets.colors_title')}…`,icon:'fill',onSelect:()=>{cfOpen=true;}},
            {id:'fill-down',label:$_('office.sheets.fill_down'),icon:'arrowRight',disabled:!editable,shortcut:'Ctrl D',onSelect:()=>fillBlock('down')},
            {id:'fill-right',label:$_('office.sheets.fill_right'),icon:'arrowRight',disabled:!editable,shortcut:'Ctrl R',onSelect:()=>fillBlock('right')},
            {id:'copy',label:$_('office.sheets.copy_range'),icon:'copy',shortcut:'Ctrl C',onSelect:()=>{grid?.focus();document.execCommand('copy');}},
            {id:'cut',label:$_('office.sheets.cut_range'),icon:'copy',shortcut:'Ctrl X',disabled:!allowSelected,onSelect:()=>{grid?.focus();document.execCommand('cut');}},
            {id:'sep-1',type:'separator',label:''},
            {id:'k-rows',type:'kicker',label:$_('office.sheets.kicker_axes')},
            {id:'delete-row',label:$_('office.sheets.delete_row'),icon:'trash',disabled:!editable,onSelect:()=>axis('rows',true)},
            {id:'delete-column',label:$_('office.sheets.delete_column'),icon:'trash',disabled:!editable,onSelect:()=>axis('columns',true)},
            {id:'freeze',label:$_('office.sheets.freeze_headers'),icon:'pin',role:'menuitemcheckbox',checked:freeze,onSelect:()=>{freeze=!freeze;}},
            {id:'sep-2',type:'separator',label:''},
            {id:'k-shared',type:'kicker',label:$_('office.sheets.kicker_everyone')},
            {id:'apply-order',label:$_('office.sheets.apply_row_order'),icon:'users',disabled:!editable||!!filter||sort==='none',hint:$_(sort==='none'?'office.sheets.order_sort_first':filter?'office.sheets.order_clear_filter':'office.sheets.order_hint'),onSelect:()=>applyOrder()},
            {id:'protect',label:`${protections.length?$_('office.sheets.protected_ranges_count',{values:{count:protections.length}}):$_('office.sheets.protected_ranges')}…`,icon:'lock',seal:true,onSelect:()=>{protectionOpen=true;}}
        ];
        if(cellDrafts.length||(ysheet&&recoverRemoved(ysheet).length)||removedSheets.length)items.push({id:'sep-3',type:'separator',label:''},{id:'k-recover',type:'kicker',label:$_('office.sheets.kicker_recovery')});
        if(cellDrafts.length)items.push({id:'drafts',label:$_('office.sheets.drafts_menu',{values:{count:cellDrafts.length}}),icon:'history',onSelect:()=>{recoveryOpen=true;}});
        if(ysheet&&recoverRemoved(ysheet).length)items.push({id:'removed',label:$_('office.sheets.removed_export'),icon:'download',hint:$_('office.sheets.removed_hint'),onSelect:()=>download('removed-sheet-content.json',JSON.stringify(recoverRemoved(ysheet!),null,2))});
        for(const item of removedSheets)items.push({id:`restore-${item.id}`,label:$_('office.sheets.sheet_restore',{values:{name:item.name}}),keepCase:true,icon:'undo',disabled:!editable,onSelect:()=>attempt(()=>{if($sessionState.meta?.role!=='owner'&&protections.some(range=>range.sheetId===item.id))throw new Told('office.sheets.restore_protected');restoreSheet(session.data,item.id,session.origin);})});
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

<svelte:window onpointerup={endDrag} onpointercancel={endDrag} onpointermove={dragTrack} onkeydown={printKey} onbeforeprint={beforePrint} onafterprint={afterPrint} />

<div class="sheets-editor" bind:this={editor}>
    <!-- One 44px toolbar (design contract §8.8); the rest is in ⋯ Spreadsheet tools. -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div class="sheet-toolbar" role="toolbar" aria-label={$_('office.sheets.tools')} bind:this={toolbar} onkeydown={toolbarKeydown} onfocusin={event=>settleRoving(event.target as HTMLElement)}>
        <Menu class="w-btn w-btn--quiet sheet-toolbar__format" items={formatItems} label={$_('office.sheets.number_format')} heading={$_('office.sheets.number_format')} triggerLabel={$_('office.sheets.number_format_now',{values:{format:formatLabel}})} disabled={!allowSelected} data-rove>
            <span class="sheet-toolbar__format-words">{formatLabel}</span><Icon name="chevDown" size={16} />
        </Menu>
        {#if selectedStyle.format==='currency'}
            <Menu class="w-btn w-btn--quiet" items={currencyItems} label={$_('office.sheets.format_currency')} heading={$_('office.sheets.format_currency')} triggerLabel={$_('office.sheets.format_currency_now',{values:{currency:selectedStyle.currency||'USD'}})} disabled={!allowSelected} data-rove>
                {selectedStyle.currency||'USD'}<Icon name="chevDown" size={16} />
            </Menu>
        {/if}
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text={$_('office.editor.bold')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.editor.bold')} aria-pressed={!!selectedStyle.bold} disabled={!allowSelected} data-rove onclick={()=>style({bold:!selectedStyle.bold})}><Icon name="bold" /></button></Tooltip>
        <Tooltip text={$_('office.editor.italic')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.editor.italic')} aria-pressed={!!selectedStyle.italic} disabled={!allowSelected} data-rove onclick={()=>style({italic:!selectedStyle.italic})}><Icon name="italic" /></button></Tooltip>
        <Tooltip text={$_('office.sheets.underline')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.sheets.underline')} aria-pressed={!!selectedStyle.underline} disabled={!allowSelected} data-rove onclick={()=>style({underline:!selectedStyle.underline})}><Icon name="underline" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <span class="sheet-toolbar__group" role="group" aria-label={$_('office.sheets.alignment')}>
            {#each ALIGNS as align (align.value)}
                <Tooltip text={$_(align.key)} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_(align.key)} aria-pressed={(selectedStyle.align||'left')===align.value} disabled={!allowSelected} data-rove onclick={()=>style({align:align.value})}><Icon name={align.icon} /></button></Tooltip>
            {/each}
        </span>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text={$_('office.sheets.cell_fill')} placement="bottom">
            <label class="w-ibtn sheet-toolbar__fill" class:disabled={!allowSelected}>
                <Icon name="fill" /><span class="sheet-toolbar__swatch" style:background-color={selectedStyle.fill||'transparent'}></span>
                <input class="sheet-toolbar__color" aria-label={$_('office.sheets.cell_fill_color')} type="color" value={selectedStyle.fill||'#fff3b0'} disabled={!allowSelected} data-rove oninput={event=>style({fill:event.currentTarget.value})} />
            </label>
        </Tooltip>
        <Tooltip text={$_('office.sheets.text_color')} placement="bottom">
            <label class="w-ibtn sheet-toolbar__fill" class:disabled={!allowSelected}>
                <span class="sheet-toolbar__textcolor" style:border-bottom-color={selectedStyle.color||'currentColor'} aria-hidden="true">A</span>
                <input class="sheet-toolbar__color" aria-label={$_('office.sheets.text_color')} type="color" value={selectedStyle.color||'#9c0006'} disabled={!allowSelected} data-rove oninput={event=>style({color:event.currentTarget.value})} />
            </label>
        </Tooltip>
        <Tooltip text={$_('office.sheets.borders')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.sheets.borders')} aria-pressed={!!selectedStyle.border} disabled={!allowSelected} data-rove onclick={()=>style({border:!selectedStyle.border})}><Icon name="borders" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <Tooltip text={$_('office.sheets.insert_row')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.sheets.insert_row')} disabled={!editable} data-rove onclick={()=>axis('rows')}><Icon name="rowAdd" /></button></Tooltip>
        <Tooltip text={$_('office.sheets.insert_column')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('office.sheets.insert_column')} disabled={!editable} data-rove onclick={()=>axis('columns')}><Icon name="columnAdd" /></button></Tooltip>
        <span class="w-tool__sep" aria-hidden="true"></span>
        <label class="w-field sheet-toolbar__filter"><Icon name="filter" /><input aria-label={$_('office.sheets.filter_my_view')} placeholder={`${$_('office.sheets.filter_my_view')}…`} bind:value={filter} /></label>
        <Menu class="w-ibtn" items={sortItems} label={$_('office.sheets.sort_view')} heading={$_('office.sheets.sort_view_by')} triggerLabel={$_(sort==='none'?'office.sheets.sort_view':sort==='asc'?'office.sheets.sort_view_up':'office.sheets.sort_view_down')} aria-pressed={sort!=='none'} data-rove>
            <Icon name="chevUpDown" />
        </Menu>
        <Menu class="w-ibtn" items={chartItems} label={$_('office.sheets.chart')} heading={$_('office.sheets.chart_of_selection')} triggerLabel={$_('office.sheets.chart')} data-rove>
            <Icon name="chart" />
        </Menu>
        <span class="sheet-toolbar__spacer"></span>
        <Menu class="w-ibtn" items={moreItems} label={$_('office.sheets.tools')} heading={$_('office.sheets.tools')} triggerLabel={$_('office.sheets.more_tools')} align="end" data-rove>
            <Icon name="more" />
        </Menu>
    </div>

    <!-- The 40px formula bar: name box, fx, the cell's input. Enter applies, Esc cancels. -->
    {#if findOpen}
        <div class="sheet-find" role="search" aria-label={$_('office.sheets.find_in_sheet')}>
            <input class="w-field sheet-find__input" bind:this={findInput} aria-label={$_('office.sheets.find')} placeholder={$_('office.sheets.find')} bind:value={findQuery} oninput={onFindInput} onkeydown={findKeydown} spellcheck="false" autocomplete="off" />
            <span class="sheet-find__count" aria-live="polite">{!findQuery?'':findHits.length===0?$_('office.sheets.find_none'):$_('office.sheets.find_count',{values:{position:findPosition<0?'–':findPosition+1,count:findHits.length}})}</span>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label={$_('office.sheets.find_previous_match')} onclick={()=>findStepTo(false)}>{$_('office.sheets.find_previous')}</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label={$_('office.sheets.find_next_match')} onclick={()=>findStepTo(true)}>{$_('office.sheets.find_next')}</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={findCase} onclick={()=>{findCase=!findCase;}}>{$_('office.sheets.find_case')}</button>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={findWhole} onclick={()=>{findWhole=!findWhole;}}>{$_('office.sheets.find_whole')}</button>
            {#if findReplace&&editable}
                <input class="w-field sheet-find__input" aria-label={$_('office.sheets.replace_with')} placeholder={$_('office.sheets.replace_with')} bind:value={findWith} onkeydown={event=>findKeydown(event,true)} spellcheck="false" autocomplete="off" />
                <button type="button" class="w-btn w-btn--sm" onclick={replaceCurrent}>{$_('office.sheets.replace')}</button>
                <button type="button" class="w-btn w-btn--sm" onclick={replaceAllHits}>{$_('office.sheets.replace_all')}</button>
            {/if}
            <button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.find_close')} onclick={closeFind}><Icon name="x" size={14} /></button>
        </div>
    {/if}

    <form class="sheet-formula" onsubmit={event=>{event.preventDefault();goOn('Enter',false);}}>
        <input class="sheet-formula__name" aria-label={$_('office.sheets.name_box')} title={$_('office.sheets.name_box_help')} spellcheck="false" autocomplete="off" bind:value={nameText} onfocus={event=>{nameFocused=true;event.currentTarget.select();}} onblur={()=>{nameFocused=false;nameText=cellName;}} onkeydown={nameKeydown} />
        <span class="sheet-formula__fx" aria-hidden="true">fx</span>
        <input class="sheet-formula__input" aria-label={$_('office.sheets.cell_content')} bind:this={formulaInput} value={draft} maxlength="8192" spellcheck="false" autocomplete="off" disabled={!editable||(!editing&&selectionProtected)} onfocus={()=>{editSurface='bar';editMode='edit';beginEdit();syncCaret();}} oninput={event=>{stage(event.currentTarget.value);resetPoint();suggestHidden=false;suggestionList?.reset();syncCaret();}} onblur={()=>commit()} onkeydown={editorKeydown} onkeyup={syncCaret} onclick={syncCaret} />
        {#if activeFilled}<span class="w-tag sheet-formula__tag" title={$_('office.sheets.filled_help')}>{$_('office.sheets.filled_by',{values:{cell:activeFilled}})}</span>{/if}
        {#if activeCached}<span class="w-tag sheet-formula__tag" title={$_(`office.sheets.${activeCached}_help`)}>{$_(`office.sheets.${activeCached}`)}</span>{/if}
        {#if selectionProtected}<span class="w-seal sheet-formula__protected"><Icon name="lock" />{$_('office.sheets.protected')}</span>{/if}
        {#if editing}
            <!-- Pressing them must not close the phone's keyboard or save the cell on the way. -->
            <button type="button" class="w-ibtn sheet-formula__end" aria-label={$_('office.sheets.cancel_edit')} onpointerdown={event=>event.preventDefault()} onclick={cancelEdit}><Icon name="x" /></button>
            <button type="button" class="w-ibtn sheet-formula__end" aria-label={$_('office.sheets.apply_edit')} onpointerdown={event=>event.preventDefault()} onclick={applyEdit}><Icon name="check" /></button>
        {/if}
    </form>

    {#if error}
        <div class="sheet-notice"><Notice title={error} text={$_('office.sheets.unchanged')} ondismiss={()=>(error='')} /></div>
    {:else if othersNow.length}
        <div class="sheet-notice"><Notice tone="warn" title={$_('office.sheets.other_results',{values:{count:othersNow.length,cells:othersNow.slice(0,5).map(cellAt).join(', ')+(othersNow.length>5?' …':'')}})} text={$_('office.sheets.other_results_text',{values:{count:othersNow.length}})} ondismiss={()=>(told=told.map(one=>({...one,places:[]})))} /></div>
    {/if}
    {#if selectedVersions.length>1}
        <div class="sheet-notice">
            <Notice tone="warn" title={$_('office.sheets.conflict')} text={$_('office.sheets.conflict_help')}>
                {#snippet actions()}
                    {#each selectedVersions as version (version.id)}<button type="button" class="w-btn w-btn--sm" disabled={!allowSelected} onclick={()=>keepVersion(version)}>{(current&&asTyped(version))||$_('office.sheets.empty_cell')}</button>{/each}
                {/snippet}
            </Notice>
        </div>
    {/if}

    {#if formatOpen}
        <section class="sheet-panel" aria-label={$_('office.sheets.decimals_and_width')}>
            <label class="sheet-panel__field"><span class="w-label">{$_('office.sheets.decimals')}</span><input class="w-field" type="number" min="0" max="10" value={selectedStyle.precision??2} disabled={!allowSelected} onchange={event=>style({precision:Number(event.currentTarget.value)})} /></label>
            {#if ysheet}<label class="sheet-panel__field"><span class="w-label">{$_('office.sheets.column_width')}</span><input class="w-field" type="number" min="60" max="600" value={widthOf(selectedColumn)} disabled={!editable} onchange={event=>attempt(()=>setColumnWidth(session.data,current!.id,selectedColumn,Number(event.currentTarget.value),session.origin))} /></label>{/if}
            <button type="button" class="w-ibtn w-ibtn--sm sheet-panel__close" aria-label={$_('office.sheets.decimals_and_width_close')} onclick={()=>(formatOpen=false)}><Icon name="x" /></button>
        </section>
    {/if}
    {#if protectionOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label={$_('office.sheets.protected_ranges')}>
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">{$_('office.sheets.protected_ranges')}</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.protected_ranges_close')} onclick={()=>(protectionOpen=false)}><Icon name="x" /></button></div>
            <p class="sheet-panel__text">{$_('office.sheets.protected_help')}</p>
            {#if $sessionState.meta?.role==='owner'}<div><button type="button" class="w-btn w-btn--sm" disabled={protectBusy||!selection.length} onclick={()=>void protect()}>{$_('office.sheets.protect_selection')}</button></div>{:else if !$sessionState.meta}<p class="sheet-panel__text">{$_('office.sheets.protect_share_first')}</p>{/if}
            {#each protections as range (range.id)}<p class="sheet-panel__row"><span class="w-seal"><Icon name="lock" />{$_('office.sheets.protected')}</span><span>{range.label.replace(/: protected selection$/,'')} · {range.rows.length} × {range.columns.length}</span>{#if $sessionState.meta?.role==='owner'}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={protectBusy} onclick={()=>void protect(range.id)}>{$_('office.sheets.protect_remove')}</button>{/if}</p>{/each}
        </section>
    {/if}
    {#if cfOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label={$_('office.sheets.colors_title')}>
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">{$_('office.sheets.colors_title')}</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.colors_close')} onclick={()=>(cfOpen=false)}><Icon name="x" /></button></div>
            <p class="sheet-panel__text">{$_('office.sheets.colors_help')}</p>
            {#each cfList as rule (rule.id)}<p class="sheet-panel__row"><span class="sheet-cf-swatch" style:background-color={rule.fill||'transparent'} style:color={rule.color||'inherit'} style:font-weight={rule.bold?'700':undefined}>Aa</span><span>{cfRangeLabel(rule)} · {ruleText(rule)}</span>{#if ownersRules.has(rule.id)}<span class="w-seal"><Icon name="lock" />{$_('office.sheets.protected')}</span>{:else}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!editable} onclick={()=>attempt(()=>removeCfRule(session.data,current!.id,rule.id,session.origin))}>{$_('office.sheets.rule_remove')}</button>{/if}</p>{/each}
            {#if !cfList.length}<p class="sheet-panel__text">{$_('office.sheets.rules_none')}</p>{/if}
            <p class="sheet-panel__text">{selectionLabel?$_('office.sheets.rule_new_for',{values:{range:selectionLabel}}):$_('office.sheets.rule_new_select')}</p>
            <div class="sheet-cf-form">
            <label class="sheet-panel__field"><span class="w-label">{$_('office.sheets.rule_when')}</span><select class="w-field" bind:value={cfOp} disabled={!editable}>{#each CF_OPS as item (item.op)}<option value={item.op}>{$_(item.key)}</option>{/each}</select></label>
            {#if cfArgs>=1}<label class="sheet-panel__field"><span class="w-label">{$_(cfArgs===2?'office.sheets.rule_from':'office.sheets.rule_value')}</span><input class="w-field" bind:value={cfA} disabled={!editable} /></label>{/if}
            {#if cfArgs===2}<label class="sheet-panel__field"><span class="w-label">{$_('office.sheets.rule_to')}</span><input class="w-field" bind:value={cfB} disabled={!editable} /></label>{/if}
            <div class="sheet-cf-presets" role="group" aria-label={$_('office.sheets.rule_presets')}>{#each CF_PRESETS as preset (preset.key)}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!editable} onclick={()=>{cfFill=preset.fill;cfColor=preset.color;cfUseFill=true;cfUseColor=true;}}><span class="sheet-cf-swatch" style:background-color={preset.fill} style:color={preset.color}>Aa</span>{$_(preset.key)}</button>{/each}</div>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfUseFill} disabled={!editable} /><span class="w-label">{$_('office.sheets.rule_fill')}</span><input type="color" aria-label={$_('office.sheets.rule_fill_color')} bind:value={cfFill} disabled={!editable||!cfUseFill} /></label>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfUseColor} disabled={!editable} /><span class="w-label">{$_('office.sheets.rule_text')}</span><input type="color" aria-label={$_('office.sheets.rule_text_color')} bind:value={cfColor} disabled={!editable||!cfUseColor} /></label>
            <label class="sheet-panel__field sheet-cf-pick"><input type="checkbox" bind:checked={cfBold} disabled={!editable} /><span class="w-label">{$_('office.editor.bold')}</span></label>
            </div>
            <p class="sheet-panel__text"><span class="sheet-cf-swatch" style:background-color={cfUseFill?cfFill:'transparent'} style:color={cfUseColor?cfColor:'inherit'} style:font-weight={cfBold?'700':undefined}>{$_('office.sheets.rule_preview')}</span></p>
            {#if selectionOwnersOnly}<p class="sheet-panel__text">{$_('office.sheets.rule_protected')}</p>{:else if selectionApart&&!dragging}<p class="sheet-panel__text">{$_('office.sheets.rule_rows_apart')}</p>{/if}
            <div><button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={!editable||!bounds||selectionOwnersOnly||selectionApart} onclick={addRule}>{$_('office.sheets.rule_add')}</button></div>
        </section>
    {/if}
    {#if recoveryOpen}
        <section class="sheet-panel sheet-panel--stack" aria-label={$_('office.sheets.drafts_area')}>
            <div class="sheet-panel__head"><h2 class="sheet-panel__title">{$_('office.sheets.drafts_title')}</h2><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.drafts_close')} onclick={()=>(recoveryOpen=false)}><Icon name="x" /></button></div>
            {#each cellDrafts as [id, entry] (id)}<p class="sheet-panel__row"><span class="sheet-panel__draft">{entry.text.slice(0,120)||$_('office.sheets.draft_empty')}</span><button type="button" class="w-btn w-btn--sm" onclick={()=>restoreBuffer(id,entry)}>{$_('office.sheets.draft_restore')}</button></p>{/each}
            <div><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={()=>download('spreadsheet-recovery.wabi.json',session.recovery())}>{$_('office.sheets.drafts_export')}</button></div>
        </section>
    {/if}

    <div class="sheet-grid" class:freeze id={gridId} bind:this={grid} tabindex="0" role="region" aria-label={$_('office.sheets.grid')} aria-busy={calculating} use:held={(target,at)=>!closestTo(target,'input,textarea,.col-resize,.fill-handle')&&openMenuOn(target,at)} oncontextmenu={gridContextMenu} onkeydown={keydown} onpaste={paste} oncopy={copyEvent} oncut={event=>copyEvent(event,true)} onscroll={()=>{scrollTop=grid.scrollTop;viewportHeight=grid.clientHeight;}}>
        {#if current}<table role="grid" aria-label={current.name} aria-rowcount={rows.length+1} aria-colcount={current.columns.length+1} aria-multiselectable="true" style:--sheet-row={`${rowHeight}px`} style:width={`${tableWidth}px`}><colgroup><col class="sheet-col-label"/>{#each current.columns as column(column.id)}<col style:width={`${widthOf(column.id)}px`}/>{/each}</colgroup><thead><tr><!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th class="row-label corner" scope="col" title={$_('office.sheets.select_all')} onclick={selectAll}><span class="sr-only">{$_('office.sheets.row')}</span></th>{#each current.columns as column,index(column.id)}<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th scope="col" data-head-col={column.id} class:selected-head={selectedColumns.has(column.id)} style:width={`${widthOf(column.id)}px`} onmousedown={event=>{if(wantsCell())event.preventDefault();}} onpointerdown={event=>headPointerDown(event,columnName(index))} onclick={event=>{if(!headHandled&&!pointHead(columnName(index)))selectColumn(index,event.shiftKey);headHandled=false;}}>{columnName(index)}<!-- svelte-ignore a11y_no_static_element_interactions --><span class="col-resize" aria-hidden="true" onpointerdown={event=>resizeStart(event,column.id)} onclick={event=>event.stopPropagation()} ondblclick={event=>{event.stopPropagation();autoFit(column.id);}}></span></th>{/each}</tr></thead><tbody>
            {#if first>0}<tr aria-hidden="true"><td colspan={current.columns.length+1} style:height={`${first*rowHeight}px`} class="spacer"></td></tr>{/if}
            {#each visible as row(row.id)}{@const ri=rowIndex.get(row.id)??-1}<tr aria-rowindex={ri+2} style:height={`${rowHeight}px`}><!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions --><th class="row-label" data-head-row={row.id} class:selected-head={selectedRows.has(row.id)} scope="row" onmousedown={event=>{if(wantsCell())event.preventDefault();}} onpointerdown={event=>headPointerDown(event,String((sheetRow.get(row.id)??-1)+1))} onclick={event=>{if(!headHandled&&!pointHead(String((sheetRow.get(row.id)??-1)+1)))selectRow(ri,event.shiftKey);headHandled=false;}}>{(sheetRow.get(row.id)??-1)+1}</th>{#each current.columns as column(column.id)}{@const cellStyle=ysheet?styleOf(ysheet,row.id,column.id):{}}{@const isNumber=numeric(row.id,column.id)}{@const ci=colIndex.get(column.id)??-1}{@const cf=cfAt(row.id,column.id)}<td role="gridcell" class:edge-t={bounds?.r0===ri} class:edge-b={bounds?.r1===ri} class:edge-l={bounds?.c0===ci} class:edge-r={bounds?.c1===ci} aria-readonly={!editable||isProtected(row.id,column.id)} aria-selected={selectedSet.has(cellKey(row.id,column.id))} class:selected={selectedSet.has(cellKey(row.id,column.id))} class:active={row.id===activeRow&&column.id===activeColumn} class:protected={isProtected(row.id,column.id)} class:bordered={cellStyle.border} class:num={isNumber} class:old={isOld(row.id,column.id)} style:font-weight={cf?.bold||cellStyle.bold?'700':undefined} style:font-style={cellStyle.italic?'italic':undefined} style:text-decoration={cellStyle.underline?'underline':undefined} style:text-align={cellStyle.align||(isNumber?'right':undefined)} style:background-color={cf?.fill||cellStyle.fill||undefined} style:color={cf?.color||cellStyle.color||(cf?.fill||cellStyle.fill?'#172326':undefined)} style:white-space={cellStyle.wrap?'normal':undefined} style:width={`${widthOf(column.id)}px`} style:max-width={`${widthOf(column.id)}px`} class:copied={copied.has(cellKey(row.id,column.id))} class:found={findKeys.has(cellKey(row.id,column.id))} class:fillpreview={!!fillPreview&&ri>=fillPreview.r0&&ri<=fillPreview.r1&&ci>=fillPreview.c0&&ci<=fillPreview.c1} class:pointed={!!pointCells&&ri>=pointCells.r0&&ri<=pointCells.r1&&ci>=pointCells.c0&&ci<=pointCells.c1} title={cellTitle(row.id,column.id)} data-thing="cell" onpointerdown={event=>cellPointerDown(event,ri,ci,row.id,column.id)} onmousedown={event=>{if(!inEditor(event)&&wantsCell())event.preventDefault();}} data-row={row.id} data-col={column.id} onclick={event=>cellClick(event,row.id,column.id)} ondblclick={event=>{if(!inEditor(event)&&choose(row.id,column.id))startEdit();}}>{#if editing&&editSurface==='cell'&&row.id===activeRow&&column.id===activeColumn}<textarea class="sheet-cell-editor" rows={Math.min(8,draft.split('\n').length)} wrap="off" bind:this={cellEditor} style:min-width={activeJoined?`${placeOf(activeJoined).width}px`:undefined} style:min-height={activeJoined?`${placeOf(activeJoined).height}px`:undefined} role="combobox" aria-label={$_('office.sheets.editing_cell',{values:{cell:cellName}})} aria-autocomplete="list" aria-expanded={suggestions.length>0} aria-controls={suggestId} value={draft} maxlength="8192" spellcheck="false" autocomplete="off" oninput={cellInput} onkeydown={editorKeydown} onkeyup={syncCaret} onclick={syncCaret} onblur={cellBlur}></textarea>{:else}<span style:max-height={`${rowHeight-8}px`}>{value(row.id,column.id)||' '}</span>{/if}</td>{/each}</tr>{/each}
            {#if last<rows.length}<tr aria-hidden="true"><td colspan={current.columns.length+1} style:height={`${(rows.length-last)*rowHeight}px`} class="spacer"></td></tr>{/if}
        </tbody></table>{/if}
        {#each joinedInSight as one (one.id)}{@const row=rows[one.r0].id}{@const column=current!.columns[one.c0].id}{@const place=placeOf(one)}{@const look=lookAt(row,column)}{@const cf=cfAt(row,column)}{@const key=cellKey(row,column)}
            <!-- Lies over the cells it stands for. They keep the pointer, the keyboard and the screen reader. -->
            <div class="sheet-joined" aria-hidden="true" class:selected={selectedSet.has(key)} class:active={one===activeJoined} class:edge-t={bounds?.r0===one.r0} class:edge-b={bounds?.r1===one.r1} class:edge-l={bounds?.c0===one.c0} class:edge-r={bounds?.c1===one.c1} class:protected={isProtected(row,column)} class:bordered={look.border} class:num={numeric(row,column)} class:old={isOld(row,column)} class:copied={copied.has(key)} class:found={findKeys.has(key)} class:pointed={!!pointCells&&one.r0<=pointCells.r1&&one.r1>=pointCells.r0&&one.c0<=pointCells.c1&&one.c1>=pointCells.c0} style:left={`${place.left}px`} style:top={`${place.top}px`} style:width={`${place.width}px`} style:height={`${place.height}px`} style:font-weight={cf?.bold||look.bold?'700':undefined} style:font-style={look.italic?'italic':undefined} style:text-decoration={look.underline?'underline':undefined} style:text-align={look.align||(numeric(row,column)?'right':undefined)} style:background-color={cf?.fill||look.fill||undefined} style:color={cf?.color||look.color||(cf?.fill||look.fill?'#172326':undefined)} style:white-space={look.wrap?'normal':undefined}><span style:max-height={`${place.height-8}px`}>{value(row,column)}</span></div>
        {/each}
        {#if fillHandle&&editable&&!editing}<!-- svelte-ignore a11y_no_static_element_interactions --><span class="fill-handle" aria-hidden="true" title={$_('office.sheets.drag_to_fill')} style:left={`${fillHandle.left}px`} style:top={`${fillHandle.top}px`} onpointerdown={fillStart}></span>{/if}
    </div>

    {#if current&&charts.length}
        <!-- The charts: collapsible cards below the grid, in the palette's series colours. -->
        <div class="sheet-charts" bind:this={chartList}>
            {#each charts as chart (chart.id)}{@const {data,format,side,range}=chartOf(chart)}
                <SheetChart kind={chart.kind} {data} {format} {side} {range} colors={PIE} note={chart.id==='own'?$_('office.sheets.chart_own'):''} mine={mayChange(chart)} onkind={kind=>alterChart(chart,{kind})} onturn={()=>alterChart(chart,{turned:!data.turned})} onremove={()=>dropChart(chart)} />
            {/each}
        </div>
    {/if}

    <!-- 32px footer: sheet tabs (double-click renames, right-click for more) and the readout. -->
    <footer class="sheet-footer">
        <div class="sheet-tabs" role="tablist" aria-label={$_('office.sheets.sheets_list')}>
            {#each available as item (item.id)}
                {#if renamingSheet===item.id}
                    <input class="sheet-tab__rename" aria-label={$_('office.sheets.sheet_name')} value={sheetName(item)} maxlength="100" onkeydown={event=>{if(event.key==='Enter'){event.preventDefault();finishRename(item.id,event.currentTarget.value);grid?.focus();}else if(event.key==='Escape'){event.preventDefault();renamingSheet=null;grid?.focus();}}} onblur={event=>finishRename(item.id,event.currentTarget.value)} />
                {:else}
                    <button type="button" role="tab" class="sheet-tab" class:active={item.id===current?.id} aria-selected={item.id===current?.id} aria-controls={gridId} tabindex={item.id===current?.id?0:-1} onclick={()=>switchSheet(item.id)} ondblclick={()=>void startRename(item.id)} use:thing={sheetThing(item.id,sheetName(item))} onkeydown={event=>{if(event.key==='F2'){event.preventDefault();void startRename(item.id);}}}>{sheetName(item)}</button>
                    {#if item.id===current?.id}<ThingDots thing={sheetThing(item.id,sheetName(item))} label={$_('office.sheets.sheet_actions')} />{/if}
                {/if}
            {/each}
            <Tooltip text={$_('office.sheets.sheet_add')} placement="top"><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.sheet_add')} disabled={!editable} onclick={newSheet}><Icon name="plus" /></button></Tooltip>
        </div>
        <p class="sheet-stats" aria-live="polite">
            {#if calculating}<span>{$_('office.sheets.calculating')}</span>
            {:else if stats}{#if stats.numbers}<span>{$_('office.sheets.stat_sum',{values:{value:number(stats.sum)}})}</span><span>{$_('office.sheets.stat_average',{values:{value:number(stats.average??0)}})}</span>{/if}<span>{$_('office.sheets.stat_count',{values:{value:number(stats.count)}})}</span>
            {:else}<span>{selection.length===1?cellName:''}</span>{/if}
        </p>
    </footer>
</div>

{#if suggestions.length && editorEl()}
    <SuggestionList field={editorEl()!} controlsId={suggestId} label={$_('expressions.functions')}
        items={suggestions.map(item => ({key: item.name, label: item.name, detail: summaries[item.name] ?? item.summary}))}
        bind:this={suggestionList} onclose={() => suggestHidden = true} onpick={index => takeSuggestion(suggestions[index])} />
{:else if popup && callHint}
    <div class="sheet-suggest" style:left={popup.left+'px'} style:top={popup.top+'px'} role="presentation" onpointerdown={event=>event.preventDefault()}>
        <p class="sheet-suggest__hint">{callHint.parts.before}<strong>{callHint.parts.current}</strong>{callHint.parts.after}</p>
    </div>
{/if}
