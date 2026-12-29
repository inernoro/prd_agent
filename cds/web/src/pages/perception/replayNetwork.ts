import { channels, build, mix, ease, stageTimes, type ReadingFrame, type Playback, type Replay } from './story';
import { rear, view, wires } from './geometry';
import { drawNetwork } from './network';
import { ports as readPorts } from './ports';
import type { Paint } from './ink';
export type Drawing = ReturnType<typeof network>;
export function createNetwork(id: number) {
  const replay = build(id);
  return { ...replay, graph: wires(replay) };
}
export type Network = ReturnType<typeof createNetwork>;

export function camera(
  model: Replay,
  state: ReadingFrame,
  pin: number | null,
  zoom: number,
  shift: number[],
  reduce = false,
) {
  const { t, stage } = state;
  const f = (i: number) => (i > 0 && i < 9 ? model.sequence[i - 1] + 1 : 0);
  const phase = pin === null ? f(stage) : pin + 1;
  const dest = view[phase],
    prev = view[pin === null ? f(stage - 1) : phase];
  const k = reduce ? 1 : ease((t - stageTimes[stage]) / (stage === 9 ? 1.24 : 1.08));
  let [scale, x, y, az, el] = dest.map((v, j) => mix(prev[j], v, k));
  if (!reduce) {
    const w = phase ? 0.032 : 0.016;
    az += Math.sin(t * 0.9) * w;
    el += Math.cos(t * 0.8) * w * 0.55;
    x += Math.sin(t * 0.88) * (phase ? 6 : 3);
    y += Math.cos(t * 0.83) * 3.5;
    scale *= 1 + Math.sin(t * 0.82) * 0.012;
  }
  return { scale: scale * zoom, x: x - shift[0] / zoom, y: y - shift[1] / zoom, az, el };
}
export function network(P: Paint, model: Network, state: ReadingFrame, ui: Playback) {
  const { t, reading, idx, signal, inGap, wide, focus, intro } = state;
  const cam = camera(model, state, ui.pin, ui.zoom, ui.shift, ui.reduce);
  const ports = readPorts(model, state);
  const isWide = wide && ui.pin === null;
  const pulseTime = ui.reduce ? 0 : t;
  const gap = inGap ? 1 : 0;
  const traced = channels.map(
    (_, ch) =>
      wide ||
      !!(
        !gap &&
        (ch === 0
          ? state.now >= model.deployment.since
          : ch === 1
            ? reading?.free != null
            : ch === 2
              ? !!reading?.mask || ports[2].some((p) => p.on)
              : ch === 3 || ch === 4
                ? state.checked
                : state.error ||
                  state.ran ||
                  (model.deployment.mode === 'resume' && state.now >= model.deployment.closed))
      ),
  );
  const activeIndex = ui.pin ?? (wide ? Math.floor((t + (intro ? 0 : 1)) * (intro ? 2 : 1.45)) % 6 : focus);
  const power = (ch: number) => {
    if (ui.pin !== null) return +(ch === ui.pin);
    const a = isWide
      ? 1 - Math.min(1, Math.abs(((pulseTime * (intro ? 2 : 1.45) + (intro ? 0 : 1) + 6 - ch) % 6) - 0.5) * 0.94)
      : 0;
    return wide ? Math.max(0, a) : +(focus === ch) * 0.98;
  };
  const strength = channels.map((_, ch) => power(ch));
  return drawNetwork(P, model, {
    cam,
    ports,
    channels,
    rear,
    idx,
    signal,
    inGap,
    wide,
    isWide,
    pulseTime,
    traced,
    strength,
    activeIndex,
    reduce: ui.reduce,
  });
}
