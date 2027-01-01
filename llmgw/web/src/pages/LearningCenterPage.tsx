// 学习中心：按真实用户故事线组织入口与概念索引，不复制长篇教程正文。
//
// 跨模块契约：prd-api 的 GatewayDataDomainGuardTests 逐字断言本页必须出现十个概念名。
// 保留 .lg-topic-grid 十项索引及 #first-request / #existing-key 深链锚点；
// 常驻可见说明遵守 scripts/check-prose.mjs 预算，展开细则收进 DetailsBlock / HelpPopover。
import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight, BellRing, Bot, Boxes, Building2, CircleDollarSign, Cpu, FileSearch,
  KeyRound, Rocket, Server, ShieldAlert, ShieldCheck, Shuffle, Sparkles, UsersRound,
} from 'lucide-react';
import './LearningCenterPage.css';
import { PageHead } from '@/components/a3/kit';
import { DetailsBlock, HelpPopover, TutorialLink } from '@/components/PageShell';
import { useAuth } from '@/lib/auth';
import { canAccessPage, canUseCapability, type ConsolePage } from '@/lib/access';
import { canOpenTutorials } from '@/lib/mapNavigation';
import { GAP } from '@/lib/surface';
import { BODY_TEXT, HINT_TEXT } from '@/lib/typography';

type StoryEntryLink = {
  id?: string;
  label: string;
  to: string;
  page: ConsolePage;
};

type StoryCard = {
  id: string;
  title: string;
  when: string;
  icon: ReactNode;
  chapter: string;
  tutorialLabel: string;
  links: StoryEntryLink[];
};

const STORY_CARDS: StoryCard[] = [
  {
    id: 'story-init',
    title: '第一次初始化',
    when: '新租户接入，配口袋与首把 Key。',
    icon: <Rocket size={15} aria-hidden="true" />,
    chapter: 'init-01-start-and-access',
    tutorialLabel: '初始化教程',
    links: [
      { label: '对话接入', to: '/quickstart', page: 'quickstart' },
      { label: '上游', to: '/platforms', page: 'routeConfig' },
      { label: '公开模型', to: '/logical-models', page: 'routeConfig' },
    ],
  },
  {
    id: 'story-daily',
    title: '日常运营与换模型',
    when: '换新模型、看日志、查成本。',
    icon: <Sparkles size={15} aria-hidden="true" />,
    chapter: 'daily-01-batch-upgrade-and-contracts',
    tutorialLabel: '运营教程',
    links: [
      { label: '公开模型', to: '/logical-models', page: 'routeConfig' },
      { label: '请求记录', to: '/logs', page: 'logs' },
      { label: '预算与用量', to: '/usage', page: 'usage' },
    ],
  },
  {
    id: 'story-incident',
    title: '异常应急排查',
    when: '报警了、报错了、口袋耗尽。',
    icon: <ShieldAlert size={15} aria-hidden="true" />,
    chapter: 'incident-01-pocket-exhausted-and-bark',
    tutorialLabel: '应急教程',
    links: [
      { label: '请求记录', to: '/logs', page: 'logs' },
      { label: '防中断检查', to: '/governance', page: 'governance' },
      { label: '提醒与费用校准', to: '/settings', page: 'settings' },
    ],
  },
  {
    id: 'story-team-prod',
    title: '团队与正式上线',
    when: '分权限、轮换与灰切上线。',
    icon: <ShieldCheck size={15} aria-hidden="true" />,
    chapter: 'team-01-tenants-roles-and-audit',
    tutorialLabel: '上线教程',
    links: [
      { label: '团队与成员', to: '/organization', page: 'organization' },
      { id: 'existing-key', label: '接入密钥', to: '/service-keys', page: 'serviceKeys' },
      { label: '审计', to: '/audits', page: 'audits' },
    ],
  },
];

/** 索引条目：一个概念 -> 一句定位 -> 控制台里对应的那一页。解释本身在教程里。 */
type Topic = {
  id: string;
  title: string;
  summary: string;
  icon: ReactNode;
  link: string;
  page: ConsolePage;
};

