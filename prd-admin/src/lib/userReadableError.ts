export type UserReadableErrorOptions = {
  fallbackMessage: string;
  recoveryMessage: string;
  code?: string | null;
};

type ErrorLike = {
  code?: unknown;
  message?: unknown;
  error?: unknown;
};

const RECOVERY_WORDS = [
  '重试',
  '重新',
  '稍后',
  '检查',
  '更换',
  '减少',
  '上传',
  '输入',
  '选择',
  '登录',
  '联系管理员',
  '返回',
  '取消',
  '移除',
];

/**
 * 永不放行的诊断片段：HTTP 状态码、协议正文、解析/网络异常、凭据词、密钥样式、IP、URL。
 * 这些片段在任何用户文案里出现都是泄漏，没有「这是仓库名」这种正当解释。
 */
const HARD_DIAGNOSTIC_PATTERNS = [
  /\bHTTP\s*\d{3}\b/i,
  /\b(?:traceId|requestId|runId|stack|exception)\b/i,
  /<!doctype|<html|<body/i,
  /input must have at least/i,
  /unexpected token/i,
  /failed to fetch|networkerror|load failed/i,
  /system\.(?:invalidoperation|exception)/i,
  /\b(?:econnrefused|econnreset|enotfound|etimedout|socket|authorization|api[ _-]?key|secret|password)\b/i,
  /\b(?:sk|pk|rk)-[a-z0-9_-]{6,}\b/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/,
  /https?:\/\//i,
];

/**
 * 只是「长得像技术标识符」的词：它们在上游异常里是诊断，在仓库名 / 目录名里却完全正当
 * （`model-service`、`api/docs`、`token-service` 都是真实存在的命名）。
 * 默认仍然拒绝；只有 GITHUB_CODES_MAY_NAME_IDENTIFIERS 里那几个「文案由我们自己写、
 * 关键信息恰恰是标识符」的契约码可以带着它们通过——而上面那张硬名单对它们照样生效。
 */
const IDENTIFIER_DIAGNOSTIC_PATTERNS = [
  /\b(?:provider|offering|endpoint|model|protocol|token)\b/i,
  /\/api\//i,
];

const USER_MESSAGE_ALLOWLIST = new Map<string, ReadonlySet<string>>([
  ['INVALID_FORMAT', new Set([
    '文件内容无法解析',
    '文件无法解析，请确认文件未损坏并重新选择',
    '文件格式不受支持，请更换文件后重试。',
    '头像上传未完成，请稍后重新上传。',
  ])],
  ['AVATAR_SOURCE_UNAVAILABLE', new Set([
    '当前头像无法用于生成，请重新上传一张清晰图片后重试。',
  ])],
]);

