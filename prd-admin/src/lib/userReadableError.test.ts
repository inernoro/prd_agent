import { describe, expect, it } from 'vitest';
import { toUserReadableErrorMessage } from './userReadableError';

const options = {
  fallbackMessage: '文件上传未完成',
  recoveryMessage: '请检查文件后重新上传。',
};

describe('toUserReadableErrorMessage', () => {
  it.each([
    ['project_recycle_unconfirmed', '核对恢复结果'],
    ['project_recycle_absent', '刷新原对话'],
    ['project_recycle_queue_timeout', '启动排队超时'],
    ['project_recycle_not_replaced', '重新发起回收'],
  ])('回收核对结果不误报为输入错误 %s', (code, recovery) => {
    const text = toUserReadableErrorMessage({ code, message: 'upstream detail' }, options);
    expect(text).toContain(recovery);
    expect(text).not.toMatch(/检查输入|upstream detail/);
  });
  it.each([
    ['PROJECT_GITHUB_AUTH', '重新连接 GitHub'],
    ['PROJECT_GITHUB_ACCESS', '写入权限'],
    ['PROJECT_GITHUB_LIMIT', '稍后再批准'],
    ['PROJECT_GITHUB_UNCONFIRMED', '先核对分支记录'],
  ])('项目审批失败保留明确原因与恢复动作 %s', (code, recovery) => {
    const text = toUserReadableErrorMessage({ code, message: 'upstream detail' }, options);
    expect(text).toContain(recovery);
    expect(text).toContain('草稿已保留');
    expect(text).not.toContain('upstream detail');
  });

  it.each(['上游暂时没有响应，请检查输入后重试。', 'HttpRequestException at http://internal.invalid/capabilities'])(
    '生成服务未就绪时保留服务故障提示，不让用户修改稿件或看到诊断信息（%s）', message => {
      const text = toUserReadableErrorMessage({ code: 'RUNTIME_NOT_READY', message }, {
        fallbackMessage: '操作未完成', recoveryMessage: '请检查输入后重试。',
      });
      expect(text).toContain('生成服务暂时不可用');
      expect(text).toContain('请稍后重试');
      expect(text).not.toMatch(/检查输入|HttpRequestException|internal\.invalid/);
    },
  );

  it('从标准错误响应中提取用户文案并补充恢复动作', () => {
    const message = toUserReadableErrorMessage(
      '{"success":false,"data":null,"error":{"code":"INVALID_FORMAT","message":"文件内容无法解析"},"traceId":"trace-1"}',
      options,
    );

    expect(message).toBe('文件内容无法解析，请检查文件后重新上传。');
    expect(message).not.toMatch(/success|traceId|INVALID_FORMAT/);
  });

  it('屏蔽内部诊断和上游协议错误', () => {
    const message = toUserReadableErrorMessage(
      { code: 'UPLOAD_FAILED', message: 'Input must have at least 1 token. requestId=req-1' },
      options,
    );

    expect(message).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(message).not.toMatch(/token|requestId/i);
  });

  it('把服务异常归类为稳定用户提示', () => {
    const message = toUserReadableErrorMessage(
      { code: 'SERVER_UNAVAILABLE', message: 'HTTP 503 /api/files' },
      options,
    );

    expect(message).toBe('服务暂时不可用，请检查文件后重新上传。');
    expect(message).not.toMatch(/HTTP|\/api\//i);
  });

  it('保留已经包含恢复动作的安全中文文案', () => {
    const message = toUserReadableErrorMessage(
      { code: 'INVALID_FORMAT', message: '文件格式不受支持，请更换文件后重试。' },
      options,
    );

    expect(message).toBe('文件格式不受支持，请更换文件后重试。');
  });

  it('保留损坏文件的已确认固定恢复文案，不把它泛化成重新上传', () => {
    const backendMessage = '文件无法解析，请确认文件未损坏并重新选择';
    expect(toUserReadableErrorMessage({ code: 'INVALID_FORMAT', message: backendMessage }, options)).toBe(backendMessage);
  });

  it.each([
    ['文档标题不能为空', '文档标题不能为空，请检查文件后重新上传。'],
    ['文档标题最长 200 字符', '文档标题最长 200 字符，请检查文件后重新上传。'],
    ['请选择要上传的文件', '请选择要上传的文件'],
  ])('INVALID_FORMAT 保留可直接纠正的字段校验：%s', (backendMessage, expected) => {
    const message = toUserReadableErrorMessage(
      { code: 'INVALID_FORMAT', message: backendMessage },
      options,
    );

    expect(message).toBe(expected);
  });

  it('权限不足时提示联系管理员而不是要求重新登录', () => {
    const message = toUserReadableErrorMessage(
      { code: 'PERMISSION_DENIED', message: 'forbidden' },
      options,
    );

    expect(message).toBe('当前账号没有执行此操作的权限，请联系管理员开通后重试。');
    expect(message).not.toContain('重新登录');
  });

  it('工作区仍在生成时保留取消任务的恢复动作', () => {
    const message = toUserReadableErrorMessage(
      { code: 'WORKSPACE_GENERATION_ACTIVE', message: 'internal detail' },
      options,
    );

    expect(message).toBe('该项目仍有图片正在生成，请先取消任务并等待状态结束后再删除。');
  });

  it('重复订阅时引导返回列表查看已有内容而不是继续重试', () => {
    const message = toUserReadableErrorMessage(
      { code: 'ALREADY_EXISTS', message: '该目录已订阅 (ID: internal-entry-id)' },
      options,
    );

    expect(message).toBe('相同内容已存在，请返回列表刷新并查看已有内容。');
    expect(message).not.toContain('internal-entry-id');
    expect(message).not.toContain(options.fallbackMessage);
  });

  it('视觉项目不存在时引导返回并刷新项目列表', () => {
    const message = toUserReadableErrorMessage(
      { code: 'WORKSPACE_NOT_FOUND', message: 'workspace missing' },
      options,
    );

    expect(message).toBe('当前视觉项目不存在或已被删除，请返回项目列表并刷新后重新打开。');
    expect(message).not.toContain(options.fallbackMessage);
  });

  it.each([
    ['HAS_SPECIAL_MODELS', '以下模型被设置为系统模型，请先取消设置后再删除平台：主模型(生图模型)'],
    ['HAS_MODEL_POOL_REFS', '平台下的模型被以下模型池引用，请先从模型池移除：默认视觉池、备用视觉池'],
  ])('平台删除阻塞时保留受影响名称和恢复动作：%s', (code, backendMessage) => {
    const message = toUserReadableErrorMessage({ code, message: backendMessage }, options);

    expect(message).toBe(backendMessage);
  });

  it('屏蔽浏览器网络错误和模型协议诊断', () => {
    const networkMessage = toUserReadableErrorMessage(new TypeError('Failed to fetch'), options);
    const protocolMessage = toUserReadableErrorMessage(
      new Error('HTTP 502 provider image model protocol mismatch'),
      options,
    );

    expect(networkMessage).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(protocolMessage).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(`${networkMessage} ${protocolMessage}`).not.toMatch(/fetch|HTTP|provider|model|protocol/i);
  });

  it('已知错误码携带未登记文案时也不直接展示', () => {
    const message = toUserReadableErrorMessage(
      { code: 'INVALID_FORMAT', message: '文件内部处理失败，请联系服务负责人。' },
      options,
    );

    expect(message).toBe('文件上传未完成，请检查文件后重新上传。');
  });

  it('已登记错误码不会因文案含恢复词而绕过严格映射', () => {
    const message = toUserReadableErrorMessage(
      { code: 'INVALID_FORMAT', message: '服务返回格式异常，请稍后重试。' },
      options,
    );

    expect(message).toBe('文件上传未完成，请检查文件后重新上传。');
  });

  it('未登记稳定业务码的安全文案包含恢复动作时予以保留', () => {
    const message = toUserReadableErrorMessage(
      { code: 'NEW_BUSINESS_RULE', message: '当前内容尚未准备完成，请返回列表刷新后重试。' },
      options,
    );

    expect(message).toBe('当前内容尚未准备完成，请返回列表刷新后重试。');
  });

  it('未登记业务码仍屏蔽技术字段名', () => {
    const message = toUserReadableErrorMessage(
      { code: 'NEW_BUSINESS_RULE', message: 'profileKey 字段无效，请检查输入后重试。' },
      options,
    );

    expect(message).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(message).not.toContain('profileKey');
  });

  it.each([
    ['PROFILE_KEY_EMPTY', '运行配置缺少可用密钥，请先在模型平台完成配置后重试。'],
    ['UNSUPPORTED_TYPE', '当前文件类型不受支持，请更换文件类型后重试。'],
    ['GENERATION_FAILED', '智能生成未完成，请稍后重试。'],
  ])('为既有未覆盖错误码 %s 提供可执行恢复动作', (code, expected) => {
    expect(toUserReadableErrorMessage({ code, message: '原始错误不应展示' }, options)).toBe(expected);
  });

  it('显式允许的错误码仍会屏蔽网络地址和密钥', () => {
    const connection = toUserReadableErrorMessage(
      { code: 'VALIDATION_ERROR', message: 'connect ECONNREFUSED 10.0.0.5:443' },
      options,
    );
    const credential = toUserReadableErrorMessage(
      { code: 'INVALID_FORMAT', message: 'invalid API key sk-example-secret' },
      options,
    );

    expect(connection).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(credential).toBe('文件上传未完成，请检查文件后重新上传。');
    expect(`${connection} ${credential}`).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|API key|sk-/i);
  });

  it('为已登记认证错误保留明确的结果和恢复动作', () => {
    const locked = toUserReadableErrorMessage(
      { code: 'ACCOUNT_LOCKED', message: '账号已被锁定，请在 73 秒后重试' },
      options,
    );
    const sso = toUserReadableErrorMessage(
      { code: 'PASSWORD_LOGIN_DISABLED', message: '当前环境已禁用密码登录，请使用 SSO 登录' },
      options,
    );
    const expiredTicket = toUserReadableErrorMessage(
      { code: 'SYNTHETIC_LOGIN_TICKET_INVALID', message: '一次性登录入口已失效，请重新生成后再试' },
      options,
    );

    expect(locked).toBe('账号已被锁定，请在 73 秒后重试。');
    expect(sso).toBe('当前环境已禁用密码登录，请使用 SSO 登录。');
    expect(expiredTicket).toBe('一次性登录入口已失效，请重新生成后再试。');
  });

  it('账号锁定错误只提取受约束的等待秒数', () => {
    const message = toUserReadableErrorMessage(
      { code: 'ACCOUNT_LOCKED', message: '账号已被锁定，请在 10 秒后重试，traceId=secret' },
      options,
    );

    expect(message).toBe('账号已被锁定，请稍后重试。');
    expect(message).not.toContain('traceId');
  });

  it.each([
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
  ])('为 SSO 授权错误 %s 提供对应恢复动作', (code, expected) => {
    const message = toUserReadableErrorMessage(
      { code, message: '不应直接展示的服务端文案' },
      options,
    );

    expect(message).toBe(expected);
    expect(message).not.toContain(options.fallbackMessage);
  });

  it('平台模型列表变化后保留刷新和级联删除恢复动作', () => {
    const message = toUserReadableErrorMessage(
      {
        code: 'HAS_MODELS',
        message: '该平台下有3个模型，无法删除。如需级联删除，请添加 ?cascade=true 参数',
      },
      options,
    );

    expect(message).toBe('该平台下仍有模型，请刷新页面确认后选择级联删除，或先移除模型再重试。');
    expect(message).not.toMatch(/cascade|参数/);
  });

  it.each([
    ['INVALID_INVITE_CODE', '邀请码无效或已使用，请更换邀请码后重试。'],
    ['INVALID_INVITE_LINK', '邀请入口无效，请联系邀请人重新生成。'],
    ['INVITE_EXPIRED', '邀请码已过期，请联系邀请人重新生成。'],
    ['ALREADY_MEMBER', '当前账号已加入该群组，请返回群组列表查看。'],
    ['GROUP_FULL', '群组人数已达上限，请联系群组管理员处理。'],
  ])('为群组加入错误 %s 提供可执行的恢复动作', (code, expected) => {
    const message = toUserReadableErrorMessage(
      { code, message: '不应直接展示的服务端文案' },
      options,
    );

    expect(message).toBe(expected);
    expect(message).not.toContain(options.fallbackMessage);
  });

  it.each([
    ['SESSION_EXPIRED', '当前会话已过期，请返回后重新打开。'],
    ['SHARE_EXPIRED', '分享入口已过期，请联系分享者重新生成。'],
    ['INVALID_STATE', '内容状态已发生变化，请刷新页面确认后重试。'],
    ['STALE_UPDATE', '内容已被其他操作更新，请刷新页面后重新提交。'],
    ['QUOTA_EXCEEDED', '当前可用额度不足，请联系管理员补充额度后重试。'],
    ['LLM_QUOTA_EXCEEDED', '上游 AI 服务可用额度已用尽或达到用量上限，本次操作未完成。管理员需要检查服务额度或切换可用配置，处理后再重试。'],
    ['ASSET_NOT_FOUND', '这张生成图片已失效，请重新生成预览后再使用。'],
    ['AVATAR_NOT_FOUND', '头像文件已失效，请重新上传或生成后再试。'],
    ['AVATAR_STORAGE_UNAVAILABLE', '头像存储暂时不可用，原头像未变更，请稍后重试。'],
    ['TAPD_AUTH_INVALID', 'TAPD 登录凭据已失效，请刷新并替换 TAPD Cookie 后重试。'],
    ['TEAM_LEADER_TRANSFER_REQUIRED', '团队负责人不能直接退出，请先在成员管理中将负责人移交给其他成员。'],
    ['INVALID_CONFIG', '模型配置不完整，请先在模型平台补充 API 地址和密钥后再测试。'],
    ['DUPLICATE_MODEL', '该模型名称已存在，请刷新模型列表后确认；如需新增，请改用其他模型名称。'],
    ['DUPLICATE_NAME', '该名称已存在，请刷新列表后确认；如需新增，请改用其他名称。'],
    ['DOCUMENT_ASSET_CLEANUP_FAILED', '文件清理暂时未完成，请稍后重试删除。'],
    ['NO_PRD_DOCUMENT', '当前群组尚未绑定 PRD 文档，请先在群组设置中绑定后重试。'],
    ['INVALID_ATTACHMENT', '评论中包含已失效或无权使用的图片，请移除后重新上传再提交。'],
  ])('为稳定业务错误 %s 使用已登记文案而不是通用输入提示', (code, expected) => {
    const message = toUserReadableErrorMessage(
      { code, message: 'HTTP 500 provider traceId=secret' },
      options,
    );

    expect(message).toBe(expected);
    expect(message).not.toMatch(/HTTP|provider|traceId/i);
  });

  it.each([
    ['SHORT_VIDEO_INTERRUPTED', '短视频解析因服务重启而中断，请重新解析。'],
    ['SHORT_VIDEO_TIMEOUT', '短视频解析等待超时，请重新解析。'],
  ])('为短视频后台失败分类 %s 保留重新解析动作', (code, expected) => {
    expect(toUserReadableErrorMessage({ code, message: '内部诊断不得展示' }, options)).toBe(expected);
  });
});

