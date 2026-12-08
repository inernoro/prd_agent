import { useShallow } from 'zustand/react/shallow';
import { ENTRY_SKINS, useEntrySkinStore } from '@/stores/entrySkinStore';
/**
 * 皮肤/主题编辑器（2026-07-17 极简重做，用户定）：
 * 用户选择外观、界面材质，以及是否启用智能伙伴入场皮肤。
 * 色深、透明度、光晕、侧边栏玻璃、性能模式是设计参数，由系统统一决定
 * （themeApplier.normalizeThemeConfig 归一化为设计预设），不再转嫁给用户。
 */

import { useThemeStore } from '@/stores/themeStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';
import { transitionThemeMode } from '@/lib/themeTransition';
import { THEME_MODE_OPTIONS } from '@/lib/themeModeRegistry';
import { MATERIAL_OPTIONS, DEFAULT_THEME_CONFIG, type MaterialMode } from '@/types/theme';
import { Sun, Square, Save } from 'lucide-react';

// 选项来自唯一注册表（含「随系统」），不再在本文件另写一份 —— 少写一处就会和用户菜单漂移。
const APPEARANCE_OPTIONS = THEME_MODE_OPTIONS;

export function ThemeSkinEditor() {
  const { config, setConfig, saving } = useThemeStore(useShallow((s) => ({ config: s.config, setConfig: s.setConfig, saving: s.saving })));
  const skin = useEntrySkinStore(s => s.skin);
  const setSkin = useEntrySkinStore(s => s.setSkin);
  const appearance = useMobileThemeStore((s) => s.mode);
  const setAppearance = useMobileThemeStore((s) => s.setMode);
  const material = config.material ?? DEFAULT_THEME_CONFIG.material;

  return (
    <div className="flex h-full flex-col">
      {/* 标题栏 */}
      <div className="flex items-center justify-between gap-3 mb-6">
        <div>
          <h2 className="text-base font-semibold text-token-primary">
            皮肤设置
          </h2>
          <p className="mt-1 text-xs text-token-muted">
            选择外观、材质与入场皮肤，按你的习惯使用。
          </p>
        </div>
        {saving && (
          <span className="flex items-center gap-1 text-xs text-token-muted">
            <Save size={12} className="animate-pulse" />
            保存中...
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto space-y-6">
        <SettingSection icon={<Square size={14} />} title="入场皮肤" description="保存在当前设备；智能伙伴同时应用于登录页和首页，可随时恢复标准工作台">
          <div className="grid grid-cols-2 gap-2">
            {ENTRY_SKINS.map(option => <button type="button" key={option.value} aria-pressed={skin === option.value}
              onClick={() => setSkin(option.value)} className="p-3 rounded-lg text-left border"
              style={{ background: skin === option.value ? 'var(--bg-card-hover)' : 'var(--nested-block-bg)', borderColor: skin === option.value ? 'var(--accent-primary)' : 'var(--nested-block-border)' }}>
              <strong className="block text-sm text-token-primary">{option.label}</strong>
              <span className="block mt-1 text-xs text-token-muted">{option.description}</span>
            </button>)}
          </div>
        </SettingSection>
        {/* 外观：深色 / 浅色（全局生效，与首页移动端切换同一偏好） */}
        <SettingSection
          icon={<Sun size={14} />}
          title="外观"
          description="白天、黑夜，或跟随系统，全站生效"
        >
          <div className="grid grid-cols-3 gap-2">
            {APPEARANCE_OPTIONS.map((option) => {
              const isActive = appearance === option.value;
              const OptionIcon = option.icon;
              return (
                <button
                  type="button"
                  key={option.value}
                  onClick={(event) => {
                    if (isActive) return;
                    transitionThemeMode({
                      mode: option.value,
                      pathname: window.location.pathname,
                      origin: event,
                      commit: setAppearance,
                    });
                  }}
                  className="p-3 rounded-lg transition-all text-left"
                  style={{
                    background: isActive
                      ? 'rgba(99, 102, 241, 0.15)'
                      : 'var(--nested-block-bg)',
                    border: `1px solid ${isActive ? 'rgba(99, 102, 241, 0.4)' : 'var(--nested-block-border)'}`,
                  }}
                >
                  <div className={`flex items-center gap-1.5 text-xs font-medium ${isActive ? 'text-token-accent' : 'text-token-primary'}`}>
                    <OptionIcon size={14} />
                    {option.label}
                  </div>
                  <div className="mt-0.5 text-xs text-token-muted">
                    {option.description}
                  </div>
                </button>
              );
            })}
          </div>
        </SettingSection>

        {/* 界面材质：素色 / 液态玻璃（系统级统一调配，一处切换全站跟随） */}
        <SettingSection
          icon={<Square size={14} />}
          title="界面材质"
          description="素色实底或液态玻璃，一处切换全站生效"
        >
          <div className="grid grid-cols-2 gap-2">
            {MATERIAL_OPTIONS.map((option) => {
              const isActive = material === option.value;
              return (
                <button
                  key={option.value}
                  // 选玻璃 = 明确要完整华丽效果：顺手清掉隐藏的 performanceMode='performance'
                  // 存量值（后端旧默认，会静音 aurora/压动画让玻璃发闷，且已无 UI 可改——Codex P2）
                  onClick={() => setConfig(option.value === 'glass'
                    ? { material: 'glass', performanceMode: 'quality' }
                    : { material: option.value as MaterialMode })}
                  className="p-3 rounded-lg transition-all text-left"
                  style={{
                    background: isActive
                      ? 'rgba(99, 102, 241, 0.15)'
                      : 'var(--nested-block-bg)',
                    border: `1px solid ${isActive ? 'rgba(99, 102, 241, 0.4)' : 'var(--nested-block-border)'}`,
                  }}
                >
                  <div className={`text-xs font-medium ${isActive ? 'text-token-accent' : 'text-token-primary'}`}>
                    {option.label}
                  </div>
                  <div className="mt-0.5 text-xs text-token-muted">
                    {option.description}
                  </div>
                </button>
              );
            })}
          </div>
        </SettingSection>
      </div>
    </div>
  );
}

/** 设置项区块组件 */
function SettingSection({
  icon,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="flex items-center gap-2 mb-3">
        <span className="text-token-accent">{icon}</span>
        <div>
          <div className="text-sm font-medium text-token-primary">
            {title}
          </div>
          <div className="text-xs text-token-muted">
            {description}
          </div>
        </div>
      </div>
      {children}
    </div>
  );
}
