import { AiComposer, type AiComposerProps } from '@/components/design/AiComposer';
import './contextAsk.css';

/** 阅读器保留选区、技能及手工改字的语义，输入、停止和送出统一交给公共组件。 */
export function AskField(props: AiComposerProps) {
  const { sendLabel } = props;
  const showLabel = !!sendLabel && !['发送', '发送修改要求'].includes(sendLabel);
  return <AiComposer {...props} className="context-ask-row" showLabel={showLabel} />;
}
