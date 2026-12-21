import { useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { NAV_REGISTRY } from '@/app/navRegistry';
import { AppGrid, HomeIcon } from '@/components/mobile/AppIcon';
import { HOME_APPS, MAX_HOME_APPS, MOBILE_CREATE, resolveHomeApps, type MobileEntry } from '@/lib/mobileEntries';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';

function loadKeys(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

export function useHomeApps(userId: string) {
  const key = `map:mobile-home:apps:${userId}`;
  const [stored, setStored] = useState(() => loadKeys(key));
  const [temporary, setTemporary] = useState(false);
  const permissions = useAuthStore((s) => s.permissions);
  const root = useAuthStore((s) => s.isRoot);
  const canOpen = useMemo(() => (route: string) => {
    const path = route.split('?')[0];
    // 百宝箱在 App 单独注册，不能套用缺省的登录权限。
    if (path === '/ai-toolbox') return hasEffectivePermission(permissions, 'ai-toolbox.use', root);
    const required = NAV_REGISTRY.find((entry) => entry.path === path)?.permission ?? 'access';
    if (!hasEffectivePermission(permissions, required, root)) return false;
    if (route.includes('quickRecord=') || route.includes('quickDoc=')) return hasEffectivePermission(permissions, 'document-store.write', root);
    if (route === '/web-pages?new=1') return hasEffectivePermission(permissions, 'web-pages.write', root);
    return true;
  }, [permissions, root]);
  const available = HOME_APPS.filter((entry) => canOpen(entry.route));
  const favorites = resolveHomeApps(stored, available);
  const more = available.filter((entry) => !favorites.includes(entry));

  function save(keys: string[]) {
    setStored(keys);
    try {
      localStorage.setItem(key, JSON.stringify(keys));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  return { available, favorites, more, save, temporary, canOpen };
}

export function BrowseLinks({ canOpen, openRoute }: { canOpen: (route: string) => boolean; openRoute: (route: string) => void }) {
  return (
    <div className="flex items-center">
      {canOpen('/cds-agent') && <button type="button" className="mh-link" onClick={() => openRoute('/cds-agent?choose=1')}>项目创作<ChevronRight size={16} /></button>}
      {canOpen('/ai-toolbox') && <button type="button" className="mh-link" onClick={() => openRoute('/ai-toolbox')}>全部工具<ChevronRight size={16} /></button>}
    </div>
  );
}

export function EditApps({ items, favorites, onSave }: {
  items: MobileEntry[]; favorites: MobileEntry[]; onSave: (keys: string[]) => void;
}) {
  const [selected, setSelected] = useState(() => favorites.map((item) => item.key));
  const [full, setFull] = useState(false);

  function toggle({ key }: MobileEntry) {
    const checked = selected.includes(key);
    const limit = !checked && selected.length >= MAX_HOME_APPS;
    setFull(limit);
    if (!limit) setSelected(checked ? selected.filter((id) => id !== key) : [...selected, key]);
  }
  return (
    <>
      <p role="status">{full ? '已选满 8 个，请先取消一个。' : '按选择顺序排列，最多 8 个。「浏览」里仍可找到全部应用。'}</p>
      <AppGrid illustrated items={items} selected={selected} onOpen={toggle} />
      <button type="button" className="mh-primary" disabled={!selected.length} onClick={() => onSave(selected)}>
        完成（{selected.length} / {MAX_HOME_APPS}）
      </button>
    </>
  );
}

const QUICK_ROWS: Record<string, [string, string]> = {
  record: ['快速录音', '录制一段语音笔记'],
  doc: ['知识库文章', '新建一篇笔记'],
  web: ['上传网页', '托管 HTML 或 ZIP 文件'],
};

export function QuickCreate({ canOpen, onOpen }: { canOpen: (route: string) => boolean; onOpen: (item: MobileEntry) => void }) {
  const actions = MOBILE_CREATE.filter((item) => canOpen(item.route));
  const rows = Object.keys(QUICK_ROWS).flatMap((key) => actions.filter((item) => item.key === key));
  const quick = actions.find((item) => item.key === 'quick');
  const grid = ['image', 'article', 'defect', 'daily-log'].flatMap((key) => actions.filter((item) => item.key === key));
  return (
    <>
      {rows.length > 0 && <div className="mh-block">
        {rows.map((item) => (
          <button key={item.key} type="button" className="mh-row" data-mobile-entry={item.key} onClick={() => onOpen(item)}>
            <HomeIcon entryKey={item.key} size={38} />
            <span className="min-w-0 flex-1">
              <span className="mh-row-title">{QUICK_ROWS[item.key][0]}</span>
              <span className="mh-row-meta">{QUICK_ROWS[item.key][1]}</span>
            </span>
            <ChevronRight size={16} />
          </button>
        ))}
      </div>}
      {(grid.length > 0 || quick) && (
        <div className="mh-create-heading">
          <h3>开始创作</h3>
          {quick && <button type="button" data-mobile-entry={quick.key} onClick={() => onOpen(quick)}>{quick.title}<ChevronRight size={14} /></button>}
        </div>
      )}
      {grid.length > 0 && <AppGrid illustrated items={grid} onOpen={onOpen} />}
      {!actions.length && <p>当前账号没有可用的创建入口。</p>}
    </>
  );
}
