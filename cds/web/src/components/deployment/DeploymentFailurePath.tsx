import { useState } from 'react';
import { CheckCircle2, CircleDashed, CircleHelp, CircleX, Copy, Eye } from 'lucide-react';
import type { DeploymentPath } from '../../../../src/shared/deployment-path';
import { Button } from '@/components/ui/button';
import { copyTextToClipboard } from '@/lib/clipboard';
import './deployment-failure-path.css';

const states = {
  received: { text: '已受理', Icon: CheckCircle2, tone: 'text-ok' },
  observed: { text: '已尝试', Icon: Eye, tone: 'text-info' },
  blocked: { text: '中断', Icon: CircleX, tone: 'text-destructive' },
  unknown: { text: '待确认', Icon: CircleHelp, tone: 'text-muted-foreground' },
  'not-started': { text: '未执行', Icon: CircleDashed, tone: 'text-muted-foreground' },
};

interface Props {
  path: DeploymentPath;
  runId: string;
  code?: string;
  commit?: string;
}

export function DeploymentFailurePath({ path, runId, code, commit }: Props) {
  const [notice, setNotice] = useState('');
  const location = path.nodes.find(node => node.state === 'blocked')?.label;
  const copy = async () => {
    // Deliberately exclude raw events, logs, URLs, AI text and failure.summary.
    const text = [
      path.title, `部署编号 ${runId}`,
      commit && /^[a-f0-9]{7,40}$/i.test(commit) && `提交 ${commit}`,
      code && /^[a-z0-9_.-]{1,100}$/.test(code) && `错误码 ${code}`,
      path.nodes.map(n => `${n.label}（${states[n.state].text}）`).join(' → '),
      path.evidence, path.impact, `建议处理方为${path.handler}`, ...path.actions,
    ].filter(Boolean).join('\n');
    try {
      await copyTextToClipboard(text);
      setNotice('已复制诊断摘要');
    } catch { setNotice('复制失败，请手动复制部署编号'); }
  };

  return (
    <section aria-label="部署中断诊断" className="deployment-failure-path min-w-0 break-words text-xs leading-5">
      <h5 className="text-sm font-semibold">{path.title}</h5>
      <ol aria-label="部署链路" className="my-3">
        {path.nodes.map(({ label, state }) => {
          const { text, Icon, tone } = states[state];
          return (
            <li key={label} className={tone} aria-current={state === 'blocked' ? 'step' : undefined}>
              <Icon aria-hidden="true" className="h-5 w-5" />
              <span className={state === 'blocked' ? 'font-semibold' : 'text-foreground'}>{label}</span>
              <span className="text-[0.6875rem]">{text}</span>
            </li>
          );
        })}
      </ol>
      <p>{path.evidence}</p>
      <p className="text-muted-foreground">{path.impact}</p>
      <div className="mt-2 border-t border-[hsl(var(--hairline))] pt-2">
        <span className="mr-2 text-muted-foreground">建议处理方</span>
        <span className="font-medium">{path.handler}</span>
        <ul className="mt-1 list-disc pl-4 text-muted-foreground">
          {path.actions.map(action => <li key={action}>{action}</li>)}
        </ul>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button variant="outline" type="button" size="sm" onClick={() => void copy()}>
          <Copy />复制诊断
        </Button>
        <span role="status" className="text-muted-foreground">{notice}</span>
      </div>
      <details className="mt-2 text-muted-foreground">
        <summary className="cursor-pointer text-foreground">技术详情</summary>
        <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
          {Object.entries({
            部署编号: runId, 中断环节: location, 错误码: code, 服务: path.service,
            执行器: path.executor, 核验事件: path.eventSeq,
          }).map(([label, value]) => value != null && (
            <div key={label} className="contents"><dt>{label}</dt><dd className="break-all font-mono">{value}</dd></div>
          ))}
        </dl>
      </details>
    </section>
  );
}
