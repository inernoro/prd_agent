import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, Bookmark, Copy, Maximize2, Minimize2 } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard';
import { matchesRecordingMark, type LiveSentence, type RecordingMark } from './recordingCaptureView';

export function recordingTime(sec: number) {
  return [Math.floor(sec / 60), sec % 60].map(n => String(n).padStart(2, '0')).join(':');
}

type Props = {
  sentences: LiveSentence[];
  marks: RecordingMark[];
  expanded: boolean;
  onExpand: () => void;
  title: string;
  message: string;
  warning: string | null;
  deferred: boolean;
  active: boolean;
};

export function RecordingTranscript({ sentences, marks, expanded, onExpand, title, message, warning, deferred, active }: Props) {
  const log = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState(false);
  const [following, setFollowing] = useState(true);
  const [notice, setNotice] = useState('');
  const rows = filter ? marks.map(mark => ({
    atSec: mark.atSec,
    text: sentences.find(s => matchesRecordingMark(mark, s))?.text ?? mark.sentence?.text ?? '时间标记',
  })) : sentences;

  // 仅在用户跟随时贴底。首行不足一句时，让上句退出视口，不改变历史记录。
  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !following) return;
    const align = () => {
      node.style.paddingBottom = '';
      const list = node.querySelector('ol');
      if (!list) return;
      const top = list.getBoundingClientRect().bottom - node.clientHeight;
      for (let item = list.lastElementChild; item; item = item.previousElementSibling) {
        const box = item.getBoundingClientRect();
        if (box.top >= top) continue;
        if (box.bottom > top) {
          const line = parseFloat(getComputedStyle(item).lineHeight);
          const remainder = box.bottom - top;
          // 长段落保留完整可见行，不让大段留白挤走最后一句。
          const gap = remainder < node.clientHeight * 0.25 ? remainder : line - ((top - box.top) % line);
          node.style.paddingBottom = `${Math.ceil(gap)}px`;
        }
        break;
      }
      node.scrollTop = node.scrollHeight;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(node);
    return () => observer.disconnect();
  }, [sentences, marks, expanded, filter, following, warning]);

  const toggleFilter = () => {
    setFilter(!filter);
    setNotice('');
    setFollowing(true);
  };
  const copy = async () => {
    const ok = await copyToClipboard(rows.map(r => recordingTime(r.atSec) + '  ' + r.text).join('\n'));
    setNotice(ok ? '已复制标记' : '复制失败，请选中原文复制');
  };

  return (
    <section className="transcript" aria-label={title}>
      <div className="bar">
        <h2>{filter ? '本次标记' : deferred ? (rows.length ? '结束后补转写' : '录音原文') : '实时原文'}</h2>
        {filter && rows.length > 0 && <button aria-label="复制标记" onClick={copy}><Copy /></button>}
        <button className="marks" aria-pressed={filter} onClick={toggleFilter}>
          <Bookmark />{filter ? '全部' : `标记 ${marks.length}`}
        </button>
        <button aria-label={expanded ? '收起原文' : '展开原文'} aria-expanded={expanded}
          aria-controls="recording-live-transcript" onClick={onExpand}>
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
      </div>
      <span className="sr-only" aria-live="polite">{title} {message}</span>
      {warning && <p className="warning" role="status">{warning}</p>}
      {filter && <p className="hint" role="status">{notice || '标记仅本次可见，可在结束前复制。'}</p>}
      <div id="recording-live-transcript" className="log" data-testid="recording-live-transcript"
        ref={log} tabIndex={0} onScroll={e => {
          const node = e.currentTarget;
          setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 12);
        }}>
        {!rows.length ? <p className="empty">{filter ? '点「标记」记下当前句或时间。'
          : warning || deferred ? '录音结束后将尝试补齐原文。' : '开始说话后，识别文字会显示在这里。'}</p>
          : <ol>{rows.map((sentence, i) => {
            const marked = filter || marks.some(m => matchesRecordingMark(m, sentence));
            const current = !filter && i === rows.length - 1;
            return (
              <li key={i} className={`entry${current ? ' current' : ''}${marked ? ' marked' : ''}`}>
                <time>{recordingTime(sentence.atSec)}{marked && <Bookmark aria-label="已标记" />}</time>
                <p>{sentence.text}{current && active && <i className="caret" aria-hidden />}</p>
              </li>
            );
          })}</ol>}
      </div>
      {!following && <button className="follow" onClick={() => setFollowing(true)}><ArrowDown />回到最新</button>}
    </section>
  );
}
