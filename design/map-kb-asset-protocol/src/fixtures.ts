/* 演示固件数据：全部虚构，不含真实姓名、邮箱、站点或凭据 */
import type { DocumentStoreShareLink } from '@/services/contracts/documentStore';

export interface DemoAssetEntry {
  id: string;
  title: string;
  category: 'docs' | 'media';
  format: string;
  mimeType: string;
  sizeLabel: string;
  lineage: string;
  statusLabel: string;
  statusTone: 'success' | 'warning' | 'subtle';
  mobileBadge: string;
  updatedAt: string;
  summary: string;
  sections: Array<{ heading: string; body: string }>;
}

export const DEMO_STORAGE_QUOTA = {
  storeName: '产品研发资产库',
  usedLabel: '3.84 GB',
  totalLabel: '10.0 GB',
  usedPercent: 38.4,
  maxFileLabel: '单文件上限 2 GB',
  activeSessions: 1,
  maxSessions: 3,
};

export const INITIAL_CHUNK_UPLOAD = {
  fileName: '2026-Q4-客户访谈原始录屏.mp4',
  sizeLabel: '642 MB',
  uploadedParts: 115,
  totalParts: 180,
  percent: 64,
  note: '8 MB/片 · 首片魔数校验通过（MP4）· 顺序流直写对象存储临时分片',
};

export const INSTANT_UPLOAD_ENTRY: DemoAssetEntry = {
  id: 'entry-instant',
  title: '2026-Q4-版本发布核对清单.pdf',
  category: 'docs',
  format: 'PDF 文档',
  mimeType: 'application/pdf',
  sizeLabel: '12.4 MB',
  lineage: 'docs/release/2026-q4-checklist.pdf',
  statusLabel: '同户秒传 · 已索引',
  statusTone: 'success',
  mobileBadge: '可检索',
  updatedAt: '刚刚',
  summary: '已命中当前账号历史内容摘要（SHA-256），0 秒复用对象键入库并完成全文索引。',
  sections: [
    {
      heading: '发布前核对范围',
      body: '涵盖上传通道分片完整性、个人配额原子预检、分享链接门禁响应与原件下载沙箱响应头四项核心指标。',
    },
    {
      heading: '内容寻址校验记录',
      body: '客户端在 64 MB 阈值内预计算 SHA-256 摘要，服务端仅在当前账号自有存储域内匹配复用，不跨用户共享探测结果。',
    },
  ],
};

