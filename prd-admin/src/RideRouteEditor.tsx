import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { X } from 'lucide-react'
import { addRoute, deleteRoute, editRoute, routeErrors, type RideState, type Route, type RouteFields } from './weekendRide'

export type EditorAction = { mode: 'new'; route: null } | { mode: 'edit' | 'delete'; route: Route }
interface Props {
  action: EditorAction
  state: RideState
  commit: (next: RideState, selected: string) => void
  dismiss: () => void
}

const fields = [
  ['name', '路线名称'], ['km', '全程（公里）'], ['maxSlope', '最大坡度（%）'],
  ['waterKm', '补水点（第几公里）'], ['waterPlace', '补水地点'],
] as const

export default function RideRouteEditor({ action, state, commit, dismiss }: Props) {
  const { route } = action
  const dialog = useRef<HTMLDialogElement>(null)
  const [checked, setChecked] = useState(false)
  const [values, setValues] = useState<RouteFields>(() => ({
    name: route?.name ?? '', waterPlace: route?.waterPlace ?? '', km: String(route?.km ?? ''),
    maxSlope: String(route?.maxSlope ?? ''), waterKm: String(route?.waterKm ?? ''),
  }))
  const errors = routeErrors(values)
  useLayoutEffect(() => { dialog.current?.showModal() }, [])
  const close = () => dialog.current?.close()

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setChecked(true)
    const invalid = fields.find(([key]) => errors[key])
    if (invalid) {
      event.currentTarget.querySelector<HTMLInputElement>(`#route-${invalid[0]}`)?.focus()
      return
    }
    const id = route?.id ?? `custom-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`
    const next = { id, name: values.name.trim(), km: Number(values.km), maxSlope: Number(values.maxSlope),
      waterKm: Number(values.waterKm), waterPlace: values.waterPlace.trim() }
    commit(route ? editRoute(state, next) : addRoute(state, next), id)
    close()
  }

  return <dialog ref={dialog} className="ride-log route-editor" aria-labelledby="editor-title" onClose={dismiss}>
    <div className="line">
      <h2 id="editor-title">{action.mode === 'delete' ? '删除路线？' : route ? '编辑路线' : '新建路线'}</h2>
      <button className="star" aria-label="关闭" onClick={close}><X size={20}/></button>
    </div>
    {action.mode === 'delete' ? <>
      <p>将删除「{action.route.name}」并移除对应收藏。历史骑行记录会保留。删除后无法恢复。</p>
      <div className="log-actions">
        <button onClick={close}>取消</button>
        <button className="danger" onClick={() => {
          commit(deleteRoute(state, action.route.id), '')
          close()
        }}>确认删除</button>
      </div>
    </> : <form noValidate onSubmit={save}>
      {fields.map(([key, label]) => {
        const id = `route-${key}`
        const error = checked && errors[key]
        return <div key={key}>
          <label htmlFor={id}>{label}</label>
          <input id={id} required value={values[key]} inputMode={key === 'name' || key === 'waterPlace' ? 'text' : 'decimal'}
            onChange={e => setValues({ ...values, [key]: e.target.value })}
            aria-invalid={!!error} aria-describedby={`${id}-error`}/>
          <div role="alert" id={`${id}-error`}>{error}</div>
        </div>
      })}
      <div className="log-actions"><button type="button" onClick={close}>取消</button><button type="submit" className="reset">保存路线</button></div>
    </form>}
  </dialog>
}
