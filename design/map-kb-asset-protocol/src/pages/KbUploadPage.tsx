import { useMemo, useState } from 'react';
import { CheckCircle2, Folder, HardDrive, ShieldAlert, Upload } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { ListRow } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import {
  DEMO_ENTRIES,
  DEMO_STORES,
  UPLOAD_SCENARIOS,
  type DemoAssetEntry,
  type UploadScenario,
} from '../fixtures';

const SCENARIO_OPTIONS = [
  { value: 'chunked-286m', label: '286 MB 分片' },
  { value: 'instant-12m', label: '12 MB 秒传' },
  { value: 'quota-block', label: '1.4 GB 超额' },
];

const MODE_LABEL: Record<DemoAssetEntry['mode'], string> = {
  inline: '单次上传',
  chunked: '8 MB 分片',
  instant: '同户秒传',
};

/**
 * 页面变更 01 · 知识库上传入口升级（/document-store）
 * 保持现有双栏布局、目录树与 <=20 MB 单次上传路径不变，仅升级文件格式白名单、2 GB 分片流式上传与同户秒传。
 */
export function KbUploadPage() {
  const [viewMode, setViewMode] = useState<'after' | 'before'>('after');
  const [activeStoreId, setActiveStoreId] = useState(DEMO_STORES[0].id);
  const [scenarioId, setScenarioId] = useState<UploadScenario['id']>('chunked-286m');
  const [entries, setEntries] = useState<DemoAssetEntry[]>(DEMO_ENTRIES);
  const [lastResult, setLastResult] = useState<UploadScenario | null>(null);

  const activeStore = DEMO_STORES.find((s) => s.id === activeStoreId) ?? DEMO_STORES[0];
  const currentScenario = useMemo(
    () => UPLOAD_SCENARIOS.find((s) => s.id === scenarioId) ?? UPLOAD_SCENARIOS[0],
    [scenarioId],
  );

  const handleSimulateUpload = () => {
    setLastResult(currentScenario);
    if (currentScenario.resultStatus === 'done') {
      const nextId = `uploaded-${currentScenario.id}`;
      setEntries((prev) => {
        if (prev.some((e) => e.id === nextId)) return prev;
        return [
          {
            id: nextId,
            storeId: activeStore.id,
            title: currentScenario.fileName,
            format: currentScenario.id === 'chunked-286m' ? 'MP4 视频' : 'PDF 文档',
            sizeLabel: currentScenario.sizeLabel,
            mode: currentScenario.id === 'chunked-286m' ? 'chunked' : 'instant',
            status: 'indexed',
            updatedAt: '刚刚',
          },
          ...prev,
        ];
      });
    }
  };

  return (
    <div data-page="kb-upload" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="知识库 · 上传升级"
        tabs={[
          { key: 'after', label: '改后（新版）' },
          { key: 'before', label: '改前（现状）' },
        ]}
        activeTab={viewMode}
        onTabChange={(key) => setViewMode(key as 'after' | 'before')}
        actions={
          <Button
            size="sm"
            variant="primary"
            data-testid="btn-simulate-upload"
            onClick={handleSimulateUpload}
          >
            <Upload size={14} />
            选择文件上传
          </Button>
        }
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 auto-rows-max content-start gap-6 overflow-y-auto lg:auto-rows-auto lg:grid-cols-[220px_minmax(0,1fr)] lg:content-stretch lg:overflow-hidden">
        <nav aria-label="知识库列表" className="side-nav min-h-0 min-w-0 lg:overflow-y-auto">
          <div className="side-nav-heading">
            <span>现有知识库（无新增菜单）</span>
          </div>
          {DEMO_STORES.map((store) => (
            <button
              key={store.id}
              type="button"
              className="side-nav-item"
              data-active={store.id === activeStoreId || undefined}
              onClick={() => setActiveStoreId(store.id)}
            >
              <Folder size={15} />
              <span className="truncate">{store.name}</span>
              <span className="side-nav-count">{store.fileCount}</span>
            </button>
          ))}
        </nav>

        <section
          aria-label="知识库资产区"
          className="flex min-h-0 min-w-0 flex-col gap-4 lg:overflow-y-auto"
          style={{ overscrollBehavior: 'contain' }}
        >
          {viewMode === 'after' ? (
            <div className="min-w-0 rounded-xl bg-token-nested px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[13px] font-semibold text-token-primary">
                  <HardDrive size={15} />
                  <span>{activeStore.name} · 个人配额已用 {activeStore.usedLabel} / 10 GB</span>
                </div>
                <span className="text-[12px] text-token-muted">
                  单文件上限 2 GB · 大于 20 MB 自动 8 MB 分片 · 并发上限 3 会话
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span className="text-[12px] text-token-muted">演练文件：</span>
                <SegmentPills
                  ariaLabel="上传场景"
                  options={SCENARIO_OPTIONS}
                  value={scenarioId}
                  onChange={(v) => setScenarioId(v as UploadScenario['id'])}
                />
              </div>

              <div
                data-testid="upload-status"
                className="mt-3 rounded-lg px-3.5 py-2.5"
                style={{ background: 'var(--bg-card)' }}
              >
                {lastResult ? (
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-token-primary">
                      {lastResult.resultStatus === 'done' ? (
                        <CheckCircle2 size={15} style={{ color: 'var(--semantic-success-text)' }} />
                      ) : (
                        <ShieldAlert size={15} style={{ color: 'var(--semantic-danger-text)' }} />
                      )}
                      <span>{lastResult.fileName}</span>
                      <span data-testid="upload-stage-badge">
                        <Badge variant={lastResult.resultStatus === 'done' ? 'success' : 'danger'}>
                          {lastResult.stageSummary}
                        </Badge>
                      </span>
                    </div>
                    <p className="text-[12px] leading-5 text-token-secondary">{lastResult.detailText}</p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    <p className="text-[13px] font-medium text-token-primary">
                      当前预选：{currentScenario.fileName}（{currentScenario.sizeLabel} · {currentScenario.strategy}）
                    </p>
                    <p className="text-[12px] text-token-muted">
                      点击右上角「选择文件上传」查看流式分片、同户 SHA-256 秒传或个人配额拦截的实际反馈。
                    </p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div data-testid="upload-before-banner" className="rounded-xl bg-token-nested px-4 py-3.5">
              <p className="text-[13px] font-semibold text-token-primary">
                改前现状：单文件上限 20 MB · 仅支持常规文档与图片
              </p>
              <p className="mt-1 text-[12px] leading-5 text-token-secondary">
                超过 20 MB 的视频、归档包或大型演示稿在上传前直接被拒绝，不支持 8 MB 分片流式落盘，也不支持同账号 SHA-256 秒传。页面外框与下方目录结构在改后完全保持一致。
              </p>
            </div>
          )}

          <div className="flex flex-col pb-6">
            {entries.map((entry) => (
              <ListRow
                key={entry.id}
                title={entry.title}
                meta={[entry.format, entry.sizeLabel, entry.updatedAt]}
                trailing={
                  <Badge variant={entry.mode === 'instant' ? 'success' : 'subtle'}>
                    {MODE_LABEL[entry.mode]}
                  </Badge>
                }
                onClick={() => undefined}
              />
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
