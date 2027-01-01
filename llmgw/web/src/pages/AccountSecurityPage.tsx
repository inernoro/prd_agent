// 账号与安全（A3 纯平单列 520px 表单）。
//
// 集中展示登录名、本地口令状态与口令设置入口；判定规则由后端 LocalPasswordPolicy 单点权威。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, KeyRound, UserRound } from 'lucide-react';
import { isPasswordChangeUncertain } from '@/lib/passwordRecovery';
import { resolveMapHomeHref } from '@/lib/mapNavigation';
import { getAccountProfile } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import type { AccountProfile } from '@/lib/types';
import { PageHead } from '@/components/a3/kit';
import { CardsSkeleton, InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import { HelpPopover } from '@/components/PageShell';
import '@/components/a3/proactive.css';

function initialUsernameFromProfile(p: AccountProfile | null): string {
  if (!p) return '';
  const suggested = p.suggestedUsernameTaken ? '' : (p.suggestedUsername ?? '');
  return suggested || (p.usernameIsGenerated ? '' : p.username);
}

export function AccountSecurityPage() {
  const { user, changePassword, logout } = useAuth();
  const cacheKey = `account-profile:${user?.username ?? 'me'}`;
  const [initialCache] = useState<AccountProfile | null>(
    () => readViewCache<AccountProfile>(cacheKey)?.value ?? null,
  );
  const [profile, setProfile] = useState<AccountProfile | null>(initialCache);
  const [reading, setReading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const [username, setUsername] = useState<string>(() => initialUsernameFromProfile(initialCache));
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [done, setDone] = useState(false);
  const [reloginNotice, setReloginNotice] = useState(false);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setReading(true);
    setLoadError(null);
    const res = await getAccountProfile().catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '读取账号信息失败' },
    }));
    if (loadSeq.current !== seq) return;
    setReading(false);
    if (res.success && res.data) {
      setProfile(res.data);
      writeViewCache(cacheKey, res.data);
      setUsername(initialUsernameFromProfile(res.data));
      setLoadError(null);
    } else if (!profile) {
      setLoadError(res.error?.message || '读取账号信息失败');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);

  useEffect(() => {
    void load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  const minLength = profile?.minPasswordLength ?? 12;
  const needsOld = profile?.requiresOldPassword === true;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || outcomeUnknown || reloginNotice || submitting) return;
    if (needsOld && !oldPassword) return setError('请填写当前口令');
    if (newPassword.length < minLength) return setError(`新口令至少 ${minLength} 位`);
    if (newPassword !== confirm) return setError('两次输入的新口令不一致');
    if (profile.usernameIsGenerated && !username.trim()) return setError('请先设置一个记得住的登录名');

    setSubmitting(true);
    setError(null);
    const trimmed = username.trim();
    let res: Awaited<ReturnType<typeof changePassword>>;
    try {
      res = await changePassword({
        oldPassword: needsOld ? oldPassword : undefined,
        newPassword,
        username: trimmed && trimmed !== profile.username ? trimmed : undefined,
      });
    } catch {
      res = { success: false, data: null, error: { code: 'NETWORK_ERROR', message: '口令修改响应读取中断' } };
    } finally {
      setSubmitting(false);
    }
    if (!res.success) {
      if (isPasswordChangeUncertain(res.error?.code)) setOutcomeUnknown(true);
      else setError(res.error?.message || '设置被拒绝');
      return;
    }

    if (res.data?.requiresRelogin) {
      setOldPassword('');
      setNewPassword('');
      setConfirm('');
      setReloginNotice(true);
      return;
    }

    setOldPassword('');
    setNewPassword('');
    setConfirm('');
    setDone(true);
    await load();
  };

  if (loadError && !profile) {
    return (
      <div className="a3-page" data-a3="account-security-page" data-ready="true">
        <PageHead title="账号与安全" />
        <div className="a3-notice is-err" role="alert">
          <span className="a3-grow">{loadError}</span>
          <button type="button" className="a3-btn is-sm" onClick={() => void load()}>
            重新读取账号
          </button>
        </div>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="a3-page" data-a3="account-security-page" data-ready="true">
        <PageHead title="账号与安全" meta={<span>管理你在模型网关的登录名与口令</span>} />
        <CardsSkeleton count={2} a3 label="读取账号信息" />
      </div>
    );
  }

  const federated = !!profile.identityProvider;

  return (
    <div className="a3-page" data-a3="account-security-page" data-ready="true">
      <PageHead
        title="账号与安全"
        meta={(
          <>
            <span>{profile.tenant?.name ?? '当前租户'}</span>
            <span>{profile.tenant?.role ?? 'member'}</span>
            <span>{federated ? 'MAP 一键登录' : '独立口令账号'}</span>
            {reading ? <InlineRefreshBadge label="正在同步账号状态" /> : null}
          </>
        )}
        actions={(
          <HelpPopover label="口令与一键登录的关系" align="end">
            <div style={{ display: 'grid', gap: 8 }}>
              <p style={{ margin: 0 }}>
                网关是独立账号体系，口令只对网关有效，与 MAP 的口令互不影响。设置之后两条路都能进：
                从 MAP 一键登录，或在网关登录页直接输入登录名与口令。
              </p>
              <p style={{ margin: 0 }}>
                口令修改后其他设备上的会话立即失效，需要重新登录。忘记口令时不必找人重置：
                从 MAP 一键登录回到这里，直接设新的即可。
              </p>
            </div>
          </HelpPopover>
        )}
      />

      <div className="pg-wrap">
        <div style={{ maxWidth: 520, display: 'flex', flexDirection: 'column' }}>
          <section className="a3-sec" style={{ paddingTop: 0 }}>
            <div className="a3-sec-h">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <UserRound size={15} aria-hidden="true" />
                登录凭据
              </h3>
            </div>
            <dl className="a3-kv">
              <dt>登录名</dt>
              <dd style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <code className="a3-code">{profile.username}</code>
                {outcomeUnknown || reloginNotice ? <span className="a3-small a3-t3">上次读取</span> : null}
                {profile.usernameIsGenerated ? <span className="a3-tag is-warn">自动生成</span> : null}
              </dd>
              <dt>口令登录</dt>
              <dd>
                {submitting ? (
                  <span className="a3-tag is-warn">正在更新</span>
                ) : outcomeUnknown ? (
                  <span className="a3-tag is-warn">更新待核实</span>
                ) : reloginNotice ? (
                  <span className="a3-tag is-ok">已更新，需重新登录</span>
                ) : profile.hasLocalPassword || done ? (
                  <span className="a3-tag is-ok">可用</span>
                ) : (
                  <span className="a3-tag is-warn">尚未设置</span>
                )}
              </dd>
            </dl>
            {profile.hasLocalPassword || submitting || outcomeUnknown || reloginNotice || done ? null : (
              <p className="a3-small a3-t2" style={{ margin: '12px 0 0' }}>
                这个账号由一键登录自动创建，口令是随机生成的，因此现在只能从 MAP 进入。在下方设置口令后即可直接登录网关。
              </p>
            )}
          </section>

          <section className="a3-sec">
            <div className="a3-sec-h">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <KeyRound size={15} aria-hidden="true" />
                {profile.hasLocalPassword ? '修改口令' : '设置口令'}
              </h3>
            </div>

            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <fieldset
                disabled={submitting || outcomeUnknown || reloginNotice}
                style={{ margin: 0, padding: 0, border: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 14 }}
              >
                {profile.usernameIsGenerated || !federated || !!profile.suggestedUsername ? (
                  <label className="a3-field">
                    <span>登录名</span>
                    <input
                      className="a3-input"
                      value={username}
                      autoComplete="username"
                      placeholder="小写字母、数字、点、下划线、连字符"
                      onChange={(e) => { setUsername(e.target.value); setDone(false); }}
                    />
                    {profile.suggestedUsernameTaken && profile.suggestedUsername ? (
                      <span className="a3-small a3-warn">
                        你的 MAP 登录名「{profile.suggestedUsername}」已被网关上的其他账号占用，请另取一个。
                      </span>
                    ) : profile.suggestedUsername ? (
                      <span className="a3-small a3-t3">已按你的 MAP 登录名填好，保持一致更好记。</span>
                    ) : null}
                  </label>
                ) : null}

                {needsOld ? (
                  <label className="a3-field">
                    <span>当前口令</span>
                    <input
                      className="a3-input"
                      type="password"
                      autoComplete="current-password"
                      value={oldPassword}
                      onChange={(e) => { setOldPassword(e.target.value); setDone(false); }}
                    />
                  </label>
                ) : null}

                <label className="a3-field">
                  <span>新口令</span>
                  <input
                    className="a3-input"
                    type="password"
                    autoComplete="new-password"
                    placeholder={`至少 ${minLength} 位`}
                    value={newPassword}
                    onChange={(e) => { setNewPassword(e.target.value); setDone(false); }}
                  />
                </label>

                <label className="a3-field">
                  <span>确认新口令</span>
                  <input
                    className="a3-input"
                    type="password"
                    autoComplete="new-password"
                    value={confirm}
                    onChange={(e) => { setConfirm(e.target.value); setDone(false); }}
                  />
                </label>
              </fieldset>

              {error ? (
                <div className="a3-notice is-err" role="alert">
                  <span className="a3-grow">{error}</span>
                </div>
              ) : null}

              {reloginNotice ? (
                <div className="a3-notice is-ok" role="status">
                  <Check size={14} aria-hidden="true" />
                  <span className="a3-grow">口令已修改成功。原会话已到期，请重新登录后使用新口令。</span>
                  <button type="button" className="a3-btn is-sm is-ghost" onClick={() => logout()}>
                    去登录
                  </button>
                </div>
              ) : null}

              {outcomeUnknown ? (
                <div className="a3-notice is-err" role="alert" style={{ flexWrap: 'wrap' }}>
                  <span className="a3-grow">
                    修改结果未确认，可能已生效。请用本次设置的登录名和新口令重新登录核实，勿重复提交。
                  </span>
                  <button type="button" className="a3-btn is-sm" onClick={logout}>
                    重新登录核实
                  </button>
                  {federated ? (
                    <a className="a3-link is-accent" href={resolveMapHomeHref()}>
                      从 MAP 重新进入恢复
                    </a>
                  ) : null}
                </div>
              ) : null}

              {done && !error && !reloginNotice && !outcomeUnknown ? (
                <div className="a3-notice is-ok" role="status">
                  <Check size={14} aria-hidden="true" />
                  <span className="a3-grow">已生效，下次可用「{profile.username}」直接登录网关。</span>
                </div>
              ) : null}

              <div>
                <button
                  type="submit"
                  className="a3-btn is-primary"
                  disabled={submitting || outcomeUnknown || reloginNotice}
                >
                  {submitting ? '提交中…' : profile.hasLocalPassword ? '保存' : '设置口令'}
                </button>
              </div>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
