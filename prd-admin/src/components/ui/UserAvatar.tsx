import { useState } from 'react';
import { DEFAULT_AVATAR_FALLBACK, resolveLegacyAvatarUrl } from '@/lib/avatar';
import { useAuthStore } from '@/stores/authStore';

interface UserAvatarProps {
  src: string;
  alt?: string;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  loading?: 'eager' | 'lazy';
  fallback?: React.ReactNode;
}

/** 当前存储 → 受信旧存储的同名头像 → 本地占位。切人时连同失败记录一起重置。 */
export function UserAvatar(props: UserAvatarProps) {
  return <AvatarSource key={props.src} {...props} />;
}

function AvatarSource({ src, alt = '', fallback, ...props }: UserAvatarProps) {
  const [failed, setFailed] = useState<string[]>([]);
  const primaryFailed = !src || failed.includes(src);
  // /authz/me 可能晚于首屏，旧源配置到达或切换后只尝试未失败过的候选。
  const legacy = useAuthStore((state) => primaryFailed ? resolveLegacyAvatarUrl(src, state) : null);
  const current = primaryFailed ? legacy && !failed.includes(legacy) ? legacy : null : src;
  if (!current && fallback != null) return <>{fallback}</>;
  return (
    <img
      {...props}
      // WebKit 的懒加载图片失败后，在同一节点只替换 src 可能不会再次发起请求。
      key={props.loading === 'lazy' ? current : undefined}
      loading={primaryFailed ? 'eager' : props.loading}
      src={current || DEFAULT_AVATAR_FALLBACK}
      alt={alt}
      data-legacy-applied={current && current === legacy ? '1' : undefined}
      data-fallback-applied={!current ? '1' : undefined}
      onError={current ? () => setFailed((previous) => previous.includes(current) ? previous : [...previous, current]) : undefined}
    />
  );
}
