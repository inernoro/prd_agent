export interface Route {
  id: string
  name: string
  km: number
  maxSlope: number // percent
  waterKm: number
  waterPlace: string
}

// 除湖心驿站外，补水安排均为演示；北岸坡度亦为演示，芦苇岛位置来自原稿。
export const routes: readonly Readonly<Route>[] = [
  { id: 'lake-loop', name: '环湖绿道', km: 12, maxSlope: 3, waterKm: 6, waterPlace: '湖心驿站' },
  { id: 'lakeside', name: '湖畔线', km: 15, maxSlope: 5, waterKm: 7, waterPlace: '湖畔亭' },
  { id: 'river', name: '沿河线', km: 16, maxSlope: 2, waterKm: 8, waterPlace: '河湾驿站' },
  { id: 'hill', name: '山坡线', km: 8, maxSlope: 6, waterKm: 4, waterPlace: '山腰亭' },
  { id: 'pine', name: '松林道', km: 14, maxSlope: 6, waterKm: 7, waterPlace: '松林驿站' },
  { id: 'egret', name: '白鹭湾', km: 13, maxSlope: 4, waterKm: 6, waterPlace: '湾口亭' },
  { id: 'north-bank', name: '北岸绿道', km: 12, maxSlope: 2, waterKm: 5, waterPlace: '芦苇岛' },
]

export interface Ride {
  routeId: string
  routeName: string
  date: string
  minutes: number
  km: number
}

export interface RideState {
  customRoutes: readonly Route[]
  favorites: readonly string[]
  rides: readonly Ride[]
}

export function filterRoutes(state: RideState, mode: '全部' | '新手' | '收藏', query: string, earlyWater = false) {
  const term = query.trim().toLowerCase()
  return allRoutes(state).filter(r =>
    (!earlyWater || r.waterKm <= 6) &&
    (mode !== '新手' || isBeginner(r)) &&
    (mode !== '收藏' || state.favorites.includes(r.id)) &&
    `${r.name} ${r.waterPlace}`.toLowerCase().includes(term)
  )
}

export function initialState(): RideState {
  return { customRoutes: [], favorites: [], rides: [] }
}

function object(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}
function text(x: unknown): x is string {
  return typeof x === 'string' && x.trim().length > 0
}
function nonnegative(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0
}

export function isValidRoute(x: unknown): x is Route {
  return object(x) && text(x.id) && x.id === x.id.trim() && text(x.name) &&
    nonnegative(x.km) && x.km > 0 && nonnegative(x.maxSlope) &&
    nonnegative(x.waterKm) && x.waterKm <= x.km && text(x.waterPlace)
}

export function isBeginner(route: Route): boolean {
  return isValidRoute(route) && route.km <= 15 && route.maxSlope <= 5
}

export function allRoutes(state: RideState) {
  return [...routes, ...state.customRoutes]
}

// Generate a stable id once in the caller, not during render.
export function addRoute(state: RideState, route: Route): RideState {
  if (!isValidRoute(route) || allRoutes(state).some(r => r.id === route.id)) {
    throw new RangeError('路线无效或 ID 重复')
  }
  return { ...state, customRoutes: [...state.customRoutes, { ...route }] }
}

export type RouteFields = Record<Exclude<keyof Route, 'id'>, string>

// Validate raw input before conversion: Number(' ') would silently become zero.
export function routeErrors(fields: RouteFields) {
  const decimal = (value: string) => /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number.isFinite(Number(value))
  const km = Number(fields.km)
  const validKm = decimal(fields.km) && km > 0 && km <= 1000
  return {
    name: fields.name.trim() ? '' : '请填写路线名称，不能只输入空格。',
    km: validKm ? '' : '全程须大于 0 且不超过 1000 公里。',
    maxSlope: decimal(fields.maxSlope) && Number(fields.maxSlope) <= 100 ? '' : '请填写 0 到 100 之间的坡度百分数。',
    waterKm: !decimal(fields.waterKm) ? '请填写不小于 0 的补水公里数。' :
      validKm && Number(fields.waterKm) > km ? '补水点不能超出全程。' : '',
    waterPlace: fields.waterPlace.trim() ? '' : '请填写补水地点，不能只输入空格。',
  }
}

export function editRoute(state: RideState, route: Route): RideState {
  if (!isValidRoute(route) || !state.customRoutes.some(r => r.id === route.id)) {
    throw new RangeError('只能编辑有效的自建路线')
  }
  return { ...state, customRoutes: state.customRoutes.map(r => r.id === route.id ? { ...route } : r) }
}

export function deleteRoute(state: RideState, id: string): RideState {
  if (!state.customRoutes.some(r => r.id === id)) return state
  return { ...state, customRoutes: state.customRoutes.filter(r => r.id !== id),
    favorites: state.favorites.filter(value => value !== id) }
}

export function toggleFavorite(state: RideState, id: string): RideState {
  if (!allRoutes(state).some(r => r.id === id)) return state
  const ids = state.favorites
  return { ...state, favorites: ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id] }
}

function validRide(x: unknown): x is Ride {
  if (!object(x) || !text(x.routeId) || !text(x.routeName) || !text(x.date) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(x.date) || !nonnegative(x.minutes) || x.minutes === 0 ||
      !nonnegative(x.km) || x.km === 0) return false
  const day = new Date(x.date + 'T00:00:00Z')
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === x.date
}

export function recordRide(state: RideState, routeId: string, date: string, minutes: number): RideState {
  const route = allRoutes(state).find(r => r.id === routeId)
  if (!route) throw new RangeError('路线不存在')
  const ride = { routeId, routeName: route.name, date, minutes, km: route.km }
  // 仅限制新记录，旧版快照仍按原规则读取和保存。
  if (!Number.isSafeInteger(minutes) || !validRide(ride)) throw new RangeError('骑行日期或时长无效')
  return { ...state, rides: [...state.rides, ride] }
}

export function totalKm(state: RideState): number {
  return state.rides.reduce((sum, ride) => sum + ride.km, 0)
}

export const storageKey = 'map:weekend-ride'
type Store = Pick<Storage, 'getItem' | 'setItem'>

// Historical snapshots remain valid even after their route disappears.
function validState(x: unknown): x is RideState {
  if (!object(x) || !Array.isArray(x.customRoutes) || !x.customRoutes.every(isValidRoute) ||
      !Array.isArray(x.favorites) || !Array.isArray(x.rides) || !x.rides.every(validRide)) return false
  const ids = new Set([...routes, ...x.customRoutes].map(r => r.id))
  return ids.size === routes.length + x.customRoutes.length &&
    x.favorites.every(id => ids.has(id)) && new Set(x.favorites).size === x.favorites.length
}

export function loadState(store?: Store): RideState {
  try {
    const raw = (store ?? globalThis.localStorage).getItem(storageKey)
    const data: unknown = raw && JSON.parse(raw)
    if (object(data) && data.version === 1 && validState(data.state)) return data.state
  } catch {
    // Storage access itself can throw. Never clear or rewrite on read.
  }
  return initialState()
}

export function saveState(state: RideState, store?: Store): boolean {
  try {
    if (!validState(state)) return false
    ;(store ?? globalThis.localStorage).setItem(storageKey, JSON.stringify({ version: 1, state }))
    return true
  } catch {
    return false
  }
}
