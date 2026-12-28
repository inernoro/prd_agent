// 账号与安全。
//
// 补的是一处断头：MAP 一键登录会自动建网关账号，用户名是 map-{hash}、口令是建号时随机生成的，
// 两个值没人知道；而控制台既不显示登录名，也没有任何入口能设置口令。于是「网关明明有口令，
// 却登不进去，也改不了」。这一页把三件事同时给出来：我的登录名是什么、有没有可用的口令、
// 在哪里设置它。判定（要不要旧口令、登录名合法性）由后端 LocalPasswordPolicy 单点权威，
// 这里只渲染它给的结论，不在前端复写一份。
import { useCallback, useEffect, useState } from 'react';
import { Check, KeyRound, UserRound } from 'lucide-react';
import { isPasswordChangeUncertain } from '@/lib/passwordRecovery';
import { resolveMapHomeHref } from '@/lib/mapNavigation';
import { getAccountProfile } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { AccountProfile } from '@/lib/types';
import { Button, Card, Chip, InlineAlert, SectionLoader } from '@/components/ui';
import { DetailsBlock, FormGrid, PageBody, PageHeader, PageShell } from '@/components/PageShell';
import { CARD_BODY, GAP } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, HINT_TEXT, MONO_META, SECTION_TITLE } from '@/lib/typography';