export const DEMO_ENTRIES: DemoAssetEntry[] = [
  {
    id: 'entry-spec',
    title: 'MAP 知识库开放协议架构白皮书.pdf',
    category: 'docs',
    format: 'PDF 文档',
    mimeType: 'application/pdf',
    sizeLabel: '18.4 MB',
    lineage: 'docs/spec/kbp-v1.pdf',
    statusLabel: '已提取正文与向量索引',
    statusTone: 'success',
    mobileBadge: '可检索',
    updatedAt: '10 分钟前',
    summary: '统一定义 MAP 知识库资产空间的流式分片上传、无损血缘增量同步、失败关闭权限映射与双模安全检索契约。',
    sections: [
      {
        heading: '1. 流式分片与租户隔离',
        body: '超过 20 MB 的多类型文件自动切换 8 MB 顺序流式分片写入，单文件支持至 2 GB，服务端不缓冲整包内容；按账号实施 10 GB 配额与 3 个并发上传会话上限。',
      },
      {
        heading: '2. 受控分享与防下载门禁',
        body: '所有分享端点共用同一道服务端鉴权门禁，支持持链接可看、仅登录用户、仅共享团队三级门槛与 4-32 位提取码校验；关闭原件下载时响应彻底屏蔽原件地址并拦截下载流。',
      },
      {
        heading: '3. 开放协议与智能体互通',
        body: '第三方平台与本地同步工具通过标准能力声明、血缘清单差量比对及短期上传票据接入，无需为单个平台重复编写适配代码，所有检索召回在返回前逐条执行二次鉴权。',
      },
    ],
  },
  {
    id: 'entry-video',
    title: '2026-Q4-客户访谈原始录屏.mp4',
    category: 'media',
    format: 'MP4 视频',
    mimeType: 'video/mp4',
    sizeLabel: '642 MB',
    lineage: 'media/interview-2026q4.mp4',
    statusLabel: '分片流式落盘',
    statusTone: 'warning',
    mobileBadge: '流式播放',
    updatedAt: '35 分钟前',
    summary: '通过 8 MB 分片流式直写完成落盘并已通过 MP4 文件头魔数校验，支持按 Range 顺序流式播放与下载。',
    sections: [
      {
        heading: '访谈摘要',
        body: '客户团队重点关注大体积演示视频与设计压缩包的集中沉淀、对外分享可控防泄漏，以及与外部文档平台按目录自动同步的能力。',
      },
      {
        heading: '附件安全策略',
        body: '下载流固定附加 X-Content-Type-Options: nosniff 与内容安全沙箱策略，阻断伪装脚本在浏览器同源上下文中执行。',
      },
    ],
  },
  {
    id: 'entry-parquet',
    title: '评测基准数据集.parquet',
    category: 'docs',
    format: 'Parquet 数据表',
    mimeType: 'application/vnd.apache.parquet',
    sizeLabel: '1.28 GB',
    lineage: 'data/q4-eval.parquet',
    statusLabel: '血缘增量同步',
    statusTone: 'success',
    mobileBadge: '已同步',
    updatedAt: '2 小时前',
    summary: '由外部评测平台按血缘路径与内容哈希自动增量同步入库，保留外部权限映射关系并在未命中内部团队时默认保持私有。',
    sections: [
      {
        heading: '同步血缘信息',
        body: '来源路径 data/q4-eval.parquet，上次同步比对耗时 140 ms，共跳过 18 个未变更资产并完成 1 个大文件分片更新。',
      },
    ],
  },
  {
    id: 'entry-deck',
    title: '企业客户方案合集.pptx',
    category: 'media',
    format: 'PPTX 演示稿',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    sizeLabel: '48.6 MB',
    lineage: 'slides/enterprise-proposal.pptx',
    statusLabel: '已提取正文与向量索引',
    statusTone: 'success',
    mobileBadge: '可检索',
    updatedAt: '昨天',
    summary: '已完成幻灯片文字提取并纳入双模检索索引，支持按关键词与语义片段定位具体页面。',
    sections: [
      {
        heading: '核心章节',
        body: '包含私有化部署架构、安全隔离基线、知识库开放协议对接流程与典型团队落地案例。',
      },
    ],
  },
  {
    id: 'entry-archive',
    title: '安全合规审计材料包.7z',
    category: 'media',
    format: '7Z 归档',
    mimeType: 'application/x-7z-compressed',
    sizeLabel: '124 MB',
    lineage: 'audit/compliance-bundle.7z',
    statusLabel: '校验 SHA-256 已封存',
    statusTone: 'subtle',
    mobileBadge: '已归档',
    updatedAt: '2 天前',
    summary: '多文件合规归档包，支持按受控分享策略限定仅共享团队访问并可随时撤销链接。',
    sections: [
      {
        heading: '归档清单',
        body: '收录第三方响应审计记录、存储隔离压测报告与分享门禁渗透验证结论。',
      },
    ],
  },
];

export const INITIAL_SHARE_LINK: DocumentStoreShareLink = {
  id: 'share-demo-01',
  token: 'demo-kb-share',
  shortSeq: 0,
  storeId: 'store-product',
  entryId: 'entry-spec',
  title: 'MAP 知识库开放协议架构白皮书',
  description: '产品研发资产库核心架构规范文档。',
  createdBy: 'demo-owner',
  createdByName: '示例成员甲',
  viewCount: 14,
  isRevoked: false,
  accessLevel: 'authenticated',
  allowDownload: false,
  hasAccessCode: true,
  createdAt: '2026-12-20T08:00:00Z',
};

export const DEMO_GUEST_UNLOCK_CODE = '8848';
