import { useMemo, useState } from 'react';
import { FileSearch } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import {
  MCP_TOOLS,
  PROTOCOL_STEPS,
  REAL_PAGE_DIFFS,
  SECURITY_BASELINES,
} from '../data-design';

/**
 * 概念与开放协议架构视图（非新增业务页面）
 * 仅用于评审阶段明确拆分「底层能力/协议」与「3 处真实页面变更」，不作为 MAP 新增侧栏菜单落地。
 */
export function KbConceptsPage() {
  const [tab, setTab] = useState<'space' | 'protocol' | 'mcp'>('space');
  const [keyword, setKeyword] = useState('');

  const filteredTools = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return MCP_TOOLS;
    return MCP_TOOLS.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q),
    );
  }, [keyword]);

  return (
    <div data-page="kb-concepts" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="概念与开放协议（非新增业务页面）"
        tabs={[
          { key: 'space', label: '资产空间与四条底线' },
          { key: 'protocol', label: 'MAP-KBP v1 协议' },
          { key: 'mcp', label: '11 项 MCP 工具' },
        ]}
        activeTab={tab}
        onTabChange={(key) => setTab(key as 'space' | 'protocol' | 'mcp')}
      />

      <div className="rounded-xl bg-token-nested px-4 py-3 text-[13px] leading-6 text-token-secondary">
        边界声明：本页仅用于对齐概念定位、安全底线与后端开放协议，不新增 MAP 后台菜单或独立网盘页面；实际界面改造仅限前述 3 处现有入口（上传、分享弹窗、访客门禁）。
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pb-8" style={{ overscrollBehavior: 'contain' }}>
        {tab === 'space' && (
          <div className="flex flex-col gap-6">
            <section aria-label="四条安全底线">
              <h2 className="mb-2 text-[15px] font-semibold text-token-primary">四条安全与隔离底线（后端强制执行）</h2>
              <div className="flex flex-col">
                {SECURITY_BASELINES.map((item) => (
                  <ListRow
                    key={item.id}
                    title={`${item.id} · ${item.title}`}
                    meta={[item.mechanism, item.isolation]}
                    trailing={<Badge variant="success">{item.metric}</Badge>}
                    onClick={() => undefined}
                  />
                ))}
              </div>
            </section>

            <section aria-label="真实界面变更清单">
              <h2 className="mb-2 text-[15px] font-semibold text-token-primary">对照：前端仅改动以下 3 处现有界面</h2>
              <div className="flex flex-col">
                {REAL_PAGE_DIFFS.map((diff) => (
                  <ListRow
                    key={diff.surface}
                    title={`${diff.surface}（${diff.route}）`}
                    meta={[`改前：${diff.before}`, `改后：${diff.after}`, `不变：${diff.unchanged}`]}
                    trailing={<Badge variant="subtle">原位增强</Badge>}
                    onClick={() => undefined}
                  />
                ))}
              </div>
            </section>
          </div>
        )}

        {tab === 'protocol' && (
          <section aria-label="MAP-KBP v1 协议五步闭环" className="flex flex-col">
            {PROTOCOL_STEPS.map((row) => (
              <ListRow
                key={row.step}
                title={`${row.step} · ${row.endpoint}`}
                meta={[row.purpose, `安全守卫：${row.guard}`]}
                trailing={<Badge variant="subtle">MAP-KBP v1</Badge>}
                onClick={() => undefined}
              />
            ))}
          </section>
        )}

        {tab === 'mcp' && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <SearchField value={keyword} onChange={setKeyword} placeholder="按工具名或用途筛选" />
              <span className="text-[12px] text-token-muted">共 {filteredTools.length} / {MCP_TOOLS.length} 项</span>
            </div>
            <div className="flex flex-col">
              {filteredTools.map((tool) => (
                <ListRow
                  key={tool.name}
                  title={tool.name}
                  meta={[tool.summary]}
                  trailing={<Badge variant="subtle">{tool.group}</Badge>}
                  onClick={() => undefined}
                />
              ))}
              {filteredTools.length === 0 && (
                <EmptyState
                  icon={<FileSearch size={28} />}
                  title="没有匹配的 MCP 工具"
                  description="清空关键词即可查看全部 11 项内置工具。"
                  action={<Button size="sm" onClick={() => setKeyword('')}>查看全部</Button>}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
