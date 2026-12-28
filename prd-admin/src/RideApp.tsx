import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Search, Star, Droplet, Mountain, BookOpen, Plus } from 'lucide-react'
import RideLog from './RideLog'
import RideRouteEditor, { type EditorAction } from './RideRouteEditor'
import { filterRoutes, isBeginner, loadState, saveState, toggleFavorite, type Route } from './weekendRide'
import './ride.css'

function Terrain({ route }: { route: Route }) {
  const seed = Array.from(route.id).reduce((n,c) => (n*31+c.charCodeAt(0))%997,0)
  const x = 390 + seed%120
  const y = 98 + seed%63
  const bend = 170 + seed%130
  const track = `M90 295 C55 ${bend} 206 243 198 153 S${x-92} 54 ${x} ${y} S680 180 602 265 Q${bend+200} 370 370 297 T90 295`
  return <svg className="terrain" viewBox="0 0 720 380" role="img" aria-label={`${route.name}路线示意，起点至${route.waterPlace} ${route.waterKm} 公里`}>
    <defs>
      <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="#36594a" opacity=".15"/></pattern>
      <pattern id="ripples" width="43" height="23" patternUnits="userSpaceOnUse"><path d="M4 10q6 3 13 0t12 0" stroke="#619d93" fill="none"/></pattern>
      <path id="shore" d="M231 180C260 141 271 91 328 122S367 190 453 182S559 249 462 264S386 218 302 226S201 219 231 180Z"/>
      <path id="tree" d="M0 0v-9m-7 5 7-14 7 14Z" fill="#58765d" stroke="#345b46"/>
    </defs>
    <rect width="720" height="380" fill="#edead5"/>
    <path fill="#cfdbc1" d="M0 0H275Q175 32 154 100T0 208ZM720 151Q691 313 472 380H720Z"/>
    {Array.from({length:18},(_,i)=><path key={i} d={`M-10 ${270-i*12} C220 ${195-i*13} 76 ${85-i*9} ${403-i*15} -10 M${288+i*19} 390 Q${700+i*5} ${294+i*7} 731 ${42+i*14}`} fill="none" stroke="#899e75" opacity=".55"/>) }
    <use href="#shore" fill="#aad2c7" stroke="#619d93" strokeWidth="3"/><use href="#shore" fill="url(#ripples)"/>
    <rect width="720" height="380" fill="url(#grid)"/>
    {[60,79,96,115,133,631,651,674].map((a,i)=><use key={a} href="#tree" x={a} y={(i<5?92:326)+a%29}/>)}
    <path d={track} fill="none" stroke="#fffdf1" strokeWidth="13"/><path d={track} fill="none" stroke="#d9491c" strokeWidth="7"/>
    <g fill="#103f35" fontSize="24" fontWeight="bold">
      <path d="M90 295v35h22" fill="none" stroke="currentColor" strokeWidth="3"/><circle cx="90" cy="295" r="11" stroke="white" strokeWidth="4"/><text x="120" y="340">起点</text>
      <g transform={`translate(${x} ${y})`}><path d="M0 0V-44" stroke="#103f35" strokeWidth="3"/><circle r="11" fill="#d9491c" stroke="white" strokeWidth="4"/><rect x="-99" y="-78" width="198" height="42" rx="4"/><text textAnchor="middle" fill="white" y="-48">补水 · {route.waterKm} km</text></g>
      <text x="668" y="43">N</text><path d="M677 50l-11 36 11-8 11 8Z"/>
    </g>
  </svg>
}