export function AccountSecurityPage() {
  const { changePassword, logout } = useAuth();
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [username, setUsername] = useState('');
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [done, setDone] = useState(false);
  // 口令改成功了、但会话在这中间到期：既不是失败也不是普通成功，单独一种终态。
  const [reloginNotice, setReloginNotice] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    const res = await getAccountProfile().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '读取账号信息失败' } }));
    if (res.success && res.data) {
      setProfile(res.data);
      // 预填 MAP 登录名：一键登录进来的人不该被迫再想一个名字。
      // 那个名字被别人占了就留空，让下面的提示说清原因，而不是填上去等他撞一次。
      const suggested = res.data.suggestedUsernameTaken ? '' : (res.data.suggestedUsername ?? '');
      // 有可用建议就用建议，不论当前名字是不是自动生成的。
      // 上一版只在 usernameIsGenerated 时才用建议，于是「MAP 改过名的老账号」
      // 看到的是旧名字：页面说 MAP 名已经填好了，显示的却是旧值，原样提交等于没改
      // （Codex PR #1364 P2）。我上一轮只放开了输入框的显示条件，没跟着改预填的值——
      // 同一个洞的另一半。
      // 没有建议时：自动生成的名字不预填（逼用户取一个记得住的），
      // 用户自己取过的名字照常回填。
      setUsername(suggested || (res.data.usernameIsGenerated ? '' : res.data.username));
      setLoadError(null);
    } else {
      setLoadError(res.error?.message || '读取账号信息失败');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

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
      res = await changePassword({ oldPassword: needsOld ? oldPassword : undefined, newPassword, username: trimmed && trimmed !== profile.username ? trimmed : undefined });
    } catch { res = { success: false, data: null, error: { code: 'NETWORK_ERROR', message: '口令修改响应读取中断' } }; }
    finally { setSubmitting(false); }
    if (!res.success) {
      if (isPasswordChangeUncertain(res.error?.code)) setOutcomeUnknown(true);
      else setError(res.error?.message || '设置被拒绝');
      return;
    }

    // 后端把「改成功了但会话到期」回成 success + requiresRelogin，
    // 因为报失败会让用户拿着**已经作废的旧口令**反复重试。这里要如实转述这件事，
    // 而且不能再调 load()——会话已经没了，那一发必然 401，反而把成功盖成一个错误。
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

  if (loadError) {
    return (
      <PageShell>
        <PageHeader title="账号与安全" />
        <PageBody><InlineAlert tone="error">{loadError} <Button variant="ghost" onClick={() => void load()}>重新读取账号</Button></InlineAlert></PageBody>
      </PageShell>
    );
  }
  if (!profile) {
    return (
      <PageShell>
        <PageHeader title="账号与安全" />
        <PageBody><SectionLoader text="读取账号信息" /></PageBody>
      </PageShell>
    );
  }

  const federated = !!profile.identityProvider;

  return (
    <PageShell>
      <PageHeader
        title="账号与安全"
        subtitle="管理你在模型网关的登录名与口令。"
        summary={
          <>
            {profile.tenant?.name ?? '当前租户'} · {profile.tenant?.role ?? 'member'} ·{' '}
            {federated ? 'MAP 一键登录' : '独立口令账号'}
          </>
        }
      />
      <PageBody>
        {/* 设置类页面统一：卡片贴边全宽，字段列宽交给 FormGrid（与服务网关设置同一形态）。 */}
        <div style={{ display: 'grid', gap: GAP.section }}>
          <Card style={CARD_BODY}>
            <div style={{ ...SECTION_TITLE, display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <UserRound size={15} />登录凭据
            </div>
            <div style={{ display: 'grid', gap: GAP.normal }}>
              <Row label="登录名">
                <span style={MONO_META}>{profile.username}</span>{outcomeUnknown || reloginNotice ? <small style={HINT_TEXT}>上次读取</small> : null}
                {profile.usernameIsGenerated ? <Chip label="自动生成" color="var(--warn)" bg="var(--warn-bg)" /> : null}
              </Row>
              <Row label="口令登录">
                {submitting ? <Chip label="正在更新" color="var(--warn)" bg="var(--warn-bg)" /> : outcomeUnknown ? <Chip label="更新待核实" color="var(--warn)" bg="var(--warn-bg)" /> : reloginNotice ? <Chip label="已更新，需重新登录" color="var(--ok)" bg="var(--ok-bg)" /> : profile.hasLocalPassword || done
                  ? <Chip label="可用" color="var(--ok)" bg="var(--ok-bg)" />
                  : <Chip label="尚未设置" color="var(--warn)" bg="var(--warn-bg)" />}
              </Row>
            </div>
            {profile.hasLocalPassword || submitting || outcomeUnknown || reloginNotice || done ? null : (
              <p style={{ ...HINT_TEXT, marginTop: 10 }}>
                这个账号由一键登录自动创建，口令是随机生成的，因此现在只能从 MAP 进入。在下方设置口令后即可直接登录网关。
              </p>
            )}
          </Card>

          <Card style={CARD_BODY}>
            <div style={{ ...SECTION_TITLE, display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <KeyRound size={15} />{profile.hasLocalPassword ? '修改口令' : '设置口令'}
            </div>
            <form onSubmit={submit} style={{ display: 'grid', gap: GAP.section }}>
              <fieldset disabled={submitting || outcomeUnknown || reloginNotice} style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}>
              <FormGrid>
                {/* 有建议登录名时也要放出这个输入框：MAP 那边改了名的老联邦账号
                    usernameIsGenerated 是 false（自动改名只认 map-... 那种生成名），
                    照原条件会把输入框连同建议一起藏掉，用户守着旧网关用户名却没有任何
                    入口改成新的 MAP 名（Codex PR #1363 P2）。
                    suggestedUsername 只在「与当前用户名不同」时才由后端下发，
                    所以这一条不会平白多出一个输入框。 */}
                {profile.usernameIsGenerated || !federated || !!profile.suggestedUsername ? (
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={FIELD_LABEL}>登录名</span>
                    <input
                      style={FIELD_INPUT}
                      value={username}
                      autoComplete="username"
                      placeholder="小写字母、数字、点、下划线、连字符"
                      onChange={(e) => { setUsername(e.target.value); setDone(false); }}
                    />
                    {profile.suggestedUsernameTaken && profile.suggestedUsername ? (
                      <span style={{ ...HINT_TEXT, color: 'var(--warn)' }}>
                        你的 MAP 登录名「{profile.suggestedUsername}」已被网关上的其他账号占用，请另取一个。
                      </span>
                    ) : profile.suggestedUsername ? (
                      <span style={HINT_TEXT}>已按你的 MAP 登录名填好，保持一致更好记。</span>
                    ) : null}
                  </label>
                ) : null}
                {needsOld ? (
                  <label style={{ display: 'grid', gap: 4 }}>
                    <span style={FIELD_LABEL}>当前口令</span>
                    <input
                      style={FIELD_INPUT}
                      type="password"
                      autoComplete="current-password"
                      value={oldPassword}
                      onChange={(e) => { setOldPassword(e.target.value); setDone(false); }}
                    />
                  </label>
                ) : null}
                <label style={{ display: 'grid', gap: 4 }}>
                  <span style={FIELD_LABEL}>新口令</span>
                  <input
                    style={FIELD_INPUT}
                    type="password"
                    autoComplete="new-password"
                    placeholder={`至少 ${minLength} 位`}
                    value={newPassword}
                    onChange={(e) => { setNewPassword(e.target.value); setDone(false); }}
                  />
                </label>
                <label style={{ display: 'grid', gap: 4 }}>
                  <span style={FIELD_LABEL}>确认新口令</span>
                  <input
                    style={FIELD_INPUT}
                    type="password"
                    autoComplete="new-password"
                    value={confirm}
                    onChange={(e) => { setConfirm(e.target.value); setDone(false); }}
                  />
                </label>
              </FormGrid>
              </fieldset>

              {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
              {reloginNotice ? (
                <InlineAlert tone="ok">
                  <Check size={14} style={{ verticalAlign: -2 }} /> 口令已修改成功。原会话已到期，请重新登录后使用新口令。
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    style={{ marginLeft: 8 }}
                    onClick={() => logout()}
                  >
                    去登录
                  </Button>
                </InlineAlert>
              ) : null}
              {outcomeUnknown ? <InlineAlert tone="error">修改结果未确认，可能已生效。请用本次设置的登录名和新口令重新登录核实，勿重复提交。<Button type="button" variant="ghost" onClick={logout}>重新登录核实</Button>{federated ? <a href={resolveMapHomeHref()}>从 MAP 重新进入恢复</a> : null}</InlineAlert> : null}
              {done && !error && !reloginNotice && !outcomeUnknown ? (
                <InlineAlert tone="ok">
                  <Check size={14} style={{ verticalAlign: -2 }} /> 已生效，下次可用「{profile.username}」直接登录网关。
                </InlineAlert>
              ) : null}

              <div>
                <Button type="submit" variant="primary" size="sm" disabled={submitting || outcomeUnknown || reloginNotice}>
                  {submitting ? '提交中…' : profile.hasLocalPassword ? '保存' : '设置口令'}
                </Button>
              </div>
            </form>

            <DetailsBlock title="口令与一键登录的关系">
              <p>
                网关是独立账号体系，口令只对网关有效，与 MAP 的口令互不影响。设置之后两条路都能进：
                从 MAP 一键登录，或在网关登录页直接输入登录名与口令。
              </p>
              <p>
                口令修改后其他设备上的会话立即失效，需要重新登录。忘记口令时不必找人重置：
                从 MAP 一键登录回到这里，直接设新的即可——那次跳转本身已经证明了你的身份。
              </p>
            </DetailsBlock>
          </Card>
        </div>
      </PageBody>
    </PageShell>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <span style={{ ...FIELD_LABEL, minWidth: 72 }}>{label}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>{children}</span>
    </div>
  );
}
