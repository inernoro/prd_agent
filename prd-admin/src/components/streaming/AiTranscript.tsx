import { useRef, type HTMLAttributes } from 'react';
import { useFollowAnswer } from './useFollowAnswer';

/** 一个消息视口拥有自己的跟随状态，尤其是并排比较或多窗口同时回答时。 */
export function AiTranscript({ resetKey, ...props }: HTMLAttributes<HTMLDivElement> & { resetKey?: number | string }) {
  const ref = useRef<HTMLDivElement>(null);
  useFollowAnswer(ref, resetKey);
  return <div ref={ref} {...props} />;
}