const USER_FACING_CODE_MESSAGES = new Map<string, string>([
  ['PROJECT_RECYCLE_UNCONFIRMED', '还未确认容器更换和原草稿恢复。请在原对话核对恢复结果，确认前暂停修改和提交。'],
  ['PROJECT_RECYCLE_ABSENT', '没有待核对的回收。请刷新原对话查看草稿。'],
  ['PROJECT_RECYCLE_QUEUE_TIMEOUT', 'CDS 启动排队超时，容器未更换。原草稿已核对，可以继续编辑或稍后重试回收。'],
  ['PROJECT_RECYCLE_NOT_REPLACED', '专用容器未能更换，已核对原容器和草稿。可以继续编辑，或稍后重新发起回收。'],
  ['PROJECT_GITHUB_AUTH', 'GitHub 授权失效，未提交。草稿已保留，请重新连接 GitHub 后再批准。'],
  ['PROJECT_GITHUB_ACCESS', 'GitHub 拒绝了提交，草稿已保留。请检查仓库写入权限和分支保护规则。'],
  ['PROJECT_GITHUB_LIMIT', 'GitHub 请求过于频繁，草稿已保留。请稍后再批准。'],
  ['PROJECT_GITHUB_UNCONFIRMED', '尚未确认 GitHub 提交结果。草稿已保留，请先核对分支记录。'],
  ['RUNTIME_NOT_READY', '生成服务暂时不可用，请稍后重试。如果仍无法生成，请联系管理员检查服务状态。'],
  ['HOSTED_SITE_HISTORY_UNAVAILABLE', '版本记录暂时无法读取，请刷新重试；若仍失败，请联系管理员检查网页文件。'],
  ['NOT_FOUND', '目标内容不存在或已被删除，请返回后刷新列表。'],
  ['CONTENT_EMPTY', '提交内容为空，请输入内容后重试。'],
  ['DOCUMENT_NOT_FOUND', '目标文档不存在或已被删除，请返回后刷新列表。'],
  ['DOCUMENT_ASSET_CLEANUP_FAILED', '文件清理暂时未完成，请稍后重试删除。'],
  ['SESSION_NOT_FOUND', '当前会话不存在或已失效，请返回后重新打开。'],
  ['SESSION_EXPIRED', '当前会话已过期，请返回后重新打开。'],
  ['INVALID_CREDENTIALS', '用户名或密码错误，请检查后重新登录。'],
  ['USERNAME_EXISTS', '用户名已存在，请更换用户名后重试。'],
  ['INVALID_INVITE_CODE', '邀请码无效或已使用，请更换邀请码后重试。'],
  ['INVALID_INVITE_LINK', '邀请入口无效，请联系邀请人重新生成。'],
  ['INVITE_EXPIRED', '邀请码已过期，请联系邀请人重新生成。'],
  ['ALREADY_MEMBER', '当前账号已加入该群组，请返回群组列表查看。'],
  ['GROUP_FULL', '群组人数已达上限，请联系群组管理员处理。'],
  ['GROUP_NOT_FOUND', '目标群组不存在或已被删除，请返回后刷新列表。'],
  ['ACCOUNT_DISABLED', '账号已被禁用，请联系管理员处理。'],
  ['PASSWORD_LOGIN_DISABLED', '当前环境已禁用密码登录，请使用 SSO 登录。'],
  ['SSO_PROVIDER_DISABLED', 'SSO 提供方尚未启用，请联系管理员启用后重试。'],
  ['SSO_DISABLED', '当前 SSO 登录已停用，请改用页面上的其他登录方式，或联系管理员处理。'],
  ['SSO_TOKEN_INVALID', '米多星球登录凭证校验未通过，请点击米多星球重新发起登录；若持续失败，请联系米多星球管理员。'],
  ['SSO_USER_UNAVAILABLE', '米多星球无法提供当前账号的身份信息，请联系米多星球管理员检查账号。'],
  ['SSO_PROFILE_INCOMPLETE', '米多星球未提供有效的账号绑定信息，请联系米多星球管理员检查账号资料和授权字段。'],
  ['SSO_PROVIDER_UNAVAILABLE', '米多星球登录校验暂时不可用，请稍后重试；若持续失败，请联系管理员检查登录服务。'],
  ['SSO_AUTHORIZE_INVALID', '授权请求无效，请返回发起登录的页面重试。'],
  ['SSO_ADMIN_REQUIRED', '当前账号不是管理员，无法进入外部控制台，请使用管理员账号登录后重试。'],
  ['SSO_BINDING_DUPLICATED', '米多星球账号绑定不唯一，请联系管理员处理。'],
  ['SSO_AUTO_CREATE_FAILED', '米多星球账号自动创建未完成，请稍后重试。'],
  ['MIDUO_SSO_NOT_CONFIGURED', '米多星球 SSO 尚未配置，请先在系统设置中配置 appCode 后重试。'],
  ['SSO_BINDING_EXISTS', '该米多星球绑定值已被其他用户使用，请先解除原绑定或更换绑定值后重试。'],
  ['MAP_SSO_BROWSER_SESSION_REQUIRED', '请在 MAP 管理后台登录后重试。'],
  ['MAP_INDEPENDENT_LOGIN_REQUIRED', '此操作需要直接登录 MAP。请退出 MAP，用 MAP 账号登录后重试。'],
  ['MAP_GATEWAY_PREVIEW_REQUIRED', '当前预览缺少网关配置，请联系项目管理员检查预览入口。'],
  ['MAP_CDS_SESSION_INVALID', '无法确认当前 CDS 登录状态，请重新一键登录后重试。'],
  ['MAP_ADMIN_REQUIRED', '当前账号不是系统管理员，无法执行此操作，请联系管理员授权后重试。'],
  ['LLM_GATEWAY_ACCESS_REQUIRED', '当前账号没有模型网关权限，请联系管理员授予后重试。'],
  ['SYNTHETIC_SESSION_FEDERATION_FORBIDDEN', '合成测试会话不能进入外部控制台，请使用真人管理员账号登录后重试。'],
  ['PASSWORD_MISMATCH', '两次输入的密码不一致，请重新输入。'],
  ['WEAK_PASSWORD', '新密码不符合强度要求，请按页面规则调整后重试。'],
  ['USER_NOT_FOUND', '用户不存在，请返回后重新选择。'],
  ['TEAM_LEADER_TRANSFER_REQUIRED', '团队负责人不能直接退出，请先在成员管理中将负责人移交给其他成员。'],
  ['INVALID_CONFIG', '模型配置不完整，请先在模型平台补充 API 地址和密钥后再测试。'],
  ['PROFILE_KEY_EMPTY', '运行配置缺少可用密钥，请先在模型平台完成配置后重试。'],
  ['UNSUPPORTED_TYPE', '当前文件类型不受支持，请更换文件类型后重试。'],
  ['GENERATION_FAILED', '智能生成未完成，请稍后重试。'],
  ['AI_GENERATION_FAILED', '智能生成未完成，请稍后重试。'],
  ['AVATAR_GENERATION_FAILED', '头像生成未完成，请稍后重试。'],
  ['DUPLICATE_MODEL', '该模型名称已存在，请刷新模型列表后确认；如需新增，请改用其他模型名称。'],
  ['DUPLICATE_NAME', '该名称已存在，请刷新列表后确认；如需新增，请改用其他名称。'],
  ['SYNTHETIC_LOGIN_DISABLED', '合成测试登录未启用，请由管理员开启后重新生成入口。'],
  ['SYNTHETIC_LOGIN_ACCOUNT_NOT_ALLOWED', '当前账号不是合成测试专用账号，请更换已授权账号后重试。'],
  ['SYNTHETIC_LOGIN_RETURN_URL_INVALID', '目标页面必须是当前站点内的有效路径，请修改后重试。'],
  ['SYNTHETIC_LOGIN_ACCOUNT_UNAVAILABLE', '合成测试账号不可用，请检查账号状态后重新生成入口。'],
  ['SYNTHETIC_LOGIN_TICKET_INVALID', '一次性登录入口已失效，请重新生成后再试。'],
  ['INVALID_ATTACHMENT_TYPE', '附件格式不受支持，请更换文件后重新上传。'],
  ['INVALID_ATTACHMENT', '评论中包含已失效或无权使用的图片，请移除后重新上传再提交。'],
  ['ATTACHMENT_TOO_LARGE', '附件超过当前大小限制，请缩小文件后重新上传。'],
  ['UPLOAD_TIMEOUT', '附件上传超时，请检查网络后重新上传。'],
  ['LLM_ERROR', '智能处理未完成，请稍后重试。'],
  ['INTERNAL_ERROR', '服务处理未完成，请稍后重试。'],
  ['PRD_COMMENT_NOT_FOUND', '目标评论不存在或已被删除，请刷新页面后重试。'],
  ['NO_PRD_DOCUMENT', '当前群组尚未绑定 PRD 文档，请先在群组设置中绑定后重试。'],
  ['WORKSPACE_NOT_FOUND', '当前视觉项目不存在或已被删除，请返回项目列表并刷新后重新打开。'],
  ['IMAGE_GEN_RUN_NOT_FOUND', '图片生成任务不存在或已失效，请重新发起生成。'],
  ['IMAGE_GEN_UNAVAILABLE', '图片生成服务暂时不可用，请稍后重新生成。'],
  // 路由解析失败的结构化原因（后端 GatewayRouteFailure）。拆开是因为「配置不兼容」与
  // 「上游宕机」对用户的下一步动作完全相反：前者重试一万次也没用，必须找管理员。
  // 过去它们都被包装成 IMAGE_GEN_UNAVAILABLE，用户和管理员都被误导成供应商故障。
  ['ROUTE_CONFIG_INCOMPATIBLE', '该功能的模型配置与本次请求不匹配，重试无法解决，请联系管理员调整。'],
  ['APPCALLER_POOL_UNBOUND', '该功能还没有绑定可用的模型池，请联系管理员完成配置后重试。'],
  ['MODEL_POOL_EMPTY', '该功能绑定的模型池里没有任何模型，请联系管理员补充后重试。'],
  ['MODEL_POOL_ALL_UNAVAILABLE', '当前可用模型都在恢复中，请稍后重试。'],
  ['LOGICAL_MODEL_CAPABILITY_MISMATCH', '所选模型不支持这个使用场景，请换一个模型，或联系管理员核对模型能力配置。'],
  ['OFFERING_UNRESOLVABLE', '所选模型的上游线路配置不完整，重试无法解决，请联系管理员处理。'],
  ['PLATFORM_DISABLED', '该模型所属平台已被停用，请换一个模型或联系管理员启用。'],
  ['PROVIDER_UNAVAILABLE', '上游模型服务暂时故障，请稍后重试。'],
  ['PROVIDER_QUOTA_EXCEEDED', '当前模型用量已达上限，请稍后再试或联系管理员调整配额。'],
  ['GATEWAY_CONFIG_UNAVAILABLE', '模型配置服务暂时不可用，请稍后重试。'],
  ['MODEL_NOT_IN_CATALOG', '该功能选中的模型不在系统认可的模型名录里，重试无法解决，请联系管理员核对模型配置。'],
  ['IMAGE_GEN_REQUEST_REJECTED', '图片生成请求未被接受，请调整描述或素材后重试。'],
  ['IMAGE_GEN_TIMEOUT', '图片生成等待超时，请稍后查看结果或重新生成。'],
  ['ASSET_NOT_FOUND', '这张生成图片已失效，请重新生成预览后再使用。'],
  ['AVATAR_NOT_FOUND', '头像文件已失效，请重新上传或生成后再试。'],
  ['AVATAR_STORAGE_UNAVAILABLE', '头像存储暂时不可用，原头像未变更，请稍后重试。'],
  ['TAPD_AUTH_INVALID', 'TAPD 登录凭据已失效，请刷新并替换 TAPD Cookie 后重试。'],
  ['PLAN_TITLE_DUPLICATE', '已存在同名计划，请修改标题后重试。'],
  ['INVALID_STATE', '内容状态已发生变化，请刷新页面确认后重试。'],
  ['READER_VERSION_CHANGED', '原稿或草稿已更新，请重新打开最新版本再试问。'],
  ['READER_UNVERIFIED', '无法在正文中核实本次回答，请重试这道题。'],
  ['READER_UNAVAILABLE', '暂时无法完成试问，请稍后重试这道题。'],
  ['READER_TOO_LONG', '正文超过 6.4 万字，无法完整试问。请缩短正文后再试。'],
  ['READER_QUESTION_REMOVED', '这道试问已被移除，请重新打开清单。'],
  ['STALE_UPDATE', '内容已被其他操作更新，请刷新页面后重新提交。'],
  ['QUOTA_EXCEEDED', '当前可用额度不足，请联系管理员补充额度后重试。'],
  ['LLM_ACCOUNT_OVERDUE', '上游 AI 服务账户欠费，本次操作未完成。请联系管理员补缴费用或切换可用线路，处理后再重试。'],
  ['LLM_INSUFFICIENT_BALANCE', '上游 AI 服务账户余额不足，本次操作未完成。请联系管理员补充余额或切换可用线路，处理后再重试。'],
  ['LLM_PAYMENT_REQUIRED', '上游 AI 服务因账单或费用额度限制拒绝请求，本次操作未完成。请联系管理员核对账单和费用额度，处理后再重试。'],
  ['LLM_QUOTA_EXCEEDED', '上游 AI 服务可用额度已用尽或达到用量上限，本次操作未完成。管理员需要检查服务额度或切换可用配置，处理后再重试。'],
  ['WORKSPACE_GENERATION_ACTIVE', '该项目仍有图片正在生成，请先取消任务并等待状态结束后再删除。'],
  ['HAS_MODELS', '该平台下仍有模型，请刷新页面确认后选择级联删除，或先移除模型再重试。'],
  ['SHARE_EXPIRED', '分享入口已过期，请联系分享者重新生成。'],
  ['SHARE_REVOKED', '分享入口已被撤销，请联系分享者重新生成。'],
  ['DUPLICATE', '相同内容已存在，请刷新确认或修改后重试。'],
  ['ALREADY_EXISTS', '相同内容已存在，请返回列表刷新并查看已有内容。'],
  ['TEMPLATE_VALIDATION_FAILED', '提交内容不符合模板要求，请按页面提示补全后重试。'],
  // GitHub 目录订阅的子文档不单独同步，得对目录条目触发。这句必须原样到达用户——
  // 之前它挂在通用码 INVALID_FORMAT 上，被兜底文案吃成「操作未完成，请检查输入后重试」。
  ['GITHUB_CHILD_ENTRY_SYNC', '这篇文档由所属的 GitHub 目录订阅统一同步，请在该目录条目上触发同步。'],
  // 下面这几个码的后端文案要么本身就是泛化的，要么带 HTTP 码这类诊断信息，统一用固定中文替换。
  // 带具体信息的那几个（限额重置时刻、仓库名）不在这里登记——见 GITHUB_CODES_MAY_NAME_IDENTIFIERS。
  ['GITHUB_UPSTREAM_ERROR', 'GitHub 服务暂时异常，请稍后重试。'],
  ['GITHUB_OAUTH_NOT_CONFIGURED', '管理员尚未配置 GitHub 应用，暂时无法连接 GitHub，请联系管理员。'],
  ['DEVICE_FLOW_TOKEN_INVALID', '本次授权会话已失效，请重新发起 GitHub 授权。'],
  ['DEVICE_FLOW_EXPIRED', '配对码已超时失效，请重新发起 GitHub 授权。'],
  ['DEVICE_FLOW_ACCESS_DENIED', '你在 GitHub 页面拒绝了授权，如需继续请重新发起。'],
  ['DEVICE_FLOW_REQUEST_FAILED', 'GitHub 授权服务暂时不可用，请稍后重试。'],
]);

