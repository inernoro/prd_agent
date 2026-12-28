import { expect, it } from 'vitest'
import {
  addRoute, deleteRoute, editRoute, filterRoutes, initialState, isBeginner, isValidRoute, loadState, recordRide, routeErrors,
  routes, saveState, storageKey, toggleFavorite, totalKm,
} from './weekendRide'

const custom = { id: 'test', name: '测试线', km: 15, maxSlope: 5, waterKm: 7, waterPlace: '亭子' }

it('includes km 6 but not km 7 and combines water with search and mode', () => {
  const six = { ...custom, id: 'six', waterKm: 6 }
  const steep = { ...six, id: 'steep', maxSlope: 6 }
  const state = { ...initialState(), customRoutes: [six, custom, steep], favorites: ['six', 'test'] }
  expect(filterRoutes(state, '全部', '测试线')).toEqual([six, custom, steep])
  expect(filterRoutes(state, '全部', '测试线', true)).toEqual([six, steep])
  expect(filterRoutes(state, '新手', '亭子', true)).toEqual([six])
  expect(filterRoutes(state, '收藏', '亭子', true)).toEqual([six])
  expect(filterRoutes(state, '收藏', '湖心驿站', true)).toEqual([])
})

it('restores all routes after an empty combined search without changing saved data', () => {
  const state = recordRide(toggleFavorite(addRoute(initialState(), custom), custom.id), custom.id, '2026-01-01', 30)
  const before = JSON.stringify(state)
  expect(filterRoutes(state, '收藏', '亭子', true)).toEqual([])
  expect(filterRoutes(state, '全部', '', false)).toEqual([...routes, custom])
  expect(JSON.stringify(state)).toBe(before)
})

it('includes both limits but excludes either excess', () => {
  expect(routes.filter(isBeginner).map(r => r.name)).toEqual(['环湖绿道', '湖畔线', '白鹭湾', '北岸绿道'])
  expect(isBeginner(custom)).toBe(true)
  expect(isBeginner({ ...custom, km: 15.01 })).toBe(false)
  expect(isBeginner({ ...custom, maxSlope: 5.01 })).toBe(false)
  expect(routes).toContainEqual(expect.objectContaining({ name: '环湖绿道', km: 12, maxSlope: 3, waterKm: 6, waterPlace: '湖心驿站' }))
})

it('rejects malformed fields and duplicate IDs', () => {
  for (const patch of [{ name: ' ' }, { id: '' }, { km: 0 }, { km: Infinity },
    { maxSlope: -1 }, { waterKm: NaN }, { waterKm: 16 }, { waterKm: -1 }, { waterPlace: '' }]) {
    expect(isValidRoute({ ...custom, ...patch })).toBe(false)
  }
  expect(() => addRoute(initialState(), { ...custom, id: 'pine' })).toThrow()
  expect(() => addRoute(addRoute(initialState(), custom), custom)).toThrow()
})

it('toggles without mutating the previous state', () => {
  const start = initialState()
  const saved = toggleFavorite(start, 'pine')
  expect(saved.favorites).toEqual(['pine'])
  expect(toggleFavorite(saved, 'pine')).toEqual(start)
  expect(start.favorites).toEqual([])
})

it('accepts only safe positive whole minutes for new rides', () => {
  const record = (minutes: number) => recordRide(initialState(), 'pine', '2025-03-01', minutes)
  for (const minutes of [1, Number.MAX_SAFE_INTEGER]) {
    expect(record(minutes).rides[0]?.minutes).toBe(minutes)
  }
  for (const minutes of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => record(minutes)).toThrow(RangeError)
  }
})

it('retains legacy durations when adding and saving a new ride', () => {
  const minutes = [1.5, Number.MAX_SAFE_INTEGER + 1]
  const rides = minutes.map(value => ({ routeId: 'pine', routeName: '松林道', date: '2025-03-01', km: 14, minutes: value }))
  let raw = JSON.stringify({ version: 1, state: { ...initialState(), rides } })
  const store = { getItem: () => raw, setItem: (_key: string, value: string) => { raw = value } }
  const updated = recordRide(loadState(store), 'pine', '2025-03-02', 30)
  expect(saveState(updated, store)).toBe(true)
  expect(loadState(store).rides.map(r => r.minutes)).toEqual([...minutes, 30])
})

