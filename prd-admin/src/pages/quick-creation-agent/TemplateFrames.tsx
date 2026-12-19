import type { LessonPattern } from './lessonPatterns';
import type { QcTemplate, QcWebSection } from './types';

/** 可辨认的风格海报。任务的实际画面由预览和成片播放器承担。 */
export function StyleFrame({ template }: { template: Pick<QcTemplate, 'name' | 'posterUrl' | 'frame'>; scene?: number }) {
  return (
    <div role="img" aria-label={`${template.name} · 样片海报`} className="aspect-video w-full overflow-hidden bg-[var(--bg-secondary)]">
      <img src={template.posterUrl} alt="" loading="lazy" decoding="async" className="block h-full w-full object-cover" />
    </div>
  );
}

export function TemplatePageBody({ sections, activeAnchor, pendingFrom, maxHeight = 220 }: {
  sections: QcWebSection[];
  activeAnchor?: string;
  pendingFrom?: number;
  maxHeight?: number | 'none';
}) {
  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4 text-token-primary" style={{ maxHeight }}>
      {sections.map((section, index) => (
        pendingFrom != null && index >= pendingFrom
          ? <section key={section.anchor} aria-label={`${section.title}（生成中）`} className="qc-shimmer space-y-2 rounded-md p-2">
              <div className="text-sm font-semibold">{section.title}</div>
              <div className="qc-skel h-2 w-11/12 rounded" /><div className="qc-skel h-2 w-3/4 rounded" />
            </section>
          : <section key={section.anchor} id={`qc-${section.anchor}`}
              className="rounded-md p-2" style={{ outline: activeAnchor === section.anchor ? '2px solid var(--accent-primary)' : undefined }}>
              <h3 className="m-0 text-sm font-semibold">{section.title}</h3>
              <p className="m-0 mt-1 text-[12.5px] leading-6 text-token-secondary">{section.body}</p>
            </section>
      ))}
    </div>
  );
}

const bars = [9, 18, 13, 23, 11, 14, 18, 12, 11, 9, 20, 15, 13, 25, 17, 20, 32, 16, 9, 13, 17, 14, 25, 18, 34, 26, 45, 29, 40, 76, 33, 18, 12, 11, 18, 15, 21, 13, 11, 12, 14, 22, 16, 12];

/** 只绘制示例练习的缩图，不存放来源正文、站点地址或用户的请求记录。 */
export function LessonCover({ pattern }: { pattern: LessonPattern }) {
  return pattern.id === 'evidence' ? (
    <svg viewBox="0 0 360 162" className="qc-pattern-art" aria-hidden="true">
      <rect width="360" height="162" fill="#fbf7ed" />
      <text x="22" y="27" fontSize="10" fill="#1f5c9f" fontWeight="600">网关教程 / 请求记录</text>
      <text x="21" y="56" fontSize="22" fill="#20385f" fontWeight="700" fontFamily="Songti SC,SimSun,serif">这次请求慢在哪儿？</text>
      <path d="M22 81H330 M22 109H330" stroke="#dbd3c4" strokeDasharray="3 4" />
      <path d="M22 141H330" stroke="#bdb7ad" />
      {bars.map((height, i) =>
        <rect key={i} x={22 + i * 7} y={141 - height} width="5" height={height} fill={height === 76 ? '#c83128' : '#2964ac'} opacity={height < 20 ? .68 : 1} />)}
      <circle cx="227.5" cy="65" r="7" stroke="#c83128" strokeWidth="1.5" fill="none" />
      <path d="M235 63Q251 46 266 59" fill="none" stroke="#c83128" strokeWidth="1.5" />
      <text x="271" y="63" fontSize="12" fill="#b7291e" fontWeight="600">8.4 秒</text>
    </svg>
  ) : (
    <svg viewBox="0 0 360 162" className="qc-pattern-art" aria-hidden="true">
      <rect width="360" height="162" fill="#f3ecd9" />
      <g fill="#20385f" fontWeight="800">
        <circle cx="31" cy="24" r="6" fill="#eb553d" /><circle cx="27" cy="27" r="6" />
        <text x="42" y="30" fontSize="11">产品工作坊</text>
        <text x="21" y="76" fontSize="28">产品思维与</text>
        <text x="21" y="108" fontSize="28">方案设计<tspan fill="#ec553a">.</tspan></text>
        <path d="M22 134H154" stroke="#20385f" />
        <path d="M148 130L154 134L148 138" stroke="#20385f" fill="none" />
      </g>
      <circle cx="267" cy="81" r="58" fill="#ef6244" />
      <g stroke="#20385f" strokeWidth="3" transform="rotate(-12 236 79)">
        <path fill="#ffb920" d="M192 36H266V133H192Z" />
        <path fill="#fffaea" d="M201 28H253L277 52V124H201Z" />
        <path fill="#f9d06a" d="M253 28V52H277" />
        <path d="M214 54H242M214 66H264M214 78H264M214 90H264M214 102H264" />
        <path stroke="#ffb920" strokeWidth="7" d="M228 90H264" />
      </g>
      <path d="M285 107L320 139" stroke="#20385f" strokeWidth="13" />
      <circle cx="265" cy="86" r="32" fill="none" stroke="#20385f" strokeWidth="7" />
    </svg>
  );
}