/**
 * 允许文案里出现拉丁标识符的错误码。
 *
 * 净化器默认拒绝含拉丁标识符的后端文案（防止把上游异常原文透给用户）。但 GitHub 这几个码的
 * 文案是我们自己写的，且**关键信息恰恰是标识符**：哪个仓库看不见、限额几点恢复。
 * 一刀切拒掉的结果是全部退化成「请检查输入后重试」——用户既不知道是哪个仓库，也不知道要等多久。
 * 其余护栏（中文、有恢复动作、无换行、无 JSON、无 HTTP 码 / URL / 密钥等诊断片段）仍然生效。
 */
const GITHUB_CODES_MAY_NAME_IDENTIFIERS = new Set([
  'GITHUB_RATE_LIMITED',
  'GITHUB_REPO_NOT_VISIBLE',
  'GITHUB_FORBIDDEN',
  'GITHUB_NOT_CONNECTED',
  'GITHUB_TOKEN_EXPIRED',
]);

function registeredUserFacingMessage(code: string, message: string): string | null {
  const normalized = code.trim().toUpperCase();
  if (normalized === 'ACCOUNT_LOCKED') {
    const seconds = message.match(/^账号已被锁定，请在\s+(\d{1,6})\s+秒后重试。?$/)?.[1];
    return seconds
      ? `账号已被锁定，请在 ${seconds} 秒后重试。`
      : '账号已被锁定，请稍后重试。';
  }
  return USER_FACING_CODE_MESSAGES.get(normalized) ?? null;
}

