import { useMemo, useState } from 'react';
import { ArrowRight, Check, Copy, MessageCircle, RotateCw, Star } from 'lucide-react';
import { copyWithFeedback } from '@/lib/clipboard';
import { copyableAskAnswer } from './askAnswerText';
import type { AskMessage } from './askTypes';
import './askAnswerFooter.css';

import { ReaderBookmark } from '../../context-ask/ReaderChecks';
import { contextualQuestions } from '../../context-ask/followUps';

export function AskAnswerFooter({ answer, messages, blocked, onAsk, onRate }: {
  answer: AskMessage;
  onRate?: (answerId: string, rating: number) => Promise<void>;
  messages: AskMessage[];
  blocked: boolean;
  onAsk: (question: string) => void;
}) {
  const [ratingOpen, setRatingOpen] = useState(false);
  const [ratingBusy, setRatingBusy] = useState(false);
  const [ratingError, setRatingError] = useState('');
  const rate = async (value: number) => {
    if (ratingBusy || !onRate) return;
    setRatingBusy(true); setRatingError('');
    try { await onRate(answer.id, value); }
    catch (error) { setRatingError(error instanceof Error ? error.message : '评分未保存，请重试。'); }
    finally { setRatingBusy(false); }
  };
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const lastQuestion = [...messages].reverse().find((message) => message.role === 'user')?.content;
  const questions = useMemo(() => contextualQuestions(answer, messages), [answer, messages]);

  const copy = async () => {
    if (copying) return;
    setCopying(true);
    try {
      setCopied(await copyWithFeedback(copyableAskAnswer(answer.content), { successMessage: '已复制回答', label: '回答' }));
    } finally { setCopying(false); }
  };

  return <section className="ask-answer-footer" aria-label="回答操作与后续问题">
    {questions.length > 0 && <div className="ask-answer-next" aria-label="本页后续问题">
      <div className="ask-answer-next-label" title="围绕本页内容继续提问">还可以问</div>
      {questions.map((question) => <button key={question} type="button" className="ask-answer-followup"
        onClick={() => onAsk(question)} disabled={blocked} title={question}>
        <MessageCircle size={13} aria-hidden="true" /><span>{question}</span><ArrowRight size={13} aria-hidden="true" />
      </button>)}
    </div>}
    <div className="ask-answer-toolbar">
      <span role="status" className="sr-only">回答完成</span>
      <button type="button" onClick={() => void copy()} disabled={copying}
        aria-label={copied ? '已复制回答' : '复制回答'} title={copied ? '已复制回答' : '复制回答'}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      {lastQuestion && <button type="button" onClick={() => onAsk(lastQuestion)} disabled={blocked}
        aria-label="再问一次" title="再次发送上一条问题，会消耗提问额度">
        <RotateCw size={14} aria-hidden="true" />
      </button>}
      {lastQuestion && <ReaderBookmark question={lastQuestion}/>}
      {onRate && answer.ratingToken && <button type="button" className="ask-rating-toggle"
        aria-label={answer.rating ? `已评 ${answer.rating} 分` : '评价'} aria-expanded={ratingOpen} disabled={ratingBusy} onClick={() => setRatingOpen(open => !open)}>
        <Star size={14} aria-hidden="true" fill={answer.rating ? 'currentColor' : 'none'} />
        {answer.rating ? `已评 ${answer.rating} 分` : '评价'}
      </button>}
    </div>
    {onRate && answer.ratingToken && ratingOpen && <div className="ask-answer-rating" role="group" aria-label="评价这条回答">
      <span>{ratingBusy ? '正在保存…' : answer.rating ? '修改评分' : '这个回答怎么样？'}</span>
      <div>{[1, 2, 3, 4, 5].map((value) => <button type="button" key={value} aria-label={`评 ${value} 分`}
        aria-pressed={answer.rating === value} disabled={ratingBusy} title={`${value} 分`}
        onClick={() => void rate(value)} className={value <= (answer.rating ?? 0) ? 'is-rated' : ''}>
        <Star size={15} fill={value <= (answer.rating ?? 0) ? 'currentColor' : 'none'} />
      </button>)}</div>
    </div>}
    {ratingOpen && ratingError && <div className="ask-rating-error" role="alert">{ratingError}</div>}
  </section>;
}