it('rejects impossible dates and invalid durations', () => {
  expect(() => recordRide(initialState(), 'pine', '2025-02-29', 20)).toThrow()
  for (const minutes of [0, -1, Infinity, NaN]) {
    expect(() => recordRide(initialState(), 'pine', '2024-02-29', minutes)).toThrow()
  }
})

it('persists snapshots independently of current route data and leaves unrelated keys alone', () => {
  const data = new Map([['other', 'keep']])
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
  }
  const state = addRoute(initialState(), custom)
  const first = recordRide(state, 'test', '2024-02-29', 45)
  const changed = editRoute(first, { ...custom, name: '改线', km: 10 })
  const second = toggleFavorite(recordRide(changed, 'test', '2024-03-01', 30), 'test')
  expect(saveState(second, store)).toBe(true)
  expect([...data.keys()]).toEqual(['other', storageKey])
  expect(data.get('other')).toBe('keep')
  const restored = loadState(store)
  expect(restored).toEqual(second)
  expect(restored.rides[0]).toEqual({ routeId: 'test', routeName: '测试线', date: '2024-02-29', minutes: 45, km: 15 })
  expect(totalKm(restored)).toBe(25)
  expect(totalKm(first)).toBe(15)
})

it('falls back without writing on corruption or unknown versions', () => {
  const state = addRoute(initialState(), custom)
  let writes = 0
  for (const raw of ['{', 'null', JSON.stringify({ version: 2, state }),
    JSON.stringify({ version: 1, state: { ...state, rides: [{ km: -1 }] } }),
    JSON.stringify({ version: 1, state: { ...state, favorites: ['missing'] } }),
    JSON.stringify({ version: 1, state: { ...state, customRoutes: [null] } })]) {
    expect(loadState({ getItem: () => raw, setItem: () => { writes++ } })).toEqual(initialState())
  }
  expect(writes).toBe(0)
})

it('validates raw fields before converting blank input to zero', () => {
  const fields = { name: '小径', km: '10.5', waterKm: '10.5', waterPlace: '南门', maxSlope: '0' }
  expect(Object.values(routeErrors(fields)).every(error => !error)).toBe(true)
  for (const key of Object.keys(fields)) {
    expect(Object.values(routeErrors({ ...fields, [key]: '  ' })).some(Boolean)).toBe(true)
  }
  for (const km of ['0', '-1', 'Infinity', '0xff', '1e5', '1001']) expect(routeErrors({ ...fields, km }).km).toBeTruthy()
  expect(routeErrors({ ...fields, waterKm: '10.51' }).waterKm).toBeTruthy()
  expect(routeErrors({ ...fields, maxSlope: '101' }).maxSlope).toBeTruthy()
})

it('protects built-ins and rejects invalid edits', () => {
  const state = toggleFavorite(addRoute(initialState(), custom), 'pine')
  expect(deleteRoute(state, 'pine')).toBe(state)
  expect(() => editRoute(state, { ...custom, id: 'pine' })).toThrow()
  expect(() => editRoute(state, { ...custom, waterKm: 16 })).toThrow()
  expect(state.customRoutes).toEqual([custom])
})

it('keeps favorites on edit and snapshots after deletion and reload', () => {
  const state = toggleFavorite(toggleFavorite(addRoute(initialState(), custom), 'pine'), 'test')
  const before = recordRide(state, 'test', '2025-04-01', 60)
  const edited = editRoute(before, { ...custom, name: '新线', km: 12 })
  expect(edited.favorites).toEqual(['pine', 'test'])
  expect(before.customRoutes[0]).toEqual(custom)
  const after = deleteRoute(recordRide(edited, 'test', '2025-04-02', 40), 'test')
  expect(after.favorites).toEqual(['pine'])
  expect(after.customRoutes).toEqual([])
  let raw = ''
  const store = { getItem: () => raw, setItem: (_key: string, value: string) => { raw = value } }
  expect(saveState(after, store)).toBe(true)
  const restored = loadState(store)
  expect(restored).toEqual(after)
  expect(restored.rides.map(r => [r.routeId, r.routeName, r.km])).toEqual([['test', '测试线', 15], ['test', '新线', 12]])
  expect(totalKm(restored)).toBe(27)
})

it('handles denied storage access', () => {
  const denied = () => { throw new Error('blocked') }
  const store = { getItem: denied, setItem: denied }
  expect(loadState(store)).toEqual(initialState())
  expect(saveState(initialState(), store)).toBe(false)
})
