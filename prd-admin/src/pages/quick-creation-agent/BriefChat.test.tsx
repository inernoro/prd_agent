import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BriefConversation, type BriefPending } from './BriefChat';
import type { QcBriefSession } from './types';

function renderConversation(pending: BriefPending | null = null) {
  const session: QcBriefSession = {
    id: 'brief', revision: 1, kind: 'web', styleId: '', attachments: [], script: [],
    brief: { fields: [], ready: false, missing: [], summary: [] },
    messages: [
      { id: '1', role: 'user', text: '**保留输入**' },
      { id: '2', role: 'agent', text: '**简报**\n\n- 主题\n- [受众](https://example.org)\n\n![插图](https://example.org/a.png)' },
    ],
  };
  return renderToStaticMarkup(<BriefConversation session={session} pending={pending} templates={[]} ready={false}
    disabled={false} trialOn={false} onSend={() => {}} onPick={() => {}} onGenerate={() => {}} />);
}

describe('创作简报正文', () => {
  it('回读时渲染强调与列表，保留原始输入，答复不加载外部资源', () => {
    const html = renderConversation();
    expect(html).toContain('**保留输入**');
    expect(html).toContain('<strong>简报</strong>');
    expect(html).toContain('<li>主题</li>');
    expect(html).toContain('<li>受众</li>');
    expect(html).not.toMatch(/<a |<img |https:\/\/example.org/);
  });

  it('流式答复在标记未闭合时也能排版', () => {
    const html = renderConversation({ mode: 'message', text: '继续', reply: '**下一步', phase: '整理' });
    expect(html).toContain('<strong>下一步</strong>');
    expect(html).not.toContain('**下一步');
  });
});
