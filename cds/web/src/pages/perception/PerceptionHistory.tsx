import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Expand, Minimize, Moon, RotateCcw, Sun, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTheme } from '@/lib/theme';
import { SignalPlayer, type Panel, type ControlView } from './player';
import { dates, modes, time } from './story';
import { ReadingDetails } from './ReadingDetails';
import './network-palette.css';
import './perception.css';

function PlaybackMenu({ player }: { player: SignalPlayer }) {
  const { ui, model } = player;
  const { theme, toggleWithRipple } = useTheme();
  const [screenError, setScreenError] = useState(false);
  async function fullscreen() {
    const host = player.canvas.parentElement;
    if (!host) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await host.requestFullscreen();
      player.close();
    } catch {
      setScreenError(true);
    }
  }
  return (
    <>
      <h2 id="perception-panel-title">部署记录</h2>
      <div className="signal-recordings cds-bl-compact-list" role="group" aria-label="切换部署记录">
        {dates.map((at, i) => (
          <Button
            className="cds-bl-compact-row"
            variant="ghost"
            type="button"
            key={at}
            aria-pressed={model.id === i}
            onClick={() => player.choose(i)}
          >
            <time>{time(at)}</time>
            <span>{modes[i]}</span>
            {model.id === i ? <Check aria-hidden /> : null}
          </Button>
        ))}
      </div>
      <div className="signal-speeds">
        播放速度
        <div className="cds-bl-fill" role="group" aria-label="播放速度">
          {[0.5, 1, 2].map((speed) => (
            <Button
              size="sm"
              variant="ghost"
              type="button"
              key={speed}
              aria-pressed={ui.speed === speed}
              onClick={() => {
                ui.speed = speed;
                player.close();
              }}
            >
              {speed}×
            </Button>
          ))}
        </div>
      </div>
      <div className="signal-options">
        <Button
          size="sm"
          variant="ghost"
          className="cds-bl-fill"
          type="button"
          onClick={() => {
            player.close(false);
            player.seek(0, false);
          }}
        >
          <RotateCcw aria-hidden />
          重新播放
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="cds-bl-fill"
          type="button"
          title="切换 CDS 主题"
          onClick={(event) => {
            toggleWithRipple({ x: event.clientX, y: event.clientY });
            player.close();
          }}
        >
          {theme === 'light' ? <Moon aria-hidden /> : <Sun aria-hidden />}
          {theme === 'light' ? '深色模式' : '浅色模式'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="cds-bl-fill"
          type="button"
          aria-pressed={ui.reduce}
          onClick={() => {
            ui.reduce = !ui.reduce;
            if (ui.reduce) player.close(false);
            else player.close();
          }}
        >
          {ui.reduce && <Check aria-hidden />}减少动效
        </Button>
        {document.fullscreenEnabled && (
          <Button variant="ghost" size="sm" className="cds-bl-fill" type="button" onClick={fullscreen}>
            {document.fullscreenElement ? <Minimize aria-hidden /> : <Expand aria-hidden />}
            {document.fullscreenElement ? '退出全屏' : '全屏'}
          </Button>
        )}
      </div>
      {screenError && <p role="alert">浏览器未能切换全屏，可以在当前窗口继续查看。</p>}
      <p>
        2026 年 12 月 28 日，MAP
        测试部署，北京时间。按关键事件变速回放。一次采样会产生多个信号节点，灰色表示当前缺少证据。
      </p>
      <p>点节点查记录，拖动底部波形定位。选择同一触手可切换该组的不同阶段。</p>
      <div className="signal-legend">
        <i />
        可用量
        <span />
        启动门槛
        <em />
        留存间隔
      </div>
    </>
  );
}