describe('GitHub 错误契约', () => {
  it.each([
    ['GITHUB_RATE_LIMITED', 'GitHub 调用频率已达上限，请在 16:20:00 后重试'],
    ['GITHUB_REPO_NOT_VISIBLE', '仓库 acme/site 不存在，或你的 GitHub 账号无权访问；请核对仓库地址，或重新连接 GitHub 账号并授予私有仓权限后重试'],
    ['GITHUB_NOT_CONNECTED', '尚未连接 GitHub 账号，请先在知识库里连接后重试'],
    ['GITHUB_TOKEN_EXPIRED', 'GitHub 连接已过期，请重新授权'],
  ])('%s 的后端指引必须原样到达用户，不被通用兜底吃掉', (code, message) => {
    // 这几条文案的关键信息恰恰是拉丁标识符（哪个仓库、几点恢复），
    // 净化器一刀切拒掉的话，用户只会看到「请检查文件后重新上传」，既不知道等多久也不知道是哪个仓库。
    const out = toUserReadableErrorMessage({ code, message }, options);
    expect(out).toContain(message);
    expect(out).not.toContain(options.fallbackMessage);
  });

  it.each([
    // 这两条走的是 ThrowIfErrorAsync / Forbidden() 工厂，不是 RepoNotVisible 工厂——
    // 上一轮的用例只覆盖了后者，于是「已放行」在真实路径上并不成立（净化器的恢复动作判据仍会挡掉）。
    ['GITHUB_REPO_NOT_VISIBLE', '读取 acme/site@main 目录树失败：可能是仓库或分支不存在，也可能是这个 GitHub 账号无权访问；请核对地址，或重新连接 GitHub 账号并授予私有仓权限后重试'],
    ['GITHUB_FORBIDDEN', 'GitHub 拒绝访问该资源，请确认这个 GitHub 账号对该仓库有读取权限后重试'],
  ])('%s 走真实抛出路径时也必须原样到达用户', (code, message) => {
    const out = toUserReadableErrorMessage({ code, message }, options);
    expect(out).toContain(message);
    expect(out).not.toContain(options.fallbackMessage);
  });

  it('上游异常仍被替换成固定文案，不透传 HTTP 码', () => {
    const out = toUserReadableErrorMessage(
      { code: 'GITHUB_UPSTREAM_ERROR', message: 'GitHub API 异常（HTTP 502）' },
      options,
    );
    expect(out).toBe('GitHub 服务暂时异常，请稍后重试。');
    expect(out).not.toMatch(/HTTP|502/);
  });

  it.each([
    // 仓库名与目录路径会正当地撞上「像技术标识符」的那几个词：`model-service` 命中 model，
    // `acme/site/api/docs@main` 命中 /api/。上一轮的用例一律用 acme/site，恰好绕开了这些词，
    // 于是「已放行」在真实仓库名上并不成立——用户看到的仍是通用兜底。
    ['GITHUB_REPO_NOT_VISIBLE', '仓库 acme/model-service 不存在，或你的 GitHub 账号无权访问；请核对仓库地址后重试'],
    ['GITHUB_REPO_NOT_VISIBLE', '读取 acme/site/api/docs@main 目录树失败：可能是目录不存在，请核对地址后重试'],
    ['GITHUB_FORBIDDEN', '仓库 acme/protocol-docs 拒绝访问，请确认这个 GitHub 账号有读取权限后重试'],
  ])('%s 的文案里出现仓库名 / 目录路径时不被当成内部诊断', (code, message) => {
    const out = toUserReadableErrorMessage({ code, message }, options);
    expect(out).toContain(message);
    expect(out).not.toContain(options.fallbackMessage);
  });

  it.each([
    // 放行的只是「像标识符」的那几个词；HTTP 码、URL、凭据词对同一批码照样是硬拒绝。
    ['GITHUB_REPO_NOT_VISIBLE', '仓库 acme/model-service 读取失败（HTTP 500），请稍后重试'],
    ['GITHUB_FORBIDDEN', '请带上 api-key 重新请求 https://api.github.com/repos 后重试'],
    ['GITHUB_RATE_LIMITED', 'GitHub 限额耗尽，requestId=abc123，请稍后重试'],
  ])('%s 仍然拒绝真正的诊断片段', (code, message) => {
    const out = toUserReadableErrorMessage({ code, message }, options);
    expect(out).toContain(options.fallbackMessage);
    expect(out).not.toContain(message);
  });

  it('像标识符的那几个词只对 GitHub 契约码放行，别的码照旧拒绝', () => {
    const out = toUserReadableErrorMessage(
      { code: 'SOME_OTHER_CODE', message: '调用 model 服务失败，请稍后重试' },
      options,
    );
    expect(out).toContain(options.fallbackMessage);
  });

  it('放行只针对登记过的 GitHub 契约码，别的码照旧兜底', () => {
    const out = toUserReadableErrorMessage(
      { code: 'SOME_NEW_CODE', message: 'GitHub acme/site 出错了，请重试' },
      options,
    );
    expect(out).toContain(options.fallbackMessage);
  });
});
