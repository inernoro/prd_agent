import { Button } from '@/components/design/Button';
import './handoff.css';

/** 没读到：说清原因，给一个再读一次的按钮。预览换版那几分钟也走这里，不会一直停在「正在读取」 */
export function ReadAgain({ text, onRetry }: { text: string; onRetry: () => void }) {
  return <div className="emw-again" role="alert"><span>{text}</span><Button variant="secondary" size="sm" data-testid="read-again" onClick={onRetry}>重新读取</Button></div>;
}