function EvidencePanel({ player, panel }: { player: SignalPlayer; panel: Panel }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="perception-dialog"
      data-panel={panel.type}
      aria-labelledby="perception-panel-title"
      onCancel={(e) => {
        e.preventDefault();
        player.close();
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        const box = e.currentTarget.getBoundingClientRect();
        if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
          player.close();
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="signal-close"
        aria-label="关闭"
        onClick={() => player.close()}
      >
        <X />
      </Button>
      {panel.type === 'menu' ? <PlaybackMenu player={player} /> : <ReadingDetails player={player} panel={panel} />}
    </dialog>
  );
}

function Navigation({ player, view }: { player: SignalPlayer; view: ControlView }) {
  const { layout, targets } = view;
  return (
    <nav aria-label="感知回放操作" className="signal-controls">
      {targets.map((q) => {
        // 图上的触手和时间轴由画布接收拖拽，保留键盘入口，不用透明按钮挡住触摸。
        const keyboardOnly = ['samples', 'step', 'scrub', 'port'].includes(q.kind);
        const key = q.kind + '-' + (q.value?.toString() ?? (q.kind === 'toggle' ? 'play' : q.name));
        return (
          <button
            key={key}
            type="button"
            aria-label={q.kind === 'port' ? '查看记录 ' + q.name : q.name}
            aria-pressed={q.kind === 'tab' ? view.focus === q.value : undefined}
            aria-haspopup={q.kind === 'menu' || q.kind === 'port' || q.kind === 'samples' ? 'dialog' : undefined}
            className={keyboardOnly ? 'signal-keyboard-only' : undefined}
            style={{
              left: (100 * q.x) / layout.w + '%',
              top: (100 * q.y) / layout.h + '%',
              width: (100 * q.w) / layout.w + '%',
              height: (100 * q.h) / layout.h + '%',
            }}
            onPointerEnter={() => {
              if (q.kind === 'tab' && typeof q.value === 'number') {
                player.ui.hot = q.value;
                if (view.paused) player.draw();
              }
            }}
            onPointerLeave={() => {
              if (player.ui.hot !== -1) {
                player.ui.hot = -1;
                if (view.paused) player.draw();
              }
            }}
            onClick={() => player.activate(q)}
          />
        );
      })}
    </nav>
  );
}

export default function PerceptionHistory() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const [player, setPlayer] = useState<SignalPlayer | null>(null);
  const [view, setView] = useState<ControlView | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const { theme } = useTheme();
  useLayoutEffect(() => {
    if (!canvas.current || !tooltip.current) return;
    const instance = new SignalPlayer(canvas.current, setView, setPanel, tooltip.current);
    setPlayer(instance);
    return () => instance.destroy();
  }, []);
  // 等 CDS 将系统偏好写入根节点，暂停中的画布也必须重绘。
  useEffect(() => {
    player?.refreshTheme();
  }, [player, theme]);
  return (
    <section
      className="perception-screen"
      aria-label="感知"
      onKeyDown={(e) => {
        if (!player || panel || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing || e.defaultPrevented)
          return;
        if (e.target instanceof HTMLButtonElement && (e.key === ' ' || e.key === 'Enter')) return;
        if (player.shortcut(e.key)) e.preventDefault();
      }}
    >
      <canvas
        ref={canvas}
        tabIndex={0}
        role="group"
        aria-label="MAP 测试部署信号网络"
        aria-describedby="perception-instructions perception-status"
      >
        查看同一笔部署的排队记录、内存预算、风险预警和判定过程。
      </canvas>
      <p className="sr-only" id="perception-instructions">
        空格播放或暂停，左右键切换采样，数字一至六选择触手，回车查看采样，M 切换部署记录，Esc 退出明细或返回全景。
      </p>
      <p className="sr-only" id="perception-status" role="status">
        {view?.status}
      </p>
      {player && view && <Navigation player={player} view={view} />}
      <div ref={tooltip} className="signal-tooltip" role="tooltip" hidden />
      {player && panel && <EvidencePanel player={player} panel={panel} />}
    </section>
  );
}
