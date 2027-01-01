<script lang="ts">
    /** One chart below the grid: what it draws comes from `charts.ts`, this only paints it. */
    import {_} from '$lib/i18n';
    import Icon from '$lib/components/ui/Icon.svelte';
    import {thing} from '$lib/context-menu/thing';
    import Menu from '$lib/components/ui/Menu.svelte';
    import {ticks,type ChartKind,type Drawn} from './charts';

    let {kind,data,range,colors,format,side,note='',mine=false,onkind,onturn,onremove}:{
        kind:ChartKind;data:Drawn;range:string;colors:string[];/** `which`: of which series. */
        format:(value:number,which:number)=>string;
        /** The numbers along the side, `step` apart. */
        side:(value:number,step:number)=>string;note?:string;
        /** Whether this person may change or remove it. */
        mine?:boolean;onkind:(kind:ChartKind)=>void;/** Swap what lies along the bottom with the lines or bars. */ onturn:()=>void;onremove:()=>void;
    }=$props();
    const KINDS:{value:ChartKind;key:string}[]=[{value:'bar',key:'office.sheets.chart_bar'},{value:'line',key:'office.sheets.chart_line'},{value:'pie',key:'office.sheets.chart_pie'}];
    const HEIGHT=200,TOP=10,BOTTOM=24;
    let open=$state(true),width=$state(600);
    const name=$derived($_(KINDS.find(item=>item.value===kind)!.key));
    const values=$derived(data.series.flatMap(one=>one.values).filter(value=>value!==null));
    const lines=$derived(ticks(Math.min(0,...values),Math.max(0,...values)));
    const along=(line:number)=>side(line,lines[1]-lines[0]);
    const left=$derived(Math.min(110,14+7*Math.max(0,...lines.map(line=>along(line).length))));
    const y=(value:number)=>TOP+(lines[lines.length-1]-value)/(lines[lines.length-1]-lines[0])*(HEIGHT-TOP-BOTTOM);
    const step=$derived((width-left-8)/Math.max(1,data.labels.length));
    /** Only as many names as fit side by side. */
    const every=$derived(Math.max(1,Math.ceil(Math.min(90,12+7*Math.max(0,...data.labels.map(label=>label.length)))/Math.max(1,step))));
    const cut=(label:string)=>{const fits=Math.max(3,Math.floor(step*every/7));return label.length>fits?`${label.slice(0,fits-1)}…`:label;};
    const middle=(index:number)=>left+step*(index+.5);
    /** A gap in the numbers is a gap in the line. */
    const pieces=(list:(number|null)[])=>list.reduce<string[][]>((all,value,index)=>{if(value===null)all.push([]);else all[all.length-1].push(`${middle(index).toFixed(1)},${y(value).toFixed(1)}`);return all;},[[]]).filter(piece=>piece.length);
    const parts=$derived.by(()=>{
        const list=(data.series[0]?.values??[]).map(value=>Math.max(0,value??0)),total=list.reduce((a,b)=>a+b,0);let at=-Math.PI/2;
        return list.map(value=>{const span=total?value/total*Math.PI*2:0,from=at,to=at+Math.min(span,Math.PI*2-.0001);at+=span;const point=(angle:number)=>`${(100+90*Math.cos(angle)).toFixed(2)} ${(100+90*Math.sin(angle)).toFixed(2)}`;
            return{share:total?value/total:0,path:span?`M100 100 L${point(from)} A90 90 0 ${span>Math.PI?1:0} 1 ${point(to)} Z`:''};});
    });
    const percent=(share:number)=>`${Math.round(share*1000)/10} %`;
    const summary=$derived(`${name}, ${range}`);
    const menu=$derived({kind:'chart' as const,title:summary,actions:()=>mine?{
        own:[{id:'turn',label:$_('office.sheets.chart_turn'),onSelect:onturn}],
        choices:[{id:'kind',label:$_('office.sheets.chart_change'),options:KINDS.map(item=>({id:item.value,label:$_(item.key),checked:item.value===kind,run:()=>onkind(item.value)}))}],
        remove:{asks:'undo' as const,label:$_('office.sheets.chart_remove'),run:onremove}
    }:{}});
</script>