/** 顺序即链路：从数据边界一路排到调用留下的证据。 */
const TOPICS: Topic[] = [
  { id: 'tenant', title: '租户', summary: '数据隔离最外层边界。', icon: <Building2 size={17} />, link: '/organization', page: 'organization' },
  { id: 'team-user', title: '团队与用户', summary: '决定成员能改什么。', icon: <UsersRound size={17} />, link: '/organization', page: 'organization' },
  { id: 'app-caller', title: 'appCaller', summary: '代表哪个业务调用模型。', icon: <Bot size={17} />, link: '/app-callers', page: 'appCallers' },
  { id: 'service-key', title: '租户接入密钥', summary: '外部系统调用凭据。', icon: <KeyRound size={17} />, link: '/service-keys', page: 'serviceKeys' },
  { id: 'logical-model', title: '公开模型（对外模型）', summary: '稳定对外标识，绑多条线路。', icon: <Boxes size={17} />, link: '/logical-models', page: 'routeConfig' },
  { id: 'model', title: '上游模型', summary: '厂商实际型号与生图契约。', icon: <Cpu size={17} />, link: '/models', page: 'routeConfig' },
  { id: 'provider', title: '上游（Provider）', summary: '供应方与多口袋轮换。', icon: <Server size={17} />, link: '/platforms', page: 'routeConfig' },
  { id: 'exchange', title: 'Exchange 映射', summary: '非标准协议转接统一接口。', icon: <Shuffle size={17} />, link: '/platforms?view=exchange&kind=exchange', page: 'routeConfig' },
  { id: 'request-log', title: '请求记录', summary: '按任务留下的调用证据。', icon: <FileSearch size={17} />, link: '/logs', page: 'logs' },
  { id: 'cost', title: '用量与费用', summary: '估算与账单核对。', icon: <CircleDollarSign size={17} />, link: '/usage', page: 'usage' },
];

