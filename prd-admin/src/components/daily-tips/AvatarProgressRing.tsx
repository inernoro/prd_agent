import { useEffect } from 'react';
import { useDailyTipsStore } from '@/stores/dailyTipsStore';

/**
 * 头像教程掌握度进度环(诉求 12)。包住头像,外圈用 SVG 画「已学会本页教程 / 全部本页教程」的占比;
 * 满环时右下角加一枚毕业帽角标。数据走 dailyTipsStore.progress(GET /api/daily-tips/progress),
 * 挂载时自动拉一次;markLearned 走乐观更新,环会立即推进。
 *
 * 用法:把原来的圆形头像 div 内容塞进 children,本组件负责外圈 + 角标 + 尺寸。
 */
export function AvatarProgressRing({
  size = 30,
  stroke = 2.5,
  children,
}: {
  size?: number;
  stroke?: number;
  children: React.ReactNode;
}) {
  const progress = useDailyTipsStore((s) => s.progress);
  const loadProgress = useDailyTipsStore((s) => s.loadProgress);

  useEffect(() => {
    void loadProgress();
  }, [loadProgress]);

  const total = progress?.total ?? 0;
  const learned = progress?.learned ?? 0;
  const pct = total > 0 ? Math.min(1, learned / total) : 0;
  const complete = total > 0 && learned >= total;

  // 等级(完成任意教程累计经验,后端按难度计权)。在头像右下角以小徽章展示等级数字。
  const level = progress?.level ?? 0;
  const levelName = progress?.levelName ?? '';
  const xp = progress?.xp ?? 0;

  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct);

  return (
    <div
      style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}
      title={
        level > 0
          ? `Lv.${level} ${levelName} · 经验 ${xp}${total > 0 ? ` · 掌握度 ${learned}/${total}` : ''}${complete ? ' · 已毕业' : ''}`
          : (total > 0 ? `教程掌握度 ${learned}/${total}` : '本页教程')
      }
    >
      <svg
        width={size}
        height={size}
        style={{ position: 'absolute', inset: 0, transform: 'rotate(-90deg)', pointerEvents: 'none' }}
      >
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border-default)" strokeWidth={stroke} />
        {total > 0 && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={complete ? 'var(--accent-fg-success)' : 'var(--accent-primary)'}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circ}
            strokeDashoffset={offset}
            style={{ transition: 'stroke-dashoffset 600ms cubic-bezier(.4,0,.2,1)' }}
          />
        )}
      </svg>
      <div style={{ position: 'absolute', inset: stroke + 1.5, borderRadius: 999, overflow: 'hidden' }}>
        {children}
      </div>
      {level > 0 && (
        // 等级徽章:数字=等级,颜色=是否已毕业(掌握度满环时转绿)。把「等级」和「毕业」两个信号合一,
        // 不在 30px 头像上堆两个角标。
        <div
          style={{
            position: 'absolute',
            right: -3,
            bottom: -3,
            minWidth: 14,
            height: 14,
            padding: '0 3px',
            borderRadius: 999,
            // 9px 的数字要 4.5:1：只用「实心底 + 白字」成对的值，别让底和字各自取色。
            background: complete ? '#047857' : 'var(--accent-primary-solid)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 9,
            fontWeight: 800,
            lineHeight: 1,
            color: 'var(--accent-on-solid)',   // 深底配白字，两个主题同值（见 tokens.css 该 token 注释）
            boxShadow: '0 0 0 1.5px var(--bg-card, #1E1F20)',
          }}
        >
          {level}
        </div>
      )}
    </div>
  );
}
