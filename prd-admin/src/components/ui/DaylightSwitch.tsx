import { useId, useRef, type MouseEvent } from 'react';
import './DaylightSwitch.css';

type Props = {
  dark: boolean;
  compact?: boolean;
  onSelectMode: (mode: 'light' | 'dark', event: MouseEvent<HTMLButtonElement>) => void;
};

export function DaylightSwitch({ dark, compact, onSelectMode }: Props) {
  const dusk = useId();
  const start = useRef(0);
  const reset = (el: HTMLButtonElement) => {
    el.classList.remove('drag');
    el.style.removeProperty('--v');
  };
  return (
    <button type="button" className={compact ? 'daylight-switch compact' : 'daylight-switch'}
      aria-label="夜间模式" role="switch" aria-checked={dark}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        start.current = e.clientX;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const el = e.currentTarget;
        if (!el.hasPointerCapture(e.pointerId) || !e.isPrimary) return;
        const delta = e.clientX - start.current;
        if (Math.abs(delta) > 4) el.classList.add('drag');
        el.style.setProperty('--v', String(Math.max(0, Math.min(1, Number(dark) + delta / (el.offsetWidth * 0.56)))));
      }}
      onPointerCancel={e => reset(e.currentTarget)}
      onLostPointerCapture={e => reset(e.currentTarget)}
      onClick={e => {
        const delta = e.clientX - start.current;
        const next = e.detail && Math.abs(delta) > 7 ? delta > 0 : !dark;
        reset(e.currentTarget);
        if (next !== dark) onSelectMode(next ? 'dark' : 'light', e);
      }}
    >
      <span className="sunrise"></span>
      <svg aria-hidden="true" viewBox="0 0 270 114" preserveAspectRatio="xMidYMid slice">
      <g fill="#fffdee" opacity=".8"><path d="M3 50h108q-3-10-17-9c-6-18-25-19-32-4q-13-1-17 8H3ZM161 34h84q-7-6-20-6c-9-13-18-11-25 0q-19-3-20 4Z"/></g>
      <path fill="#819989" d="M0 75 59 44 91 68 118 49 135 58 168 29 181 45 189 41 239 83V120H0"/>
      <path fill="#fff9e6" d="m145 49 23-20 13 16 8-4 13 11-14-5-3 8-13-9-9 6 3-12Z"/>
      <path fill="#658979" d="M0 84 69 62 111 82 157 71 180 78 217 59 240 65 270 38V115H0"/>
      <path fill="#a5c9c4" d="M0 83 Q178 79 270 84V115H0"/>
      <path d="M120 90h40m-72 8h65m-4 8h15m10-20h14" stroke="#feffeb" strokeWidth="1.4"/>
      <g fill="none" stroke="#485950" strokeWidth="1.3"><path d="M110 28q5 0 7 4 3-4 7-4m-19-8q4 0 5 3 2-3 6-3"/></g>
      <g className="stars"><rect width="270" height="115" fill={`url(#${dusk})`}/><path d="M0 86 22 73 50 78 78 48 83 51 98 35 129 76 151 68 198 77 270 49V120H0" fill="#45607c"/><path fill="#b5cad8" d="m64 63 14-15 5 3 15-16 18 23-12-7-4 3-6-6-7 11-10-6Z"/><path fill="#4a7890" d="M0 86H270V120H0Z"/><path d="M61 89h53m-18 6h23m4 6h27m-64 4h29" stroke="#a6bbc9"/><g fill="#fffbe0">
        {Array.from({ length: 26 }, (_, i) => <circle key={i} cx={14 + i * 47 % 234} cy={6 + i * 33 % 48} r={0.45 + i % 4 * 0.35} />)}
      </g></g>
      <defs><linearGradient id={dusk} x2="0" y2="1"><stop stopColor="#182e4b"/><stop offset="1" stopColor="#849fb5"/></linearGradient></defs>
      <path d="M0 63 20 82 43 72 79 94 120 107 175 117H0zM270 50 241 67 227 65 210 87 182 98 141 115H270" fill="#284f44"/>
      <g fill="#1b4039">
        {Array.from({ length: 32 }, (_, i) => {
          const x = i < 16 ? i * 5 : 195 + (i - 16) * 5;
          const y = i < 16 ? 69 + i * 2 : 100 - (i - 16) * 2.9;
          return <path key={i} transform={`translate(${x} ${y}) scale(${0.26 + i * 17 % 11 / 21})`} d="M0 -34 -7 -17 -4 -17 -10 -5 -6 -5 -12 5 12 5 6 -5 10 -5 4 -17 7 -17Z" />;
        })}
      </g></svg><span className="orb"></span>
    </button>
  );
}