function extractErrorLike(value: unknown): { code?: string; message?: string } {
  if (!value) return {};
  if (value instanceof Error) return { message: value.message };
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return {};
    if (/^[{[]/.test(text)) {
      try {
        return extractErrorLike(JSON.parse(text) as unknown);
      } catch {
        return { message: text };
      }
    }
    return { message: text };
  }
  if (typeof value !== 'object') return {};

  const candidate = value as ErrorLike;
  const nested = extractErrorLike(candidate.error);
  const code = typeof candidate.code === 'string' ? candidate.code : nested.code;
  const message = typeof candidate.message === 'string' ? candidate.message : nested.message;
  return { code, message };
}

function messageContainsRecovery(message: string): boolean {
  return RECOVERY_WORDS.some((word) => message.includes(word));
}

function isActionableInvalidFormatMessage(message: string, code: string): boolean {
  if (code.trim().toUpperCase() !== 'INVALID_FORMAT') return false;
  // INVALID_FORMAT 是历史通用校验码，只保留不含技术标识、能直接指出输入问题的短中文提示。
  // “解析失败 / 服务异常 / 内部处理”等结果仍交给统一兜底，避免泄漏实现细节。
  if (/[A-Za-z]/u.test(message)) return false;
  if (/(?:服务|内部|上游|响应|返回格式|处理失败|解析失败|异常|负责人)/u.test(message)) return false;
  return /(?:不能为空|不能同时为空|不能超过|不得超过|最长|长度|过长|过大|至少|最多|仅支持|不支持|格式不正确|格式无效|不合法|无效|请选择|请上传|请提供|请填写|缺少|必须|不允许|未选择|不存在)/u.test(message);
}

function isSafeUserMessage(message: string, code: string): boolean {
  const text = message.trim();
  const normalizedCode = code.trim().toUpperCase();
  const isStructuredBusinessMessage = (
    normalizedCode === 'HAS_SPECIAL_MODELS'
      && /^以下模型被设置为系统模型，请先取消设置后再删除平台：.{1,200}$/u.test(text)
  ) || (
    normalizedCode === 'HAS_MODEL_POOL_REFS'
      && /^平台下的模型被以下模型池引用，请先从模型池移除：.{1,200}$/u.test(text)
  );
  if (!text || text.length > 320) return false;
  if (/[\r\n]/u.test(text)) return false;
  if (/^[{[]/.test(text)) return false;
  if (!/[\u3400-\u9fff]/u.test(text)) return false;
  if (HARD_DIAGNOSTIC_PATTERNS.some((pattern) => pattern.test(text))) return false;
  // 仓库名 / 目录路径会正当地撞上「像标识符」的那几个词（model-service、api/docs）。
  // 这个放行必须排在硬名单之后：先拒诊断片段，再谈标识符。
  const mayNameIdentifiers = GITHUB_CODES_MAY_NAME_IDENTIFIERS.has(normalizedCode);
  if (!mayNameIdentifiers && IDENTIFIER_DIAGNOSTIC_PATTERNS.some((pattern) => pattern.test(text))) {
    return false;
  }

  const isExplicitlyAllowed = USER_MESSAGE_ALLOWLIST.get(normalizedCode)?.has(text) === true;
  const isStableContractCode = /^[A-Z][A-Z0-9_]{2,80}$/u.test(normalizedCode);
  const isRegisteredCode = USER_FACING_CODE_MESSAGES.has(normalizedCode)
    || USER_MESSAGE_ALLOWLIST.has(normalizedCode);
  const containsUnregisteredTechnicalIdentifier = /\b[A-Za-z][A-Za-z0-9_.-]{2,}\b/u.test(text);
  // 未登记的新业务码只有在文案本身已满足“中文结果 + 恢复动作 + 无内部诊断”时才保留。
  // 这样新增端点不会被通用输入提示覆盖，同时仍禁止透传异常和上游原文。
  return isExplicitlyAllowed
    || isStructuredBusinessMessage
    || isActionableInvalidFormatMessage(text, normalizedCode)
    || (!isRegisteredCode
      && isStableContractCode
      && (!containsUnregisteredTechnicalIdentifier || mayNameIdentifiers)
      && messageContainsRecovery(text));
}

function classifiedMessage(code: string, recoveryMessage: string): string | null {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  if (normalized === 'UNAUTHORIZED') {
    return '当前登录状态无法完成此操作，请重新登录后重试。';
  }
  if (normalized === 'AUTH_SESSION_REQUIRED' || normalized === 'AUTH_SESSION_INVALID' || normalized === 'AUTH_SESSION_REVOKED') {
    return '当前登录已失效，请重新登录后重试。';
  }
  if (normalized === 'AUTH_SESSION_VALIDATION_UNAVAILABLE') {
    return '登录校验暂时不可用，请稍后重试。';
  }
  if (normalized === 'AUTH_AI_KEY_NOT_CONFIGURED') {
    return '自动化访问凭据尚未配置，请由管理员恢复当前环境配置后重试。';
  }
  if (normalized === 'AUTH_AI_KEY_INVALID') {
    return '自动化访问凭据与当前环境不一致，请从权威配置重新同步后重试。';
  }
  if (normalized === 'AUTH_AI_IDENTITY_REQUIRED') {
    return '自动化请求缺少目标身份，请补充已授权的专用账号后重试。';
  }
  if (normalized === 'AUTH_AI_IDENTITY_UNAVAILABLE') {
    return '自动化目标身份当前不可用，请检查专用账号状态和允许名单后重试。';
  }
  if (normalized === 'AUTH_AGENT_KEY_INVALID') {
    return 'Agent 授权已失效，请重新签发或续期后重试。';
  }
  if (normalized === 'AUTH_OPEN_PLATFORM_KEY_INVALID') {
    return '开放平台调用凭据已失效，请重新签发后重试。';
  }
  if (normalized === 'AUTH_STABLE_SMOKE_NOT_CONFIGURED') {
    return '稳定冒烟签名身份尚未配置，请同步当前环境公钥和允许主机后重试。';
  }
  if (normalized === 'AUTH_STABLE_SMOKE_REQUEST_INVALID') {
    return '稳定冒烟请求不符合签名通道约束，请检查允许端点、请求头和大小后重试。';
  }
  if (normalized === 'AUTH_STABLE_SMOKE_SIGNATURE_EXPIRED') {
    return '稳定冒烟签名已过期或已使用，请同步时钟并生成新签名后重试。';
  }
  if (normalized === 'AUTH_STABLE_SMOKE_SIGNATURE_INVALID') {
    return '稳定冒烟签名与当前环境不一致，请同步当前环境公钥和执行机私钥后重试。';
  }
  if (normalized === 'AUTH_STABLE_SMOKE_IDENTITY_UNAVAILABLE') {
    return '稳定冒烟专用身份当前不可用，请检查账号状态和允许名单后重试。';
  }
  if (normalized === 'PERMISSION_DENIED') {
    return '当前账号没有执行此操作的权限，请联系管理员开通后重试。';
  }
  if (normalized === 'RATE_LIMITED') {
    return '当前请求较多，请稍后重试。';
  }
  if (normalized === 'TIMEOUT') {
    return '本次等待超时，请稍后重试。';
  }
  if (normalized === 'SHORT_VIDEO_INTERRUPTED') {
    return '短视频解析因服务重启而中断，请重新解析。';
  }
  if (normalized === 'SHORT_VIDEO_TIMEOUT') {
    return '短视频解析等待超时，请重新解析。';
  }
  if (normalized === 'DOCUMENT_TOO_LARGE' || normalized === 'FILE_TOO_LARGE') {
    return '文件超过当前大小限制，请缩小文件后重新上传。';
  }
  if (normalized === 'UNSUPPORTED_FILE_TYPE') {
    return '文件格式不受支持，请更换文件后重试。';
  }
  if (normalized === 'CONTENT_REJECTED') {
    return `提交内容未通过安全检查，${recoveryMessage}`;
  }
  if (normalized === 'NETWORK_ERROR' || normalized === 'SERVER_UNAVAILABLE' || normalized === 'SERVER_ERROR') {
    return `服务暂时不可用，${recoveryMessage}`;
  }
  return null;
}

export function toUserReadableErrorMessage(
  value: unknown,
  options: UserReadableErrorOptions,
): string {
  const extracted = extractErrorLike(value);
  const code = options.code || extracted.code || '';
  const classified = classifiedMessage(code, options.recoveryMessage);
  if (classified) return classified;

  const message = extracted.message?.trim() || '';
  const registered = registeredUserFacingMessage(code, message);
  if (registered) return registered;
  if (isSafeUserMessage(message, code)) {
    return messageContainsRecovery(message)
      ? message
      : `${message}，${options.recoveryMessage}`;
  }
  return `${options.fallbackMessage}，${options.recoveryMessage}`;
}
