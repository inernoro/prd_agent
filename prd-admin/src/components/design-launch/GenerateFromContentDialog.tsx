import { Globe, Video } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { buildGenerateLaunchPath, type GenerateContentSource } from './designLaunchAgents';

/**
 * 「用这份内容做成」弹窗：全站所有从知识内容出发的生成入口共用这一份。
 *
 * 受控形态（open / onOpenChange 由调用方持有）：同一页面常有多个触发点
 * （知识库顶栏按钮 + 移动端更多菜单），它们打开的是同一个弹窗。
 * 选中后直接跳到目标工作台，来源由深链带过去，工作台里不需要再选一次。
 *
 * 走 ResponsiveDialog：窄屏（<768px）换成通栏底部面板。居中 Dialog 的标题区不收缩，
 * 描述一长就把整块撑出视口、关闭按钮被挤到屏幕外（390px 实测），而底部面板恒为屏宽、
 * 描述自动换行、关闭按钮常驻；卡片网格在窄屏本来就是单列。
 */
export function GenerateFromContentDialog({
  open,
  onOpenChange,
  source,
  onGenerateVideo,
  sourceLabel = '当前知识',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 为 null 时弹窗不打开（没有可用来源就没有可生成的东西） */
  source: GenerateContentSource | null;
  onGenerateVideo?: () => void;
  /** 描述行里怎么称呼这份来源，例如「当前录音转录」 */
  sourceLabel?: string;
}) {
  const navigate = useNavigate();
  return (
    <ResponsiveDialog
      open={open && !!source}
      onOpenChange={onOpenChange}
      title="做成什么"
      description={`${sourceLabel}：${source?.title || ''}。目标页会自动带入，不需要再次选择。`}
      maxWidth={620}
      content={(
        <div className="grid gap-3 sm:grid-cols-2">
          <button type="button" data-design-target="web-page"
            onClick={() => {
              if (!source) return;
              onOpenChange(false);
              navigate(buildGenerateLaunchPath(source));
            }}
            className="rounded-xl bg-token-nested p-4 text-left hover-bg-soft">
            <Globe size={20} className="text-token-secondary" />
            <span className="mt-3 block text-sm font-semibold text-token-primary">网页</span>
            <span className="mt-1 block text-xs leading-relaxed text-token-muted">补充两句话，生成并保存成可继续修改的网页。</span>
          </button>
          {onGenerateVideo && <button type="button" data-design-target="video"
            onClick={() => { onOpenChange(false); onGenerateVideo(); }}
            className="rounded-xl bg-token-nested p-4 text-left hover-bg-soft">
            <Video size={20} className="text-token-secondary" />
            <span className="mt-3 block text-sm font-semibold text-token-primary">视频</span>
            <span className="mt-1 block text-xs leading-relaxed text-token-muted">选一个模板，做成能直接播放的短片。</span>
          </button>}
        </div>
      )}
    />
  );
}
