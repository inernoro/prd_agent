import { useState } from 'react';
import { Download, Edit3, ExternalLink, Folders, Globe, Share2, ThumbsUp } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { formatDistanceToNow } from '@/lib/dateUtils';
import { isNewMarketplaceUpload, marketplaceReleaseTime, MARKETPLACE_HOT_DOWNLOADS } from '@/lib/marketplaceActivity';
import { CONFIG_TYPE_REGISTRY, type MarketplaceSkill, type MixedMarketplaceItem } from '@/lib/marketplaceTypes';
import { systemDialog } from '@/lib/systemDialog';
import { getCoverImageUrl, getDescriptionText, getDownloadCount, getPreviewLink, getShareCount, getTags, promptForkName } from './marketplaceItem';
import { SkillDetailModal } from './SkillDetailModal';
import { SkillFavorite } from './SkillFavorite';
import { SkillGlyph } from './SkillGlyph';
import { skillShareDialog } from './skillShareDialogStore';

/**
 * 市场列表里的一格。读者要判断的只有「是什么、谁做的、新不新、有多少人用」：
 * 标题、一行来历、两行说明。下载一直在，收藏、分享和编辑移上去才出现（已收藏的一直亮着）。
 */
export function MarketplaceTile({ item, onFork, onEdit, onShowProjects, currentUserId, forking = false, onFavoriteChange, onPick, picked = false }: {
  item: MixedMarketplaceItem;
  onFork: (typeKey: string, input: { id: string; name?: string; projectName?: string }) => Promise<void>;
  onShowProjects?: (skill: MarketplaceSkill) => void;
  onEdit?: (item: MixedMarketplaceItem) => void;
  currentUserId?: string;
  forking?: boolean;
  onFavoriteChange?: (item: MarketplaceSkill) => void;
  /** 只有管理员传：推荐给大家，或取消推荐 */
  onPick?: (item: MarketplaceSkill) => void;
  picked?: boolean;
}) {
  const typeDef = CONFIG_TYPE_REGISTRY[item.type];
  const [naming, setNaming] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  if (!typeDef) return null;

  const skill = item.type === 'skill' ? (item.data as MarketplaceSkill) : null;
  const title = typeDef.getDisplayName(item.data);
  const isOfficial = item.data.ownerUserId === 'official';
  const coverUrl = isOfficial ? null : getCoverImageUrl(item);
  const preview = getPreviewLink(item);
  const description = getDescriptionText(item);
  const tags = getTags(item);
  const release = marketplaceReleaseTime(item.data.createdAt, skill ? skill.contentUpdatedAt ?? undefined : item.data.updatedAt);
  const version = skill?.version?.trim();
  const projectCount = skill?.projectCount ?? 0;
  const busy = forking || naming;
  const TypeIcon = typeDef.icon;

  const download = async () => {
    setNaming(true);
    try {
      if (skill) {
        const projectName = await systemDialog.prompt({
          title: '下载技能包',
          message: '项目名会显示在该技能的使用项目列表中。个人使用可以留空。',
          placeholder: '项目名（选填，最多 80 字）',
          confirmText: '下载',
        });
        if (projectName !== null) await onFork(item.type, { id: skill.id, projectName: projectName.trim() });
        return;
      }
      const name = await promptForkName(title);
      if (name !== null) await onFork(item.type, { id: item.data.id, name });
    } finally {
      setNaming(false);
    }
  };

  return (
    <article className="mkt-tile" data-clickable={skill ? true : undefined} onClick={() => { if (skill && !detailOpen) setDetailOpen(true); }}>
      <div className="flex items-center gap-3">
        <span className="mkt-tile-icon">
          {coverUrl ? <img src={coverUrl} alt="" /> : skill ? <SkillGlyph seed={isOfficial ? skill.id : title} /> : <TypeIcon size={22} />}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="mkt-tile-title">
            {/* 点整格和点标题是同一件事；标题是按钮，键盘才进得来 */}
            {skill ? <button type="button" className="mkt-tile-name" title={title} onClick={(event) => { event.stopPropagation(); setDetailOpen(true); }}>{title}</button>
              : <span className="mkt-tile-name" title={title}>{title}</span>}
            {isNewMarketplaceUpload(item.data.createdAt) && <span className="mkt-tile-mark" data-kind="new" role="img" aria-label="七天内新上传" title="上传未满七天">新</span>}
            {item.data.forkCount >= MARKETPLACE_HOT_DOWNLOADS && <span className="mkt-tile-mark" data-kind="hot" role="img" aria-label="热门内容" title={`下载量达到 ${MARKETPLACE_HOT_DOWNLOADS} 次`}>热</span>}
            {skill && projectCount > 0 && onShowProjects && (
              <button type="button" className="mkt-tile-projects" aria-label={`查看使用项目（${projectCount} 个）`}
                title={`${projectCount} 个项目已获取`}
                onClick={event => { event.stopPropagation(); onShowProjects(skill); }}>
                <Folders size={13} aria-hidden="true" />{projectCount}
              </button>
            )}
          </h3>
          <p className="mkt-tile-meta">
            {!isOfficial && <PersonAvatar name={item.data.ownerUserName || '未知'} file={item.data.ownerUserAvatar} size={18} />}
            <span className="mkt-tile-author truncate">{isOfficial ? '官方' : item.data.ownerUserName || '未知'}</span>
            {version && <span className="mkt-tile-version" title="版本号">{version.replace(/^v?/i, 'v')}</span>}
            {release && <time dateTime={release.dateTime} title={release.title}>{release.text}</time>}
          </p>
        </div>
      </div>
      <p className="mkt-tile-desc" title={[description, tags.length > 0 && `标签：${tags.join('、')}`, item.data.updatedAt && `最近活跃：${formatDistanceToNow(item.data.updatedAt)}`].filter(Boolean).join('\n')}>{description}</p>
      <div className="mkt-tile-actions" onClick={event => event.stopPropagation()}>
        {preview && (
          <a className="mkt-tile-action" href={preview.url} target="_blank" rel="noopener noreferrer" title={preview.url}>
            {preview.isHosted ? <Globe size={14} /> : <ExternalLink size={14} />}预览
          </a>
        )}
        {skill && <SkillFavorite item={skill} onChange={onFavoriteChange} />}
        {skill && (
          <button type="button" className="mkt-tile-action" data-quiet title={`生成公开分享链接 · ${getShareCount(item)}`} aria-label="分享"
            onClick={() => skillShareDialog.open({ id: skill.id, title: skill.title })}>
            <Share2 size={14} />
          </button>
        )}
        {skill && onPick && (
          <button type="button" className="mkt-tile-action" data-quiet={picked ? undefined : true} aria-pressed={picked} title={picked ? '取消推荐' : '推荐给大家'} onClick={() => onPick(skill)}>
            <ThumbsUp size={14} fill={picked ? 'currentColor' : 'none'} />
          </button>
        )}
        {skill && onEdit && currentUserId && item.data.ownerUserId === currentUserId && (
          <button type="button" className="mkt-tile-action" data-quiet title="编辑" onClick={() => onEdit(item)}><Edit3 size={14} /></button>
        )}
        <button type="button" className="mkt-tile-action ml-auto" title="下载" disabled={busy} onClick={() => { void download(); }}>
          <Download size={14} /><span>{busy ? '下载中' : getDownloadCount(item)}</span>
        </button>
      </div>
      {detailOpen && skill && <SkillDetailModal open={detailOpen} skill={skill} onClose={() => setDetailOpen(false)} />}
    </article>
  );
}
