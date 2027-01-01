/**
 * 统一 API 路径配置
 *
 * 使用方式:
 *   import { api } from '@/services/api';
 *   fetch(api.mds.models());           // GET /api/mds
 *   fetch(api.mds.model(id));          // GET /api/mds/{id}
 *   fetch(api.visualAgent.workspaces.detail(id)); // GET /api/visual-agent/image-master/workspaces/{id}/detail
 */

// ============ Auth 认证 ============
export const api = {
  auth: {
    login: () => '/api/v1/auth/login',
    ssoOptions: () => '/api/v1/auth/miduo-planet/options',
    miduoPlanetLogin: () => '/api/v1/auth/miduo-planet/login',
    loginMethods: () => '/api/v1/auth/methods',
    removeLoginMethod: (id: string) => `/api/v1/auth/methods/${encodeURIComponent(id)}`,
    googleAuthorize: () => '/api/v1/auth/methods/google/authorize',
    googleStart: () => '/api/v1/auth/methods/google/start',
    googleLogin: () => '/api/v1/auth/methods/google/login',
    googleBindStart: () => '/api/v1/auth/methods/google/bind/start',
    googleBind: () => '/api/v1/auth/methods/google/bind',
    passkeyCreateOptions: () => '/api/v1/auth/methods/passkeys/create/options',
    passkeyCreate: () => '/api/v1/auth/methods/passkeys/create',
    passkeyLoginOptions: () => '/api/v1/auth/methods/passkeys/login/options',
    passkeyLogin: () => '/api/v1/auth/methods/passkeys/login',
    cdsStart: () => '/api/v1/auth/cds/start',
    cdsStatusStart: () => '/api/v1/auth/cds/status/start',
    cdsComplete: () => '/api/v1/auth/cds/complete',
    cdsProjectAccounts: () => '/api/v1/auth/cds/accounts',
    cdsSelectProjectAccount: () => '/api/v1/auth/cds/accounts/select',
    cdsBinding: () => '/api/v1/auth/cds/binding',
    cdsBindingStatus: () => '/api/v1/auth/cds/binding/status',
    cdsBindingStart: () => '/api/v1/auth/cds/binding/start',
    cdsBindingComplete: () => '/api/v1/auth/cds/binding/complete',
    cdsBindingConfirmation: () => '/api/v1/auth/cds/binding/confirmation',
    cdsBindingCancel: () => '/api/v1/auth/cds/binding/cancel',
    syntheticLoginExchange: () => '/api/v1/auth/synthetic/exchange',
    register: () => '/api/v1/auth/register',
    refresh: () => '/api/v1/auth/refresh',
    validatePassword: () => '/api/v1/auth/validate-password',
    resetPassword: () => '/api/v1/auth/reset-password',
    changePassword: () => '/api/v1/auth/change-password',
  },

  // ============ Authz 权限 ============
  authz: {
    me: () => '/api/authz/me',
    catalog: () => '/api/authz/catalog',
    menuCatalog: () => '/api/authz/menu-catalog',
    systemRoles: {
      list: () => '/api/authz/system-roles',
      byKey: (key: string) => `/api/authz/system-roles/${key}`,
      resetBuiltins: () => '/api/authz/system-roles/reset-builtins',
    },
    users: {
      authz: (userId: string) => `/api/authz/users/${userId}/authz`,
    },
  },

  // ============ LLM Gateway 一键登录 ============
  llmGateway: {
    ssoTicket: () => '/api/llm-gateway/sso/ticket',
  },

  // ============ Users 用户管理 ============
  users: {
    list: () => '/api/users',
    byId: (userId: string) => `/api/users/${userId}`,
    profile: (userId: string) => `/api/users/${userId}/profile`,
    role: (userId: string) => `/api/users/${userId}/role`,
    status: (userId: string) => `/api/users/${userId}/status`,
    password: (userId: string) => `/api/users/${userId}/password`,
    avatar: (userId: string) => `/api/users/${userId}/avatar`,
    avatarUpload: (userId: string) => `/api/users/${userId}/avatar/upload`,
    displayName: (userId: string) => `/api/users/${userId}/display-name`,
    unlock: (userId: string) => `/api/users/${userId}/unlock`,
    unlockEmergencyPassword: (userId: string) => `/api/users/${encodeURIComponent(userId)}/emergency-password/unlock`,
    forceExpire: (userId: string) => `/api/users/${userId}/force-expire`,
    forceExpireAll: () => '/api/users/force-expire-all',
    loginPage: () => '/api/users/login-page',
    miduoSsoConfig: () => '/api/users/miduo-sso/config',
    miduoSsoImport: () => '/api/users/miduo-sso/bindings/import',
    inviteCodes: () => '/api/users/invite-codes',
    prepare: () => '/api/users/safety/prepare',
    restore: () => '/api/users/safety/restore',
    audit: () => '/api/users/safety/audit',
    investigate: () => '/api/users/safety/investigate',
    endView: () => '/api/v1/auth/end-view',
    endSession: () => '/api/v1/auth/end-session',
    bulk: () => '/api/users/bulk',
    bulkDelete: () => '/api/users/bulk-delete',
  },

  // ============ Groups 群组管理 ============
  groups: {
    list: () => '/api/groups',
    byId: (groupId: string) => `/api/groups/${groupId}`,
    members: (groupId: string) => `/api/groups/${groupId}/members`,
    removeMember: (groupId: string, userId: string) => `/api/groups/${groupId}/members/${userId}`,
    regenerateInvite: (groupId: string) => `/api/groups/${groupId}/regenerate-invite`,
    messages: (groupId: string) => `/api/groups/${groupId}/messages`,
    gaps: {
      list: (groupId: string) => `/api/v1/groups/${groupId}/gaps`,
      status: (groupId: string, gapId: string) => `/api/v1/groups/${groupId}/gaps/${gapId}/status`,
      summaryReport: (groupId: string) => `/api/v1/groups/${groupId}/gaps/summary-report`,
    },
  },

  // ============ MDS 模型管理 ============
  mds: {
    models: () => '/api/mds',
    model: (id: string) => `/api/mds/${id}`,

    // 平台
    platforms: {
      list: () => '/api/mds/platforms',
      byId: (id: string) => `/api/mds/platforms/${id}`,
    },

    // 模型分组
    modelGroups: {
      list: () => '/api/mds/model-groups',
      byId: (id: string) => `/api/mds/model-groups/${id}`,
      forApp: () => '/api/mds/model-groups/for-app',
      healthOverview: (days?: number) =>
        days != null
          ? `/api/mds/model-groups/health-overview?days=${encodeURIComponent(days)}`
          : '/api/mds/model-groups/health-overview',
      usage: (id: string) => `/api/mds/model-groups/${id}/usage`,
      unbind: (id: string) => `/api/mds/model-groups/${id}/unbind`,
      resetModelHealth: (groupId: string, modelId: string) =>
        `/api/mds/model-groups/${groupId}/reset-model-health?modelId=${encodeURIComponent(modelId)}`,
      resetAllHealth: (groupId: string) =>
        `/api/mds/model-groups/${groupId}/reset-all-health`,
    },

    // 调度器配置
    schedulerConfig: () => '/api/mds/scheduler-config',
  },

  // ============ Lab 实验室 ============
  lab: {
    impersonate: () => '/api/lab/impersonate',
    simulateMessage: () => '/api/lab/simulate-message',
    simulateStreamMessages: () => '/api/lab/simulate-stream-messages',

    // 模型实验
    model: {
      experiments: {
        list: () => '/api/lab/model/experiments',
        byId: (id: string) => `/api/lab/model/experiments/${id}`,
      },
      modelOptions: (purpose: string = 'chat') => `/api/lab/model/model-options?purpose=${encodeURIComponent(purpose)}`,
      modelSets: () => '/api/lab/model/model-sets',
      labGroups: {
        list: () => '/api/lab/model/lab-groups',
        byId: (id: string) => `/api/lab/model/lab-groups/${id}`,
      },
      runsStream: () => '/api/lab/model/runs/stream',
    },

    // 模型测试
    modelTest: {
      stubs: {
        list: () => '/api/lab/model-test/stubs',
        byId: (id: string) => `/api/lab/model-test/stubs/${id}`,
        clear: () => '/api/lab/model-test/stubs/clear',
      },
      simulate: {
        downgrade: () => '/api/lab/model-test/simulate/downgrade',
        recover: () => '/api/lab/model-test/simulate/recover',
      },
      healthCheck: () => '/api/lab/model-test/health-check',
      groupMonitoring: (groupId: string) => `/api/lab/model-test/groups/${groupId}/monitoring`,
    },
  },

  // ============ Logs 日志 ============
  logs: {
    api: {
      list: () => '/api/logs/api',
      byId: (id: string) => `/api/logs/api/${id}`,
      meta: () => '/api/logs/api/meta',
    },
    llm: {
      list: () => '/api/logs/llm',
      byId: (id: string) => `/api/logs/llm/${id}`,
      replayCurl: (id: string) => `/api/logs/llm/${id}/replay-curl`,
      restoreText: (id: string) => `/api/logs/llm/${id}/restore-text`,
      meta: () => '/api/logs/llm/meta',
      modelStats: () => '/api/logs/llm/model-stats',
      batchModelStats: () => '/api/logs/llm/model-stats/batch',
      appSummary: () => '/api/logs/llm/app-summary',
      timeseries: () => '/api/logs/llm/timeseries',
      sessions: () => '/api/logs/llm/sessions',
    },
    settings: {
      llm: () => '/api/logs/settings/llm',
    },
  },

  authorizationHealth: {
    overview: () => '/api/authorization-health',
  },

  // ============ Team Activity 团队动态 ============
  teamActivity: {
    logs: () => '/api/team-activity/logs',
    modules: () => '/api/team-activity/modules',
    stats: () => '/api/team-activity/stats',
    insights: () => '/api/team-activity/insights',
    insightState: () => '/api/team-activity/insights/state',
    insightToRequirement: () => '/api/team-activity/insights/to-requirement',
    experienceMap: () => '/api/team-activity/experience-map',
    experienceTrend: () => '/api/team-activity/experience-trend',
    endpointDetail: () => '/api/team-activity/endpoint-detail',
  },

  // ============ Skills 技能管理 ============
  skills: {
    list: () => '/api/skills',
    byKey: (skillKey: string) => `/api/skills/${encodeURIComponent(skillKey)}`,
  },


  // ============ Prompts (系统提示词 + 覆盖) ============
  prompts: {
    system: {
      get: () => '/api/prompts/system',
      reset: () => '/api/prompts/system/reset',
    },
    overrides: {
      imageGenPlan: () => '/api/prompts/overrides/image-gen-plan',
    },
  },

  // ============ Data 数据管理 ============
  data: {
    config: {
      export: () => '/api/data/config/export',
      import: () => '/api/data/config/import',
      importPreview: () => '/api/data/config/import/preview',
    },
    summary: () => '/api/data/summary',
    purge: () => '/api/data/purge',
    users: {
      preview: () => '/api/data/users/preview',
      purge: () => '/api/data/users/purge',
    },
    documents: {
      content: (documentId: string, groupId: string) => `/api/data/documents/${documentId}/content?groupId=${groupId}`,
    },
  },

  // ============ Data Migration 数据迁移 ============
  dataMigration: {
    mappings: () => '/api/data-migration/mappings',
    collections: {
      data: (collectionName: string) => `/api/data-migration/collections/${collectionName}/data`,
      validation: (collectionName: string) => `/api/data-migration/collections/${collectionName}/validation`,
      delete: (collectionName: string) => `/api/data-migration/collections/${collectionName}`,
      document: (collectionName: string, documentId: string) => `/api/data-migration/collections/${collectionName}/documents/${documentId}`,
    },
    apps: {
      delete: (appName: string) => `/api/data-migration/apps/${appName}`,
    },
  },

  // ============ Assets 资源管理 ============
  assets: {
    avatars: {
      nohead: () => '/api/assets/avatars/nohead',
    },
    homepage: {
      list: () => '/api/assets/homepage/list',
      upload: () => '/api/assets/homepage/upload',
      bySlot: (slot: string) => `/api/assets/homepage/${encodeURIComponent(slot)}`,
      adoptImageRun: () => '/api/assets/homepage/adopt-image-run',
    },
  },

  // 首页资源（任意登录用户可读，用于 LandingPage 覆盖默认素材）
  homepageAssets: () => '/api/homepage/assets',

  // ============ 登录后首页 ============
  home: {
    // 「继续上次」：跨智能体聚合当前用户最近活跃的工作实体
    recentWork: () => '/api/home/recent-work',
  },

  // ============ Executive 总裁面板 ============
  executive: {
    overview: () => '/api/executive/overview',
    trends: () => '/api/executive/trends',
    team: () => '/api/executive/team',
    agents: () => '/api/executive/agents',
    models: () => '/api/executive/models',
    leaderboard: () => '/api/executive/leaderboard',
    teamInsights: () => '/api/executive/team-insights',
  },

  // ============ Profile 自服务 ============
  profile: {
    avatarUpload: () => '/api/profile/avatar/upload',
    avatar: () => '/api/profile/avatar',
    avatarApplyGenerated: () => '/api/profile/avatar/apply-generated',
    avatarGenerationRuns: () => '/api/profile/avatar/generation-runs',
    avatarGenerationRun: (runId: string) => `/api/profile/avatar/generation-runs/${runId}`,
    avatarGenerationRunStream: (runId: string) => `/api/profile/avatar/generation-runs/${runId}/stream`,
    publicPage: () => '/api/profile/public-page',
  },

  // ============ Dashboard 仪表盘 ============
  dashboard: {
    notifications: {
      claimToast: () => '/api/dashboard/notifications/claim-toast',
      handleBatch: () => '/api/dashboard/notifications/handle-batch',
      list: () => '/api/dashboard/notifications',
      handle: (id: string) => `/api/dashboard/notifications/${id}/handle`,
      handleAll: () => '/api/dashboard/notifications/handle-all',
      subscriptions: () => '/api/dashboard/notifications/subscriptions',
      subscriptionDefaultProfile: () => '/api/dashboard/notifications/subscriptions/default-profile',
      subscription: (topicKey: string) => `/api/dashboard/notifications/subscriptions/${encodeURIComponent(topicKey)}`,
      testSubscription: (topicKey: string) => `/api/dashboard/notifications/subscriptions/${encodeURIComponent(topicKey)}/test`,
    },
    userPreferences: {
      get: () => '/api/dashboard/user-preferences',
      navOrder: () => '/api/dashboard/user-preferences/nav-order',
      navHidden: () => '/api/dashboard/user-preferences/nav-hidden',
      navLayout: () => '/api/dashboard/user-preferences/nav-layout',
      theme: () => '/api/dashboard/user-preferences/theme',
      webPageAsk: () => '/api/dashboard/user-preferences/web-page-ask',
      visualAgent: () => '/api/dashboard/user-preferences/visual-agent',
      literaryAgent: () => '/api/dashboard/user-preferences/literary-agent',
      agentSwitcher: () => '/api/dashboard/user-preferences/agent-switcher',
      homeLauncher: () => '/api/dashboard/user-preferences/home-launcher',
      docStorePins: () => '/api/dashboard/user-preferences/doc-store-pins',
      transcriptLexicon: () => '/api/dashboard/user-preferences/transcript-lexicon',
      transcriptLexiconSystem: () => '/api/dashboard/user-preferences/transcript-lexicon/system',
    },
    stats: {
      overview: () => '/api/dashboard/stats/overview',
      tokenUsage: () => '/api/dashboard/stats/token-usage',
      messageTrend: () => '/api/dashboard/stats/message-trend',
      activeGroups: () => '/api/dashboard/stats/active-groups',
      gapStats: () => '/api/dashboard/stats/gap-stats',
    },
  },

  // ============ Visual Agent 视觉创作 ============
  visualAgent: {
    // 视觉创作自有的图生视频端点（appKey=visual-agent，与 video-agent 隔离，遵循 app-identity 规则）
    videoGen: {
      runs: {
        create: () => '/api/visual-agent/video-gen/runs',
        byId: (runId: string) => `/api/visual-agent/video-gen/runs/${runId}`,
        cancel: (runId: string) => `/api/visual-agent/video-gen/runs/${runId}/cancel`,
        stream: (runId: string) => `/api/visual-agent/video-gen/runs/${runId}/stream`,
      },
    },
    imageMaster: {
      sessions: {
        list: () => '/api/visual-agent/image-master/sessions',
        byId: (id: string) => `/api/visual-agent/image-master/sessions/${id}`,
        messages: (sessionId: string) => `/api/visual-agent/image-master/sessions/${sessionId}/messages`,
        canvas: (id: string) => `/api/visual-agent/image-master/sessions/${id}/canvas`,
      },
      workspaces: {
        list: () => '/api/visual-agent/image-master/workspaces',
        byId: (id: string) => `/api/visual-agent/image-master/workspaces/${id}`,
        detail: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/detail`,
        unpublish: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/unpublish`,
        viewport: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/viewport`,
        messages: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/messages`,
        canvas: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/canvas`,
        canvasReconcile: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/canvas/reconcile`,
        assets: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/assets`,
        assetFile: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/assets/file`,
        asset: (id: string, assetId: string) => `/api/visual-agent/image-master/workspaces/${id}/assets/${assetId}`,
        imageGenRuns: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/image-gen/runs`,
        coverRefresh: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/cover/refresh`,
        generateTitle: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/generate-title`,
        article: {
          generateMarkers: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/article/generate-markers`,
          extractMarkers: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/article/extract-markers`,
          export: (id: string) => `/api/visual-agent/image-master/workspaces/${id}/article/export`,
          marker: (id: string, markerIndex: number) => `/api/visual-agent/image-master/workspaces/${id}/article/markers/${markerIndex}`,
        },
      },
      assets: {
        upload: () => '/api/visual-agent/image-master/assets',
        byId: (id: string) => `/api/visual-agent/image-master/assets/${id}`,
      },
      drawingBoard: {
        chat: () => '/api/visual-agent/image-master/drawing-board/chat',
      },
    },
    imageGen: {
      plan: () => '/api/visual-agent/image-gen/plan',
      clarify: () => '/api/visual-agent/image-gen/clarify',
      generate: () => '/api/visual-agent/image-gen/generate',
      sizeCaps: () => '/api/visual-agent/image-gen/size-caps',
      /** 获取所有生图场景的模型池（合并去重） */
      models: () => '/api/visual-agent/image-gen/models',
      /** 仅文生图(text2img)可用的模型池——分镜台关键帧等纯文生图场景用，避免选到 img2img/vision-only 池 */
      modelsText2Img: () => '/api/visual-agent/image-gen/models/text2img',
      /** 视觉分镜台：把想法/文章拆成镜头（含每镜关键帧图 prompt + 运动 prompt） */
      /** 根据平台侧模型ID获取适配信息（尺寸选项等） */
      adapterInfo: (modelId: string) => `/api/visual-agent/image-gen/adapter-info?modelId=${encodeURIComponent(modelId)}`,
      /** Visual Agent 域内日志查询（避免跨权限调用 /api/logs/llm） */
      logs: () => '/api/visual-agent/image-gen/logs',
      logsMeta: () => '/api/visual-agent/image-gen/logs/meta',
      logDetail: (id: string) => `/api/visual-agent/image-gen/logs/${id}`,
      runs: {
        create: () => '/api/visual-agent/image-gen/runs',
        byId: (runId: string) => `/api/visual-agent/image-gen/runs/${runId}`,
        cancel: (runId: string) => `/api/visual-agent/image-gen/runs/${runId}/cancel`,
      },
      batch: {
        stream: () => '/api/visual-agent/image-gen/batch/stream',
      },
    },
    uploadArtifacts: () => '/api/visual-agent/upload-artifacts',
  },

  // ============ PRD Agent ============
  prdAgent: {
    /** 提示词（只读，供 PRD Agent 页面快捷标签使用） */
    prompts: () => '/api/prd-agent/prompts',
    /** 系统提示词（只读，供 PRD Agent 页面展示系统提示词内容） */
    systemPrompts: () => '/api/prd-agent/prompts/system',
    /** PRD 评论 */
    comments: {
      list: (documentId: string, groupId: string) => `/api/v1/prd-comments?documentId=${documentId}&groupId=${groupId}&limit=200`,
      create: () => '/api/v1/prd-comments',
      delete: (commentId: string) => `/api/v1/prd-comments/${commentId}`,
    },
    /** 个人技能：单条 .skill.md 导出 / 导入 */
    skills: {
      exportMd: (skillKey: string) => `/api/prd-agent/skills/${encodeURIComponent(skillKey)}/export`,
      importMd: () => '/api/prd-agent/skills/import',
    },
  },

  // ============ PR Review V2（pr-review）============
  prReview: {
    auth: {
      status: () => '/api/pr-review/auth/status',
      // Device Flow（CDS 动态域名友好，无需 callback URL）
      deviceStart: () => '/api/pr-review/auth/device/start',
      devicePoll: () => '/api/pr-review/auth/device/poll',
      disconnect: () => '/api/pr-review/auth/connection',
    },
    items: {
      list: (page?: number, pageSize?: number) => {
        const q = new URLSearchParams();
        if (page) q.set('page', String(page));
        if (pageSize) q.set('pageSize', String(pageSize));
        const qs = q.toString();
        return `/api/pr-review/items${qs ? `?${qs}` : ''}`;
      },
      create: () => '/api/pr-review/items',
      byId: (id: string) => `/api/pr-review/items/${id}`,
      raw: (id: string) => `/api/pr-review/items/${id}/raw`,
      history: (id: string) => `/api/pr-review/items/${id}/history`,
      refresh: (id: string) => `/api/pr-review/items/${id}/refresh`,
      updateNote: (id: string) => `/api/pr-review/items/${id}/note`,
      delete: (id: string) => `/api/pr-review/items/${id}`,
      ai: {
        // 档 1 变更摘要
        summary: (id: string) => `/api/pr-review/items/${id}/ai/summary`,
        summaryStream: (id: string) => `/api/pr-review/items/${id}/ai/summary/stream`,
        // 档 3 对齐度检查
        alignment: (id: string) => `/api/pr-review/items/${id}/ai/alignment`,
        alignmentStream: (id: string) => `/api/pr-review/items/${id}/ai/alignment/stream`,
      },
    },
  },

  // ============ 共用 GitHub 连接中心（任何登录用户都能连自己的账号）============
  github: {
    auth: {
      status: () => '/api/github/auth/status',
      deviceStart: () => '/api/github/auth/device/start',
      devicePoll: () => '/api/github/auth/device/poll',
      disconnect: () => '/api/github/auth/connection',
    },
    repositories: (query?: string, page?: number, pageSize?: number) => {
      const q = new URLSearchParams();
      if (query) q.set('query', query);
      if (page) q.set('page', String(page));
      if (pageSize) q.set('pageSize', String(pageSize));
      const qs = q.toString();
      return `/api/github/repositories${qs ? `?${qs}` : ''}`;
    },
    branches: (owner: string, repo: string) =>
      `/api/github/branches?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`,
    tree: (owner: string, repo: string, path?: string, branch?: string) => {
      const q = new URLSearchParams({ owner, repo });
      if (path) q.set('path', path);
      if (branch) q.set('branch', branch);
      return `/api/github/tree?${q.toString()}`;
    },
    docDirectories: (owner: string, repo: string, branch?: string) => {
      const q = new URLSearchParams({ owner, repo });
      if (branch) q.set('branch', branch);
      return `/api/github/doc-directories?${q.toString()}`;
    },
  },

  // ============ 技术分析文档格式校验 Agent ============
  techDocFormatAgent: {
    github: {
      auth: {
        status: () => '/api/tech-doc-format-agent/github/auth/status',
        deviceStart: () => '/api/tech-doc-format-agent/github/auth/device/start',
        devicePoll: () => '/api/tech-doc-format-agent/github/auth/device/poll',
      },
      repositories: (query?: string, page?: number, pageSize?: number) => {
        const q = new URLSearchParams();
        if (query) q.set('query', query);
        if (page) q.set('page', String(page));
        if (pageSize) q.set('pageSize', String(pageSize));
        const qs = q.toString();
        return `/api/tech-doc-format-agent/github/repositories${qs ? `?${qs}` : ''}`;
      },
      tree: (owner: string, repo: string, path?: string, branch?: string) => {
        const q = new URLSearchParams();
        q.set('owner', owner);
        q.set('repo', repo);
        if (path) q.set('path', path);
        if (branch) q.set('branch', branch);
        return `/api/tech-doc-format-agent/github/tree?${q.toString()}`;
      },
      context: (owner: string, repo: string, path?: string, branch?: string) => {
        const q = new URLSearchParams();
        q.set('owner', owner);
        q.set('repo', repo);
        if (path) q.set('path', path);
        if (branch) q.set('branch', branch);
        return `/api/tech-doc-format-agent/github/context?${q.toString()}`;
      },
    },
  },

  // ============ Literary Agent 文学创作 ============
  literaryAgent: {
    prompts: {
      list: () => '/api/literary-agent/prompts',
      byId: (id: string) => `/api/literary-agent/prompts/${id}`,
      // 海鲜市场
      marketplace: () => '/api/literary-agent/prompts/marketplace',
      publish: (id: string) => `/api/literary-agent/prompts/${id}/publish`,
      unpublish: (id: string) => `/api/literary-agent/prompts/${id}/unpublish`,
      fork: (id: string) => `/api/literary-agent/prompts/${id}/fork`,
    },
    /** 文学创作工作区（应用身份隔离，避免跨权限调用 visual-agent） */
    workspaces: {
      list: () => '/api/literary-agent/workspaces',
      byId: (id: string) => `/api/literary-agent/workspaces/${id}`,
      detail: (id: string) => `/api/literary-agent/workspaces/${id}/detail`,
      assets: (id: string) => `/api/literary-agent/workspaces/${id}/assets`,
      illustrationHistory: (id: string) => `/api/literary-agent/workspaces/${id}/illustration-history`,
      restoreIllustration: (id: string, assetId: string) => `/api/literary-agent/workspaces/${id}/illustration-history/${assetId}/restore`,
      illustrationPrefs: (id: string) => `/api/literary-agent/workspaces/${id}/illustration-prefs`,
    },
    config: {
      get: () => '/api/literary-agent/config',
      referenceImage: () => '/api/literary-agent/config/reference-image',
      referenceImages: {
        list: () => '/api/literary-agent/config/reference-images',
        byId: (id: string) => `/api/literary-agent/config/reference-images/${id}`,
        image: (id: string) => `/api/literary-agent/config/reference-images/${id}/image`,
        activate: (id: string) => `/api/literary-agent/config/reference-images/${id}/activate`,
        deactivate: (id: string) => `/api/literary-agent/config/reference-images/${id}/deactivate`,
        active: () => '/api/literary-agent/config/reference-images/active',
        // 海鲜市场
        marketplace: () => '/api/literary-agent/config/reference-images/marketplace',
        publish: (id: string) => `/api/literary-agent/config/reference-images/${id}/publish`,
        unpublish: (id: string) => `/api/literary-agent/config/reference-images/${id}/unpublish`,
        fork: (id: string) => `/api/literary-agent/config/reference-images/${id}/fork`,
      },
      /** 获取统一模型池列表（文生图 + 图生图，合并去重） */
      models: () => '/api/literary-agent/config/models',
      /** 获取对话/标记生成模型池列表 */
      modelsChatPools: () => '/api/literary-agent/config/models/chat',
      /** 获取文生图模型池（无参考图场景） */
      modelsText2Img: () => '/api/literary-agent/config/models/text2img',
      /** 获取图生图模型池（有风格参考图场景） */
      modelsImg2Img: () => '/api/literary-agent/config/models/img2img',
      /** 获取所有模型池（文生图 + 图生图），一次性返回 */
      modelsAll: () => '/api/literary-agent/config/models/all',
      /** 兼容旧接口，根据是否有参考图自动选择 */
      modelsImageGen: () => '/api/literary-agent/config/models/image-gen',
      /** 获取主模型信息（用于显示标记生成使用的模型名称） */
      modelsMain: () => '/api/literary-agent/config/models/main',
    },
    /** 文学创作图片生成（应用身份隔离） */
    imageGen: {
      resolveModel: () => '/api/literary-agent/image-gen/resolve-model',
      resolveChatModel: () => '/api/literary-agent/image-gen/resolve-chat-model',
      adapterInfo: (modelId: string) => `/api/literary-agent/image-gen/adapter-info?modelId=${encodeURIComponent(modelId)}`,
      runs: {
        create: () => '/api/literary-agent/image-gen/runs',
        byRequest: (requestId: string) => `/api/literary-agent/image-gen/runs/by-request?requestId=${encodeURIComponent(requestId)}`,
        byId: (runId: string) => `/api/literary-agent/image-gen/runs/${runId}`,
        stream: (runId: string) => `/api/literary-agent/image-gen/runs/${runId}/stream`,
        cancel: (runId: string) => `/api/literary-agent/image-gen/runs/${runId}/cancel`,
      },
    },
  },

  // ============ Defect Agent 缺陷管理 ============
  defectAgent: {
    templates: {
      list: () => '/api/defect-agent/templates',
      byId: (id: string) => `/api/defect-agent/templates/${id}`,
      share: (id: string) => `/api/defect-agent/templates/${id}/share`,
    },
    defects: {
      list: () => '/api/defect-agent/defects',
      byId: (id: string) => `/api/defect-agent/defects/${id}`,
      submit: (id: string) => `/api/defect-agent/defects/${id}/submit`,
      process: (id: string) => `/api/defect-agent/defects/${id}/process`,
      resolve: (id: string) => `/api/defect-agent/defects/${id}/resolve`,
      reject: (id: string) => `/api/defect-agent/defects/${id}/reject`,
      severity: (id: string) => `/api/defect-agent/defects/${id}/severity`,
      close: (id: string) => `/api/defect-agent/defects/${id}/close`,
      reopen: (id: string) => `/api/defect-agent/defects/${id}/reopen`,
      verifyPass: (id: string) => `/api/defect-agent/defects/${id}/verify-pass`,
      verifyFail: (id: string) => `/api/defect-agent/defects/${id}/verify-fail`,
      messages: (id: string) => `/api/defect-agent/defects/${id}/messages`,
      attachments: (id: string) => `/api/defect-agent/defects/${id}/attachments`,
      attachment: (id: string, attachmentId: string) => `/api/defect-agent/defects/${id}/attachments/${attachmentId}`,
      restore: (id: string) => `/api/defect-agent/defects/${id}/restore`,
      permanent: (id: string) => `/api/defect-agent/defects/${id}/permanent`,
      move: (id: string) => `/api/defect-agent/defects/${id}/move`,
      batchMove: () => '/api/defect-agent/defects/batch-move',
    },
    folders: {
      list: () => '/api/defect-agent/folders',
      byId: (id: string) => `/api/defect-agent/folders/${id}`,
    },
    trash: () => '/api/defect-agent/defects/trash',
    stats: () => '/api/defect-agent/stats',
    statsOverview: () => '/api/defect-agent/stats/overview',
    statsTrend: () => '/api/defect-agent/stats/trend',
    statsByUser: () => '/api/defect-agent/stats/by-user',
    users: () => '/api/defect-agent/users',
    polish: () => '/api/defect-agent/defects/polish',
    analyzeImage: () => '/api/defect-agent/images/analyze',
    projects: {
      list: () => '/api/defect-agent/projects',
      byId: (id: string) => `/api/defect-agent/projects/${id}`,
    },
    teams: () => '/api/defect-agent/teams',
    webhooks: {
      list: () => '/api/defect-agent/webhooks',
      byId: (id: string) => `/api/defect-agent/webhooks/${id}`,
    },
    logs: {
      preview: () => '/api/defect-agent/logs/preview',
    },
    shares: {
      list: () => '/api/defect-agent/shares',
      byId: (id: string) => `/api/defect-agent/shares/${id}`,
      reports: (shareId: string) => `/api/defect-agent/shares/${shareId}/reports`,
      acceptItem: (reportId: string, defectId: string) =>
        `/api/defect-agent/shares/reports/${reportId}/items/${defectId}/accept`,
      rejectItem: (reportId: string, defectId: string) =>
        `/api/defect-agent/shares/reports/${reportId}/items/${defectId}/reject`,
      viewByToken: (token: string) => `/api/defect-agent/share/view/${token}`,
      submitReport: (token: string) => `/api/defect-agent/share/view/${token}/report`,
      batch: () => '/api/defect-agent/shares/batch',
      scores: (shareId: string) => `/api/defect-agent/shares/${shareId}/scores`,
      scoresStream: (shareId: string) => `/api/defect-agent/shares/${shareId}/scores/stream`,
    },
    automation: {
      console: () => '/api/defect-agent/agent/automation-console',
      runs: () => '/api/defect-agent/agent/runs',
      next: () => '/api/defect-agent/agent/next',
    },
  },

  // ============ TAPD Bug Agent 缺陷自动提报 ============
  tapdBugAgent: {
    previewStream: () => '/api/tapd-bug-agent/preview/stream',
    submit: () => '/api/tapd-bug-agent/submit',
  },

  // ============ Report Agent 周报管理 ============
  reportAgent: {
    teams: {
      list: () => '/api/report-agent/teams',
      byId: (id: string) => `/api/report-agent/teams/${id}`,
      leave: (id: string) => `/api/report-agent/teams/${id}/leave`,
      members: (id: string) => `/api/report-agent/teams/${id}/members`,
      membersBatch: (id: string) => `/api/report-agent/teams/${id}/members/batch`,
      member: (id: string, userId: string) => `/api/report-agent/teams/${id}/members/${userId}`,
      dashboard: (id: string) => `/api/report-agent/teams/${id}/dashboard`,
      reportsView: (id: string) => `/api/report-agent/teams/${id}/reports/view`,
      issuesView: (id: string) => `/api/report-agent/teams/${id}/issues`,
      summary: (id: string) => `/api/report-agent/teams/${id}/summary`,
      summaryView: (id: string) => `/api/report-agent/teams/${id}/summary/view`,
      summaryGenerate: (id: string) => `/api/report-agent/teams/${id}/summary/generate`,
      aiSummaryPrompt: (id: string) => `/api/report-agent/teams/${id}/ai-summary-prompt`,
      aiSummaryPromptReset: (id: string) => `/api/report-agent/teams/${id}/ai-summary-prompt/reset`,
    },
    templates: {
      list: () => '/api/report-agent/templates',
      byId: (id: string) => `/api/report-agent/templates/${id}`,
      myDefault: () => '/api/report-agent/templates/my-default',
      teamDefault: () => '/api/report-agent/templates/team-default',
      setMyDefault: (id: string) => `/api/report-agent/templates/${id}/set-my-default`,
    },
    reports: {
      list: () => '/api/report-agent/reports',
      importMarkdown: () => '/api/report-agent/reports/import-markdown',
      byId: (id: string) => `/api/report-agent/reports/${id}`,
      richTextImages: (id: string) => `/api/report-agent/reports/${id}/rich-text/images`,
      submit: (id: string) => `/api/report-agent/reports/${id}/submit`,
      review: (id: string) => `/api/report-agent/reports/${id}/review`,
      return: (id: string) => `/api/report-agent/reports/${id}/return`,
      generate: (id: string) => `/api/report-agent/reports/${id}/generate`,
      comments: (id: string) => `/api/report-agent/reports/${id}/comments`,
      comment: (id: string, commentId: string) => `/api/report-agent/reports/${id}/comments/${commentId}`,
      commentImages: (id: string) => `/api/report-agent/reports/${id}/comments/images`,
      likes: (id: string) => `/api/report-agent/reports/${id}/likes`,
      views: (id: string) => `/api/report-agent/reports/${id}/views`,
      viewsSummary: (id: string) => `/api/report-agent/reports/${id}/views-summary`,
      planComparison: (id: string) => `/api/report-agent/reports/${id}/plan-comparison`,
    },
    monthlyReports: {
      list: () => '/api/report-agent/monthly-reports',
      byId: (id: string) => `/api/report-agent/monthly-reports/${id}`,
      submit: (id: string) => `/api/report-agent/monthly-reports/${id}/submit`,
      views: (id: string) => `/api/report-agent/monthly-reports/${id}/views`,
      viewsSummary: (id: string) => `/api/report-agent/monthly-reports/${id}/views-summary`,
      weeklyCandidates: () => '/api/report-agent/monthly-reports/weekly-candidates',
      teamOverview: () => '/api/report-agent/monthly-reports/team-overview',
      comments: (id: string) => `/api/report-agent/monthly-reports/${id}/comments`,
      comment: (id: string, commentId: string) => `/api/report-agent/monthly-reports/${id}/comments/${commentId}`,
      commentImages: (id: string) => `/api/report-agent/monthly-reports/${id}/comments/images`,
      likes: (id: string) => `/api/report-agent/monthly-reports/${id}/likes`,
    },
    dailyLogs: {
      list: () => '/api/report-agent/daily-logs',
      byDate: (date: string) => `/api/report-agent/daily-logs/${date}`,
      uploadImage: () => '/api/report-agent/daily-logs/upload-image',
      polish: () => '/api/report-agent/daily-logs/polish',
    },
    dataSources: {
      list: () => '/api/report-agent/data-sources',
      byId: (id: string) => `/api/report-agent/data-sources/${id}`,
      test: (id: string) => `/api/report-agent/data-sources/${id}/test`,
      sync: (id: string) => `/api/report-agent/data-sources/${id}/sync`,
      commits: (id: string) => `/api/report-agent/data-sources/${id}/commits`,
    },
    activity: () => '/api/report-agent/activity',
    users: () => '/api/report-agent/users',
    trends: {
      personal: () => '/api/report-agent/trends/personal',
      team: (teamId: string) => `/api/report-agent/trends/team/${teamId}`,
    },
    // v2.0 endpoints
    personalSources: {
      list: () => '/api/report-agent/my/sources',
      byId: (id: string) => `/api/report-agent/my/sources/${id}`,
      test: (id: string) => `/api/report-agent/my/sources/${id}/test`,
      sync: (id: string) => `/api/report-agent/my/sources/${id}/sync`,
    },
    aiSources: {
      list: () => '/api/report-agent/my/ai-sources',
      byKey: (key: string) => `/api/report-agent/my/ai-sources/${key}`,
    },
    aiReportPrompt: {
      get: () => '/api/report-agent/my/ai-report-prompt',
      update: () => '/api/report-agent/my/ai-report-prompt',
      reset: () => '/api/report-agent/my/ai-report-prompt/reset',
    },
    dailyLogTags: {
      get: () => '/api/report-agent/my/daily-log-tags',
      update: () => '/api/report-agent/my/daily-log-tags',
    },
    defaultTab: {
      get: () => '/api/report-agent/my/default-tab',
      update: () => '/api/report-agent/my/default-tab',
    },
    personalStats: () => '/api/report-agent/my/stats',
    teamWorkflow: (teamId: string) => `/api/report-agent/teams/${teamId}/workflow`,
    teamWorkflowRun: (teamId: string) => `/api/report-agent/teams/${teamId}/workflow/run`,
    identityMappings: (teamId: string, userId: string) =>
      `/api/report-agent/teams/${teamId}/members/${userId}/identity-mappings`,
    seedTemplates: () => '/api/report-agent/templates/seed',
    webhooks: {
      list: (teamId: string) => `/api/report-agent/teams/${teamId}/webhooks`,
      byId: (teamId: string, webhookId: string) => `/api/report-agent/teams/${teamId}/webhooks/${webhookId}`,
      test: (teamId: string) => `/api/report-agent/teams/${teamId}/webhooks/test`,
    },
    shares: {
      byTeam: (teamId: string) => `/api/report-agent/teams/${teamId}/shares`,
      byId: (shareId: string) => `/api/report-agent/shares/${shareId}`,
      view: (token: string) => `/api/report-agent/shares/view/${token}`,
    },
  },

  // ============ Open Platform 开放平台 ============
  openPlatform: {
    apps: {
      list: () => '/api/open-platform/apps',
      byId: (id: string) => `/api/open-platform/apps/${id}`,
      toggle: (id: string) => `/api/open-platform/apps/${id}/toggle`,
    },
    appCallers: {
      list: () => '/api/open-platform/app-callers',
      byId: (id: string) => `/api/open-platform/app-callers/${id}`,
      stats: (id: string) => `/api/open-platform/app-callers/${id}/stats`,
      scan: () => '/api/open-platform/app-callers/scan',
      resolveModel: () => '/api/open-platform/app-callers/resolve-model',
      resolveModels: () => '/api/open-platform/app-callers/resolve-models',
    },
  },

  // ============ Channels 多通道适配器 ============
  channels: {
    settings: {
      get: () => '/api/admin/channels/settings',
      update: () => '/api/admin/channels/settings',
      test: () => '/api/admin/channels/settings/test',
      poll: () => '/api/admin/channels/settings/poll',
    },
    workflows: {
      list: () => '/api/admin/channels/workflows',
      byId: (id: string) => `/api/admin/channels/workflows/${id}`,
      toggle: (id: string) => `/api/admin/channels/workflows/${id}/toggle`,
    },
    whitelists: {
      list: () => '/api/admin/channels/whitelist',
      byId: (id: string) => `/api/admin/channels/whitelist/${id}`,
      toggle: (id: string) => `/api/admin/channels/whitelist/${id}/toggle`,
    },
    identityMappings: {
      list: () => '/api/admin/channels/identity-mappings',
      byId: (id: string) => `/api/admin/channels/identity-mappings/${id}`,
    },
    tasks: {
      list: () => '/api/admin/channels/tasks',
      byId: (id: string) => `/api/admin/channels/tasks/${id}`,
      retry: (id: string) => `/api/admin/channels/tasks/${id}/retry`,
      cancel: (id: string) => `/api/admin/channels/tasks/${id}/cancel`,
      stats: () => '/api/admin/channels/tasks/stats',
    },
    stats: () => '/api/admin/channels/stats',
  },

  // ============ Watermark 水印 ============
  watermark: {
    list: () => '/api/watermarks',
    byApp: (appKey: string) => `/api/watermarks/app/${appKey}`,
    byId: (id: string) => `/api/watermarks/${id}`,
    preview: (id: string) => `/api/watermark/preview/${encodeURIComponent(id)}.png`,
    bind: (id: string, appKey: string) => `/api/watermarks/${id}/bind/${appKey}`,
    unbind: (id: string, appKey: string) => `/api/watermarks/${id}/unbind/${appKey}`,
    icons: () => '/api/watermark/icons',
    fonts: {
      list: () => '/api/watermark/fonts',
      byKey: (fontKey: string) => `/api/watermark/fonts/${fontKey}`,
    },
    // 海鲜市场
    marketplace: () => '/api/watermarks/marketplace',
    publish: (id: string) => `/api/watermarks/${id}/publish`,
    unpublish: (id: string) => `/api/watermarks/${id}/unpublish`,
    fork: (id: string) => `/api/watermarks/${id}/fork`,
  },

  // ============ Marketplace Skills 海鲜市场技能（zip 上传） ============
  marketplaceSkills: {
    list: () => '/api/marketplace/skills',
    favorites: () => '/api/marketplace/skills/favorites',
    tags: () => '/api/marketplace/skills/tags',
    projects: (id: string) => `/api/marketplace/skills/${id}/projects`,
    picks: () => '/api/marketplace/skills/picks',
    pick: (id: string) => `/api/marketplace/skills/${id}/pick`,
    upload: () => '/api/marketplace/skills/upload',
    fork: (id: string) => `/api/marketplace/skills/${id}/fork`,
    favorite: (id: string) => `/api/marketplace/skills/${id}/favorite`,
    unfavorite: (id: string) => `/api/marketplace/skills/${id}/unfavorite`,
    byId: (id: string) => `/api/marketplace/skills/${id}`,
    share: (id: string) => `/api/marketplace/skills/${id}/share`,
    publicShare: (token: string) => `/api/marketplace/skills/public/skill-share/${token}`,
  },

  // ============ Agent API Keys 开放接口凭据（供 AI / Agent 调用本平台开放接口） ============
  agentApiKeys: {
    list: () => '/api/agent-api-keys',
    create: () => '/api/agent-api-keys',
    update: (id: string) => `/api/agent-api-keys/${id}`,
    renew: (id: string) => `/api/agent-api-keys/${id}/renew`,
    revoke: (id: string) => `/api/agent-api-keys/${id}/revoke`,
    byId: (id: string) => `/api/agent-api-keys/${id}`,
  },

  // ============ 智能体接入台（MCP）—— 给人看的那一面，智能体侧走 /api/mcp ============
  mcpConsole: {
    overview: () => '/api/mcp-console/overview',
    calls: (queryString: string) => `/api/mcp-console/calls${queryString}`,
    callDetail: (id: string) => `/api/mcp-console/calls/${id}`,
    voiceWrite: (keyId: string) => `/api/mcp-console/keys/${keyId}/voice-write`,
    relief: (keyId: string) => `/api/mcp-console/keys/${keyId}/relief`,
    revokeClients: () => '/api/mcp-console/clients/revoke',
    deleteClients: () => '/api/mcp-console/clients/delete',
    disableClients: () => '/api/mcp-console/clients/disable',
    visibleTools: (keyId: string) => `/api/mcp-console/keys/${keyId}/visible-tools`,
  },

  // ============ Infra Connections 基础设施连接（剪贴板配对密钥与 CDS 等部署平台建立信任） ============
  infraConnections: {
    list: () => '/api/infra-connections',
    paste: () => '/api/infra-connections/paste',
    cdsAuthorizeStart: () => '/api/infra-connections/cds/authorize/start',
    cdsAuthorizeComplete: () => '/api/infra-connections/cds/authorize/complete',
    byId: (id: string) => `/api/infra-connections/${id}`,
    probe: (id: string) => `/api/infra-connections/${id}/probe`,
  },

  // ============ 通用对话智能体（打开就能聊的多轮对话入口）============
  chatAgent: {
    sessions: () => '/api/chat-agent/sessions',
    session: (id: string) => `/api/chat-agent/sessions/${id}`,
    messages: (id: string) => `/api/chat-agent/sessions/${id}/messages`,
    stop: (id: string, turn: string) => `/api/chat-agent/sessions/${id}/turns/${turn}/stop`,
    stream: (id: string) => `/api/chat-agent/sessions/${id}/stream`,
  },

  // ============ Infra Agent Sessions CDS Agent 工作台 ============
  infraAgentSessions: {
    eventSchema: () => '/api/infra-agent-sessions/event-schema',
    runtimeStatus: () => '/api/infra-agent-sessions/runtime-status',
    slaDashboard: () => '/api/infra-agent-sessions/sla-dashboard',
    scheduleDashboard: () => '/api/infra-agent-sessions/schedule-dashboard',
    governanceDashboard: () => '/api/infra-agent-sessions/governance-dashboard',
    list: () => '/api/infra-agent-sessions',
    create: () => '/api/infra-agent-sessions',
    byId: (id: string) => `/api/infra-agent-sessions/${id}`,
    start: (id: string) => `/api/infra-agent-sessions/${id}/start`,
    messages: (id: string) => `/api/infra-agent-sessions/${id}/messages`,
    messageList: (id: string) => `/api/infra-agent-sessions/${id}/messages`,
    events: (id: string) => `/api/infra-agent-sessions/${id}/events`,
    stream: (id: string) => `/api/infra-agent-sessions/${id}/stream`,
    stop: (id: string) => `/api/infra-agent-sessions/${id}/stop`,
    archive: (id: string) => `/api/infra-agent-sessions/${id}/archive`,
    collectArtifacts: (id: string) => `/api/infra-agent-sessions/${id}/collect-artifacts`,
    traceBundle: (id: string) => `/api/infra-agent-sessions/${id}/trace-bundle`,
    runReadonlyChecks: (id: string) => `/api/infra-agent-sessions/${id}/run-readonly-checks`,
    captureBrowserSnapshot: (id: string) => `/api/infra-agent-sessions/${id}/capture-browser-snapshot`,
    runBrowserAction: (id: string) => `/api/infra-agent-sessions/${id}/browser-actions`,
    requestToolApproval: (id: string) => `/api/infra-agent-sessions/${id}/tool-approval-requests`,
    manualTakeover: (id: string) => `/api/infra-agent-sessions/${id}/manual-takeover`,
    manualInputs: (id: string) => `/api/infra-agent-sessions/${id}/manual-inputs`,
    logs: (id: string) => `/api/infra-agent-sessions/${id}/logs`,
    toolApproval: (id: string, approvalId: string) => `/api/infra-agent-sessions/${id}/tool-approvals/${approvalId}`,
  },

  infraAgentHookProfiles: {
    list: () => '/api/infra-agent-hook-profiles',
    create: () => '/api/infra-agent-hook-profiles',
  },

  infraAgentRuntimeProfiles: {
    list: () => '/api/infra-agent-runtime-profiles',
    templates: () => '/api/infra-agent-runtime-profiles/templates',
    adapterCompatibility: () => '/api/infra-agent-runtime-profiles/adapter-compatibility',
    adapterMatrix: () => '/api/infra-agent-runtime-profiles/adapter-matrix',
    createFromTemplate: (templateId: string) => `/api/infra-agent-runtime-profiles/templates/${templateId}/profiles`,
    createDefaultFromTemplateAfterTest: (templateId: string) => `/api/infra-agent-runtime-profiles/templates/${templateId}/default-profile`,
    create: () => '/api/infra-agent-runtime-profiles',
    importDefaultModel: () => '/api/infra-agent-runtime-profiles/import-default-model',
    byId: (id: string) => `/api/infra-agent-runtime-profiles/${id}`,
    test: (id: string) => `/api/infra-agent-runtime-profiles/${id}/test`,
  },

  // ============ External Authorizations 外部授权中心 ============
  authorizations: {
    list: () => '/api/authorizations',
    types: () => '/api/authorizations/types',
    create: () => '/api/authorizations',
    byId: (id: string) => `/api/authorizations/${id}`,
    validate: (id: string) => `/api/authorizations/${id}/validate`,
  },

  // ============ Official Skills 平台官方技能包（findmapskills：海鲜市场全操作） ============
  officialSkills: {
    download: (skillKey: string) => `/api/official-skills/${skillKey}/download`,
    /** 角色套装列表（匿名可访问），返回 roleLabels + items */
    bundles: (role?: string) =>
      role ? `/api/official-skills/bundles?role=${encodeURIComponent(role)}` : '/api/official-skills/bundles',
  },

  // ============ Model Sizes ============
  modelSizes: (modelKey: string) => `/api/model/${modelKey}/sizes`,

  // ============ Tutorial Email 教程邮件 ============
  tutorialEmail: {
    sequences: {
      list: () => '/api/tutorial-email/sequences',
      byId: (id: string) => `/api/tutorial-email/sequences/${id}`,
    },
    templates: {
      list: () => '/api/tutorial-email/templates',
      byId: (id: string) => `/api/tutorial-email/templates/${id}`,
    },
    assets: {
      list: () => '/api/tutorial-email/assets',
      byId: (id: string) => `/api/tutorial-email/assets/${id}`,
    },
    enrollments: {
      list: () => '/api/tutorial-email/enrollments',
      byId: (id: string) => `/api/tutorial-email/enrollments/${id}`,
      unsubscribe: (id: string) => `/api/tutorial-email/enrollments/${id}/unsubscribe`,
      batch: () => '/api/tutorial-email/enrollments/batch',
    },
    testSend: () => '/api/tutorial-email/test-send',
    generate: () => '/api/tutorial-email/generate',
    quickSend: () => '/api/tutorial-email/quick-send',
  },

  // ============ Settings 系统设置 ============
  settings: {
    defaultNav: () => '/api/settings/default-nav',
    applyDefaultNavToAllUsers: () => '/api/settings/default-nav/apply-to-all-users',
    userNavLayouts: () => '/api/settings/default-nav/user-layouts',
    removeNavTokens: () => '/api/settings/default-nav/remove-tokens',
    userNavLayout: (userId: string) => `/api/settings/default-nav/user-layouts/${encodeURIComponent(userId)}`,
    init: {
      defaultGroups: () => '/api/settings/init/default-groups',
      migrateModels: () => '/api/settings/init/migrate-models',
      defaultConfig: () => '/api/settings/init/default-config',
      defaultApps: () => '/api/settings/init/default-apps',
      all: () => '/api/settings/init/all',
      scan: () => '/api/settings/init/scan',
      migratePermissions: () => '/api/settings/init/migrate-permissions',
    },
  },

  // ============ AI Toolbox 百宝箱 ============
  aiToolbox: {
    // 工具管理
    items: () => '/api/ai-toolbox/items',
    item: (id: string) => `/api/ai-toolbox/items/${id}`,
    runItem: (itemId: string) => `/api/ai-toolbox/items/${itemId}/run`,
    triggerWorkflow: (itemId: string) => `/api/ai-toolbox/items/${itemId}/trigger-workflow`,
    agents: () => '/api/ai-toolbox/agents',
    // 会话管理
    sessions: (itemId: string) => `/api/ai-toolbox/items/${itemId}/sessions`,
    session: (sessionId: string) => `/api/ai-toolbox/sessions/${sessionId}`,
    sessionArchive: (sessionId: string) => `/api/ai-toolbox/sessions/${sessionId}/archive`,
    sessionPin: (sessionId: string) => `/api/ai-toolbox/sessions/${sessionId}/pin`,
    messages: (sessionId: string) => `/api/ai-toolbox/sessions/${sessionId}/messages`,
    // 市场
    marketplace: () => '/api/ai-toolbox/marketplace',
    forkItem: (id: string) => `/api/ai-toolbox/items/${id}/fork`,
    publishItem: (id: string) => `/api/ai-toolbox/items/${id}/publish`,
    // 消息反馈
    messageFeedback: (messageId: string) => `/api/ai-toolbox/messages/${messageId}/feedback`,
    // 分享
    share: () => '/api/ai-toolbox/share',
    sharedConversation: (shareId: string) => `/api/ai-toolbox/shared/${shareId}`,
    // 直接对话 (SSE)
    directChat: () => '/api/ai-toolbox/direct-chat',
    capabilityChat: (key: string) => `/api/ai-toolbox/capabilities/${key}/chat`,
    // Legacy - 运行记录
    chat: () => '/api/ai-toolbox/chat',
    analyze: () => '/api/ai-toolbox/analyze',
    runs: () => '/api/ai-toolbox/runs',
    run: (runId: string) => `/api/ai-toolbox/runs/${runId}`,
    execute: (runId: string) => `/api/ai-toolbox/runs/${runId}/execute`,
    stream: (runId: string) => `/api/ai-toolbox/runs/${runId}/stream`,
  },

  // ============ Agent Universe 智能体宇宙（统一能力契约 + 调用信封）============
  agentUniverse: {
    capabilities: () => '/api/agent-universe/capabilities',
    invoke: () => '/api/agent-universe/invoke',
    parameters: (agentKey: string) => `/api/agent-universe/agents/${agentKey}/parameters`,
  },

  // ============ Transcript Agent 音视频转录 ============
  transcriptAgent: {
    workspaces: () => '/api/transcript-agent/workspaces',
    workspace: (id: string) => `/api/transcript-agent/workspaces/${id}`,
    items: (workspaceId: string) => `/api/transcript-agent/workspaces/${workspaceId}/items`,
    uploadItem: (workspaceId: string) => `/api/transcript-agent/workspaces/${workspaceId}/items/upload`,
    deleteItem: (itemId: string) => `/api/transcript-agent/items/${itemId}`,
    updateSegments: (itemId: string) => `/api/transcript-agent/items/${itemId}/segments`,
    templates: () => '/api/transcript-agent/templates',
    createCopywrite: (itemId: string) => `/api/transcript-agent/items/${itemId}/copywrite`,
    run: (runId: string) => `/api/transcript-agent/runs/${runId}`,
    runProgress: (runId: string) => `/api/transcript-agent/runs/${runId}/progress`,
    workspaceRuns: (workspaceId: string) => `/api/transcript-agent/workspaces/${workspaceId}/runs`,
    exportItem: (itemId: string) => `/api/transcript-agent/items/${itemId}/export`,
  },

  // ============ V1 API (用户端) ============
  v1: {
    documents: {
      list: () => '/api/v1/documents',
      byId: (documentId: string) => `/api/v1/documents/${documentId}`,
      content: (documentId: string) => `/api/v1/documents/${documentId}/content`,
      validate: () => '/api/v1/documents/validate',
    },
    sessions: {
      list: () => '/api/v1/sessions',
      byId: (sessionId: string) => `/api/v1/sessions/${sessionId}`,
      role: (sessionId: string) => `/api/v1/sessions/${sessionId}/role`,
      messages: (sessionId: string) => `/api/v1/sessions/${sessionId}/messages`,
      archive: (sessionId: string) => `/api/v1/sessions/${sessionId}/archive`,
      unarchive: (sessionId: string) => `/api/v1/sessions/${sessionId}/unarchive`,
      documents: (sessionId: string) => `/api/v1/sessions/${sessionId}/documents`,
      document: (sessionId: string, documentId: string) => `/api/v1/sessions/${sessionId}/documents/${documentId}`,
    },
    groups: {
      list: () => '/api/v1/groups',
      byId: (groupId: string) => `/api/v1/groups/${groupId}`,
      members: (groupId: string) => `/api/v1/groups/${groupId}/members`,
      messages: (groupId: string) => `/api/v1/groups/${groupId}/messages`,
      session: (groupId: string) => `/api/v1/groups/${groupId}/session`,
      prd: (groupId: string) => `/api/v1/groups/${groupId}/prd`,
      name: (groupId: string) => `/api/v1/groups/${groupId}/name`,
      contextClear: (groupId: string) => `/api/v1/groups/${groupId}/context/clear`,
      join: () => '/api/v1/groups/join',
    },
    intent: {
      groupName: () => '/api/v1/intent/group-name',
    },
  },

  // ============ Workflow Agent 工作流引擎 ============
  workflowAgent: {
    workflows: {
      list: () => '/api/workflow-agent/workflows',
      byId: (id: string) => `/api/workflow-agent/workflows/${id}`,
      execute: (id: string) => `/api/workflow-agent/workflows/${id}/execute`,
      unpublish: (id: string) => `/api/workflow-agent/workflows/${id}/unpublish`,
    },
    executions: {
      list: () => '/api/workflow-agent/executions',
      byId: (id: string) => `/api/workflow-agent/executions/${id}`,
      cancel: (id: string) => `/api/workflow-agent/executions/${id}/cancel`,
      continue: (id: string) => `/api/workflow-agent/executions/${id}/continue`,
      rejectApproval: (id: string) => `/api/workflow-agent/executions/${id}/reject-approval`,
      resumeFrom: (executionId: string, nodeId: string) =>
        `/api/workflow-agent/executions/${executionId}/resume-from/${nodeId}`,
      nodeLogs: (executionId: string, nodeId: string) =>
        `/api/workflow-agent/executions/${executionId}/nodes/${nodeId}/logs`,
      nodeReplay: (executionId: string, nodeId: string) =>
        `/api/workflow-agent/executions/${executionId}/nodes/${nodeId}/replay`,
      stream: (executionId: string) =>
        `/api/workflow-agent/executions/${executionId}/stream`,
    },
    shares: {
      list: () => '/api/workflow-agent/shares',
      create: (executionId: string) => `/api/workflow-agent/executions/${executionId}/share`,
      revoke: (shareId: string) => `/api/workflow-agent/shares/${shareId}`,
    },
    capsules: {
      types: () => '/api/workflow-agent/capsule-types',
      typeByKey: (typeKey: string) => `/api/workflow-agent/capsule-types/${typeKey}`,
      testRun: () => '/api/workflow-agent/capsules/test-run',
    },
    tapd: {
      validateCookie: () => '/api/workflow-agent/tapd/validate-cookie',
    },
    chat: {
      fromChat: () => '/api/workflow-agent/workflows/from-chat',
      history: (workflowId: string) => `/api/workflow-agent/workflows/${workflowId}/chat-history`,
      analyze: (executionId: string) => `/api/workflow-agent/executions/${executionId}/analyze`,
    },
    aiFill: () => '/api/workflow-agent/ai-fill',
    schedules: {
      list: () => '/api/workflow-agent/schedules',
      create: () => '/api/workflow-agent/schedules',
      byId: (id: string) => `/api/workflow-agent/schedules/${id}`,
    },
  },

  // ============ Video Agent 视频创作 ============
  videoAgent: {
    models: () => '/api/video-agent/models',
    projects: {
      list: () => '/api/video-agent/projects',
      create: () => '/api/video-agent/projects',
      byId: (projectId: string) => `/api/video-agent/projects/${projectId}`,
      exports: (projectId: string) => `/api/video-agent/projects/${projectId}/exports`,
    },
    // 视频生成 API（OpenRouter 直出 + storyboard 拆分镜两种模式）
    runs: {
      list: () => '/api/video-agent/runs',
      create: () => '/api/video-agent/runs',
      byId: (runId: string) => `/api/video-agent/runs/${runId}`,
      download: (runId: string) => `/api/video-agent/runs/${runId}/download`,
      downloadTicket: (runId: string) => `/api/video-agent/runs/${runId}/download-ticket`,
      cancel: (runId: string) => `/api/video-agent/runs/${runId}/cancel`,
      stream: (runId: string) => `/api/video-agent/runs/${runId}/stream`,
      export: (runId: string) => `/api/video-agent/runs/${runId}/export`,
    },
    scenes: {
      update: (runId: string, sceneIndex: number) => `/api/video-agent/runs/${runId}/scenes/${sceneIndex}`,
      regenerate: (runId: string, sceneIndex: number) => `/api/video-agent/runs/${runId}/scenes/${sceneIndex}/regenerate`,
      render: (runId: string, sceneIndex: number) => `/api/video-agent/runs/${runId}/scenes/${sceneIndex}/render`,
      renderBatch: (runId: string) => `/api/video-agent/runs/${runId}/scenes/render-batch`,
      reorder: (runId: string) => `/api/video-agent/runs/${runId}/scenes/reorder`,
      activateVersion: (runId: string, sceneIndex: number, versionId: string) =>
        `/api/video-agent/runs/${runId}/scenes/${sceneIndex}/versions/${versionId}/activate`,
    },
  },

  // ─── 移动端仪表盘 ───
  mobile: {
    feed: () => '/api/mobile/feed',
    stats: () => '/api/mobile/stats',
    assets: () => '/api/mobile/assets',
  },

  // ============ Arena 竞技场 ============
  arena: {
    modelOptions: () => '/api/lab/arena/model-options',
    groups: {
      list: () => '/api/lab/arena/groups',
      byId: (id: string) => `/api/lab/arena/groups/${id}`,
    },
    slots: {
      list: () => '/api/lab/arena/slots',
      byId: (id: string) => `/api/lab/arena/slots/${id}`,
      toggle: (id: string) => `/api/lab/arena/slots/${id}/toggle`,
    },
    lineup: () => '/api/lab/arena/lineup',
    reveal: () => '/api/lab/arena/reveal',
    runs: {
      create: () => '/api/lab/arena/runs',
      byId: (id: string) => `/api/lab/arena/runs/${id}`,
      cancel: (id: string) => `/api/lab/arena/runs/${id}/cancel`,
      stream: (id: string) => `/api/lab/arena/runs/${id}/stream`,
    },
    battles: {
      list: () => '/api/lab/arena/battles',
      byId: (id: string) => `/api/lab/arena/battles/${id}`,
    },
  },
  // ============ Account Data Transfer 数据分享 ============
  accountDataTransfer: {
    list: () => '/api/account/data-transfers',
    create: () => '/api/account/data-transfers',
    byId: (id: string) => `/api/account/data-transfers/${id}`,
    accept: (id: string) => `/api/account/data-transfers/${id}/accept`,
    reject: (id: string) => `/api/account/data-transfers/${id}/reject`,
    cancel: (id: string) => `/api/account/data-transfers/${id}/cancel`,
    myWorkspaces: () => '/api/account/data-transfers/my-workspaces',
    myConfigs: () => '/api/account/data-transfers/my-configs',
  },
  // ============ Web Hosting 网页托管 ============
  webPages: {
    readerChecks: (id: string) => `/api/web-pages/${encodeURIComponent(id)}/edits/reader-checks`,
    upload: () => '/api/web-pages/upload',
    optimizationUploads: () => '/api/web-pages/optimization/uploads',
    optimizationUploadChunk: (sessionId: string, chunkIndex: number) => `/api/web-pages/optimization/uploads/${sessionId}/chunks/${chunkIndex}`,
    optimizationUploadComplete: (sessionId: string) => `/api/web-pages/optimization/uploads/${sessionId}/complete`,
    optimizationUploadStatus: (sessionId: string) => `/api/web-pages/optimization/uploads/${sessionId}`,
    optimizationPreview: (sessionId: string) => `/api/web-pages/optimization/${sessionId}/preview`,
    optimizationConfirm: (sessionId: string) => `/api/web-pages/optimization/${sessionId}/confirm`,
    optimizationCancel: (sessionId: string) => `/api/web-pages/optimization/${sessionId}`,
    uploadProgress: (uploadId: string) => `/api/web-pages/upload-progress/${uploadId}`,
    fromContent: () => '/api/web-pages/from-content',
    list: () => '/api/web-pages',
    byId: (id: string) => `/api/web-pages/${id}`,
    content: (id: string) => `/api/web-pages/${id}/content`,
    /** 单文件离线 HTML（站内资源内嵌）。站内入口：要求对该网页有编辑权 */
    pdf: (id: string) => `/api/web-pages/${encodeURIComponent(id)}/download/pdf`,
    sharePdf: (token: string) => `/api/web-pages/shares/view/${encodeURIComponent(token)}/download/pdf`,
    zipHomepageAsset: (id: string) => `/api/web-pages/${encodeURIComponent(id)}/download/zip-homepage`,
    shareZipHomepageAsset: (token: string) => `/api/web-pages/shares/view/${encodeURIComponent(token)}/download/zip-homepage`,
    offlineHtml: (id: string) => `/api/web-pages/${encodeURIComponent(id)}/export/offline-html`,
    /** 单文件离线 HTML，经分享链接（登录 + 分享门禁：撤销 / 过期 / 可见性 / 密码） */
    shareOfflineHtml: (token: string, query: string) =>
      `/api/web-pages/shares/view/${encodeURIComponent(token)}/export/offline-html${query}`,
    reupload: (id: string) => `/api/web-pages/${id}/reupload`,
    batchDelete: () => '/api/web-pages/batch-delete',
    setVisibility: (id: string) => `/api/web-pages/${id}/visibility`,
    setTeams: (id: string) => `/api/web-pages/${id}/teams`,
    groups: () => '/api/web-pages/groups',
    groupById: (groupId: string) => `/api/web-pages/groups/${groupId}`,
    groupAccess: (groupId: string) => `/api/web-pages/groups/${groupId}/access`,
    setGroup: (id: string) => `/api/web-pages/${id}/group`,
    copyToTeam: (id: string) => `/api/web-pages/${id}/copy-to-team`,
    // 波1 访客痕迹：记录一次访问 + owner 查本页访客名单。
    // 走独立前缀 /api/web-page-analytics 避开 AdminPermissionMiddleware 对 /api/web-pages/* 的写权限拦截。
    recordView: (id: string) => `/api/web-page-analytics/${id}/record-view`,
    viewers: (id: string) => `/api/web-page-analytics/${id}/viewers`,
    folders: () => '/api/web-pages/folders',
    tags: () => '/api/web-pages/tags',
    share: () => '/api/web-pages/share',
    // 发出前私有资料核查（分享 / 设为公开前先问一次；发布草稿走 revisionPrivateSources）
    privateSources: () => '/api/web-pages/private-sources',
    shares: () => '/api/web-pages/shares',
    revokeShare: (shareId: string) => `/api/web-pages/shares/${shareId}`,
    viewShare: (token: string) => `/api/web-pages/shares/view/${token}`,
    saveShare: (token: string) => `/api/web-pages/shares/${token}/save`,
    viewLogs: '/api/web-pages/shares/view-logs',
    shareLogsForSite: (siteId: string) => `/api/web-pages/${siteId}/share-logs`,
    renewShare: (shareId: string) => `/api/web-pages/shares/${shareId}/renew`,
    shareShortLink: (shareId: string) => `/api/web-pages/shares/${shareId}/short-link`,
    shareAnalytics: '/api/web-pages/shares/analytics',
    // 分享 token 域的正文代理：托管域名不返回 ACAO，浏览器直接 fetch 必被 CORS 拦，
    // 预览页要拿原文注入 srcDoc 只能走服务端同源代理
    shareContent: (token: string) => `/api/web-pages/shares/view/${token}/content`,
    // 「向我提问」
    askConfig: (siteId: string) => `/api/web-pages/${siteId}/ask/config`,
    // 重新按正文生成开场问题（owner 明确要的那一次，同步等结果）
    askRegenerateQuestions: (siteId: string) => `/api/web-pages/${siteId}/ask/questions/regenerate`,
    askRating: (messageId: string) => `/api/web-pages/ask/messages/${messageId}/rating`,
    askStream: (siteId: string) => `/api/web-pages/${siteId}/ask/stream`,
    askStreamByShare: (token: string) => `/api/web-pages/shares/view/${token}/ask/stream`,
    // 剩余额度旁路：与提问走同一套门禁与同一个计数桶，但只读不加一
    askQuotaByShare: (token: string) => `/api/web-pages/shares/view/${token}/ask/quota`,
    textFragments: (siteId: string) => `/api/web-pages/${siteId}/edits/text-fragments`,
    textChange: (siteId: string) => `/api/web-pages/${siteId}/edits/text-change`,
    editRuns: (siteId: string) => `/api/web-pages/${siteId}/edits/runs`,
    editRunById: (siteId: string, runId: string) => `/api/web-pages/${siteId}/edits/runs/${runId}`,
    cancelEditRun: (siteId: string, runId: string) => `/api/web-pages/${siteId}/edits/runs/${runId}/cancel`,
    editRunStream: (siteId: string, runId: string) => `/api/web-pages/${siteId}/edits/runs/${runId}/stream`,
    revisions: (siteId: string) => `/api/web-pages/${siteId}/edits/revisions`,
    revisionPreview: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/preview`,
    revisionPreviewAccess: '/api/hosted-site-preview-access',
    publishRevision: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/publish`,
    revisionPrivateSources: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/private-sources`,
    rollbackRevision: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/rollback`,
    rejectRevision: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/reject`,
    rateRevision: (siteId: string, revisionId: string) => `/api/web-pages/${siteId}/edits/revisions/${revisionId}/rating`,
  },
  designArtifacts: {
    runtimeCapabilities: () => '/api/design-artifacts/runtime-capabilities',
    modelOptions: (operation: 'generate' | 'edit') => `/api/design-artifacts/model-options?operation=${operation}`,
    // 最近 30 天真实耗时 P50/P95（按执行器 × 产物类型），给「预计还要多久」用
    timingStats: () => '/api/design-artifacts/timing-stats',
    // 网页生成设置：自查强度、风格预设、三段提示词（GET 读 / PUT 部分保存）
    generationSettings: () => '/api/design-artifacts/generation-settings',
    // 「我的风格」：每人自己的风格（列表 / 新建 / 改 / 删 / 从自己的网页提取草稿）
    personalStyles: () => '/api/design-artifacts/personal-styles',
    personalStyle: (id: string) => `/api/design-artifacts/personal-styles/${encodeURIComponent(id)}`,
    personalStyleDerive: () => '/api/design-artifacts/personal-styles/derive',
    runs: () => '/api/design-artifacts/runs',
    activeRun: () => '/api/design-artifacts/runs/active',
    byId: (runId: string) => `/api/design-artifacts/runs/${runId}`,
    restart: (runId: string) => `/api/design-artifacts/runs/${runId}/restart`,
    cancel: (runId: string) => `/api/design-artifacts/runs/${runId}/cancel`,
    stream: (runId: string) => `/api/design-artifacts/runs/${runId}/stream`,
  },
  // ============ Short Video Materials 短视频素材解析 ============
  shortVideoMaterials: {
    runs: () => '/api/short-video-materials/runs',
    byId: (runId: string) => `/api/short-video-materials/runs/${runId}`,
  },
  // ============ 公开主页（/u/:username 无需登录） ============
  publicProfile: {
    byUsername: (username: string) => `/api/public/u/${encodeURIComponent(username)}`,
  },
  // ============ 统一短链解析 ============
  shortLinks: {
    resolve: (seq: string | number) => `/api/short-links/${seq}`,
    // P1 URL 统一：接受任意 slug（纯数字 → Seq，其它 → Token）走同一端点
    resolveSlug: (slug: string) => `/api/short-links/resolve/${encodeURIComponent(slug)}`,
  },
  // ============ 快捷指令 ============
  shortcuts: {
    list: () => '/api/shortcuts',
    create: () => '/api/shortcuts',
    delete: (id: string) => `/api/shortcuts/${id}`,
    extend: (id: string) => `/api/shortcuts/${id}/extend`,
    setup: (id: string) => `/api/shortcuts/${id}/setup`,
    installData: (id: string) => `/api/shortcuts/${id}/install-data`,
    bindingTargets: () => '/api/shortcuts/binding-targets',
    collections: () => '/api/shortcuts/collections',
    deleteCollection: (id: string) => `/api/shortcuts/collections/${id}`,
    templates: () => '/api/shortcuts/templates',
  },
  // ============ 作品投稿展示 ============
  submissions: {
    public: () => '/api/submissions/public',
    creators: () => '/api/submissions/public/creators',
    mine: () => '/api/submissions/mine',
    create: () => '/api/submissions',
    check: () => '/api/submissions/check',
    autoSubmit: () => '/api/submissions/auto-submit',
    detail: (id: string) => `/api/submissions/${id}`,
    visibility: (id: string) => `/api/submissions/${id}/visibility`,
    delete: (id: string) => `/api/submissions/${id}`,
    like: (id: string) => `/api/submissions/${id}/likes`,
    adminWithdraw: (id: string) => `/api/submissions/${id}/admin-withdraw`,
  },

  // ============ Document Store 文档空间 ============
  documentStore: {
    readerChecks: (id: string) => `/api/document-store/entries/${encodeURIComponent(id)}/reader-checks`,
    trash: {
      list: () => '/api/document-store/stores/trash',
      restore: (kind: 'entry' | 'store', id: string) => `/api/document-store/${kind === 'store' ? 'stores' : 'entries'}/${encodeURIComponent(id)}/restore`,
    },
    stores: {
      list: () => '/api/document-store/stores',
      listWithPreview: () => '/api/document-store/stores/with-preview',
      create: () => '/api/document-store/stores',
      quickCapture: () => '/api/document-store/stores/quick-capture',
      detail: (storeId: string) => `/api/document-store/stores/${storeId}`,
      size: (storeId: string) => `/api/document-store/stores/${storeId}/size`,
      setTeams: (storeId: string) => `/api/document-store/stores/${storeId}/teams`,
      primaryEntry: (storeId: string) => `/api/document-store/stores/${storeId}/primary-entry`,
      pinnedEntries: (storeId: string) => `/api/document-store/stores/${storeId}/pinned-entries`,
      rebuildContentIndex: (storeId: string) => `/api/document-store/stores/${storeId}/rebuild-content-index`,
      importCdsReports: () => '/api/document-store/import-cds-reports',
      // 公开访问端点
      publicList: () => '/api/document-store/public/stores',
      publicDetail: (storeId: string) => `/api/document-store/public/stores/${storeId}`,
      publicEntries: (storeId: string) => `/api/document-store/public/stores/${storeId}/entries`,
      publicEntryContent: (entryId: string) => `/api/document-store/public/entries/${entryId}/content`,
      publicShare: (token: string) => `/api/document-store/public/share/${token}`,
      publicShareEntries: (token: string) => `/api/document-store/public/share/${token}/entries`,
      publicShareEntryContent: (token: string, entryId: string) => `/api/document-store/public/share/${token}/entries/${entryId}/content`,
      publicShareGraph: (token: string) => `/api/document-store/public/share/${token}/graph`,
      // 互动
      like: (storeId: string) => `/api/document-store/stores/${storeId}/like`,
      favorite: (storeId: string) => `/api/document-store/stores/${storeId}/favorite`,
      myFavorites: () => '/api/document-store/favorites/mine',
      myLikes: () => '/api/document-store/likes/mine',
      // 分享链接
      shareLinks: (storeId: string) => `/api/document-store/stores/${storeId}/share-links`,
      shareLinkDetail: (linkId: string) => `/api/document-store/share-links/${linkId}`,
      shareLinkShortSeq: (linkId: string) => `/api/document-store/share-links/${linkId}/short-link`,
      // 知识库 Agent：再加工模板列表
      reprocessTemplates: () => `/api/document-store/reprocess-templates`,
      // 知识库 Agent：可调用智能体（内置 + 用户自建）
      reprocessAgents: () => `/api/document-store/reprocess-agents`,
      reprocessAgentDetail: (id: string) => `/api/document-store/reprocess-agents/${id}`,
      // 知识库 Agent：Run 状态查询与 SSE 流
      agentRun: (runId: string) => `/api/document-store/agent-runs/${runId}`,
      agentRunStream: (runId: string) => `/api/document-store/agent-runs/${runId}/stream`,
      // 录音转笔记：整理方式列表 + 换个整理方式（免重跑 ASR）
      transcribeStyles: () => `/api/document-store/transcribe-styles`,
      transcribeRestyle: (runId: string) => `/api/document-store/agent-runs/${runId}/restyle`,
      transcribeTranscript: (runId: string) => `/api/document-store/agent-runs/${runId}/transcript`,
      // 一键生成双链（标题精确匹配，改写正文为 [[标题]]）
      autoLink: (storeId: string) => `/api/document-store/stores/${storeId}/auto-link`,
      tutorialLinkGraph: (storeId: string) => `/api/document-store/stores/${storeId}/tutorial-link-graph`,
      tutorialLinkGraphResolve: () => '/api/document-store/tutorial-link-graphs/resolve',
    },
    entries: {
      list: (storeId: string) => `/api/document-store/stores/${storeId}/entries`,
      /** 跨知识库的「最近」时间线（我的空间 ∪ 团队空间） */
      recent: (limit: number) => `/api/document-store/entries/recent?limit=${limit}`,
      add: (storeId: string) => `/api/document-store/stores/${storeId}/entries`,
      folders: (storeId: string) => `/api/document-store/stores/${storeId}/folders`,
      upload: (storeId: string) => `/api/document-store/stores/${storeId}/upload`,
      recordingUploadStart: (storeId: string) => `/api/document-store/stores/${storeId}/recording-uploads`,
      recordingUploadStatus: (sessionId: string) => `/api/document-store/recording-uploads/${sessionId}`,
      recordingUploadChunk: (sessionId: string, index: number) => `/api/document-store/recording-uploads/${sessionId}/chunks/${index}`,
      recordingUploadComplete: (sessionId: string) => `/api/document-store/recording-uploads/${sessionId}/complete`,
      recordingArchiveRetry: (entryId: string) => `/api/document-store/entries/${entryId}/recording-archive/retry`,
      replace: (entryId: string) => `/api/document-store/entries/${entryId}/replace`,
      subscribe: (storeId: string) => `/api/document-store/stores/${storeId}/subscribe`,
      subscribeGithub: (storeId: string) => `/api/document-store/stores/${storeId}/subscribe-github`,
      subscribeGithubBatch: (storeId: string) => `/api/document-store/stores/${storeId}/subscribe-github/batch`,
      detail: (entryId: string) => `/api/document-store/entries/${entryId}`,
      content: (entryId: string) => `/api/document-store/entries/${entryId}/content`,
      knowledgeIndex: (entryId: string) => `/api/document-store/entries/${encodeURIComponent(entryId)}/knowledge-index`,
      download: (entryId: string) => `/api/document-store/entries/${encodeURIComponent(entryId)}/download`,
      creativePublish: (entryId: string) => `/api/document-store/entries/${entryId}/creative-publish`,
      // 版本控制：历史版本列表 / 取某版本正文 / 恢复某版本
      versions: (entryId: string) => `/api/document-store/entries/${entryId}/versions`,
      versionDetail: (entryId: string, versionId: string) => `/api/document-store/entries/${entryId}/versions/${versionId}`,
      versionRestore: (entryId: string, versionId: string) => `/api/document-store/entries/${entryId}/versions/${versionId}/restore`,
      move: (entryId: string) => `/api/document-store/entries/${entryId}/move`,
      primaryChild: (folderId: string) => `/api/document-store/entries/${folderId}/primary-child`,
      sync: (entryId: string) => `/api/document-store/entries/${entryId}/sync`,
      syncLogs: (entryId: string) => `/api/document-store/entries/${entryId}/sync-logs`,
      subscriptionUpdate: (entryId: string) => `/api/document-store/entries/${entryId}/subscription`,
      generateSubtitle: (entryId: string) => `/api/document-store/entries/${entryId}/generate-subtitle`,
      transcribe: (entryId: string) => `/api/document-store/entries/${entryId}/transcribe`,
      reprocess: (entryId: string) => `/api/document-store/entries/${entryId}/reprocess`,
      reprocessChat: (entryId: string) => `/api/document-store/entries/${entryId}/reprocess/chat`,
      reprocessActiveRun: (entryId: string) => `/api/document-store/entries/${entryId}/reprocess/active-run`,
      reprocessApply: (runId: string) => `/api/document-store/agent-runs/${runId}/apply`,
      reprocessApplyContent: (entryId: string) => `/api/document-store/entries/${entryId}/reprocess/apply-content`,
      reprocessConversation: (entryId: string) => `/api/document-store/entries/${entryId}/reprocess/conversation`,
      latestAgentRun: (entryId: string) => `/api/document-store/entries/${entryId}/agent-runs/latest`,
      // 批次 C：浏览事件埋点
      logView: (entryId: string) => `/api/document-store/entries/${entryId}/view`,
      leaveView: (viewEventId: string) => `/api/document-store/view-events/${viewEventId}/leave`,
      storeViewEvents: (storeId: string) => `/api/document-store/stores/${storeId}/view-events`,
      storeAnalytics: (storeId: string) => `/api/document-store/stores/${storeId}/analytics`,
      storesAnalyticsSummary: () => '/api/document-store/stores/analytics-summary',
      storesAnalyticsAll: () => '/api/document-store/stores/analytics-all',
      storesViewEventsAll: () => '/api/document-store/stores/view-events-all',
      // 批次 D：划词评论
      inlineComments: (entryId: string) => `/api/document-store/entries/${entryId}/inline-comments`,
      inlineCommentDetail: (commentId: string) => `/api/document-store/inline-comments/${commentId}`,
      // 划词 AI 局部改写（SSE 直流）
      selectionRewrite: (entryId: string) => `/api/document-store/entries/${entryId}/selection-rewrite`,
      selectionRewriteActions: () => '/api/document-store/selection-rewrite/actions',
      update: (entryId: string) => `/api/document-store/entries/${entryId}`,
      delete: (entryId: string) => `/api/document-store/entries/${entryId}`,
    },
    // 双链 + 反向链接 + 宇宙图（mentions 账本）
    mentions: {
      documentLinks: (entryId: string) => `/api/mentions/documents/${entryId}/links`,
      storeGraph: (storeId: string) => `/api/mentions/stores/${storeId}/graph`,
      suggest: (storeId: string, q?: string, limit?: number) => {
        const qs = new URLSearchParams();
        if (q) qs.set('q', q);
        if (limit) qs.set('limit', String(limit));
        const s = qs.toString();
        return `/api/mentions/stores/${storeId}/suggest${s ? `?${s}` : ''}`;
      },
    },
    // 跨环境 / 本地库↔库 同步
    sync: {
      listAll: () => '/api/document-store/sync/links',
      listForStore: (storeId: string) => `/api/document-store/stores/${storeId}/sync`,
      createLocal: (storeId: string) => `/api/document-store/stores/${storeId}/sync/local`,
      generateLink: (storeId: string) => `/api/document-store/stores/${storeId}/sync/generate-link`,
      connect: (storeId: string) => `/api/document-store/stores/${storeId}/sync/connect`,
      revokeToken: (storeId: string) => `/api/document-store/stores/${storeId}/sync/revoke-token`,
      run: (linkId: string) => `/api/document-store/sync/${linkId}/run`,
      update: (linkId: string) => `/api/document-store/sync/${linkId}`,
      delete: (linkId: string) => `/api/document-store/sync/${linkId}`,
    },
  },
  // ============ 系统级跨节点互传（Peer Sync） ============
  peerSync: {
    // 用户侧
    nodes: () => '/api/peer-sync/nodes',
    items: (type: string) => `/api/peer-sync/resources/${type}/items`,
    transfer: () => '/api/peer-sync/transfer',
    autoSync: () => '/api/peer-sync/auto-sync',
    runs: (type: string, itemId?: string) =>
      `/api/peer-sync/runs?resourceType=${encodeURIComponent(type)}${itemId ? `&itemId=${encodeURIComponent(itemId)}` : ''}`,
    cancelRun: (id: string) => `/api/peer-sync/runs/${encodeURIComponent(id)}/cancel`,
    // 管理侧（设置 → 系统互联）
    adminList: () => '/api/admin/peer-nodes',
    adminPairingCode: () => '/api/admin/peer-nodes/pairing-code',
    adminAdd: () => '/api/admin/peer-nodes',
    adminTest: (id: string) => `/api/admin/peer-nodes/${id}/test`,
    adminDelete: (id: string) => `/api/admin/peer-nodes/${id}`,
  },
  // ============ 波2 高级权限：全部网页审计视图 ============
  adminWebPages: {
    list: () => '/api/admin-web-pages',
    viewers: (id: string) => `/api/admin-web-pages/${id}/viewers`,
  },
  // ============ 波3 网页/知识库自定义分类 + 按分类自动生成 ============
  webFolders: {
    list: () => '/api/web-folders',
    create: () => '/api/web-folders',
    detail: (id: string) => `/api/web-folders/${id}`,
    generate: (id: string) => `/api/web-folders/${id}/generate`,
  },
  // ============ 团队（跨应用协作单位：网页托管 + 知识库共用） ============
  teams: {
    list: () => '/api/teams',
    create: () => '/api/teams',
    detail: (id: string) => `/api/teams/${id}`,
    members: (id: string) => `/api/teams/${id}/members`,
    member: (id: string, userId: string) => `/api/teams/${id}/members/${userId}`,
    memberWebHostingRole: (id: string, userId: string) =>
      `/api/teams/${id}/members/${userId}/web-hosting-role`,
    memberLabels: (id: string, userId: string) =>
      `/api/teams/${id}/members/${userId}/labels`,
    inviteCode: (id: string) => `/api/teams/${id}/invite-code`,
    join: () => '/api/teams/join',
    activity: (id: string) => `/api/teams/${id}/activity`,
    searchUsers: () => '/api/teams/search-users',
    userCards: () => '/api/teams/user-cards',
  },

  // ============ Changelog 更新中心（代码级周报） ============
  changelog: {
    currentWeek: (opts?: { daysLimit?: number; daysOffset?: number; force?: boolean }) => {
      const params: string[] = [];
      if (opts?.daysLimit != null) params.push(`daysLimit=${opts.daysLimit}`);
      if (opts?.daysOffset != null && opts.daysOffset > 0) params.push(`daysOffset=${opts.daysOffset}`);
      if (opts?.force) params.push('force=true');
      return `/api/changelog/current-week${params.length ? `?${params.join('&')}` : ''}`;
    },
    releases: (opts?: { limit?: number; summary?: boolean; force?: boolean }) => {
      const params: string[] = [];
      if (opts?.limit != null) params.push(`limit=${opts.limit}`);
      if (opts?.summary) params.push('summary=true');
      if (opts?.force) params.push('force=true');
      return `/api/changelog/releases${params.length ? `?${params.join('&')}` : ''}`;
    },
    releaseByVersion: (version: string, force?: boolean) =>
      `/api/changelog/releases/by-version/${encodeURIComponent(version)}${force ? '?force=true' : ''}`,
    githubLogs: (opts?: { limit?: number; before?: string; force?: boolean }) => {
      const params: string[] = [];
      if (opts?.limit != null) params.push(`limit=${opts.limit}`);
      if (opts?.before) params.push(`before=${encodeURIComponent(opts.before)}`);
      if (opts?.force) params.push('force=true');
      return `/api/changelog/github-logs${params.length ? `?${params.join('&')}` : ''}`;
    },
    githubPendingReview: (opts?: { limit?: number; force?: boolean }) => {
      const params: string[] = [];
      if (opts?.limit != null) params.push(`limit=${opts.limit}`);
      if (opts?.force) params.push('force=true');
      return `/api/changelog/github-pending-review${params.length ? `?${params.join('&')}` : ''}`;
    },
    githubHotfixes: (opts?: { limit?: number; force?: boolean }) => {
      const params: string[] = [];
      if (opts?.limit != null) params.push(`limit=${opts.limit}`);
      if (opts?.force) params.push('force=true');
      return `/api/changelog/github-hotfixes${params.length ? `?${params.join('&')}` : ''}`;
    },
    /** AI 总结（走 ILlmGateway + prd-admin.changelog.aiSummary::chat） */
    aiSummary: () => '/api/changelog/ai-summary',
    /** SSE 实时推送：后台刷新有更新时服务器主动推 update 事件 */
    stream: () => '/api/changelog/stream',
    sources: {
      list: () => '/api/changelog/sources',
      create: () => '/api/changelog/sources',
      update: (id: string) => `/api/changelog/sources/${id}`,
      delete: (id: string) => `/api/changelog/sources/${id}`,
    },
  },

  // ============ Daily Tips 每日小贴士 ============
  dailyTips: {
    visible: () => '/api/daily-tips/visible',
    progress: () => '/api/daily-tips/progress',
    track: (id: string) => `/api/daily-tips/${id}/track`,
    dismissForever: (id: string) => `/api/daily-tips/${id}/dismiss-forever`,
    markLearned: (id: string) => `/api/daily-tips/${id}/mark-learned`,
    // 「小技巧管理」后台(create/update/delete/push/seed/reset)已于 2026-06-04 下线,教程统一为代码内置 seed。
  },

  // ============ Emergence Explorer 涌现探索器 ============
  emergence: {
    trees: {
      list: () => '/api/emergence/trees',
      create: () => '/api/emergence/trees',
      detail: (treeId: string) => `/api/emergence/trees/${treeId}`,
      unpublish: (treeId: string) => `/api/emergence/trees/${treeId}/unpublish`,
      materials: (treeId: string) => `/api/emergence/trees/${treeId}/materials`,
      material: (treeId: string, materialId: string) => `/api/emergence/trees/${treeId}/materials/${materialId}`,
      uploads: (treeId: string) => `/api/emergence/trees/${treeId}/uploads`,
      runs: (treeId: string) => `/api/emergence/trees/${treeId}/runs`,
    },
    nodes: {
      update: (nodeId: string) => `/api/emergence/nodes/${nodeId}`,
      works: (nodeId: string) => `/api/emergence/nodes/${nodeId}/works`,
    },
    runs: {
      cancel: (runId: string) => `/api/emergence/runs/${runId}/cancel`,
      stream: (runId: string) => `/api/emergence/runs/${runId}/stream`,
    },
    works: {
      detail: (workId: string) => `/api/emergence/works/${workId}`,
      bySite: (siteId: string) => `/api/emergence/works/by-site/${siteId}`,
      store: (workId: string) => `/api/emergence/works/${workId}/store`,
      byEntry: (entryId: string) => `/api/emergence/works/by-entry/${entryId}`,
      trial: (workId: string) => `/api/emergence/works/${workId}/trial`,
      settleTrial: (workId: string) => `/api/emergence/works/${workId}/trial/settle`,
      plan: (workId: string) => `/api/emergence/works/${workId}/plan`,
    },
    lenses: {
      list: () => '/api/emergence/lenses',
      removeDeck: () => '/api/emergence/lenses/remove-deck',
      pins: () => '/api/emergence/lenses/pins',
      kinds: (lensId: string) => `/api/emergence/lenses/${lensId}/kinds`,
    },
    probes: {
      settle: (probeId: string) => `/api/emergence/probes/${probeId}/settle`,
    },
  },

  // ============ 个人任务树 ============
  taskTree: {
    trees: {
      list: () => '/api/task-tree/trees',
      create: () => '/api/task-tree/trees',
      detail: (treeId: string) => `/api/task-tree/trees/${treeId}`,
      delete: (treeId: string) => `/api/task-tree/trees/${treeId}`,
      nodes: (treeId: string) => `/api/task-tree/trees/${treeId}/nodes`,
      extract: (treeId: string) => `/api/task-tree/trees/${treeId}/extract`,
    },
    nodes: {
      update: (nodeId: string) => `/api/task-tree/nodes/${nodeId}`,
      delete: (nodeId: string) => `/api/task-tree/nodes/${nodeId}`,
      addDependency: (nodeId: string) => `/api/task-tree/nodes/${nodeId}/dependencies`,
      removeDependency: (nodeId: string, depId: string) =>
        `/api/task-tree/nodes/${nodeId}/dependencies/${depId}`,
    },
    blockers: () => '/api/task-tree/blockers',
  },

  // ============ Project Management 项目管理 ============
  pm: {
    projects: {
      list: () => '/api/pm/projects',
      create: () => '/api/pm/projects',
      detail: (projectId: string) => `/api/pm/projects/${projectId}`,
      update: (projectId: string) => `/api/pm/projects/${projectId}`,
      delete: (projectId: string) => `/api/pm/projects/${projectId}`,
      decompose: (projectId: string) => `/api/pm/projects/${projectId}/decompose`,
      createTask: (projectId: string) => `/api/pm/projects/${projectId}/tasks`,
      batchTasks: (projectId: string) => `/api/pm/projects/${projectId}/tasks/batch`,
      bulkTasks: (projectId: string) => `/api/pm/projects/${projectId}/tasks/bulk`,
      members: (projectId: string) => `/api/pm/projects/${projectId}/members`,
      observers: (projectId: string) => `/api/pm/projects/${projectId}/observers`,
      knowledgeFiles: (projectId: string) => `/api/pm/projects/${projectId}/knowledge/files`,
      memberSites: (projectId: string) => `/api/pm/projects/${projectId}/member-sites`,
      knowledgeStore: (projectId: string) => `/api/pm/projects/${projectId}/knowledge/store`,
      decisions: (projectId: string) => `/api/pm/projects/${projectId}/decisions`,
      weeklyReports: (projectId: string) => `/api/pm/projects/${projectId}/weekly-reports`,
      weeklyReportImage: (projectId: string) => `/api/pm/projects/${projectId}/weekly-reports/image`,
      weeklyReportImport: (projectId: string) => `/api/pm/projects/${projectId}/weekly-reports/import`,
      meetings: (projectId: string) => `/api/pm/projects/${projectId}/meetings`,
      goals: (projectId: string) => `/api/pm/projects/${projectId}/goals`,
      goalCycles: (projectId: string) => `/api/pm/projects/${projectId}/goal-cycles`,
      goalsDecompose: (projectId: string, parentGoalId?: string) =>
        `/api/pm/projects/${projectId}/goals/decompose${parentGoalId ? `?parentGoalId=${encodeURIComponent(parentGoalId)}` : ''}`,
      milestones: (projectId: string) => `/api/pm/projects/${projectId}/milestones`,
      milestonesSuggest: (projectId: string) => `/api/pm/projects/${projectId}/milestones/suggest`,
      risks: (projectId: string) => `/api/pm/projects/${projectId}/risks`,
      burndown: (projectId: string) => `/api/pm/projects/${projectId}/burndown`,
      closureReport: (projectId: string) => `/api/pm/projects/${projectId}/closure-report`,
      briefings: (projectId: string) => `/api/pm/projects/${projectId}/briefings`,
      briefingsGenerate: (projectId: string) => `/api/pm/projects/${projectId}/briefings/generate`,
      healthDiagnosis: (projectId: string) => `/api/pm/projects/${projectId}/health-diagnosis`,
      stakeholders: (projectId: string) => `/api/pm/projects/${projectId}/stakeholders`,
      evaluationStart: (projectId: string) => `/api/pm/projects/${projectId}/evaluation/start`,
      evaluationScore: (projectId: string) => `/api/pm/projects/${projectId}/evaluation/score`,
      evaluationFinalize: (projectId: string) => `/api/pm/projects/${projectId}/evaluation/finalize`,
      excellence: (projectId: string) => `/api/pm/projects/${projectId}/excellence`,
    },
    tasks: {
      update: (taskId: string) => `/api/pm/tasks/${taskId}`,
      delete: (taskId: string) => `/api/pm/tasks/${taskId}`,
      activities: (taskId: string) => `/api/pm/tasks/${taskId}/activities`,
      comments: (taskId: string) => `/api/pm/tasks/${taskId}/comments`,
      workLogs: (taskId: string) => `/api/pm/tasks/${taskId}/work-logs`,
    },
    workLogs: {
      update: (logId: string) => `/api/pm/work-logs/${logId}`,
      delete: (logId: string) => `/api/pm/work-logs/${logId}`,
    },
    knowledge: {
      file: (fileId: string) => `/api/pm/knowledge/files/${fileId}`,
    },
    // 首页工作台（跨项目）
    myTodos: () => '/api/pm/my-todos',
    reportsSummary: (scope?: string) => `/api/pm/reports/summary${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
    // 全局总览（管理层只读洞察，跨全公司项目）
    globalProjects: (q: Record<string, string | number | undefined>) => {
      const sp = new URLSearchParams();
      Object.entries(q).forEach(([k, v]) => { if (v !== undefined && v !== '') sp.set(k, String(v)); });
      const s = sp.toString();
      return `/api/pm/global/projects${s ? `?${s}` : ''}`;
    },
    globalSummary: (q: Record<string, string | undefined>) => {
      const sp = new URLSearchParams();
      Object.entries(q).forEach(([k, v]) => { if (v !== undefined && v !== '') sp.set(k, String(v)); });
      const s = sp.toString();
      return `/api/pm/global/summary${s ? `?${s}` : ''}`;
    },
    preferences: () => '/api/pm/preferences',
    quickActions: () => '/api/pm/preferences/quick-actions',
    assistantAsk: () => '/api/pm/assistant/ask',
    assistantAttachments: () => '/api/pm/assistant/attachments',
    weeklyReportsImportable: (params?: { weekYear?: number; weekNumber?: number }) => {
      const q = new URLSearchParams();
      if (params?.weekYear) q.set('weekYear', String(params.weekYear));
      if (params?.weekNumber) q.set('weekNumber', String(params.weekNumber));
      const s = q.toString();
      return `/api/pm/weekly-reports/importable${s ? `?${s}` : ''}`;
    },
    decisions: {
      item: (decisionId: string) => `/api/pm/decisions/${decisionId}`,
    },
    weeklyReports: {
      item: (reportId: string) => `/api/pm/weekly-reports/${reportId}`,
    },
    meetings: {
      item: (meetingId: string) => `/api/pm/meetings/${meetingId}`,
    },
    goals: {
      item: (goalId: string) => `/api/pm/goals/${goalId}`,
      milestone: (goalId: string) => `/api/pm/goals/${goalId}/milestone`,
      reparent: (goalId: string) => `/api/pm/goals/${goalId}/reparent`,
      checkins: (goalId: string) => `/api/pm/goals/${goalId}/checkins`,
      score: (goalId: string) => `/api/pm/goals/${goalId}/score`,
    },
    goalCycles: {
      item: (cycleId: string) => `/api/pm/goal-cycles/${cycleId}`,
    },
    milestones: {
      item: (milestoneId: string) => `/api/pm/milestones/${milestoneId}`,
    },
    briefings: {
      item: (briefingId: string) => `/api/pm/briefings/${briefingId}`,
      share: (briefingId: string) => `/api/pm/briefings/${briefingId}/share`,
      saveToHosting: (briefingId: string) => `/api/pm/briefings/${briefingId}/save-to-hosting`,
      restyle: (briefingId: string) => `/api/pm/briefings/${briefingId}/restyle`,
      refine: (briefingId: string) => `/api/pm/briefings/${briefingId}/refine`,
      styles: () => '/api/pm/briefings/styles',
      /** 匿名分享页（后端直接返回 text/html，可直接浏览器打开） */
      sharedView: (token: string) => `/api/pm/briefings/shared/${token}`,
    },
    risks: {
      item: (riskId: string) => `/api/pm/risks/${riskId}`,
    },
    dashboard: () => '/api/pm/dashboard',
    auditLogs: () => '/api/pm/audit-logs',
    rewardConfig: () => '/api/pm/reward-config',
    // 全局知识库（管理层洞察，仅 pm-agent.dashboard）
    knowledgeOverview: () => '/api/pm/knowledge/overview',
    knowledgeEntries: (query?: string) => `/api/pm/knowledge/entries${query ? `?${query}` : ''}`,
    knowledgeEntryContent: (entryId: string) => `/api/pm/knowledge/entries/${entryId}/content`,
  },
} as const;

export default api;
