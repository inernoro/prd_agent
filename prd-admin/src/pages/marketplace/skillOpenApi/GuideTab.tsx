import { useMemo, useState } from 'react';
import { Book, Check, Copy, Terminal } from 'lucide-react';
import { toast } from '@/lib/toast';
import {
  buildCurlForkSnippet,
  buildCurlListSnippet,
  buildCurlUploadSnippet,
  buildPythonSnippet,
  buildTypeScriptSnippet,
  resolveOpenApiBase,
} from './codeSnippets';

type SnippetLang = 'curl-list' | 'curl-fork' | 'curl-upload' | 'ts' | 'python';

const LANG_TABS: Array<{ key: SnippetLang; label: string }> = [
  { key: 'curl-list', label: 'curl · 列表' },
  { key: 'curl-fork', label: 'curl · 下载' },
  { key: 'curl-upload', label: 'curl · 上传' },
  { key: 'ts', label: 'TypeScript / Node' },
  { key: 'python', label: 'Python' },
];

export function GuideTab() {
  const [lang, setLang] = useState<SnippetLang>('curl-list');
  const [copied, setCopied] = useState(false);
  const baseUrl = useMemo(() => resolveOpenApiBase(), []);

  const snippet = useMemo(() => {
    const PLACEHOLDER = 'YOUR_API_KEY';
    switch (lang) {
      case 'curl-list':
        return buildCurlListSnippet(PLACEHOLDER, baseUrl);
      case 'curl-fork':
        return buildCurlForkSnippet(PLACEHOLDER, baseUrl);
      case 'curl-upload':
        return buildCurlUploadSnippet(PLACEHOLDER, baseUrl);
      case 'ts':
        return buildTypeScriptSnippet(PLACEHOLDER, baseUrl);
      case 'python':
        return buildPythonSnippet(PLACEHOLDER, baseUrl);
    }
  }, [lang, baseUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      toast.success('代码已复制，记得把 YOUR_API_KEY 换成真实明文');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('复制失败，请手动选中');
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 快速上手 */}
      <section className="surface-inset rounded-xl px-4 py-3">
        <div className="flex items-start gap-2">
          <Book size={16} className="mt-0.5 shrink-0 text-token-accent" />
          <div className="text-xs leading-relaxed text-token-secondary">
            <div className="font-medium mb-1">三步接入海鲜市场开放接口</div>
            <ol className="space-y-0.5 list-decimal pl-4 opacity-95">
              <li>在智能体接入台接入客户端，展开手动配置后可获取带 <code className="font-mono">marketplace.skills:read</code> 的 API Key，妥善保存明文。</li>
              <li>把明文 Key 设置为 AI 工作站/CI 的环境变量 <code className="font-mono">PRD_AGENT_API_KEY</code>。</li>
              <li>使用下方任一语言的代码片段调用；<code className="font-mono">Authorization: Bearer &lt;Key&gt;</code>。</li>
            </ol>
          </div>
        </div>
      </section>

      {/* 代码样本 */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-1 flex-wrap">
          {LANG_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setLang(tab.key)}
              className={`rounded-lg px-2.5 py-1 text-[11px] transition-all ${
                lang === tab.key ? 'surface-action-accent' : 'surface-action hover:text-token-secondary'
              }`}
            >
              {tab.label}
            </button>
          ))}
          <button
            type="button"
            onClick={handleCopy}
            className="hover-bg-soft ml-auto inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-token-accent transition-all"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制代码'}
          </button>
        </div>
        <pre
          className="surface-code max-h-[320px] overflow-x-auto rounded-xl px-4 py-3 font-mono text-[11px] leading-relaxed text-token-secondary"
        >
          <code>{snippet}</code>
        </pre>
      </section>

      {/* 订阅与修改 */}
      <section className="surface-inset rounded-xl px-4 py-3 text-xs leading-relaxed text-token-secondary">
        <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-token-primary">
          <Terminal size={14} />
          订阅、修改、续期
        </div>
        <ul className="space-y-1.5 list-disc pl-4">
          <li>
            <strong>订阅技能：</strong>列表接口支持 <code className="font-mono">sort=new</code> + 你自己的时间戳比对，
            轮询 <code className="font-mono">GET /api/open/marketplace/skills?sort=new&amp;limit=50</code> 即可当作"订阅最新技能"。
            在 AI Agent 里按 <code className="font-mono">items[0].createdAt</code> 对比本地 cursor 判断是否有新发布。
          </li>
          <li>
            <strong>修改技能：</strong>可删除自己发布的技能后通过 <code className="font-mono">/upload</code> 重新上传。
          </li>
          <li>
            <strong>续期 Key：</strong>在「凭证管理」 点"续期一年"即可延长有效期。响应头
            <code className="font-mono"> X-AgentApiKey-ExpiringSoon </code>
            在到期前 30 天内变为 <code className="font-mono">true</code>，SDK 应监听此头并提示调用方。
          </li>
          <li>
            <strong>不会动不动就 403：</strong>Key 过期后有 <em>7 天宽限期</em>，期间请求正常响应，
            仅在响应头 <code className="font-mono">X-AgentApiKey-Expiring=true</code> 提示。超过宽限期才真正 401。
          </li>
        </ul>
      </section>
    </div>
  );
}
