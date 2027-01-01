import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  KeyRound,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { Tag } from './kit';
import { MobileBottomSheet } from './MobileBottomSheet';
import { InlineAlert, Spinner } from '@/components/ui';
import {
  executeMcpTool,
  getMcpTools,
  matchMcpIntent,
  type McpExecutionResponse,
  type McpInterceptionPayload,
  type McpMatchedPlan,
  type McpToolMeta,
} from '@/lib/platformOpsApi';
import './McpWorkbenchPanel.css';

const QUICK_MISSIONS: Array<{
  id: string;
  title: string;
  desc: string;
  prompt: string;
  icon: 'cost' | 'price' | 'failover' | 'audit' | 'key' | 'revoke';
}> = [
  { id: 'cost', title: '排查费用突增', desc: '汇总总览、高消费密钥与异常请求', prompt: '帮我排查最近费用突增的原因', icon: 'cost' },
  { id: 'price', title: '自动补齐未定价模型', desc: '扫描缺价模型并生成含币种提案', prompt: '自动采集补齐未定价模型的官方单价', icon: 'price' },
  { id: 'failover', title: '巡检防中断状态', desc: '标出单线路或未绑定公开模型', prompt: '巡检防中断容灾状态和上游健康', icon: 'failover' },
  { id: 'audit', title: '查看成员全链路审计', desc: '聚合登录、配置、MCP 与流量轨迹', prompt: '查看成员全链路审计轨迹并校验哈希链完整性', icon: 'audit' },
  { id: 'issue', title: '为团队签发限额密钥', desc: '创建带每分钟限流与 MCP 范围的密钥', prompt: '帮我为团队签发限额接入密钥', icon: 'key' },
  { id: 'revoke', title: '安全撤销风险密钥', desc: '先查列表再走高危确认卡拦截', prompt: '我要安全撤销风险密钥', icon: 'revoke' },
];

const CATEGORY_ORDER = ['总览观测', '路由与模型', '密钥与接入', '治理与预算', '审计与排障'];

function riskTag(level: string) {
  if (level === 'high_risk') return <Tag tone="err">高危需确认</Tag>;
  if (level === 'safe_write') return <Tag tone="warn">常规写入</Tag>;
  return <Tag>只读</Tag>;
}

function roleLabel(role: string): string {
  switch (role.trim().toLowerCase()) {
    case 'owner': return '所有者';
    case 'admin': return '管理员';
    case 'developer': return '开发者';
    case 'billing': return '财务';
    case 'viewer': return '只读成员';
    default: return role || '—';
  }
}

function normalizeMcpCopy(text?: string | null): string {
  if (!text) return '';
  return text
    .replace(/(?:近\s*)?24h\b/gi, '近 24 小时')
    .replace(/(?:近\s*)?7d\b/gi, '近 7 天')
    .replace(/(?:近\s*)?30d\b/gi, '近 30 天')
    .replace(/\bruntime\b/gi, '运行时');
}

function defaultArgsForTool(tool: McpToolMeta): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const props = tool.inputSchema?.properties ?? {};
  for (const key of tool.inputSchema?.required ?? []) {
    const type = props[key]?.type;
    if (type === 'integer' || type === 'number') out[key] = 60;
    else if (type === 'boolean') out[key] = false;
    else if (type === 'array') out[key] = [];
    else out[key] = '';
  }
  if (tool.name === 'gw_get_overview' && out.range === undefined) out.range = '24h';
  if (tool.name === 'gw_query_logs' && out.hours === undefined) {
    out.hours = 24;
    out.limit = 15;
  }
  if (tool.name === 'gw_verify_audit_chain' && out.limit === undefined) out.limit = 500;
  return out;
}

function missionIcon(kind: (typeof QUICK_MISSIONS)[number]['icon']) {
  switch (kind) {
    case 'cost': return <Activity size={14} />;
    case 'price': return <Sparkles size={14} />;
    case 'failover': return <ShieldCheck size={14} />;
    case 'audit': return <ShieldAlert size={14} />;
    case 'key': return <KeyRound size={14} />;
    case 'revoke': return <AlertTriangle size={14} />;
  }
}