export function LearningCenterPage() {
  const { user, tenant } = useAuth();
  const location = useLocation();
  useEffect(() => {
    const id = location.hash.slice(1);
    if (id === 'first-request' || id === 'existing-key' || TOPICS.some((topic) => topic.id === id)) {
      document.getElementById(id)?.scrollIntoView({ block: 'start' });
    }
  }, [location.hash]);

  const showStoryTutorials = canOpenTutorials(user, tenant);
  const canReadLogs = canAccessPage(tenant, 'logs');
  const canOpenGovernance = canAccessPage(tenant, 'governance');
  const canOpenSettings = canAccessPage(tenant, 'settings');
  const canOpenRoutes = canAccessPage(tenant, 'routeConfig');
  const canManageKeys = canUseCapability(tenant?.role, 'serviceKeyWrite');

  return (
    <div className="a3-page lg-learn-page" data-a3="learning-center-page" data-ready="true">
      <PageHead
        title="学习中心"
        meta={<span>按场景找到入口与实战教程</span>}
        actions={(
          <>
            <TutorialLink chapter="book-index">查看完整教程</TutorialLink>
            {canReadLogs ? (
              <Link className="a3-btn" to="/logs">
                <FileSearch size={14} aria-hidden="true" />
                排查请求
              </Link>
            ) : null}
          </>
        )}
      />

      <div className="lg-learn-body">
        {/* id 不能删：首页空态与费用口径深链到 /learn#first-request 与 /learn#existing-key。 */}
        <section id="first-request" style={anchorStyle}>
          <div style={cardHeadStyle}>
            <h2 style={secTitleStyle}>按你此刻遇到的事开始</h2>
          </div>
          <div className="lg-story-grid">
            {STORY_CARDS.map((card) => {
              const visibleLinks = card.links.filter((item) => canAccessPage(tenant, item.page));
              return (
                <article key={card.id} className="lg-story-card" data-story-card={card.id}>
                  <div className="lg-story-card-head">
                    <div className="lg-story-card-title">
                      <span className="lg-story-card-icon">{card.icon}</span>
                      <span>{card.title}</span>
                    </div>
                    {showStoryTutorials ? (
                      <TutorialLink chapter={card.chapter}>{card.tutorialLabel}</TutorialLink>
                    ) : null}
                  </div>
                  <p style={storyWhenStyle}>{card.when}</p>
                  <div className="lg-story-card-links">
                    {visibleLinks.length > 0 ? visibleLinks.map((item) => (
                      <Link
                        key={item.to}
                        id={item.id}
                        to={item.to}
                        className="lg-story-card-link"
                        style={item.id === 'existing-key' ? { scrollMarginTop: 24 } : undefined}
                      >
                        {item.label}
                        <ArrowRight size={13} aria-hidden="true" />
                      </Link>
                    )) : (
                      <span id={card.links.some((l) => l.id === 'existing-key') ? 'existing-key' : undefined} style={HINT_TEXT}>
                        {card.id === 'story-team-prod' && !canManageKeys ? '密钥管理请联系管理员。' : '当前角色暂无直达入口。'}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <DetailsBlock title="三步配好不断流网关（含专题实战、旧路径与移动端速查）">
          <div style={{ display: 'grid', gap: GAP.normal, fontSize: 'var(--fs-body)', color: 'var(--text-primary)' }}>
            <div>
              <strong>第一步：在「上游」配好 3 口袋自动轮换与财务重置日</strong>
              <p style={{ ...BODY_TEXT, margin: '4px 0 0' }}>
                进入 <Link to="/platforms" style={{ color: 'var(--accent)' }}>上游（/platforms）</Link>，点击供应方行内「管理口袋」，按 1 号主力、2 号超限、3 号兜底顺位接力（最多 6 个口袋）；可设置每日/每周或每月 1 至 28 日 00:00 自动重置并支持「财务已提前充值，立即探测归位」。替换密钥粘贴即自动运行四步只读探测。同页顶栏还收拢了 <Link to="/models" style={{ color: 'var(--accent)' }}>上游模型</Link>、<Link to="/platforms?view=exchange&kind=exchange" style={{ color: 'var(--accent)' }}>转接上游</Link>（旧 /exchanges 自动落到此）、<Link to="/platforms?view=catalog" style={{ color: 'var(--accent)' }}>模型名录</Link> 与 <Link to="/platforms?view=imagegen" style={{ color: 'var(--accent)' }}>生图契约</Link>。
              </p>
            </div>
            <div>
              <strong>第二步：在「公开模型」建分层目录、一键替换与调用契约</strong>
              <p style={{ ...BODY_TEXT, margin: '4px 0 0' }}>
                进入 <Link to="/logical-models" style={{ color: 'var(--accent)' }}>公开模型（/logical-models）</Link>（旧 /pools 自动重定向），区分系统内置标准服务（builtin_service）与对外原始型号（pinned_model）。支持四种调度策略、一键替换（先 dryRun 预览再执行），以及调用契约页签内的 /v1/models/recommendations 查询与 X-Gateway-Model-Fallback: auto 自动回退头。
              </p>
            </div>
            <div>
              <strong>第三步：绑定默认模型、配好 Bark 提醒与主动排查</strong>
              <p style={{ ...BODY_TEXT, margin: '4px 0 0' }}>
                在 <Link to="/app-callers" style={{ color: 'var(--accent)' }}>调用方（/app-callers）</Link> 下拉选择默认公开模型。
                {canOpenSettings ? <> 到 <Link to="/settings" style={{ color: 'var(--accent)' }}>提醒与费用校准（/settings）</Link> 配置手机提醒（Bark）（先保存再测推送）、补齐模型单价与外观主题。</> : null}
                {canOpenGovernance ? <> 内部治理租户可进 <Link to="/governance" style={{ color: 'var(--accent)' }}>防中断检查（/governance）</Link> 扫描近 7 天核心业务并做只读演练。</> : null}
                {canReadLogs ? <> 在 <Link to="/logs" style={{ color: 'var(--accent)' }}>请求记录（/logs）</Link> 使用按任务折叠、无感增量刷新、表头「金额 ?」口径与调用链（/logs/trace）；内部租户管理员另可使用语音临时扩容。</> : null}
              </p>
            </div>
            <div>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <BellRing size={15} aria-hidden="true" />
                移动端（390px）与更多专题故事线
              </strong>
              <p style={{ ...BODY_TEXT, margin: '4px 0 0' }}>
                手机端采用 48px 单行顶栏与五槽底栏（概览 / 记录 / + / 路由 / 更多），{canOpenRoutes ? <>公开模型与上游支持单列卡片操作，</> : null}请求记录压缩为两行等宽遥测行。专题教程覆盖视觉与生图多上游闭环、核心术语与旧路径迁移速查。
              </p>
              {showStoryTutorials ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 6 }}>
                  <TutorialLink chapter="ref-01-visual-gen-end-to-end">专题：视觉与生图端到端实战</TutorialLink>
                  <TutorialLink chapter="ref-02-glossary-and-migration">速查：术语、迁移与高频接口</TutorialLink>
                </div>
              ) : null}
            </div>
          </div>
        </DetailsBlock>

        <section>
          <div style={cardHeadStyle}>
            <div style={titleRowStyle}>
              <h2 style={secTitleStyle}>概念索引</h2>
              <HelpPopover label="概念索引">
                <div style={{ display: 'grid', gap: GAP.normal }}>
                  <p style={popoverParaStyle}>每个条目直接跳到控制台里对应的那一页；成段的概念解释在权威教程里，点右上角的教程链接读。</p>
                  <p style={popoverParaStyle}>灰色条目对应当前角色不需要进入的页面。可见范围由租户角色决定，学习中心不改变它；需要进入时请让租户管理员调整角色。</p>
                  <p style={popoverParaStyle}>排查请求时按索引的先后倒查：先在请求记录里拿到 requestId 与本次的路由结果，再回头看调用方、对外模型、线路与上游平台的配置，最后确认替换规则。不要靠改 tenantId 或绕过网关来验证。</p>
                </div>
              </HelpPopover>
            </div>
          </div>
          <div className="lg-topic-grid">
            {TOPICS.map((topic) => {
              const open = canAccessPage(tenant, topic.page);
              const body = (
                <>
                  <span className="lg-topic-icon" aria-hidden="true">{topic.icon}</span>
                  <span style={topicTextStyle}>
                    <strong style={topicTitleStyle}>{topic.title}</strong>
                    <small style={BODY_TEXT}>{topic.summary}</small>
                  </span>
                  {open ? <ArrowRight size={14} style={topicArrowStyle} /> : null}
                </>
              );
              return open ? (
                <Link key={topic.id} id={topic.id} to={topic.link} style={topicEntryStyle}>{body}</Link>
              ) : (
                <span key={topic.id} id={topic.id} aria-disabled="true" style={{ ...topicEntryStyle, opacity: 0.55 }}>{body}</span>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}

const secTitleStyle: CSSProperties = {
  margin: 0,
  color: 'var(--text-primary)',
  fontSize: 'var(--fs-heading)',
  fontWeight: 600,
};

const cardHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: GAP.section,
  flexWrap: 'wrap',
  marginBottom: GAP.normal,
};

const titleRowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: GAP.tight, minWidth: 0 };

const popoverParaStyle: CSSProperties = { margin: 0 };

const storyWhenStyle: CSSProperties = {
  ...BODY_TEXT,
  margin: 0,
  color: 'var(--text-secondary)',
};

const anchorStyle: CSSProperties = { minWidth: 0, scrollMarginTop: 18 };

const topicEntryStyle: CSSProperties = {
  padding: '12px 0',
  borderBottom: '1px solid var(--a3-line-soft)',
  scrollMarginTop: 18,
  display: 'flex',
  alignItems: 'flex-start',
  gap: GAP.normal,
  minWidth: 0,
  color: 'var(--text-primary)',
  textDecoration: 'none',
};
const topicTextStyle: CSSProperties = { minWidth: 0, display: 'flex', flexDirection: 'column', gap: GAP.tight };
const topicTitleStyle: CSSProperties = { color: 'var(--text-primary)', fontSize: 'var(--fs-body)', fontWeight: 600 };
const topicArrowStyle: CSSProperties = { flex: '0 0 auto', marginLeft: 'auto', color: 'var(--text-muted)' };