<section class="sheet-chart" class:collapsed={!open} aria-label={summary} use:thing={menu}>
    <div class="sheet-chart__head">
        <button type="button" class="w-btn w-btn--quiet w-btn--sm sheet-chart__toggle" aria-expanded={open} onclick={()=>(open=!open)}><Icon name={open?'chevDown':'chevRight'} size={16} />{name}</button>
        <span class="sheet-chart__note">{range}{#if note} · {note}{/if}{#if data.left.rows} · {$_('office.sheets.chart_left',{values:{count:data.left.rows}})}{/if}{#if data.left.columns} · {$_('office.sheets.chart_left_columns',{values:{count:data.left.columns}})}{/if}{#if kind==='pie'&&data.series.length>1} · {$_('office.sheets.chart_pie_first')}{/if}</span>
        {#if mine}
            <Menu class="w-ibtn w-ibtn--sm" items={[...KINDS.map(item=>({id:item.value,label:$_(item.key),role:'menuitemradio' as const,checked:item.value===kind,onSelect:()=>onkind(item.value)})),{id:'turn',label:$_('office.sheets.chart_turn'),onSelect:onturn}]} label={$_('office.sheets.chart_change')} triggerLabel={$_('office.sheets.chart_change')}><Icon name="chart" /></Menu>
            <button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.sheets.chart_remove')} onclick={onremove}><Icon name="x" /></button>
        {/if}
    </div>
    {#if open}
        {#if !data.series.length}
            <p class="sheet-chart__empty">{$_('office.sheets.chart_needs_long')}</p>
        {:else if kind==='pie'}
            <div class="sheet-chart__body sheet-chart__body--pie">
                <svg class="sheet-chart__drawing" viewBox="0 0 200 200" role="img" aria-label={summary}>{#each parts as part,index}{#if part.path}<path d={part.path} style:fill={colors[index%colors.length]} class="sheet-chart__slice"><title>{data.labels[index]}: {format(data.series[0].values[index]??0,0)} ({percent(part.share)})</title></path>{/if}{/each}</svg>
                <ul class="sheet-chart__legend">{#each parts as part,index}<li><span class="sheet-chart__key" style:background-color={colors[index%colors.length]}></span><span class="sheet-chart__name">{data.labels[index]}</span><span class="sheet-chart__value">{format(data.series[0].values[index]??0,0)}</span><span class="sheet-chart__share">{percent(part.share)}</span></li>{/each}{#if (data.series[0].values).some(value=>(value??0)<0)}<li class="sheet-chart__hint">{$_('office.sheets.chart_pie_note')}</li>{/if}</ul>
            </div>
        {:else}
            <!-- On paper the page around it is hidden and measures 0; the drawing keeps the width it had. -->
            <div class="sheet-chart__body" bind:clientWidth={null,(seen:number)=>{if(seen)width=seen;}}>
                {#if data.series.length>1||data.series[0].name}<ul class="sheet-chart__names">{#each data.series as one,index}<li><span class="sheet-chart__key" style:background-color={colors[index%colors.length]}></span>{one.name||index+1}</li>{/each}</ul>{/if}
                <svg class="sheet-chart__drawing" viewBox={`0 0 ${width} ${HEIGHT}`} width={width} height={HEIGHT} role="img" aria-label={summary}>
                    {#each lines as line}<line x1={left} x2={width-8} y1={y(line)} y2={y(line)} class="sheet-chart__axis" class:zero={line===0}/><text x={left-8} y={y(line)+4} text-anchor="end">{along(line)}</text>{/each}
                    {#each data.labels as label,index}{#if index%every===0}<text x={middle(index)} y={HEIGHT-6} text-anchor="middle">{cut(label)}</text>{/if}{/each}
                    {#if kind==='bar'}
                        {@const wide=Math.max(1,step*.72/data.series.length)}
                        {#each data.series as one,which}{#each one.values as value,index}{#if value!==null}<rect x={middle(index)-wide*data.series.length/2+wide*which} y={Math.min(y(0),y(value))} width={Math.max(1,wide-(wide>4?1:0))} height={Math.max(1,Math.abs(y(0)-y(value)))} rx={wide>6?2:0} style:fill={colors[which%colors.length]}><title>{data.labels[index]}{one.name?`, ${one.name}`:''}: {format(value,which)}</title></rect>{/if}{/each}{/each}
                    {:else}
                        {#each data.series as one,which}{#each pieces(one.values) as piece}<polyline points={piece.join(' ')} fill="none" style:stroke={colors[which%colors.length]} stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>{/each}
                            {#each one.values as value,index}{#if value!==null}<circle cx={middle(index)} cy={y(value)} r={step>12?3.5:2} style:fill={colors[which%colors.length]}><title>{data.labels[index]}{one.name?`, ${one.name}`:''}: {format(value,which)}</title></circle>{/if}{/each}{/each}
                    {/if}
                </svg>
            </div>
        {/if}
    {/if}
</section>