export function McpWorkbenchPanel({
  modeSwitch,
  onSwitchToManual,
}: {
  modeSwitch?: ReactNode;
  onSwitchToManual?: () => void;
}) {
  const [tools, setTools] = useState<McpToolMeta[]>([]);
  const [role, setRole] = useState('');
  const [highRiskCount, setHighRiskCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState('');
  const [matchedPlans, setMatchedPlans] = useState<McpMatchedPlan[]>([]);

  const [selectedToolName, setSelectedToolName] = useState('');
  const [argsText, setArgsText] = useState('{}');
  const [parseError, setParseError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<McpExecutionResponse | null>(null);

  const [interception, setInterception] = useState<{
    payload: McpInterceptionPayload;
    args: Record<string, unknown>;
  } | null>(null);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 768,
  );

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const loadTools = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await getMcpTools();
    setLoading(false);
    if (!res.success || !res.data) {
      setLoadError(res.error?.message || '读取 MCP 工具目录失败');
      return;
    }
    setTools(res.data.tools);
    setRole(res.data.role);
    setHighRiskCount(res.data.highRiskCount);
    if (!selectedToolName && res.data.tools.length > 0) {
      setSelectedToolName(res.data.tools[0].name);
      setArgsText(JSON.stringify(defaultArgsForTool(res.data.tools[0]), null, 2));
    }
  }, [selectedToolName]);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  const selectedTool = useMemo(
    () => tools.find((t) => t.name === selectedToolName) ?? null,
    [tools, selectedToolName],
  );

  const grouped = useMemo(() => {
    const map = new Map<string, McpToolMeta[]>();
    for (const t of tools) {
      const list = map.get(t.category) ?? [];
      list.push(t);
      map.set(t.category, list);
    }
    return CATEGORY_ORDER
      .filter((cat) => map.has(cat))
      .map((cat) => ({ category: cat, items: map.get(cat)! }));
  }, [tools]);

  const selectTool = (tool: McpToolMeta, presetArgs?: Record<string, unknown>) => {
    setSelectedToolName(tool.name);
    setArgsText(JSON.stringify(presetArgs ?? defaultArgsForTool(tool), null, 2));
    setParseError(null);
    setResult(null);
  };

  const applyIntent = (text: string) => {
    setPrompt(text);
    const plans = matchMcpIntent(text, tools);
    setMatchedPlans(plans);
    if (plans.length > 0) {
      const first = tools.find((t) => t.name === plans[0].toolName);
      if (first) selectTool(first, plans[0].args);
    }
  };

  const runTool = async (
    toolName: string,
    args: Record<string, unknown>,
    confirmationToken?: string,
  ) => {
    setRunning(true);
    setParseError(null);
    const res = await executeMcpTool(toolName, args, confirmationToken);
    setRunning(false);
    if (!res.success || !res.data) {
      setResult({
        status: 'error',
        toolName,
        riskLevel: selectedTool?.riskLevel ?? 'read',
        summary: res.error?.message || 'MCP 工具执行失败',
        errorCode: res.error?.code,
        errorMessage: res.error?.message,
      });
      return;
    }

    if (res.data.status === 'interception_required' && res.data.interception) {
      setInterception({ payload: res.data.interception, args });
      setResult(res.data);
      return;
    }

    setInterception(null);
    setResult(res.data);
  };

  const handleRunCurrent = () => {
    if (!selectedTool) return;
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(argsText || '{}');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        setParseError('参数必须是 JSON 对象格式');
        return;
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      setParseError('JSON 参数格式不正确，请核对引号与逗号');
      return;
    }
    void runTool(selectedTool.name, parsed);
  };

  const interceptionContent = interception ? (
    <div className="mcp-intercept-card" role="alertdialog" aria-label="高风险操作拦截确认" data-a3="mcp-intercept-card">
      <div className="mcp-intercept-head">
        <ShieldAlert size={18} />
        <span>高风险操作已由服务端拦截 · 等待二次确认</span>
      </div>
      <div className="a3-small">
        工具：<strong className="a3-code">{interception.payload.toolName}</strong>
      </div>
      <p style={{ margin: 0, fontSize: 'var(--fs-body)', color: 'var(--text-primary)' }}>
        {normalizeMcpCopy(interception.payload.impactSummary)}
      </p>
      <ul className="mcp-intercept-targets">
        {interception.payload.affectedTargets.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="mcp-intercept-rollback">
        回滚提示：{normalizeMcpCopy(interception.payload.rollbackHint)}
      </div>
      <div className="a3-t3 a3-num" style={{ fontSize: 'var(--fs-caption)' }}>
        一次性令牌有效期至：{new Date(interception.payload.expiresAt).toLocaleTimeString('zh-CN', { hourCycle: 'h23' })}（仅本次参数哈希有效）
      </div>
      <div className="mcp-intercept-actions">
        <button
          type="button"
          className="a3-btn"
          data-a3="mcp-intercept-cancel"
          disabled={running}
          onClick={() => setInterception(null)}
        >
          取消操作
        </button>
        <button
          type="button"
          className="mcp-btn-danger-solid"
          data-a3="mcp-intercept-confirm"
          disabled={running}
          onClick={() => void runTool(interception.payload.toolName, interception.args, interception.payload.confirmationToken)}
        >
          {running ? <Spinner size={14} /> : <ShieldAlert size={14} />}
          确认执行高危操作
        </button>
      </div>
    </div>
  ) : null;

  return (
    <section className="mcp-wb" data-a3="mcp-workbench">
      <header className="mcp-wb-head">
        <div className="mcp-wb-title-block">
          <h1>AI 操作台</h1>
          <p className="mcp-wb-meta">
            <span><b>{tools.length}</b> 个 MCP 工具</span>
            <span className={highRiskCount > 0 ? 'a3-warn' : ''}><b>{highRiskCount}</b> 项高危二次拦截</span>
            <span>{roleLabel(role)} · <span className="a3-code">/gw/mcp</span></span>
          </p>
        </div>
        <div className="mcp-wb-head-actions" data-a3="quickstart-mode-bar">
          {modeSwitch}
          <button
            type="button"
            className="a3-btn"
            title="刷新 MCP 工具目录"
            onClick={() => void loadTools()}
          >
            <RefreshCw size={14} /> 刷新
          </button>
          {!modeSwitch && onSwitchToManual ? (
            <button type="button" className="a3-btn" onClick={onSwitchToManual}>
              切回手动接入
            </button>
          ) : null}
        </div>
      </header>

      {loadError ? <InlineAlert tone="error">{loadError}</InlineAlert> : null}

      <div className="mcp-composer">
        <div className="mcp-composer-row">
          <input
            id="mcp-intent-input"
            type="text"
            aria-label="用中文描述你的目标，自动匹配可执行 MCP 工具链"
            placeholder="用中文描述目标，自动匹配 MCP 工具链（例如：排查最近 24 小时费用突增原因）"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                applyIntent(prompt);
              }
            }}
          />
          <button
            type="button"
            className="a3-btn is-primary"
            data-a3="mcp-match-btn"
            disabled={!prompt.trim() || loading}
            onClick={() => applyIntent(prompt)}
          >
            <Sparkles size={14} /> 智能匹配
          </button>
        </div>
        <div className="mcp-presets" aria-label="高频引导任务">
          {QUICK_MISSIONS.map((m) => (
            <button
              key={m.id}
              type="button"
              className="mcp-preset-btn"
              title={m.desc}
              data-a3={`mcp-preset-${m.id}`}
              onClick={() => applyIntent(m.prompt)}
            >
              {missionIcon(m.icon)}
              <span>{m.title}</span>
            </button>
          ))}
        </div>
      </div>

      {matchedPlans.length > 0 ? (
        <div className="mcp-plan-list" data-a3="mcp-matched-plans">
          <div className="a3-small" style={{ fontWeight: 600 }}>推荐执行链路（按顺序逐步确认）</div>
          {matchedPlans.map((step, idx) => {
            const meta = tools.find((t) => t.name === step.toolName);
            return (
              <div key={step.toolName} className="mcp-plan-card">
                <div className="mcp-plan-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="a3-num a3-t3" style={{ fontSize: 'var(--fs-caption)' }}>0{idx + 1}</span>
                    <strong>{step.title}</strong>
                    {meta ? riskTag(meta.riskLevel) : null}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="a3-btn is-sm"
                      onClick={() => meta && selectTool(meta, step.args)}
                    >
                      填入参数
                    </button>
                    <button
                      type="button"
                      className="a3-btn is-sm"
                      disabled={running}
                      onClick={() => {
                        if (meta) selectTool(meta, step.args);
                        void runTool(step.toolName, step.args);
                      }}
                    >
                      <Play size={12} /> 执行此步
                    </button>
                  </div>
                </div>
                <span className="a3-t2 a3-small">{step.reason}</span>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* 桌面端在工作台内显眼位置展示拦截卡；移动端转为贴底 Bottom Sheet 物理隔离 */}
      {!isMobile && interceptionContent ? interceptionContent : null}

      <div className="mcp-split">
        <div className="mcp-cat-list">
          {loading && tools.length === 0 ? (
            <p className="a3-t2 a3-small">正在按当前角色加载 MCP 工具目录…</p>
          ) : grouped.map((g) => (
            <div key={g.category}>
              <div className="mcp-cat-head">
                <h3>{g.category}</h3>
                <span className="a3-t3 a3-small">{g.items.length} 项</span>
              </div>
              {g.items.map((t) => {
                const active = t.name === selectedToolName;
                return (
                  <button
                    key={t.name}
                    type="button"
                    className={`mcp-tool-row${active ? ' is-active' : ''}`}
                    title={t.name}
                    data-a3={`mcp-tool-${t.name}`}
                    onClick={() => selectTool(t)}
                  >
                    <div className="mcp-tool-meta">
                      <div className="mcp-tool-title-line">
                        <Wrench size={13} className="a3-t3" />
                        <strong>{t.title}</strong>
                        {riskTag(t.riskLevel)}
                      </div>
                      <span className="mcp-tool-desc">{normalizeMcpCopy(t.description)}</span>
                    </div>
                    <ArrowRight size={14} className="a3-t3" style={{ marginTop: 2, flexShrink: 0 }} />
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div className="mcp-runner" data-a3="mcp-runner">
          {selectedTool ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 'var(--fs-heading)', fontWeight: 600 }}>{selectedTool.title}</strong>
                    {riskTag(selectedTool.riskLevel)}
                  </div>
                  <div className="a3-t3 a3-code" style={{ marginTop: 2 }}>{selectedTool.name}</div>
                </div>
              </div>
              <p className="a3-t2 a3-small" style={{ margin: 0 }}>{normalizeMcpCopy(selectedTool.description)}</p>
              {selectedTool.guideSteps.length > 0 ? (
                <ol className="mcp-guide-ol">
                  {selectedTool.guideSteps.map((s) => <li key={s}>{normalizeMcpCopy(s)}</li>)}
                </ol>
              ) : null}
              <label className="a3-field">
                <span>调用参数（JSON）</span>
                <textarea
                  aria-label="MCP 调用参数 JSON"
                  value={argsText}
                  onChange={(e) => {
                    setArgsText(e.target.value);
                    setParseError(null);
                  }}
                />
              </label>
              {parseError ? <InlineAlert tone="error">{parseError}</InlineAlert> : null}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="a3-btn"
                  disabled={running}
                  onClick={() => setArgsText(JSON.stringify(defaultArgsForTool(selectedTool), null, 2))}
                >
                  重置参数
                </button>
                <button
                  type="button"
                  className="a3-btn"
                  data-a3="mcp-execute-btn"
                  disabled={running}
                  onClick={handleRunCurrent}
                >
                  {running ? <Spinner size={14} /> : <Play size={14} />}
                  {selectedTool.riskLevel === 'high_risk' ? '发起高危预检拦截' : '执行工具'}
                </button>
              </div>
            </>
          ) : (
            <p className="a3-t2 a3-small">请从左侧选择一个 MCP 工具查看说明并执行。</p>
          )}

          {result ? (
            <div
              className={`mcp-result-box${result.status === 'error' ? ' is-err' : ''}`}
              data-a3="mcp-result-box"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Tag tone={result.status === 'ok' ? undefined : result.status === 'interception_required' ? 'warn' : 'err'}>
                  {result.status === 'ok' ? '执行成功' : result.status === 'interception_required' ? '已拦截待确认' : '执行失败'}
                </Tag>
                <span className="a3-code a3-t3">{result.toolName}</span>
              </div>
              <div className="a3-small">{normalizeMcpCopy(result.summary || result.errorMessage)}</div>
              {result.data != null ? (
                <details open={result.status === 'ok'}>
                  <summary className="a3-small a3-t2" style={{ cursor: 'pointer' }}>展开结构化结果 JSON</summary>
                  <pre className="mcp-result-pre">{JSON.stringify(result.data, null, 2)}</pre>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {isMobile ? (
        <MobileBottomSheet
          open={Boolean(interception)}
          onClose={() => setInterception(null)}
          title="高风险操作拦截确认"
          testid="mcp-intercept-sheet"
        >
          {interceptionContent}
        </MobileBottomSheet>
      ) : null}
    </section>
  );
}
