/* 演示固件数据：全部虚构，不含真实姓名、邮箱、站点或凭据 */
import type { DocumentStoreShareLink } from '@/services/contracts/documentStore';

export interface DemoStoreItem {
  id: string;
  name: string;
  fileCount: number;
  usedLabel: string;
}

export interface DemoAssetEntry {
  id: string;
  storeId: string;
  title: string;
  format: string;
  sizeLabel: string;
  mode: 'inline' | 'chunked' | 'instant';
  status: 'indexed' | 'streaming' | 'mapped';
  updatedAt: string;
}

export interface UploadScenario {
  id: 'chunked-286m' | 'instant-12m' | 'quota-block';
  label: string;
  fileName: string;
  sizeLabel: string;
  format: string;
  strategy: string;
  resultStatus: 'done' | 'blocked';
  stageSummary: string;
  detailText: string;
}

export const DEMO_STORES: DemoStoreItem[] = [
  { id: 'store-product', name: '产品研发资产库', fileCount: 18, usedLabel: '2.4 GB' },
  { id: 'store-review', name: '季度评审音视频归档', fileCount: 9, usedLabel: '4.1 GB' },
  { id: 'store-sync', name: '外部文档镜像仓', fileCount: 27, usedLabel: '0.8 GB' },
];

export const DEMO_ENTRIES: DemoAssetEntry[] = [
  {
    id: 'e-1',
    storeId: 'store-product',
    title: '2026 平台知识库协议规范.md',
    format: 'Markdown',
    sizeLabel: '42 KB',
    mode: 'inline',
    status: 'indexed',
    updatedAt: '10 分钟前',
  },
  {
    id: 'e-2',
    storeId: 'store-product',
    title: '端到端演练录屏与解说.mp4',
    format: 'MP4 视频',
    sizeLabel: '286 MB',
    mode: 'chunked',
    status: 'indexed',
    updatedAt: '35 分钟前',
  },
  {
    id: 'e-3',
    storeId: 'store-product',
    title: '企业客户方案合集.pptx',
    format: 'PPTX 演示稿',
    sizeLabel: '48 MB',
    mode: 'chunked',
    status: 'indexed',
    updatedAt: '2 小时前',
  },
  {
    id: 'e-4',
    storeId: 'store-product',
    title: '安全合规审计材料包.zip',
    format: 'ZIP 归档',
    sizeLabel: '124 MB',
    mode: 'instant',
    status: 'indexed',
    updatedAt: '昨天',
  },
  {
    id: 'e-5',
    storeId: 'store-product',
    title: '架构评审白板说明.pdf',
    format: 'PDF 文档',
    sizeLabel: '12 MB',
    mode: 'instant',
    status: 'mapped',
    updatedAt: '2 天前',
  },
];

export const UPLOAD_SCENARIOS: UploadScenario[] = [
  {
    id: 'chunked-286m',
    label: '286 MB 视频（8 MB 分片）',
    fileName: '版本发布全链路实录.mp4',
    sizeLabel: '286 MB',
    format: 'MP4 · 超过 20 MB 自动切换分片',
    strategy: '流式分片上传（36 片 x 8 MB）',
    resultStatus: 'done',
    stageSummary: '已完成 · 36 / 36 片校验通过并写入资产索引',
    detailText: '服务端按 8 MB 逐片流式落盘至对象存储并校验魔数，内存零驻留整包，不影响其他租户请求。',
  },
  {
    id: 'instant-12m',
    label: '12 MB 方案（同户秒传）',
    fileName: '架构评审白板说明.pdf',
    sizeLabel: '12 MB',
    format: 'PDF · 64 MB 内预算 SHA-256',
    strategy: '同账号内容寻址秒传（CAS 隔离）',
    resultStatus: 'done',
    stageSummary: '已完成 · 命中本人历史哈希，0 秒复用入库',
    detailText: '仅在当前登录账号自有对象内匹配内容哈希，绝不跨账号秒传，杜绝侧信道探测他人文件。',
  },
  {
    id: 'quota-block',
    label: '1.4 GB 归档（配额拦截）',
    fileName: '历史原始素材全量打包.zip',
    sizeLabel: '1.4 GB',
    format: 'ZIP · 超出个人 10 GB 配额',
    strategy: '初始化阶段预检配额并友好拦截',
    resultStatus: 'blocked',
    stageSummary: '已拦截 · 个人空间余额不足（已用 9.2 GB / 10 GB）',
    detailText: '已保留现有目录与文件，未写入半成品。可清理大附件或通过外部协议按需映射后重试。',
  },
];

export const INITIAL_SHARE_LINK: DocumentStoreShareLink = {
  id: 'share-demo-01',
  token: 'demo-kb-share',
  shortSeq: 0,
  storeId: 'store-product',
  entryId: 'e-1',
  title: '2026 平台知识库协议规范',
  description: '用于对齐知识库资产空间与开放协议的核心文档。',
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

export const DEMO_SHARED_DOC_PARAGRAPHS = [
  '本篇文档处于受控分享阅读态：服务端已校验访问门槛与提取码（PBKDF2 慢哈希），并因创建者关闭了原件下载而在响应中彻底移除原件下载地址。',
  '知识库升级为安全资产空间后，仅在现有知识库上传、分享设置弹窗和访客阅读页三处做最小界面增强，不新增侧栏菜单或独立网盘页面。',
  '外部平台、本地同步客户端与 AI 智能体统一通过开放协议端点与内置 MCP 工具完成分片入库、权限映射和二次鉴权检索。',
];
