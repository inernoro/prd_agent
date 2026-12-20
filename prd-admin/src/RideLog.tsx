import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Trash2, X } from 'lucide-react'
import { recordRide, totalKm, type RideState, type Route } from './weekendRide'

interface Props {
  route: Route | null
  state: RideState
  failed: boolean
  update: (next: RideState) => void
  dismiss: (chooseRoute: boolean) => void
}

function today() {
  const now = new Date()
  const two = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}

function RideForm({ route, submit }: { route: Route; submit: (date: string, minutes: number) => void }) {
  const [date, setDate] = useState(today)
  const [duration, setDuration] = useState('')
  const [checked, setChecked] = useState(false)
  const day = today()
  const minutes = Number(duration)
  const dateError = !/^\d{4}-\d{2}-\d{2}$/.test(date) ? '请选择有效的骑行日期。' : date > day ? '骑行日期不能晚于今天。' : ''
  const timeError = !duration ? '请填写骑行时长。' : !/^\d+$/.test(duration) || !Number.isSafeInteger(minutes) || minutes < 1 ? '请输入正整数分钟，例如 45。' : ''

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setChecked(true)
    if (dateError || timeError) {
      event.currentTarget.querySelector<HTMLInputElement>(dateError ? '#ride-day' : '#ride-time')?.focus()
      return
    }
    submit(date, minutes)
  }

  return <form noValidate onSubmit={save}>
    <p>{route.name} · {route.km} 公里</p>
    <label htmlFor="ride-day">骑行日期（当地时间）</label>
    <input id="ride-day" type="date" required max={day} value={date} onChange={e => setDate(e.target.value)}
      aria-invalid={checked && !!dateError} aria-describedby="day-error" />
    <div id="day-error" role="alert">{checked && dateError}</div>
    <label htmlFor="ride-time">骑行时长（分钟）</label>
    <input id="ride-time" required inputMode="numeric" placeholder="例如 45" value={duration} onChange={e => setDuration(e.target.value)}
      aria-invalid={checked && !!timeError} aria-describedby="time-error" />
    <div id="time-error" role="alert">{checked && timeError}</div>
    <div className="log-actions"><button type="button" onClick={e => e.currentTarget.closest('dialog')?.close()}>取消</button><button className="reset" type="submit">保存记录</button></div>
  </form>
}

export default function RideLog({ route, state, failed, update, dismiss }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const [editing, setEditing] = useState(!!route)
  const [pending, setPending] = useState<number | null>(null)
  const target = pending === null ? undefined : state.rides[pending]
  const entries = state.rides.map((ride, index) => ({ ride, index }))
    .sort((a, b) => b.ride.date.localeCompare(a.ride.date) || b.index - a.index)
  const minutes = state.rides.reduce((sum, ride) => sum + ride.minutes, 0)

  useLayoutEffect(() => { dialog.current?.showModal() }, [])
  useLayoutEffect(() => {
    title.current?.focus()
    if (dialog.current) dialog.current.scrollTop = 0
  }, [editing, pending])

  return <dialog className="ride-log" ref={dialog} aria-labelledby="log-title"
    onClose={e => dismiss(e.currentTarget.returnValue === 'choose')}
    onCancel={e => { if (target) { e.preventDefault(); setPending(null) } }}>
    <div className="line">
      <h2 id="log-title" tabIndex={-1} ref={title}>{editing ? '记一趟' : target ? '删除这条骑行记录？' : '骑行记录'}</h2>
      <button className="star" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={20}/></button>
    </div>
    {failed && <p role="alert">本地保存失败，更改仅在本次浏览中有效。</p>}
    {editing && route ? <RideForm route={route} submit={(date, duration) => {
      update(recordRide(state, route.id, date, duration))
      setEditing(false)
    }}/> : target ? <>
      <p>{target.date} · {target.routeName} · {target.km} 公里 · {target.minutes} 分钟</p>
      <p>删除后无法恢复。</p>
      <div className="log-actions">
        <button onClick={() => setPending(null)}>取消</button>
        <button className="danger" onClick={() => {
          update({ ...state, rides: state.rides.filter((_, index) => index !== pending) })
          setPending(null)
        }}>确认删除</button>
      </div>
    </> : <>
      <div className="log-totals" role="status">
        <span>{entries.length} 次</span><span>累计 {Number(totalKm(state).toFixed(10))} 公里</span><span>{minutes} 分钟</span>
      </div>
      {entries.length ? <ol>{entries.map(({ ride, index }) => <li key={index}>
        <div><strong>{ride.routeName}</strong><br/><time dateTime={ride.date}>{ride.date}</time> · {ride.km} 公里 · {ride.minutes} 分钟</div>
        <button className="star" aria-label={`删除 ${ride.date} ${ride.routeName} ${ride.minutes} 分钟的记录`} onClick={() => setPending(index)}><Trash2 size={18}/></button>
      </li>)}</ol> : <>
        <p>还没有骑行记录。选好路线后，点「记一趟」记录你的第一次骑行。</p>
        <button className="reset" onClick={() => dialog.current?.close('choose')}>去选路线</button>
      </>}
    </>}
  </dialog>
}
