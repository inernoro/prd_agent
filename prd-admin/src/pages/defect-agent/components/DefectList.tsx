import { useShallow } from 'zustand/react/shallow';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { useMemo, useState } from 'react';
import { useDefectStore } from '@/stores/defectStore';
import { useAuthStore } from '@/stores/authStore';
import { DefectStatus } from '@/services/contracts/defectAgent';
import { DefectCard } from './DefectCard';
import { DefectListRow } from './DefectListRow';
import { Bug, ChevronRight, ChevronDown, Archive, Search, X } from 'lucide-react';

export function DefectList() {
  const { defects, loading, filter, viewMode, readIds, searchQuery, setSearchQuery } = useDefectStore(useShallow((s) => ({ defects: s.defects, loading: s.loading, filter: s.filter, viewMode: s.viewMode, readIds: s.readIds, searchQuery: s.searchQuery, setSearchQuery: s.setSearchQuery })));
  const userId = useAuthStore((s) => s.user?.userId);
  const [archivedCollapsed, setArchivedCollapsed] = useState(true);

  // 按用户角色筛选，但不再排除已完成/拒绝的缺陷
  const filteredDefects = useMemo(() => {
    let list = defects;
    if (userId && filter === 'submitted') {
      list = list.filter((d) => d.reporterId === userId);
    } else if (userId && filter === 'assigned') {
      list = list.filter((d) => d.assigneeId === userId);
    }
    // 搜索过滤：按编号、标题、内容模糊匹配
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      list = list.filter((d) =>
        d.defectNo?.toLowerCase().includes(q) ||
        d.title?.toLowerCase().includes(q) ||
        d.rawContent?.toLowerCase().includes(q)
      );
    }
    return list;
  }, [defects, filter, userId, searchQuery]);

  // 分成两组：进行中 和 已归档（已关闭/已驳回）
  const { activeDefects, archivedDefects } = useMemo(() => {
    const archivedStatuses = [DefectStatus.Closed, DefectStatus.Rejected];
    const active = filteredDefects.filter(
      (d) => !archivedStatuses.includes(d.status as typeof DefectStatus.Closed)
    );
    const archived = filteredDefects.filter(
      (d) => archivedStatuses.includes(d.status as typeof DefectStatus.Closed)
    );
    return { activeDefects: active, archivedDefects: archived };
  }, [filteredDefects]);

  if (loading) {
    return <MapSectionLoader />;
  }

  if (filteredDefects.length === 0) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="text-center">
          <Bug
            size={40}
            style={{ color: 'var(--text-muted)', margin: '0 auto 12px', opacity: 0.5 }}
          />
          <div
            className="text-[13px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {filter === 'submitted' ? '暂无提交的缺陷' : '暂无收到的缺陷'}
          </div>
          <div
            className="text-[11px] mt-1"
            style={{ color: 'var(--text-muted)' }}
          >
            {filter === 'submitted'
              ? '点击右上角「提交缺陷」开始'
              : '等待他人提交缺陷给你'}
          </div>
        </div>
      </div>
    );
  }

  // 搜索栏
  const searchBar = (
    <div className="relative mb-2 w-full sm:max-w-[420px]">
      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
      <input
        type="text"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="搜索编号、标题或内容..."
        className="toolbar-fill h-[34px] w-full pl-8 pr-8 text-[13px]"
        style={{ color: 'var(--text-primary)' }}
      />
      {searchQuery && (
        <button
          onClick={() => setSearchQuery('')}
          aria-label="清空搜索"
          className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer hover:opacity-80"
          style={{ color: 'var(--text-muted)' }}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );

  // 列表视图
  if (viewMode === 'list') {
    return (
      <div className="flex flex-col">
        {searchBar}
        {/* 列表头部 */}
        <div
          className="hidden items-center gap-3 px-3 py-2 text-[10px] font-medium select-none sticky top-0 z-10 surface-inset md:flex"
          style={{ color: 'var(--text-muted)' }}
        >
          <div className="w-1 flex-shrink-0" />
          <div className="w-2 flex-shrink-0" />
          <span className="w-[46px] flex-shrink-0">严重性</span>
          <span className="flex-1 min-w-0">标题</span>
          <span className="w-[52px] flex-shrink-0">状态</span>
          <span className="w-[26px] flex-shrink-0" />
          <span className="w-[58px] flex-shrink-0">人员</span>
          <span className="w-[64px] flex-shrink-0 text-right">时间</span>
          <span className="w-5 flex-shrink-0" />
        </div>

        {/* 进行中的缺陷 */}
        {activeDefects.map((defect) => (
          <DefectListRow key={defect.id} defect={defect} isRead={readIds.has(defect.id)} />
        ))}

        {/* 进行中为空时的提示 */}
        {activeDefects.length === 0 && archivedDefects.length > 0 && (
          <div className="flex items-center justify-center py-8">
            <div className="text-center">
              <Bug size={32} style={{ color: 'var(--text-muted)', margin: '0 auto 8px', opacity: 0.4 }} />
              <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>暂无进行中的缺陷</div>
            </div>
          </div>
        )}

        {/* 已归档的缺陷（可折叠） */}
        {archivedDefects.length > 0 && (
          <>
            <div
              className="flex items-center gap-2 px-3 py-2 cursor-pointer select-none transition-colors hover-bg-soft"
              style={{ borderBottom: '1px solid var(--border-subtle)' }}
              onClick={() => setArchivedCollapsed(!archivedCollapsed)}
            >
              {archivedCollapsed ? (
                <ChevronRight size={14} style={{ color: 'var(--text-muted)' }} />
              ) : (
                <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
              )}
              <Archive size={14} style={{ color: 'var(--text-muted)' }} />
              <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                已归档
              </span>
              <span
                className="text-[10px] px-1.5 py-0.5 rounded bg-token-nested"
                style={{ color: 'var(--text-muted)' }}
              >
                {archivedDefects.length}
              </span>
            </div>
            {!archivedCollapsed && archivedDefects.map((defect) => (
              <DefectListRow key={defect.id} defect={defect} isRead={readIds.has(defect.id)} />
            ))}
          </>
        )}
      </div>
    );
  }

  // 卡片视图（原有逻辑）
  return (
    <div className="flex flex-col gap-4">
      {searchBar}
      {/* 进行中的缺陷 */}
      {activeDefects.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {activeDefects.map((defect) => (
            <DefectCard key={defect.id} defect={defect} />
          ))}
        </div>
      )}

      {/* 进行中为空时的提示 */}
      {activeDefects.length === 0 && archivedDefects.length > 0 && (
        <div className="flex items-center justify-center py-8">
          <div className="text-center">
            <Bug
              size={32}
              style={{ color: 'var(--text-muted)', margin: '0 auto 8px', opacity: 0.4 }}
            />
            <div
              className="text-[12px]"
              style={{ color: 'var(--text-muted)' }}
            >
              暂无进行中的缺陷
            </div>
          </div>
        </div>
      )}

      {/* 已归档的缺陷（可折叠） */}
      {archivedDefects.length > 0 && (
        <div className="mt-2">
          {/* 折叠标题栏 */}
          <div
            className="flex items-center gap-2 px-2 py-2 rounded-lg cursor-pointer select-none mb-3 transition-colors hover-bg-soft"
            onClick={() => setArchivedCollapsed(!archivedCollapsed)}
          >
            {archivedCollapsed ? (
              <ChevronRight size={14} style={{ color: 'var(--text-muted)' }} />
            ) : (
              <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
            )}
            <Archive size={14} style={{ color: 'var(--text-muted)' }} />
            <span
              className="text-[12px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              已归档
            </span>
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-token-nested"
              style={{ color: 'var(--text-muted)' }}
            >
              {archivedDefects.length}
            </span>
          </div>

          {/* 已归档的缺陷列表 */}
          {!archivedCollapsed && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
              {archivedDefects.map((defect) => (
                <DefectCard key={defect.id} defect={defect} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