const filters = ['全部','新手','收藏'] as const
function RideApp() {
  const [state,setState] = useState(() => loadState())
  const [failed,setFailed] = useState(false)
  const [query,setQuery] = useState('')
  const [filter,setFilter] = useState<typeof filters[number]>('全部')
  const [selected,select] = useState('')
  const starred = (id:string) => state.favorites.includes(id)
  const [earlyWater,setEarlyWater] = useState(false)
  const list = filterRoutes(state, filter, query, earlyWater)
  function resetFilters() {
    setFilter('全部')
    setQuery('')
    setEarlyWater(false)
  }
  const current = list.find(r=>r.id===selected) ?? list[0]
  const [log,setLog] = useState<'history' | 'new' | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const [editor,setEditor] = useState<EditorAction | null>(null)
  const custom = state.customRoutes.find(r => r.id === current?.id)
  const directory = useRef<HTMLDivElement>(null)
  function update(next: typeof state) {
    setState(next)
    setFailed(!saveState(next))
  }
  function favorite(r:Route) {
    return <button className="star" aria-label={`收藏${r.name}`} aria-pressed={starred(r.id)} onClick={()=>update(toggleFavorite(state,r.id))}><Star size={21} fill={starred(r.id)?'currentColor':'none'}/></button>
  }
  return <main>
    <header><svg width="60" height="40" viewBox="0 0 60 40" fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" aria-hidden="true"><circle cx="13" cy="26" r="10"/><circle cx="47" cy="26" r="10"/><path d="M13 26L23 12H41L29 26H13M29 26L20 6H14M47 26L39 4H48"/><path stroke="#db481d" d="M3 12H15M7 6H12"/></svg><h1>周末骑行</h1><small>风从河面来</small>
      <button className="log-button" aria-haspopup="dialog" onClick={()=>setLog('history')}><BookOpen size={18}/>骑行记录</button>
    </header>
    {log && <RideLog route={log==='new' ? current ?? null : null} state={state} failed={failed} update={update} dismiss={choose=>{
      setLog(null)
      if (choose) {
        resetFilters()
        search.current?.focus()
      }
    }}/> }
    <div className="layout"><section aria-label="路线目录">
      {editor && <RideRouteEditor action={editor} state={state} dismiss={()=>setEditor(null)} commit={(next,id)=>{
        update(next)
        resetFilters()
        select(id)
        requestAnimationFrame(()=>directory.current?.querySelector<HTMLButtonElement>('[data-active="true"] button')?.focus())
      }}/>}
      <div className="line directory-head"><h2>路线目录</h2><small role="status">{list.length} 条</small>
        <button className="log-button" aria-haspopup="dialog" onClick={()=>setEditor({mode:'new',route:null})}><Plus size={18}/>新建路线</button>
      </div>
      <p className="storage-note">自建路线、收藏和记录仅保存在当前浏览器。</p>
      <label><Search size={19}/><input ref={search} type="search" aria-label="查找路线或补水点" placeholder="查找路线或补水点" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <nav aria-label="路线筛选">{filters.map(f=><button key={f} aria-pressed={filter===f} onClick={()=>setFilter(f)}>{f}</button>)}</nav>
      <button className="water-toggle" role="switch" aria-checked={earlyWater} onClick={()=>setEarlyWater(v=>!v)}>
        <span>前 6 公里可补水</span><i aria-hidden="true"/>
      </button>
      {failed && <p role="alert">本地保存失败，更改仅在本次浏览中有效。</p>}
      <div className="list" ref={directory}>{list.map(r=><div key={r.id} className="row" data-active={r.id===current?.id}>
        <button aria-pressed={r.id===current?.id} onClick={()=>select(r.id)}><strong>{r.name}</strong><span>{r.km} km · {r.maxSlope}%</span></button>{favorite(r)}
      </div>)}</div>
    </section>
    {current ? <article aria-live="polite">
      <div className="line"><h2>{current.name}</h2>{favorite(current)}
        <button className="log-button reset" aria-haspopup="dialog" onClick={()=>setLog('new')}><Plus size={18}/>记一趟</button>
      </div>
      {custom && <div className="route-actions">
        <small>自建路线</small>
        <button aria-haspopup="dialog" onClick={()=>setEditor({mode:'edit',route:custom})}>编辑路线</button>
        <button aria-haspopup="dialog" onClick={()=>setEditor({mode:'delete',route:custom})}>删除路线</button>
      </div>}
      <div className="meter"><b>{current.km}</b> km <strong>{isBeginner(current)?'新手友好':'进阶路线'}</strong></div>
      <figure><Terrain route={current}/><figcaption>地形与轨迹仅为示意，不作导航。补水点请出发前核实。</figcaption></figure>
      <div className="stats"><div><Mountain/>最大坡度 <b>{current.maxSlope}%</b></div><div><Droplet/>第 {current.waterKm} 公里补水 <b>{current.waterPlace}</b></div></div>
      <p>新手标准：全程 ≤ 15 公里，最大坡度 ≤ 5%。</p>
    </article> : <article>
      <h2 role="status">没有符合条件的路线</h2>
      <p>{filter==='收藏' && !state.favorites.length ? '还没有收藏路线。返回全部路线后，点亮星标即可收藏。' : '试试其他关键词，或放宽筛选条件。'}</p>
      <p>清除筛选会清空搜索、关闭补水筛选并显示全部路线，保留收藏和骑行记录。</p>
      <button className="reset" onClick={()=>{ resetFilters(); search.current?.focus() }}>清除筛选</button>
    </article>}
    </div>
  </main>
}
createRoot(document.getElementById('root')!).render(<RideApp/>)
