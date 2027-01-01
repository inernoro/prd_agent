// 提示词策略（A3 纯平精密布局）：给单个 appCaller 的 chat / vision 请求补上固定的开场与收尾要求。
//
// 跨模块契约：prd-api 的 GatewayDataDomainGuardTests 按字面量断言本文件三处用户可见文案——
// 当前版本行的模板字符计数、预览标签的生效字符计数、折叠块里那句日志只写元数据的口径。
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { rollbackPromptPolicy, getPromptPolicy, previewPromptPolicy, savePromptPolicy } from '@/lib/api';
import type { PromptPolicyData, PromptPolicyDraft, PromptPolicyPreview, PromptPolicyVersion } from '@/lib/types';
import { useAuth } from '@/lib/auth';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { PageHead } from '@/components/a3/kit';
import { CardsSkeleton, InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import { Spinner } from '@/components/ui';
import { DetailsBlock, HelpPopover, Prose, TutorialLink } from '@/components/PageShell';
import { callerWorkspaceReturnHref } from '@/lib/appCallerDefaultModel';
import { formatPlatformTime } from '@/lib/platformTime';
import { mutationOutcomeUnknown } from '@/lib/mutationOutcome';
import { useDialogs } from '@/components/ConfirmDialog';
import '@/components/a3/proactive.css';

// Both endpoints reject these before inserting a new version; duplicate-version CAS is also a no-write rejection.
const POLICY_WRITE_REJECTED = ['INVALID_INPUT', 'NOT_FOUND', 'PROMPT_POLICY_VERSION_CONFLICT'] as const;

const VARIABLES = ['tenantId', 'teamId', 'appCallerCode', 'requestType', 'sourceSystem'];
const emptyDraft: PromptPolicyDraft = {
  expectedVersion: 0,
  systemPromptPrefix: '',
  systemPromptSuffix: '',
  enabled: true,
  allowedVariables: [],
  maxChars: 8000,
};

export function PromptPolicyPage() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  let tenantId: string | undefined;
  try {
    tenantId = useAuth().tenant?.id;
  } catch {
    tenantId = undefined;
  }
  const cacheKey = `prompt-policy:${tenantId ?? 'default'}:${id}`;

  const currentId = useRef(id);
  currentId.current = id;
  const loadSerial = useRef(0);
  const operationSerial = useRef(0);
  const busyRef = useRef(false);
  const { confirm } = useDialogs();

  const [initialCache] = useState<PromptPolicyData | null>(
    () => readViewCache<PromptPolicyData>(cacheKey)?.value ?? null,
  );
  const [data, setData] = useState<PromptPolicyData | null>(initialCache);
  const [draft, setDraft] = useState<PromptPolicyDraft>(() =>
    initialCache ? policyDraft(initialCache.current) : emptyDraft,
  );
  const [sample, setSample] = useState('你是一个可靠的助手。');
  const [previewRecord, setPreview] = useState<{ input: string; result: PromptPolicyPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<'ok' | 'info'>('ok');
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [reading, setReading] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [needsReconcile, setNeedsReconcile] = useState(false);

  const previewInput = JSON.stringify([id, draft, sample]);
  const preview = previewRecord?.input === previewInput ? previewRecord.result : null;
  const dirty = data ? contentKey(draft) !== contentKey(policyDraft(data.current)) : false;

  function begin(mode: 'write' | 'preview') {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setWriting(mode === 'write');
    setPreviewing(mode === 'preview');
    setError(null);
    setNotice(null);
    return ++operationSerial.current;
  }

  function adoptVersion(version: PromptPolicyVersion) {
    setData((previous) => {
      if (!previous) return previous;
      const next: PromptPolicyData = {
        ...previous,
        current: version,
        versions: [version, ...previous.versions.filter((item) => item.id !== version.id)],
      };
      writeViewCache(cacheKey, next);
      return next;
    });
    setDraft(policyDraft(version));
    setPreview(null);
    setConflict(false);
    setNeedsReconcile(false);
  }

  function finish(operation: number) {
    if (operation !== operationSerial.current) return;
    busyRef.current = false;
    setBusy(false);
    setWriting(false);
    setPreviewing(false);
  }

  const load = async () => {
    if (id !== currentId.current) return;
    const serial = ++loadSerial.current;
    setReading(true);
    setError(null);
    try {
      const res = await getPromptPolicy(id);
      if (serial !== loadSerial.current || id !== currentId.current) return;
      if (!res.success) {
        setError(res.error?.message || '加载失败');
        return;
      }
      setData(res.data);
      writeViewCache(cacheKey, res.data);
      setDraft(policyDraft(res.data.current));
      setPreview(null);
      setConflict(false);
      setNeedsReconcile(false);
    } catch {
      if (serial === loadSerial.current) setError('提示词策略读取失败，请重新读取。');
    } finally {
      if (serial === loadSerial.current) setReading(false);
    }
  };

  useEffect(() => {
    operationSerial.current++;
    busyRef.current = false;
    setBusy(false);
    setWriting(false);
    setPreviewing(false);
    const cached = readViewCache<PromptPolicyData>(cacheKey)?.value ?? null;
    setData(cached);
    setDraft(cached ? policyDraft(cached.current) : emptyDraft);
    setPreview(null);
    setNotice(null);
    setConflict(false);
    setNeedsReconcile(false);
    void load();
    return () => {
      loadSerial.current++;
      operationSerial.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, cacheKey]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const runPreview = async () => {
    const operation = begin('preview');
    if (operation === null) return;
    const input = previewInput;
    try {
      const res = await previewPromptPolicy(id, { ...draft, sampleSystemPrompt: sample });
      if (operation !== operationSerial.current) return;
      if (!res.success) {
        setError(res.error?.message || '预览失败');
        return;
      }
      setPreview({ input, result: res.data });
    } catch {
      if (operation === operationSerial.current) setError('预览未完成，请重试。');
    } finally {
      finish(operation);
    }
  };

  const save = async () => {
    if (needsReconcile || conflict) return;
    const operation = begin('write');
    if (operation === null) return;
    try {
      const res = await savePromptPolicy(id, draft);
      if (operation !== operationSerial.current) return;
      if (!res.success) {
        const versionConflict = res.error?.code === 'PROMPT_POLICY_VERSION_CONFLICT';
        const unknown = mutationOutcomeUnknown(res.error?.code, POLICY_WRITE_REJECTED);
        setConflict(versionConflict);
        setNeedsReconcile(unknown);
        setError(
          unknown
            ? '保存结果未确认，可能已生效；本地草稿已保留，请先核对服务端版本。'
            : versionConflict
              ? '服务端版本已变更，本地草稿已保留。请读取最新版本后再编辑。'
              : res.error?.message || '保存请求被拒绝',
        );
        return;
      }
      adoptVersion(res.data);
      setNoticeTone('ok');
      setNotice(`已保存版本 v${res.data.version}`);
      await load();
    } catch {
      if (operation === operationSerial.current) {
        setNeedsReconcile(true);
        setError('保存结果未知，草稿已保留，请核对服务端版本。');
      }
    } finally {
      finish(operation);
    }
  };

  const rollback = async (targetVersion: number) => {
    if (!data?.current || needsReconcile || conflict) return;
    const operation = begin('write');
    if (operation === null) return;
    try {
      if (
        !(await confirm({
          title: `回滚到 v${targetVersion}？`,
          description: `系统会创建新版本，不覆盖历史。${dirty ? '当前未保存草稿会被替换。' : ''}`,
          confirmLabel: '回滚',
        }))
      ) {
        return;
      }
      if (operation !== operationSerial.current) return;
      const res = await rollbackPromptPolicy(id, data.current.version, targetVersion);
      if (operation !== operationSerial.current) return;
      if (!res.success) {
        const versionConflict = res.error?.code === 'PROMPT_POLICY_VERSION_CONFLICT';
        const unknown = mutationOutcomeUnknown(res.error?.code, POLICY_WRITE_REJECTED);
        setConflict(versionConflict);
        setNeedsReconcile(unknown);
        setError(
          unknown
            ? '回滚结果未确认，可能已生效；本地草稿已保留，请先核对服务端版本。'
            : versionConflict
              ? '服务端版本已变更，本地草稿已保留。请读取最新版本后再编辑。'
              : res.error?.message || '回滚请求被拒绝',
        );
        return;
      }
      adoptVersion(res.data);
      setNoticeTone('ok');
      setNotice(`已从 v${targetVersion} 创建 v${res.data.version}`);
      await load();
    } catch {
      if (operation === operationSerial.current) {
        setNeedsReconcile(true);
        setError('回滚结果未知，草稿已保留，请核对服务端版本。');
      }
    } finally {
      finish(operation);
    }
  };

  const reconcile = async () => {
    const operation = begin('write');
    if (operation === null) return;
    try {
      const res = await getPromptPolicy(id);
      if (operation !== operationSerial.current) return;
      if (!res.success) {
        setError(res.error?.message || '版本核对失败');
        return;
      }
      setData(res.data);
      writeViewCache(cacheKey, res.data);
      setNeedsReconcile(false);
      if (contentKey(draft) === contentKey(policyDraft(res.data.current))) {
        setDraft(policyDraft(res.data.current));
        setConflict(false);
        setNoticeTone('info');
        setNotice(`当前服务端 v${res.data.current?.version || 0} 内容与草稿一致`);
      } else {
        const changed = (res.data.current?.version || 0) !== draft.expectedVersion;
        setConflict(changed);
        if (changed) {
          setError('服务端版本已变更，本地草稿保留；复制需要的内容后可丢弃草稿读取最新。');
        } else {
          setNoticeTone('info');
          setNotice('已核对当前版本，草稿尚未保存，可以继续编辑或保存。');
        }
      }
    } catch {
      if (operation === operationSerial.current) setError('版本核对未完成，草稿仍保留。');
    } finally {
      finish(operation);
    }
  };

  const returnHref = data
    ? callerWorkspaceReturnHref(data.appCallerCode, data.requestType, params.get('callerReturn') || '')
    : '/app-callers';

  return (
    <div className="a3-page" data-a3="prompt-policy-page" data-ready="true">
      <PageHead
        title="提示词策略"
        meta={data ? (
          <>
            <span><code className="a3-code">{data.appCallerCode}</code></span>
            <span>请求类型 <b>{data.requestType}</b></span>
            <span>
              {data.current ? (
                <>
                  {needsReconcile || conflict ? '上次读取' : '当前'} <b>v{data.current.version}</b>
                  {needsReconcile || conflict ? ' · 当前待核' : ''}
                </>
              ) : needsReconcile || conflict ? (
                '上次读取：尚未创建 · 当前待核'
              ) : (
                '尚未创建'
              )}
            </span>
            {dirty ? <span><span className="a3-tag is-warn" role="status">有未保存更改</span></span> : null}
            {reading ? <InlineRefreshBadge label="正在读取最新版本" /> : null}
          </>
        ) : (
          <span>为当前调用方的这个请求类型补上固定的开场与收尾要求</span>
        )}
        actions={(
          <>
            <Link className="a3-btn is-ghost" to={returnHref}>
              <ArrowLeft size={14} aria-hidden="true" />
              返回调用方
            </Link>
            {data ? (
              <>
                <button
                  type="button"
                  className="a3-btn"
                  disabled={busy || reading}
                  onClick={() => void runPreview()}
                >
                  {previewing ? <Spinner size={13} /> : null}
                  预览
                </button>
                <button
                  type="button"
                  className="a3-btn is-primary"
                  disabled={busy || reading || needsReconcile || conflict}
                  onClick={() => void save()}
                >
                  {writing ? <Spinner size={13} /> : null}
                  保存新版本
                </button>
              </>
            ) : null}
          </>
        )}
      />

      {error || needsReconcile || conflict ? (
        <div className="a3-notice is-err" role="alert" style={{ flexWrap: 'wrap' }}>
          <span className="a3-grow">
            {error || (needsReconcile ? '保存结果待核对，本地草稿保留。' : '服务端版本已变更，本地草稿保留。')}
          </span>
          {!data ? (
            <button type="button" className="a3-btn is-sm" onClick={() => void load()}>
              重新读取
            </button>
          ) : null}
          {needsReconcile ? (
            <button
              type="button"
              className="a3-btn is-sm"
              disabled={busy || reading}
              onClick={() => void reconcile()}
            >
              核对服务端版本（保留草稿）
            </button>
          ) : null}
          {conflict ? (
            <button
              type="button"
              className="a3-btn is-sm"
              disabled={busy || reading}
              onClick={() => void load()}
            >
              丢弃本地草稿并读取最新
            </button>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div className={`a3-notice ${noticeTone === 'ok' ? 'is-ok' : 'is-neutral'}`} role="status">
          <span className="a3-grow">{notice}</span>
        </div>
      ) : null}

      {!data ? (
        error ? null : <CardsSkeleton count={3} a3 label="正在加载提示词策略" />
      ) : (
        <div className="pg-wrap">
          <section className="a3-sec" style={{ paddingTop: 0 }}>
            <div className="pg-col-head">
              <h2>策略正文</h2>
              <div className="pg-col-head-end">
                <span className="a3-small a3-t2 a3-num">
                  {needsReconcile || conflict ? '上次读取 · ' : ''}
                  {data.current
                    ? `v${data.current.version} · ${data.current.policyHash.slice(0, 12)} · ${data.current.policyChars} 个模板字符`
                    : '尚未创建'}
                  {needsReconcile || conflict ? ' · 当前待核' : ''}
                </span>
                <label style={checkStyle}>
                  <input
                    type="checkbox"
                    className="a3-cb"
                    disabled={writing || reading}
                    checked={draft.enabled}
                    onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                  />
                  启用
                </label>
              </div>
            </div>

            <div className="lg-prompt-policy-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <TextArea
                disabled={writing || reading}
                label="固定开场要求（System Prompt 前缀）"
                value={draft.systemPromptPrefix}
                onChange={(value) => setDraft({ ...draft, systemPromptPrefix: value })}
              />
              <TextArea
                disabled={writing || reading}
                label="固定收尾要求（System Prompt 后缀）"
                value={draft.systemPromptSuffix}
                onChange={(value) => setDraft({ ...draft, systemPromptSuffix: value })}
              />
            </div>

            <div style={{ marginTop: 16, display: 'grid', gap: 8 }}>
              <div className="a3-small a3-t2" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                <span>可替换信息</span>
                <HelpPopover label="可替换信息">
                  只勾选策略正文里实际写到的项。勾选后，Gateway 在合并时把 <code>{'{{变量名}}'}</code> 换成本次请求的真实值；
                  没勾选的变量不参与替换。
                </HelpPopover>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                {VARIABLES.map((name) => (
                  <label key={name} style={checkStyle}>
                    <input
                      type="checkbox"
                      className="a3-cb"
                      disabled={writing || reading}
                      checked={draft.allowedVariables.includes(name)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          allowedVariables: e.target.checked
                            ? [...draft.allowedVariables, name]
                            : draft.allowedVariables.filter((x) => x !== name),
                        })
                      }
                    />
                    <code className="a3-code">{`{{${name}}}`}</code>
                  </label>
                ))}
              </div>
            </div>

            <div style={{ marginTop: 16, maxWidth: 260 }}>
              <label className="a3-field">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  策略字符上限
                  <HelpPopover label="策略字符上限">
                    版本历史里的模板字符数的是策略正文本身，不含变量替换后的长度；预览会另外显示本次真正生效的字符数。
                    两个数字通常不相等，用了变量就以预览为准。
                  </HelpPopover>
                </span>
                <input
                  className="a3-input"
                  disabled={writing || reading}
                  type="number"
                  min={1}
                  max={20000}
                  value={draft.maxChars}
                  onChange={(e) => setDraft({ ...draft, maxChars: Number(e.target.value) })}
                />
              </label>
            </div>
          </section>

          <section className="a3-sec">
            <div className="pg-col-head">
              <h2>预览</h2>
            </div>
            <TextArea
              disabled={writing || reading}
              label="示例请求 system prompt"
              value={sample}
              onChange={setSample}
            />
            {preview ? (
              <div style={{ marginTop: 12 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <span className="a3-tag is-acc a3-num">{preview.policyChars} 个本次生效字符</span>
                  <span className="a3-tag is-acc a3-num">{preview.mergedChars} 个合并后字符</span>
                  <span className="a3-tag a3-code">hash {preview.policyHash.slice(0, 12)}</span>
                </div>
                <pre style={preStyle}>{preview.mergedSystemPrompt || '空 system prompt'}</pre>
              </div>
            ) : (
              <Prose style={{ marginTop: 10 }}>改完草稿点预览；预览不保存、不调用付费模型。</Prose>
            )}
          </section>

          <section className="a3-sec">
            <div className="pg-col-head">
              <h2>版本历史</h2>
              <span className="a3-small a3-t2" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                回滚
                <HelpPopover label="回滚" align="end">
                  回滚不会改写旧记录，而是以所选版本为内容创建一个新的版本，历史因此始终可追溯。
                </HelpPopover>
              </span>
            </div>
            {data.versions.length ? (
              <div
                className="a3-table-wrap pg-table-bleed"
                role="region"
                aria-label="提示词版本历史，可横向滚动"
                tabIndex={0}
              >
                <table className="a3-table" style={{ minWidth: 620 }}>
                  <thead>
                    <tr>
                      <th style={{ width: '10%' }}>版本</th>
                      <th style={{ width: '12%' }}>状态</th>
                      <th style={{ width: '20%' }}>hash</th>
                      <th style={{ width: '14%' }}>模板字符</th>
                      <th style={{ width: '26%' }}>更新时间</th>
                      <th className="a3-r" style={{ width: '18%' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.versions.map((item) => (
                      <tr key={item.id} className="a3-row">
                        <td className="a3-num">v{item.version}</td>
                        <td>
                          <span className={item.enabled ? 'a3-tag is-ok' : 'a3-tag is-muted'}>
                            {item.enabled ? '启用' : '禁用'}
                          </span>
                        </td>
                        <td><code className="a3-code a3-t2">{item.policyHash.slice(0, 12)}</code></td>
                        <td className="a3-num">{item.policyChars}</td>
                        <td className="a3-t2 a3-num">{formatPlatformTime(item.updatedAt)}</td>
                        <td className="a3-r">
                          <button
                            type="button"
                            className="a3-btn is-sm is-ghost"
                            disabled={busy || reading || needsReconcile || conflict || item.version === data.current?.version}
                            onClick={() => void rollback(item.version)}
                          >
                            回滚到 v{item.version}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Prose>还没有版本。填好上面的开场与收尾要求，保存后这里会出现第一条记录。</Prose>
            )}
          </section>

          <section className="a3-sec">
            <DetailsBlock title="工作原理：策略怎么合并进请求">
              <Prose>
                它像贴在这个 appCaller 门口的一张工作说明。每次 chat 或 vision 请求进来时，Gateway 自动把“固定开场要求”
                放在业务自己的要求前面，把“固定收尾要求”放在后面，合并顺序固定为固定开场要求、请求自身 system prompt、
                固定收尾要求。首版只应用 chat/vision；raw、图片生成、视频和 ASR 不注入。
              </Prose>
              <Prose>
                策略正文不会写入请求日志；日志只记录策略 id、版本和 hash，便于确认当时用了哪一版。
              </Prose>
              <TutorialLink chapter="daily-02-routing-and-protocols">查看教程：PromptPolicy 策略与协议转接</TutorialLink>
            </DetailsBlock>
          </section>
        </div>
      )}
    </div>
  );
}

function policyDraft(current?: PromptPolicyVersion | null): PromptPolicyDraft {
  return current
    ? {
        expectedVersion: current.version,
        systemPromptPrefix: current.systemPromptPrefix,
        systemPromptSuffix: current.systemPromptSuffix,
        enabled: current.enabled,
        allowedVariables: current.allowedVariables,
        maxChars: current.maxChars,
      }
    : { ...emptyDraft, allowedVariables: [] };
}

function contentKey(draft: PromptPolicyDraft) {
  return JSON.stringify({ ...draft, expectedVersion: 0 });
}

function TextArea({
  label: text,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="a3-field">
      <span>{text}</span>
      <textarea
        className="a3-input"
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={6}
        style={{ height: 'auto', padding: 10, resize: 'vertical', lineHeight: 'var(--lh-body)' }}
      />
    </label>
  );
}

const checkStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  color: 'var(--text-secondary)',
  fontSize: 'var(--fs-secondary)',
  cursor: 'pointer',
};

const preStyle: React.CSSProperties = {
  margin: '10px 0 0',
  padding: 12,
  borderRadius: 'var(--radius)',
  border: '1px solid var(--a3-line-soft)',
  background: 'var(--bg-page)',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  color: 'var(--text-primary)',
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--fs-secondary)',
  lineHeight: 'var(--lh-body)',
};
