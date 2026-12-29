// PRD Agent MongoDB application indexes.
// Run with: mongosh <connection-uri>/<database> scripts/mongodb-indexes.js
// This file is the executable DBA index catalog; applications must not run it at startup.

// Some historical startup definitions used a uniq_* name without enabling the unique option.
// Convert those same-name indexes in place so this catalog can converge existing databases.
// prepareUnique blocks new duplicates while the catalog reports existing duplicate groups;
// failures are collected so unrelated indexes are still applied before the script exits non-zero.
const tightenedUniqueIndexMigrationFailures = []

function sameIndexDefinition(index, keys, partialFilterExpression) {
  return (
    JSON.stringify(index.key) === JSON.stringify(keys) &&
    JSON.stringify(index.partialFilterExpression || {}) === JSON.stringify(partialFilterExpression || {})
  )
}

const catalogIndexOptionNames = [
  "unique", "sparse", "partialFilterExpression", "expireAfterSeconds", "collation", "hidden"
]

function sameCatalogIndexDefinition(index, keys, options) {
  if (JSON.stringify(index.key) !== JSON.stringify(keys)) return false
  return catalogIndexOptionNames.every(option =>
    JSON.stringify(index[option]) === JSON.stringify(options[option])
  )
}

function findDuplicateGroups(collection, keys, partialFilterExpression) {
  const duplicateId = {}
  Object.keys(keys).forEach(field => {
    duplicateId[field] = `$${field}`
  })
  const pipeline = []
  if (partialFilterExpression) {
    pipeline.push({ $match: partialFilterExpression })
  }
  pipeline.push(
    { $group: { _id: duplicateId, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 5 }
  )
  return collection.aggregate(pipeline).toArray()
}

function restorableIndexOptions(index) {
  const options = { name: index.name }
  catalogIndexOptionNames.forEach(option => {
    if (index[option] !== undefined) {
      options[option] = index[option]
    }
  })
  return options
}

function replaceLegacyUniqueIndex(collectionName, collection, existing, keys, options) {
  const duplicateGroups = findDuplicateGroups(collection, keys, options.partialFilterExpression)
  if (duplicateGroups.length > 0) {
    tightenedUniqueIndexMigrationFailures.push(
      `${collectionName}.${options.name}: duplicate groups must be cleaned before replacing the legacy index: ${JSON.stringify(duplicateGroups)}`
    )
    return
  }

  const restoreOptions = restorableIndexOptions(existing)
  try {
    collection.dropIndex(existing.name)
    collection.createIndex(keys, options)
  } catch (error) {
    let rollbackMessage = ""
    try {
      collection.createIndex(existing.key, restoreOptions)
    } catch (rollbackError) {
      rollbackMessage = `; rollback failed: ${rollbackError.message || rollbackError}`
    }
    tightenedUniqueIndexMigrationFailures.push(
      `${collectionName}.${options.name}: ${error.message || error}${rollbackMessage}`
    )
  }
}

function ensureTightenedUniqueIndex(collectionName, keys, options, legacyDefinitions = []) {
  const collection = db.getCollection(collectionName)
  const collectionExists = db.getCollectionInfos({ name: collectionName }).length > 0
  const existing = collectionExists
    ? collection.getIndexes().find(index => index.name === options.name)
    : undefined

  if (existing) {
    if (!sameIndexDefinition(existing, keys, options.partialFilterExpression)) {
      const isKnownLegacyDefinition = legacyDefinitions.some(definition =>
        sameIndexDefinition(existing, definition.keys, definition.partialFilterExpression)
      )
      if (isKnownLegacyDefinition) {
        replaceLegacyUniqueIndex(collectionName, collection, existing, keys, options)
      } else {
        tightenedUniqueIndexMigrationFailures.push(
          `${collectionName}.${options.name}: existing index definition differs from the catalog`
        )
      }
      return
    }

    if (existing.unique === true) {
      collection.createIndex(keys, options)
      return
    }

    // prepareUnique 在现有索引仍在保护写入时阻止新的重复键；
    // 不允许先 drop 再 create，否则在索引替换窗口会放进新重复数据。
    try {
      db.runCommand({
        collMod: collectionName,
        index: { name: options.name, prepareUnique: true }
      })

      const duplicateGroups = findDuplicateGroups(collection, keys, options.partialFilterExpression)
      if (duplicateGroups.length > 0) {
        tightenedUniqueIndexMigrationFailures.push(
          `${collectionName}.${options.name}: duplicate groups must be cleaned: ${JSON.stringify(duplicateGroups)}`
        )
        return
      }

      db.runCommand({
        collMod: collectionName,
        index: { name: options.name, unique: true }
      })
    } catch (error) {
      tightenedUniqueIndexMigrationFailures.push(
        `${collectionName}.${options.name}: ${error.message || error}`
      )
      return
    }
  }

  collection.createIndex(keys, options)
}

function ensureCatalogIndex(collectionName, keys, options, legacyDefinitions = []) {
  const collection = db.getCollection(collectionName)
  const collectionExists = db.getCollectionInfos({ name: collectionName }).length > 0
  const existing = collectionExists
    ? collection.getIndexes().find(index => index.name === options.name)
    : undefined
  if (!existing) {
    collection.createIndex(keys, options)
    return
  }
  if (sameCatalogIndexDefinition(existing, keys, options)) {
    collection.createIndex(keys, options)
    return
  }
  const sameKeysAndPartialFilter = sameIndexDefinition(existing, keys, options.partialFilterExpression)
  const knownLegacy = sameKeysAndPartialFilter || legacyDefinitions.some(definition =>
    sameIndexDefinition(existing, definition.keys, definition.partialFilterExpression)
  )
  if (!knownLegacy) {
    tightenedUniqueIndexMigrationFailures.push(
      `${collectionName}.${options.name}: existing index definition differs from the catalog`
    )
    return
  }
  const restoreOptions = restorableIndexOptions(existing)
  try {
    collection.dropIndex(existing.name)
    collection.createIndex(keys, options)
  } catch (error) {
    try { collection.createIndex(existing.key, restoreOptions) } catch (_) { }
    tightenedUniqueIndexMigrationFailures.push(
      `${collectionName}.${options.name}: ${error.message || error}`
    )
  }
}

// collection: users
db.users.createIndex({ "Username": 1 })
db.users.createIndex(
  { "MiduoSsoSubjectType": 1, "MiduoSsoSubjectHash": 1 },
  { sparse: true }
)

// 同一星球身份只能绑定一个账号。仅限制已经建立双重绑定的记录，兼容存量空值。
db.users.createIndex(
  { "MiduoSsoUserIdHash": 1 },
  { name: "uniq_users_miduo_user_id", unique: true, partialFilterExpression: { "MiduoSsoUserIdHash": { $type: "string" } } }
)
db.users.createIndex(
  { "MiduoSsoSubjectHash": 1 },
  { name: "uniq_users_miduo_bound_mobile", unique: true, partialFilterExpression: { "MiduoSsoUserIdHash": { $type: "string" } } }
)

// collection: console_sso_tickets
// 一次性票据按哈希原子消费；明文授权码不进入数据库。
db.console_sso_tickets.createIndex(
  { "CodeHash": 1 },
  { name: "uniq_console_sso_tickets_code_hash", unique: true }
)
// 票据到期后由 MongoDB 自动清理，业务校验仍以 ExpiresAt 为准。
db.console_sso_tickets.createIndex(
  { "ExpiresAt": 1 },
  { name: "ttl_console_sso_tickets_expires_at", expireAfterSeconds: 0 }
)

// collection: cds_sso_sessions
db.cds_sso_sessions.createIndex(
  { "ExpiresAt": 1 },
  { name: "ttl_cds_sso_sessions_expires_at", expireAfterSeconds: 0 }
)

// collection: direct_video_job_ownerships
// 旧记录在维护窗口补齐七天到期时间；新写入由模型直接设置 ExpiresAt。
const directVideoOwnershipRetentionExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
db.direct_video_job_ownerships.updateMany(
  { "ExpiresAt": { $exists: false } },
  { $set: { "ExpiresAt": directVideoOwnershipRetentionExpiresAt } }
)
db.direct_video_job_ownerships.updateMany(
  { "JobNamespace": { $exists: false } },
  [{
    $set: {
      "JobNamespace": {
        $cond: [
          { $and: [{ $ne: ["$OfferingId", null] }, { $ne: ["$OfferingId", ""] }] },
          { $concat: ["offering:", "$OfferingId"] },
          { $concat: ["model:", { $ifNull: ["$Model", "unknown"] }] }
        ]
      }
    }
  }]
)
db.direct_video_job_ownerships.createIndex(
  { "AppKey": 1, "JobNamespace": 1, "JobId": 1 },
  { name: "uniq_direct_video_job_app_namespace_job", unique: true }
)
const legacyDirectVideoJobIndex = db.direct_video_job_ownerships.getIndexes()
  .find(index => index.name === "uniq_direct_video_job_app_job")
if (legacyDirectVideoJobIndex) {
  // 新命名空间唯一索引已成功建立后才移除旧索引，全程无无保护写入窗口。
  db.direct_video_job_ownerships.dropIndex(legacyDirectVideoJobIndex.name)
}
db.direct_video_job_ownerships.createIndex(
  { "ExpiresAt": 1 },
  { name: "ttl_direct_video_job_expires_at", expireAfterSeconds: 0 }
)

// collection: system_roles
db.system_roles.createIndex({ "Key": 1 })

// collection: groups
db.groups.createIndex({ "InviteCode": 1 })

// collection: documents
db.documents.createIndex({ "CreatedAt": -1 })

// collection: prdcomments
db.prdcomments.createIndex({ "DocumentId": 1, "HeadingId": 1, "CreatedAt": -1 })

// collection: groupmembers
db.groupmembers.createIndex({ "GroupId": 1, "UserId": 1 })

// collection: sessions
// GroupId 唯一（单群单会话），仅对 GroupId 为字符串类型的文档生效
db.sessions.createIndex(
  { "GroupId": 1 },
  {
    name: "uniq_sessions_group",
    unique: true,
    partialFilterExpression: { "GroupId": { $type: "string" } }
  }
)

// 个人会话列表排序（ownerUserId + lastActiveAt desc）
db.sessions.createIndex(
  { "OwnerUserId": 1, "LastActiveAt": -1 },
  {
    name: "idx_sessions_owner_last_active",
    partialFilterExpression: { "OwnerUserId": { $type: "string" } }
  }
)

// collection: messages
db.messages.createIndex({ "GroupId": 1 })

db.messages.createIndex({ "SessionId": 1 })

// replyToMessageId：用于级联删除/一问多答关联
db.messages.createIndex(
  { "ReplyToMessageId": 1 },
  { name: "idx_messages_reply_to" }
)

// groupId + groupSeq：群消息顺序键（SSE 断线续传/严格有序）
ensureTightenedUniqueIndex("messages",
  { "GroupId": 1, "GroupSeq": 1 },
  {
    name: "uniq_messages_group_seq",
    unique: true,
    partialFilterExpression: { "GroupSeq": { $type: "long" } }
  }
)

// 按 sessionId + 时间游标分页
db.messages.createIndex(
  { "SessionId": 1, "Timestamp": -1 },
  { name: "idx_messages_session_ts" }
)

// collection: contentgaps
db.contentgaps.createIndex({ "GroupId": 1 })

// collection: invitecodes
db.invitecodes.createIndex({ "Code": 1 })

// collection: llmplatforms
db.llmplatforms.createIndex({ "Name": 1 })

// collection: llmmodels
db.llmmodels.createIndex({ "ModelName": 1 })
db.llmmodels.createIndex({ "PlatformId": 1 })
db.llmmodels.createIndex({ "Priority": 1 })

// collection: llmrequestlogs
db.llmrequestlogs.createIndex({ "StartedAt": -1 })
db.llmrequestlogs.createIndex({ "RequestId": 1 })
db.llmrequestlogs.createIndex({ "GroupId": 1 })
db.llmrequestlogs.createIndex({ "SessionId": 1 })
db.llmrequestlogs.createIndex({ "Provider": 1, "Model": 1 })
db.llmrequestlogs.createIndex({ "EndedAt": 1 })

// collection: behavior_events
// 采用度端点（GET /api/executive/adoption）按窗口 + 路由列表查这张表，并取最早一条当采集起点。
// 这是每次路由跳转都写的高频表：无索引时那两条查询是全表扫 + 内存排序，
// 量大后会撞上 Mongo 32MB 排序上限直接抛错。
db.behavior_events.createIndex({ "OccurredAt": 1 })
db.behavior_events.createIndex({ "Route": 1, "OccurredAt": 1 })

// collection: apirequestlogs
// ApiRequestLogWatchdog 按状态、结束时间等值匹配，再按开始时间找出超时项。
// 历史请求结束后立即退出部分索引。保留正文和审计记录，不设 TTL。
db.apirequestlogs.createIndex(
  { "Status": 1, "EndedAt": 1, "StartedAt": 1 },
  { name: "idx_api_request_logs_running_deadline", partialFilterExpression: { "Status": "running" } }
)
db.apirequestlogs.createIndex({ "StartedAt": -1 })
db.apirequestlogs.createIndex({ "RequestId": 1 })
db.apirequestlogs.createIndex({ "UserId": 1 })
db.apirequestlogs.createIndex({ "Path": 1 })
db.apirequestlogs.createIndex({ "StatusCode": 1 })
db.apirequestlogs.createIndex({ "ClientType": 1, "ClientId": 1 })
db.apirequestlogs.createIndex({ "EndedAt": 1 })

// collection: open_api_request_logs
// 按 Key 拉调试日志（抽屉主查询）
db.open_api_request_logs.createIndex({ "KeyId": 1, "CreatedAt": -1 })
// 无过滤的全局时间序视图
db.open_api_request_logs.createIndex({ "CreatedAt": -1 })
// 按 requestId（响应里的 chatcmpl-<requestId>）定位单条
db.open_api_request_logs.createIndex({ "RequestId": 1 })
// 可选 TTL：日志含 IP/UA，按合规保留期自动过期（expireAfterSeconds 由 DBA 按策略定，示例 90 天）
// db.open_api_request_logs.createIndex({ "CreatedAt": 1 }, { expireAfterSeconds: 7776000 })

// collection: model_lab_experiments
db.model_lab_experiments.createIndex({ "OwnerAdminId": 1, "UpdatedAt": -1 })
db.model_lab_experiments.createIndex({ "CreatedAt": -1 })

// collection: model_lab_runs
db.model_lab_runs.createIndex({ "OwnerAdminId": 1, "StartedAt": -1 })
db.model_lab_runs.createIndex({ "ExperimentId": 1 })

// collection: model_lab_run_items
db.model_lab_run_items.createIndex({ "OwnerAdminId": 1, "RunId": 1 })
db.model_lab_run_items.createIndex({ "ModelId": 1 })

// collection: model_lab_model_sets
db.model_lab_model_sets.createIndex({ "OwnerAdminId": 1, "Name": 1 })
db.model_lab_model_sets.createIndex({ "OwnerAdminId": 1, "UpdatedAt": -1 })

// collection: model_lab_groups
db.model_lab_groups.createIndex({ "OwnerAdminId": 1, "Name": 1 })
db.model_lab_groups.createIndex({ "OwnerAdminId": 1, "UpdatedAt": -1 })

// collection: image_master_sessions
db.image_master_sessions.createIndex({ "OwnerUserId": 1, "UpdatedAt": -1 })

// collection: image_master_messages
db.image_master_messages.createIndex({ "SessionId": 1, "CreatedAt": 1 })
db.image_master_messages.createIndex({ "WorkspaceId": 1, "CreatedAt": 1 })

// collection: image_assets
db.image_assets.createIndex({ "OwnerUserId": 1, "CreatedAt": -1 })
db.image_assets.createIndex({ "WorkspaceId": 1, "CreatedAt": -1 })

// 文件可按 SHA 复用。资产记录各自保留画布、封面和历史配图引用，同一工作区可以重复使用同一文件。
db.image_assets.createIndex(
  { "WorkspaceId": 1, "Sha256": 1 },
  {
    name: "idx_image_assets_workspace_sha256",
    partialFilterExpression: { "WorkspaceId": { $type: "string" } }
  }
)

// collection: image_master_canvases
db.image_master_canvases.createIndex(
  { "OwnerUserId": 1, "SessionId": 1 },
  { name: "idx_image_master_canvases_owner_session" }
)

db.image_master_canvases.createIndex({ "OwnerUserId": 1, "UpdatedAt": -1 })

db.image_master_canvases.createIndex(
  { "WorkspaceId": 1 },
  { name: "idx_image_master_canvases_workspace" }
)

// collection: image_master_workspaces
db.image_master_workspaces.createIndex({ "OwnerUserId": 1, "UpdatedAt": -1 })
db.image_master_workspaces.createIndex({ "MemberUserIds": 1 })

// collection: image_gen_size_caps
// modelId 唯一（仅对存在 ModelId 字段的文档生效）
ensureTightenedUniqueIndex("image_gen_size_caps",
  { "ModelId": 1 },
  {
    name: "uniq_image_gen_size_caps_modelId",
    unique: true,
    partialFilterExpression: { "ModelId": { $exists: true } }
  }
)

// platformId + modelName 唯一（仅对两个字段都存在的文档生效）
ensureTightenedUniqueIndex("image_gen_size_caps",
  { "PlatformId": 1, "ModelName": 1 },
  {
    name: "uniq_image_gen_size_caps_platformId_modelName",
    unique: true,
    partialFilterExpression: {
      "PlatformId": { $exists: true },
      "ModelName": { $exists: true }
    }
  }
)

// collection: image_gen_runs
db.image_gen_runs.createIndex({ "OwnerAdminId": 1, "CreatedAt": -1 })
db.image_gen_runs.createIndex({ "Status": 1, "CreatedAt": 1 })

// 幂等键：同一 admin 下唯一（仅对 IdempotencyKey 为字符串的文档生效）
ensureTightenedUniqueIndex("image_gen_runs",
  { "OwnerAdminId": 1, "IdempotencyKey": 1 },
  {
    name: "uniq_image_gen_runs_owner_idem",
    unique: true,
    partialFilterExpression: { "IdempotencyKey": { $type: "string" } }
  }
)

// collection: image_gen_run_items
db.image_gen_run_items.createIndex({ "OwnerAdminId": 1, "RunId": 1 })

ensureTightenedUniqueIndex("image_gen_run_items",
  { "RunId": 1, "ItemIndex": 1, "ImageIndex": 1 },
  { name: "uniq_image_gen_run_items_run_pos", unique: true }
)

// collection: image_gen_run_events
db.image_gen_run_events.createIndex({ "OwnerAdminId": 1, "RunId": 1 })

ensureTightenedUniqueIndex("image_gen_run_events",
  { "RunId": 1, "Seq": 1 },
  { name: "uniq_image_gen_run_events_run_seq", unique: true }
)

// collection: upload_artifacts
db.upload_artifacts.createIndex({ "RequestId": 1, "CreatedAt": -1 })
db.upload_artifacts.createIndex({ "RequestId": 1, "Kind": 1, "CreatedAt": -1 })
db.upload_artifacts.createIndex({ "Sha256": 1, "CreatedAt": -1 })

// collection: admin_prompt_overrides
// 同一管理员 + key 唯一
ensureTightenedUniqueIndex("admin_prompt_overrides",
  { "OwnerAdminId": 1, "Key": 1 },
  { name: "uniq_admin_prompt_overrides_owner_key", unique: true }
)

// collection: admin_idempotency
// 同一管理员 + scope + idemKey 唯一（仅对 idempotencyKey 为字符串的文档生效）
ensureTightenedUniqueIndex("admin_idempotency",
  { "ownerAdminId": 1, "scope": 1, "idempotencyKey": 1 },
  {
    name: "uniq_admin_idempotency_owner_scope_key_v2",
    unique: true,
    partialFilterExpression: { "idempotencyKey": { $type: "string" } }
  }
)

db.admin_idempotency.createIndex({ "createdAt": -1 })

// collection: desktop_asset_skins
db.desktop_asset_skins.createIndex(
  { "name": 1 },
  { name: "idx_desktop_asset_skins_name" }
)

db.desktop_asset_skins.createIndex(
  { "enabled": 1 },
  { name: "idx_desktop_asset_skins_enabled" }
)

// collection: desktop_asset_keys
db.desktop_asset_keys.createIndex(
  { "key": 1 },
  { name: "idx_desktop_asset_keys_key" }
)

// collection: desktop_assets
// Key + Skin 唯一（仅对 Skin 为字符串的文档生效）
ensureTightenedUniqueIndex("desktop_assets",
  { "Key": 1, "Skin": 1 },
  {
    name: "uniq_desktop_assets_key_skin",
    unique: true,
    partialFilterExpression: { "Skin": { $type: "string" } }
  }
)

// 按 Key 查询所有皮肤的资源
db.desktop_assets.createIndex(
  { "Key": 1 },
  { name: "idx_desktop_assets_key" }
)

// collection: literary_prompts
db.literary_prompts.createIndex({ "OwnerUserId": 1, "ScenarioType": 1, "Order": 1 })
db.literary_prompts.createIndex({ "ScenarioType": 1, "Order": 1 })

// collection: openplatformapps
db.openplatformapps.createIndex({ "ApiKeyHash": 1 })
db.openplatformapps.createIndex({ "BoundUserId": 1 })
db.openplatformapps.createIndex({ "CreatedAt": -1 })

// collection: openplatformrequestlogs
db.openplatformrequestlogs.createIndex({ "AppId": 1, "StartedAt": -1 })
db.openplatformrequestlogs.createIndex({ "AppId": 1, "StatusCode": 1 })
db.openplatformrequestlogs.createIndex({ "StartedAt": -1 })
db.openplatformrequestlogs.createIndex({ "EndedAt": 1 })

// collection: model_groups
db.model_groups.createIndex({ "ModelType": 1, "IsDefaultForType": -1 })
db.model_groups.createIndex({ "CreatedAt": -1 })

// collection: llm_app_callers
// 按 appCode 唯一
ensureTightenedUniqueIndex("llm_app_callers",
  { "AppCode": 1 },
  { name: "uniq_llm_app_callers_app_code", unique: true }
)

db.llm_app_callers.createIndex({ "LastCalledAt": -1 })

// collection: watermark_font_assets
// 同一用户 + fontKey 唯一
db.watermark_font_assets.createIndex(
  { "ownerUserId": 1, "fontKey": 1 },
  { name: "uniq_watermark_font_owner_key", unique: true }
)

// collection: watermark_configs
db.watermark_configs.createIndex(
  { "userId": 1, "updatedAt": -1 },
  { name: "idx_watermark_configs_user_updated" }
)

db.watermark_configs.createIndex(
  { "userId": 1, "appKeys": 1 },
  { name: "idx_watermark_configs_user_appkeys" }
)

// collection: defect_templates
db.defect_templates.createIndex(
  { "IsDefault": -1, "CreatedAt": -1 },
  { name: "idx_defect_templates_default" }
)

// collection: defect_reports
db.defect_reports.createIndex(
  { "ReporterId": 1, "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_reports_reporter_status" }
)

db.defect_reports.createIndex(
  { "AssigneeId": 1, "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_reports_assignee_status" }
)

db.defect_reports.createIndex(
  { "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_reports_status" }
)

// defectNo 唯一（仅对 DefectNo 为字符串的文档生效）
db.defect_reports.createIndex(
  { "DefectNo": 1 },
  {
    name: "uniq_defect_reports_no",
    unique: true,
    partialFilterExpression: { "DefectNo": { $type: "string" } }
  }
)

// 按 projectId + status 查询
db.defect_reports.createIndex(
  { "ProjectId": 1, "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_reports_project" }
)

// 按 teamId + status 查询
db.defect_reports.createIndex(
  { "TeamId": 1, "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_reports_team" }
)

// collection: defect_messages
db.defect_messages.createIndex(
  { "DefectId": 1, "Seq": 1 },
  { name: "idx_defect_messages_defect_seq" }
)

// collection: defect_projects
// 按 key 唯一
db.defect_projects.createIndex(
  { "Key": 1 },
  { name: "uniq_defect_projects_key", unique: true }
)

db.defect_projects.createIndex(
  { "OwnerUserId": 1 },
  { name: "idx_defect_projects_owner" }
)

// collection: defect_webhook_configs
db.defect_webhook_configs.createIndex(
  { "TeamId": 1, "ProjectId": 1 },
  { name: "idx_defect_webhooks_team_project" }
)

// collection: defect_share_links
db.defect_share_links.createIndex(
  { "Token": 1 },
  { name: "uniq_defect_share_links_token", unique: true }
)

db.defect_share_links.createIndex(
  { "CreatedBy": 1, "CreatedAt": -1 },
  { name: "idx_defect_share_links_creator" }
)

// collection: marketplace_skill_project_usages
db.marketplace_skill_project_usages.createIndex(
  { SkillId: 1, LastDownloadedAt: -1, _id: 1 },
  { name: "idx_marketplace_skill_projects_recent" }
);

// collection: marketplace_skill_share_links
db.marketplace_skill_share_links.createIndex(
  { "Token": 1 },
  { name: "uniq_marketplace_skill_share_links_token", unique: true }
)

db.marketplace_skill_share_links.createIndex(
  { "CreatedBy": 1, "CreatedAt": -1 },
  { name: "idx_marketplace_skill_share_links_creator" }
)

db.marketplace_skill_share_links.createIndex(
  { "SkillId": 1, "IsRevoked": 1, "ExpiresAt": 1 },
  { name: "idx_marketplace_skill_share_links_skill_active" }
)

// collection: defect_fix_reports
db.defect_fix_reports.createIndex(
  { "ShareLinkId": 1, "CreatedAt": -1 },
  { name: "idx_defect_fix_reports_share" }
)

db.defect_fix_reports.createIndex(
  { "ShareToken": 1 },
  { name: "idx_defect_fix_reports_token" }
)

// collection: defect_resolution_traces
// 按 commit 反查关联缺陷
db.defect_resolution_traces.createIndex(
  { "CommitSha": 1, "CreatedAt": -1 },
  { name: "idx_defect_resolution_traces_commit" }
)

// 按缺陷反查修复链路
db.defect_resolution_traces.createIndex(
  { "DefectId": 1, "CreatedAt": -1 },
  { name: "idx_defect_resolution_traces_defect" }
)

// collection: defect_automation_runs
// 定时任务恢复：优先查 running / failed / completed
db.defect_automation_runs.createIndex(
  { "Status": 1, "CreatedAt": -1 },
  { name: "idx_defect_automation_runs_status" }
)

// 排查当前卡在哪个缺陷
db.defect_automation_runs.createIndex(
  { "CurrentDefectId": 1, "UpdatedAt": -1 },
  { name: "idx_defect_automation_runs_current_defect" }
)

// 按长期授权 Key 追踪运行历史
db.defect_automation_runs.createIndex(
  { "AgentApiKeyId": 1, "CreatedAt": -1 },
  { name: "idx_defect_automation_runs_key" }
)

// collection: github_user_connections
// 每个用户只保留一条 GitHub OAuth 连接
db.github_user_connections.createIndex(
  { "UserId": 1 },
  { name: "uniq_github_user_connections_user", unique: true }
)

// collection: pr_review_items
// 按用户和更新时间分页；同一用户的同仓库同 PR 唯一
db.pr_review_items.createIndex(
  { "UserId": 1, "UpdatedAt": -1 },
  { name: "idx_pr_review_items_user_updated" }
)

db.pr_review_items.createIndex(
  { "UserId": 1, "Owner": 1, "Repo": 1, "Number": 1 },
  { name: "uniq_pr_review_items_user_repo_number", unique: true }
)

// collection: channel_whitelist
db.channel_whitelist.createIndex(
  { "ChannelType": 1, "IdentifierPattern": 1 },
  { name: "idx_channel_whitelist_type_pattern" }
)

db.channel_whitelist.createIndex(
  { "IsActive": 1, "Priority": 1 },
  { name: "idx_channel_whitelist_active_priority" }
)

db.channel_whitelist.createIndex(
  { "CreatedAt": -1 },
  { name: "idx_channel_whitelist_created" }
)

// collection: channel_identity_mappings
// 按 channelType + channelIdentifier 唯一
db.channel_identity_mappings.createIndex(
  { "ChannelType": 1, "ChannelIdentifier": 1 },
  { name: "uniq_channel_identity_type_identifier", unique: true }
)

db.channel_identity_mappings.createIndex(
  { "UserId": 1 },
  { name: "idx_channel_identity_user" }
)

// collection: channel_tasks
db.channel_tasks.createIndex(
  { "Status": 1, "CreatedAt": -1 },
  { name: "idx_channel_tasks_status_created" }
)

db.channel_tasks.createIndex(
  { "ChannelType": 1, "SenderIdentifier": 1, "CreatedAt": -1 },
  { name: "idx_channel_tasks_type_sender_created" }
)

db.channel_tasks.createIndex(
  { "MappedUserId": 1, "CreatedAt": -1 },
  { name: "idx_channel_tasks_user_created" }
)

db.channel_tasks.createIndex(
  { "CreatedAt": 1 },
  { name: "idx_channel_tasks_created" }
)

// collection: channel_request_logs
db.channel_request_logs.createIndex(
  { "ChannelType": 1, "CreatedAt": -1 },
  { name: "idx_channel_request_logs_type_created" }
)

db.channel_request_logs.createIndex(
  { "MappedUserId": 1, "CreatedAt": -1 },
  { name: "idx_channel_request_logs_user_created" }
)

db.channel_request_logs.createIndex(
  { "TaskId": 1 },
  { name: "idx_channel_request_logs_task" }
)

db.channel_request_logs.createIndex(
  { "EndedAt": 1 },
  { name: "idx_channel_request_logs_ended" }
)

// collection: user_shortcuts
// 按 tokenHash 唯一
db.user_shortcuts.createIndex(
  { "TokenHash": 1 },
  { name: "uniq_user_shortcuts_token_hash", unique: true }
)

db.user_shortcuts.createIndex(
  { "UserId": 1 },
  { name: "idx_user_shortcuts_user" }
)

// collection: user_collections
db.user_collections.createIndex(
  { "UserId": 1, "CreatedAt": -1 },
  { name: "idx_user_collections_user_created" }
)

// collection: shortcut_templates
db.shortcut_templates.createIndex(
  { "IsDefault": 1, "IsActive": 1 },
  { name: "idx_shortcut_templates_default_active" }
)

// collection: toolbox_runs
db.toolbox_runs.createIndex(
  { "UserId": 1, "CreatedAt": -1 },
  { name: "idx_toolbox_runs_user_created" }
)

db.toolbox_runs.createIndex(
  { "Status": 1, "CreatedAt": 1 },
  { name: "idx_toolbox_runs_status_created" }
)

// collection: toolbox_items
db.toolbox_items.createIndex(
  { "CreatedByUserId": 1, "CreatedAt": -1 },
  { name: "idx_toolbox_items_user_created" }
)

// 市场公开列表
db.toolbox_items.createIndex(
  { "IsPublic": 1, "ForkCount": -1 },
  { name: "idx_toolbox_items_public_forkcount" }
)

// collection: toolbox_sessions
db.toolbox_sessions.createIndex(
  { "UserId": 1, "ItemId": 1, "LastActiveAt": -1 },
  { name: "idx_toolbox_sessions_user_item_active" }
)

// collection: toolbox_messages
db.toolbox_messages.createIndex(
  { "SessionId": 1, "CreatedAt": 1 },
  { name: "idx_toolbox_messages_session_created" }
)

// collection: webhook_delivery_logs
db.webhook_delivery_logs.createIndex(
  { "AppId": 1, "CreatedAt": -1 },
  { name: "idx_webhook_delivery_logs_app_created" }
)

db.webhook_delivery_logs.createIndex(
  { "CreatedAt": 1 },
  { name: "idx_webhook_delivery_logs_created" }
)

// collection: automation_rules
db.automation_rules.createIndex(
  { "EventType": 1, "Enabled": 1 },
  { name: "idx_automation_rules_event_enabled" }
)

// 按 HookId 查询（sparse，忽略无 HookId 的文档）
db.automation_rules.createIndex(
  { "HookId": 1 },
  { name: "idx_automation_rules_hook_id", sparse: true }
)

// collection: workflows
db.workflows.createIndex(
  { "CreatedBy": 1, "UpdatedAt": -1 },
  { name: "idx_workflows_creator_updated" }
)

db.workflows.createIndex(
  { "IsPublic": 1, "ForkCount": -1 },
  { name: "idx_workflows_public_forkcount" }
)

// collection: workflow_executions
db.workflow_executions.createIndex(
  { "WorkflowId": 1, "CreatedAt": -1 },
  { name: "idx_workflow_executions_workflow_created" }
)

db.workflow_executions.createIndex(
  { "Status": 1, "CreatedAt": 1 },
  { name: "idx_workflow_executions_status_created" }
)

db.workflow_executions.createIndex(
  { "TriggeredBy": 1, "CreatedAt": -1 },
  { name: "idx_workflow_executions_trigger_created" }
)

// collection: workflow_schedules
db.workflow_schedules.createIndex(
  { "IsEnabled": 1, "NextRunAt": 1 },
  { name: "idx_workflow_schedules_enabled_nextrun" }
)

db.workflow_schedules.createIndex(
  { "WorkflowId": 1 },
  { name: "idx_workflow_schedules_workflow" }
)

// collection: workflow_secrets
// 按工作流ID + Key 唯一
db.workflow_secrets.createIndex(
  { "WorkflowId": 1, "Key": 1 },
  { name: "uniq_workflow_secrets_workflow_key", unique: true }
)

// collection: share_links
// 按 Token 唯一
db.share_links.createIndex(
  { "Token": 1 },
  { name: "uniq_share_links_token", unique: true }
)

db.share_links.createIndex(
  { "CreatedBy": 1, "CreatedAt": -1 },
  { name: "idx_share_links_creator_created" }
)

db.share_links.createIndex(
  { "ResourceType": 1, "ResourceId": 1 },
  { name: "idx_share_links_resource" }
)

// collection: skills
// SkillKey 唯一
db.skills.createIndex(
  { "SkillKey": 1 },
  { name: "uniq_skills_skill_key", unique: true }
)

db.skills.createIndex(
  { "Visibility": 1, "IsEnabled": 1, "Order": 1 },
  { name: "idx_skills_visibility_enabled_order" }
)

db.skills.createIndex(
  { "OwnerUserId": 1, "UpdatedAt": -1 },
  { name: "idx_skills_owner_updated" }
)

// collection: model_exchanges
// 按 ModelAlias 唯一
db.model_exchanges.createIndex(
  { "ModelAlias": 1 },
  { name: "uniq_exchange_model_alias", unique: true }
)

// collection: tutorial_email_sequences
// 按 sequenceKey 唯一
db.tutorial_email_sequences.createIndex(
  { "SequenceKey": 1 },
  { name: "uniq_tutorial_email_sequences_key", unique: true }
)

// collection: tutorial_email_templates
db.tutorial_email_templates.createIndex(
  { "CreatedAt": -1 },
  { name: "idx_tutorial_email_templates_created" }
)

// collection: tutorial_email_assets
db.tutorial_email_assets.createIndex(
  { "UploadedAt": -1 },
  { name: "idx_tutorial_email_assets_uploaded" }
)

db.tutorial_email_assets.createIndex(
  { "Tags": 1 },
  { name: "idx_tutorial_email_assets_tags" }
)

// collection: tutorial_email_enrollments
db.tutorial_email_enrollments.createIndex(
  { "Status": 1, "NextSendAt": 1 },
  { name: "idx_tutorial_email_enrollments_status_next" }
)

// 按 userId + sequenceKey 唯一
db.tutorial_email_enrollments.createIndex(
  { "UserId": 1, "SequenceKey": 1 },
  { name: "uniq_tutorial_email_enrollments_user_seq", unique: true }
)

// collection: teams
// 按邀请码查询
db.teams.createIndex(
  { "InviteCode": 1 },
  { name: "idx_teams_invite_code" }
)

// collection: team_members
// (TeamId, UserId) 唯一；按 UserId 查询用户所在团队
db.team_members.createIndex(
  { "TeamId": 1, "UserId": 1 },
  { name: "uniq_team_members_team_user", unique: true }
)

db.team_members.createIndex(
  { "UserId": 1 },
  { name: "idx_team_members_user" }
)

// collection: team_activity_logs
db.team_activity_logs.createIndex(
  { "TeamId": 1, "CreatedAt": -1 },
  { name: "idx_team_activity_team_created" }
)

// 团队作用域过滤
db.hosted_sites.createIndex(
  { "SharedTeamIds": 1 },
  { name: "idx_hosted_sites_shared_teams" }
)

// collection: personal_design_styles
// 「我的风格」：风格画廊按「我的 + 最近更新」列出，新建前按归属人计数（每人上限 20 套）。
// 两条读法都以 OwnerUserId 为前导；没有索引时，每次打开风格画廊都整表扫描。
db.personal_design_styles.createIndex(
  { "OwnerUserId": 1, "UpdatedAt": -1 },
  { name: "idx_personal_design_styles_owner_updated" }
)
// end collection: personal_design_styles

db.document_stores.createIndex(
  { "SharedTeamIds": 1 },
  { name: "idx_document_stores_shared_teams" }
)

// collection: report_teams
db.report_teams.createIndex(
  { "LeaderUserId": 1 },
  { name: "idx_report_teams_leader" }
)

// collection: report_team_members
// (TeamId, UserId) 唯一
db.report_team_members.createIndex(
  { "TeamId": 1, "UserId": 1 },
  { name: "uniq_report_team_members_team_user", unique: true }
)

db.report_team_members.createIndex(
  { "UserId": 1 },
  { name: "idx_report_team_members_user" }
)

// collection: report_templates
db.report_templates.createIndex(
  { "IsDefault": -1, "CreatedAt": -1 },
  { name: "idx_report_templates_default" }
)

// collection: report_weekly_reports
// (UserId, TeamId, WeekYear, WeekNumber) 唯一，防止重复周报
db.report_weekly_reports.createIndex(
  { "UserId": 1, "TeamId": 1, "WeekYear": 1, "WeekNumber": 1 },
  { name: "uniq_weekly_reports_user_team_week", unique: true }
)

db.report_weekly_reports.createIndex(
  { "TeamId": 1, "Status": 1, "PeriodEnd": -1 },
  { name: "idx_weekly_reports_team_status" }
)

db.report_weekly_reports.createIndex(
  { "UserId": 1, "PeriodEnd": -1 },
  { name: "idx_weekly_reports_user_period" }
)

// collection: report_monthly_reports
// (UserId, TeamId, Year, Month) 唯一，防止重复月报
db.report_monthly_reports.createIndex(
  { "UserId": 1, "TeamId": 1, "Year": 1, "Month": 1 },
  { name: "uniq_monthly_reports_user_team_month", unique: true }
)

// 按团队 + 年月查团队月报
db.report_monthly_reports.createIndex(
  { "TeamId": 1, "Year": 1, "Month": 1 },
  { name: "idx_monthly_reports_team_month" }
)

// collection: report_daily_logs
// (UserId, Date) 唯一，一天一条
db.report_daily_logs.createIndex(
  { "UserId": 1, "Date": 1 },
  { name: "idx_daily_logs_user_date", unique: true }
)

// collection: report_data_sources
db.report_data_sources.createIndex(
  { "TeamId": 1 },
  { name: "idx_data_sources_team" }
)

// collection: report_commits
// (DataSourceId, CommitHash) 唯一，幂等同步
db.report_commits.createIndex(
  { "DataSourceId": 1, "CommitHash": 1 },
  { name: "idx_commits_source_hash", unique: true }
)

db.report_commits.createIndex(
  { "MappedUserId": 1, "CommittedAt": -1 },
  { name: "idx_commits_user_date" }
)

// collection: report_comments
db.report_comments.createIndex(
  { "ReportId": 1, "SectionIndex": 1 },
  { name: "idx_report_comments_report_section" }
)

db.report_comments.createIndex(
  { "ParentCommentId": 1 },
  { name: "idx_report_comments_parent" }
)

// collection: report_likes (report_likes)
// (ReportId, UserId) 唯一，防重复点赞
db.report_likes.createIndex(
  { "ReportId": 1, "UserId": 1 },
  { name: "uniq_report_likes_report_user", unique: true }
)

db.report_likes.createIndex(
  { "ReportId": 1, "CreatedAt": -1 },
  { name: "idx_report_likes_report_created" }
)

// collection: report_view_events
// 按周报和浏览时间查询浏览轨迹
db.report_view_events.createIndex(
  { "ReportId": 1, "ViewedAt": -1 },
  { name: "idx_report_views_report_viewed" }
)

// 按周报、用户和浏览时间统计单用户浏览次数
db.report_view_events.createIndex(
  { "ReportId": 1, "UserId": 1, "ViewedAt": -1 },
  { name: "idx_report_views_report_user_viewed" }
)

// collection: report_team_summaries
// (TeamId, WeekYear, WeekNumber) 唯一
db.report_team_summaries.createIndex(
  { "TeamId": 1, "WeekYear": 1, "WeekNumber": 1 },
  { name: "idx_team_summaries_team_week", unique: true }
)

// collection: report_personal_sources
db.report_personal_sources.createIndex(
  { "UserId": 1, "SourceType": 1 },
  { name: "idx_personal_sources_user_type" }
)

// collection: arena_groups
// 按 Key 唯一
db.arena_groups.createIndex(
  { "Key": 1 },
  { name: "uniq_arena_groups_key", unique: true }
)

// collection: arena_slots
db.arena_slots.createIndex(
  { "Group": 1, "SortOrder": 1 },
  { name: "idx_arena_slots_group_sort" }
)

// collection: arena_battles
db.arena_battles.createIndex(
  { "UserId": 1, "CreatedAt": -1 },
  { name: "idx_arena_battles_user_created" }
)

// collection: hosted_sites
db.hosted_sites.createIndex(
  { "OwnerUserId": 1, "CreatedAt": -1 },
  { name: "idx_hosted_sites_owner_created" }
)

// collection: short_video_material_runs
db.short_video_material_runs.createIndex(
  { "UserId": 1, "CreatedAt": -1 },
  { name: "idx_short_video_material_runs_user_created" }
)

db.hosted_sites.createIndex(
  { "Tags": 1 },
  { name: "idx_hosted_sites_tags" }
)

db.hosted_sites.createIndex(
  { "OwnerUserId": 1, "SourceType": 1 },
  { name: "idx_hosted_sites_owner_source" }
)

db.hosted_sites.createIndex(
  { "OwnerUserId": 1, "Folder": 1 },
  { name: "idx_hosted_sites_owner_folder" }
)

// 删除站点的对象清理是「到点就扫」的周期任务：只有还欠着待删对象的站点才该进这个索引，
// 否则清理线程每分钟都在整表扫 + 排序。
db.hosted_sites.createIndex(
  { "AssetCleanupNextAttemptAt": 1, "AssetCleanupLeaseExpiresAt": 1 },
  {
    name: "idx_hosted_sites_asset_cleanup_due",
    partialFilterExpression: { "PendingAssetCleanupKeys.0": { $exists: true } }
  }
)

// collection: hosted_site_deletion_tasks
// 推迟的删除任务同样按「到点 + 租约到期」认领。
db.hosted_site_deletion_tasks.createIndex(
  { "NextAttemptAt": 1, "LeaseExpiresAt": 1 },
  { name: "idx_hosted_site_deletion_due" }
)

// 回退请求持久幂等；同一站点、操作者和请求键最多产生一个回退版本。
// collection: hosted_site_revisions
// 版本面板按站点取最近 100 条：版本记录是全局一张表，站点越多它越长，
// 而下面那条回退幂等索引带 partial filter、第二段也不是 CreatedAt，服务不了这个排序。
db.hosted_site_revisions.createIndex(
  { "SiteId": 1, "CreatedAt": -1 },
  { name: "idx_hosted_site_revisions_site_created" }
)

ensureTightenedUniqueIndex("hosted_site_revisions",
  { "SiteId": 1, "CreatedByUserId": 1, "RollbackIdempotencyKey": 1 },
  {
    name: "uniq_hosted_site_revision_rollback_idempotency",
    unique: true,
    partialFilterExpression: { "RollbackIdempotencyKey": { $type: "string" } }
  }
)

// collection: infra_agent_sessions
// One-shot design sessions persist remote cleanup intent here. The API cleanup worker scans only
// dated requests; the partial index keeps normal reusable sessions out of the recovery index.
db.infra_agent_sessions.createIndex(
  { "CleanupNextAttemptAt": 1, "CleanupRequestedAt": 1, "ActiveMessageId": 1, "Status": 1, "StopLeaseExpiresAt": 1 },
  {
    name: "idx_infra_agent_sessions_cleanup_requested",
    partialFilterExpression: { "CleanupRequestedAt": { $type: "date" } }
  }
)

// PPT 预热跨 API 副本 single-flight；认领或停止会清空 PrewarmKey。
ensureTightenedUniqueIndex("infra_agent_sessions",
  { "PrewarmKey": 1 },
  {
    name: "uniq_infra_agent_sessions_prewarm_key",
    unique: true,
    partialFilterExpression: { "PrewarmKey": { $type: "string" } }
  }
)
db.infra_agent_sessions.createIndex(
  { "PrewarmExpiresAt": 1 },
  {
    name: "idx_infra_agent_sessions_prewarm_expiry",
    partialFilterExpression: {
      "ClientApp": "md-to-ppt-prewarm",
      "PrewarmExpiresAt": { $type: "date" }
    }
  }
)

// collection: hosted_site_optimization_sessions
// 临时优化任务按用户与到期时间查询；后台 worker 按状态与更新时间认领。
db.hosted_site_optimization_sessions.createIndex(
  { "OwnerUserId": 1, "ExpiresAt": 1 },
  { name: "idx_hosted_site_optimization_owner_expiry" }
)

db.hosted_site_optimization_sessions.createIndex(
  { "Status": 1, "UpdatedAt": 1 },
  { name: "idx_hosted_site_optimization_status_updated" }
)

// 优化会话是对象存储清理账本，只能由业务清理器在对象删除成功后移除。
// 清除存量 TTL，避免清理器停机期间 MongoDB 先删记录并永久遗失对象清理线索。
if (db.getCollectionInfos({ name: "hosted_site_optimization_sessions" }).length > 0) {
  const collection = db.hosted_site_optimization_sessions
  collection.getIndexes()
    .filter(index => index.expireAfterSeconds !== undefined)
    .forEach(index => {
      try {
        collection.dropIndex(index.name)
      } catch (error) {
        tightenedUniqueIndexMigrationFailures.push(
          `hosted_site_optimization_sessions.${index.name}: failed to drop forbidden TTL index: ${error.message || error}`
        )
      }
    })
}

db.hosted_site_optimization_sessions.createIndex(
  { "ExpiresAt": 1 },
  { name: "idx_hosted_site_optimization_expiry" }
)

// collection: document_store_share_links
// 按 Token 唯一；按创建者或知识库倒序查询
db.document_store_share_links.createIndex(
  { "Token": 1 },
  { name: "uniq_document_store_share_links_token", unique: true }
)

db.document_store_share_links.createIndex(
  { "CreatedBy": 1, "CreatedAt": -1 },
  { name: "idx_document_store_share_links_creator_created" }
)

db.document_store_share_links.createIndex(
  { "StoreId": 1, "CreatedAt": -1 },
  { name: "idx_document_store_share_links_store_created" }
)

// collection: web_page_share_links
// 按 Token 唯一
db.web_page_share_links.createIndex(
  { "Token": 1 },
  { name: "uniq_web_page_share_links_token", unique: true }
)

db.web_page_share_links.createIndex(
  { "CreatedBy": 1, "CreatedAt": -1 },
  { name: "idx_web_page_share_links_creator_created" }
)

// collection: hosted_site_comments
// 评论面板按 站点 + 未删 + 时间倒序 加载（站内/分享公开读都走这条）；
// 共享集合跨多站点后无此复合索引会全表扫 + 内存排序（PR #694）。
db.hosted_site_comments.createIndex(
  { "SiteId": 1, "IsDeleted": 1, "CreatedAt": -1 },
  { name: "idx_hosted_site_comments_site_deleted_created" }
)

// collection: share_view_logs
db.share_view_logs.createIndex(
  { "ShareOwnerUserId": 1, "ViewedAt": -1 },
  { name: "idx_share_view_logs_owner_viewed" }
)

db.share_view_logs.createIndex(
  { "ShareToken": 1, "ViewedAt": -1 },
  { name: "idx_share_view_logs_token_viewed" }
)

// collection: short_links
// Seq 唯一（对外 URL 主键）
db.short_links.createIndex(
  { "Seq": 1 },
  { name: "uniq_short_links_seq", unique: true }
)

// (TargetType, TargetId) 唯一 — 同一资源只发一个短链 + 并发兜底
db.short_links.createIndex(
  { "TargetType": 1, "TargetId": 1 },
  { name: "uniq_short_links_target", unique: true }
)

// collection: desktop_update_caches
// (Version, Target) 唯一
db.desktop_update_caches.createIndex(
  { "Version": 1, "Target": 1 },
  { name: "uniq_desktop_update_caches_version_target", unique: true }
)

db.desktop_update_caches.createIndex(
  { "CreatedAt": -1 },
  { name: "idx_desktop_update_caches_created" }
)

// collection: submissions
db.submissions.createIndex(
  { "IsPublic": 1, "ContentType": 1, "CreatedAt": -1 },
  { name: "idx_submissions_public_type_created" }
)

db.submissions.createIndex(
  { "OwnerUserId": 1 },
  { name: "idx_submissions_owner" }
)

// 按 ImageAssetId 唯一（防重复投稿同一图片，仅对字符串类型生效）
db.submissions.createIndex(
  { "ImageAssetId": 1 },
  {
    name: "uniq_submissions_image_asset",
    unique: true,
    partialFilterExpression: { "ImageAssetId": { $type: "string" } }
  }
)

// collection: submission_likes
// (SubmissionId + UserId) 唯一
db.submission_likes.createIndex(
  { "SubmissionId": 1, "UserId": 1 },
  { name: "uniq_submission_likes_sid_uid", unique: true }
)

// collection: pa_user_profiles
// UserId 唯一 — 每个用户最多一条 profile，重复插入应被 unique 索引拦截
db.pa_user_profiles.createIndex(
  { "UserId": 1 },
  { name: "uniq_pa_user_profiles_user", unique: true }
)

// collection: reader_questions
db.reader_questions.createIndex(
  { "UserId": 1, "Scope": 1, "Key": 1 },
  { name: "uq_reader_question_user_scope_key", unique: true }
)

// collection: document_store_conversations
// (UserId, SourceEntryId) 唯一 — 同一用户同一文档最多一条对话，并发重复插入被 unique 索引拦截
db.document_store_conversations.createIndex(
  { "UserId": 1, "SourceEntryId": 1 },
  { name: "uniq_doc_store_conversations_user_entry", unique: true }
)

// collection: changelog_snapshots
// Key 唯一 — 单视图单条快照，并发 upsert 竞态被 unique 索引拦截
db.changelog_snapshots.createIndex(
  { "Key": 1 },
  { name: "uniq_changelog_snapshots_key", unique: true }
)

// collection: peer_nodes
// RemoteNodeId 唯一 — 同一对端在本节点只能一条配对，并发 upsert 被 unique 索引拦截
db.peer_nodes.createIndex(
  { "RemoteNodeId": 1 },
  { name: "uniq_peer_nodes_remote_node_id", unique: true }
)

// collection: activity_logs
// 时间线主查询 — 无筛选时按时间倒序翻页
db.activity_logs.createIndex(
  { "CreatedAt": -1 },
  { name: "idx_activity_logs_created_at" }
)

// 按人筛选 + 时间倒序
db.activity_logs.createIndex(
  { "ActorId": 1, "CreatedAt": -1 },
  { name: "idx_activity_logs_actor_created" }
)

// 按模块筛选 + 时间倒序
db.activity_logs.createIndex(
  { "Module": 1, "CreatedAt": -1 },
  { name: "idx_activity_logs_module_created" }
)

// 后台领域事实幂等键 — HTTP 动态不写此字段，sparse 避免影响普通请求留痕
db.activity_logs.createIndex(
  { "DeduplicationKey": 1 },
  { name: "uniq_activity_logs_deduplication_key", unique: true, sparse: true }
)

// 生成站点发布审计恢复 — 每 15 秒只扫描尚未完成投影的终态 Run，标记写入后自动退出索引
ensureCatalogIndex("design_artifact_runs",
  { "CompletedAt": -1 },
  {
    name: "idx_design_artifact_runs_publication_audit_pending",
    partialFilterExpression: {
      "Status": "Done",
      "ArtifactType": "web-page",
      "Operation": "generate",
      "ArtifactSiteId": { $type: "string" },
      "CompletedAt": { $type: "date" },
      "PublishedActivityProjectionCompletedAt": null
    }
  },
  [{
    keys: { "CompletedAt": -1 },
    partialFilterExpression: {
      "Status": "Done",
      "ArtifactType": "web-page",
      "Operation": "generate",
      "ArtifactSiteId": { $type: "string" },
      "CompletedAt": { $type: "date" },
      "PublishedActivityRecordedAt": null
    }
  }]
)

// 新设计任务与旧 worker 物理隔离。恢复查询以精确部署作用域为前导，
// 不将同分支的不同 revision 合并成一个执行范围；仅由 DBA 脚本建立索引。
const designRunV2Indexes = [
  [{ DeploymentSlug: 1, Status: 1, UpdatedAt: 1 }, { name: "idx_design_run_v2_scope_status_updated" }],
  [{ DeploymentSlug: 1, Status: 1, LeaseExpiresAt: 1 }, { name: "idx_design_run_v2_scope_lease" }],
  [{ DeploymentSlug: 1, CleanupPending: 1, Status: 1 }, { name: "idx_design_run_v2_scope_cleanup" }],
  [{ DeploymentSlug: 1, WorkspacePendingResultAssetKey: 1 }, { name: "idx_design_run_v2_scope_pending_workspace" }],
  [{ DeploymentSlug: 1, WorkspaceRejectedResultAssetKey: 1 }, { name: "idx_design_run_v2_scope_rejected_workspace" }],
  [{ WorkspaceResultAssetKey: 1 }, { name: "idx_design_run_v2_result_reference", sparse: true }],
  [{ WorkspacePendingResultAssetKey: 1 }, { name: "idx_design_run_v2_pending_reference", sparse: true }],
  [{ DeploymentSlug: 1, CompletedAt: -1 }, {
    name: "idx_design_run_v2_publication_audit_pending",
    partialFilterExpression: {
      Status: "Done", ArtifactType: "web-page", Operation: "generate",
      ArtifactSiteId: { $type: "string" }, CompletedAt: { $type: "date" },
      PublishedActivityProjectionCompletedAt: null
    }
  }]
]
for (const [keys, options] of designRunV2Indexes) {
  ensureCatalogIndex("design_artifact_runs_v2", keys, options)
}

// collection: document_entry_versions
// (EntryId, VersionNumber) 唯一 — 同一文档版本号不重复，并发重复分配被 unique 索引拦截
db.document_entry_versions.createIndex(
  { "EntryId": 1, "VersionNumber": -1 },
  { name: "uniq_doc_entry_versions_entry_version", unique: true }
)

// collection: home_recent_opens
// 读：按用户取最近打开
db.home_recent_opens.createIndex(
  { "UserId": 1, "LastOpenedAt": -1 },
  { name: "idx_home_recent_opens_user_time" }
)
// 写：每用户每实体一条（并发 upsert 去重兜底）
db.home_recent_opens.createIndex(
  { "UserId": 1, "AgentKey": 1, "EntityId": 1 },
  { name: "uniq_home_recent_opens_user_entity", unique: true }
)

// begin collection: document_recording_upload_sessions + document_recording_upload_chunks
// 这两个集合一律不使用 TTL。过期回收必须由应用按“先删分片、再删会话”的顺序执行：
// Mongo TTL 若先删掉父会话，分片就失去可关联的父记录，转录 outbox 也无法恢复。
// 旧版数据字典曾建议 DBA 自建 TTL 索引，存量库可能残留；这里先精确移除，
// 否则同键不同选项的定义会触发 index options conflict，并让破坏性过期策略继续生效。
const recordingTtlFreeCollectionNames = [
  "document_recording_upload_sessions",
  "document_recording_upload_chunks"
]
recordingTtlFreeCollectionNames.forEach(collectionName => {
  if (db.getCollectionInfos({ name: collectionName }).length === 0) return
  const collection = db.getCollection(collectionName)
  collection.getIndexes()
    .filter(index => index.expireAfterSeconds !== undefined)
    .forEach(index => {
      try {
        collection.dropIndex(index.name)
      } catch (error) {
        tightenedUniqueIndexMigrationFailures.push(
          `${collectionName}.${index.name}: failed to drop forbidden TTL index: ${error.message || error}`
        )
      }
    })
})

// collection: document_recording_upload_sessions
// 每轮 Worker 先恢复已完成会话的转录 outbox；partial index 只保留真正待恢复的小集合。
db.document_recording_upload_sessions.createIndex(
  { "OwnerInstanceId": 1, "Status": 1, "UpdatedAt": 1 },
  {
    name: "idx_recording_sessions_deferred_outbox",
    partialFilterExpression: { "DeferredTranscriptionRunPending": true }
  }
)

// 对象存储恢复队列按实例、归档状态和下次执行时间认领。
db.document_recording_upload_sessions.createIndex(
  { "OwnerInstanceId": 1, "ArchiveStatus": 1, "ArchiveNextAttemptAt": 1 },
  { name: "idx_recording_sessions_archive_claim" }
)

// 已归档会话清理按状态和过期时间分批扫描。
db.document_recording_upload_sessions.createIndex(
  { "ArchiveStatus": 1, "ExpiresAt": 1 },
  { name: "idx_recording_sessions_archive_expiry" }
)

// 新建录音前的过期回收按状态、outbox 与到期时间认领；UpdatedAt 用于回收中断的清理租约。
db.document_recording_upload_sessions.createIndex(
  { "Status": 1, "DeferredTranscriptionRunPending": 1, "ExpiresAt": 1, "UpdatedAt": 1 },
  { name: "idx_recording_sessions_expired_cleanup_claim" }
)

// Worker 重启时按实例、归档中状态和更新时间回收超时租约（StaleLease 补偿）。
db.document_recording_upload_sessions.createIndex(
  { "OwnerInstanceId": 1, "ArchiveStatus": 1, "UpdatedAt": 1 },
  { name: "idx_recording_sessions_archive_stale_lease" }
)

// collection: document_recording_upload_chunks
// 录音分片拼接、转录读取和清理均按会话过滤并按 Index 排序。
db.document_recording_upload_chunks.createIndex(
  { "SessionId": 1, "Index": 1 },
  { name: "idx_recording_chunks_session_index" }
)

// 孤儿分片（cancel 删掉父会话后才落库的 append）没有父记录可依赖，
// 回收时先按年龄形成有界候选再按 SessionId 分组。
db.document_recording_upload_chunks.createIndex(
  { "CreatedAt": 1, "SessionId": 1 },
  { name: "idx_recording_chunks_created_session" }
)
// end collection: document_recording_upload_sessions + document_recording_upload_chunks

// collection: data_sync_runs
// 收尸扫描（DataSyncRunWorker.SweepOrphanedRunsAsync）按 Status + UpdatedAt 查，
// **每个部署每分钟一次**。这张表只增不删，而分支预览与生产共用同一个库——
// 没有索引就是「每个部署每分钟全表扫一遍」，随着历史增长一起拖慢共享库。
db.data_sync_runs.createIndex(
  { "Status": 1, "UpdatedAt": 1 },
  { name: "idx_data_sync_runs_status_updated" }
)
// 同步历史列表：无过滤、按 CreatedAt 倒序取 20 条。表只增不删，
// 没有这条索引时每次打开页面都要扫全表再在内存里排序。
db.data_sync_runs.createIndex(
  { "CreatedAt": -1 },
  { name: "idx_data_sync_runs_created_desc" }
)
// 过期 pending 清扫（DataSyncRunWorker.SweepExpiredPendingRunsAsync）按
// Status + ExportTokenExpiresAt 查，与收尸扫描同频（每个部署每分钟一次）。
// 上面那条 Status + UpdatedAt 支撑不了这个范围条件——只能靠它把 Status 收窄，
// 再逐条比 ExportTokenExpiresAt。同样是共享库上的常态查询，单独给一条。
db.data_sync_runs.createIndex(
  { "Status": 1, "ExportTokenExpiresAt": 1 },
  { name: "idx_data_sync_runs_status_token_expires" }
)
// end collection: data_sync_runs

// collection: data_sync_grants
// 跨实例同步的授权票据。三条匿名协议请求全部按散列查这张表：
//   - 换取导出令牌：CodeHash（一次性授权码）
//   - 清单 / 导出 / 交还令牌：ExportTokenHash（两小时有效期内每一页都查一次）
// 没有索引时，票据越攒越多，这些**未鉴权前**的请求会退化成全表扫描——既慢，
// 也把「让源站做无用功」变成一件不要钱的事。
// 两条都带 TTL 语义之外的过期判据（ExpiresAt / ExportTokenExpiresAt），
// 走复合索引让过期票不参与实际比较。
db.data_sync_grants.createIndex(
  { "CodeHash": 1, "ExpiresAt": 1 },
  { name: "idx_data_sync_grants_code_expires" }
)
db.data_sync_grants.createIndex(
  { "ExportTokenHash": 1, "ExportTokenExpiresAt": 1 },
  { name: "idx_data_sync_grants_export_token_expires" }
)
// 过期票的清理由应用侧 DataSyncRunWorker 定期删（保留一段留痕窗口），
// 这条索引是那次清理的查询路径；不用 TTL 索引是因为留痕窗口要能改，
// 且 TTL 到期即删会让「刚过期就来的请求」查不到、给不出「票过期了」这句话。
db.data_sync_grants.createIndex(
  { "ExportTokenExpiresAt": 1 },
  { name: "idx_data_sync_grants_export_expires" }
)
// 清理「同意了却没回来换票」那一类：ExportTokenExpiresAt 恒为 null，按 ExpiresAt 判过期。
// 上面那两条都以散列打头，支撑不了「等值 null + 范围」这个谓词，于是每个部署的每一轮
// 清理都要扫遍所有留存的未换票授权。
db.data_sync_grants.createIndex(
  { "ExportTokenExpiresAt": 1, "ExpiresAt": 1 },
  { name: "idx_data_sync_grants_unconsumed_cleanup" }
)
// end collection: data_sync_grants

// collection: document_entries
// 知识库「最近」时间线（GET /api/document-store/entries/recent）按「可见库集合 + 非文件夹」
// 取最近更新的若干条。没有这条索引时，每次打开「最近」都要扫遍全部文档条目再整体排序——
// 条目数是全系统里增长最快的之一，扫描成本只会越来越高。
// StoreId 在前支撑 $in 定位，UpdatedAt 倒序直接供排序，避免内存排序。
db.document_entries.createIndex(
  { "StoreId": 1, "UpdatedAt": -1 },
  { name: "idx_document_entries_store_updated" }
)
// 卡片预览（每库最近 3 条）走的是同一条索引，不另建。
// end collection: document_entries

function verifyCatalogIndex(collectionName, name, keys, options = {}) {
  const index = db.getCollection(collectionName).getIndexes().find(item => item.name === name)
  if (!index
      || JSON.stringify(index.key) !== JSON.stringify(keys)
      || Boolean(index.unique) !== Boolean(options.unique)
      || Boolean(index.sparse) !== Boolean(options.sparse)
      || JSON.stringify(index.partialFilterExpression || {}) !== JSON.stringify(options.partialFilterExpression || {})) {
    tightenedUniqueIndexMigrationFailures.push(`${collectionName}.${name}: deployed definition differs from catalog`)
  }
}

verifyCatalogIndex(
  "activity_logs",
  "uniq_activity_logs_deduplication_key",
  { "DeduplicationKey": 1 },
  { unique: true, sparse: true }
)
verifyCatalogIndex(
  "hosted_site_revisions",
  "uniq_hosted_site_revision_rollback_idempotency",
  { "SiteId": 1, "CreatedByUserId": 1, "RollbackIdempotencyKey": 1 },
  { unique: true, partialFilterExpression: { "RollbackIdempotencyKey": { $type: "string" } } }
)
verifyCatalogIndex(
  "infra_agent_sessions",
  "uniq_infra_agent_sessions_prewarm_key",
  { "PrewarmKey": 1 },
  { unique: true, partialFilterExpression: { "PrewarmKey": { $type: "string" } } }
)
verifyCatalogIndex(
  "design_artifact_runs",
  "idx_design_artifact_runs_publication_audit_pending",
  { "CompletedAt": -1 },
  {
    partialFilterExpression: {
      "Status": "Done",
      "ArtifactType": "web-page",
      "Operation": "generate",
      "ArtifactSiteId": { $type: "string" },
      "CompletedAt": { $type: "date" },
      "PublishedActivityProjectionCompletedAt": null
    }
  }
)
for (const [keys, options] of designRunV2Indexes) {
  verifyCatalogIndex("design_artifact_runs_v2", options.name, keys, options)
}

// collection: speech_runs
// 语音队列、过期租约恢复、终态额度补偿以及个人资产历史。仅DBA手动执行。
db.speech_runs.createIndex({ Environment: 1, Status: 1, CreatedAt: 1 }, { name: "idx_speech_runs_queue" });
db.speech_runs.createIndex({ Environment: 1, Status: 1, LeaseUntil: 1 }, { name: "idx_speech_runs_lease" });
db.speech_runs.createIndex({ Environment: 1, QuotaReleased: 1, Status: 1 }, { name: "idx_speech_runs_settlement" });
db.speech_runs.createIndex({ OwnerUserId: 1, Environment: 1, CreatedAt: -1 }, { name: "idx_speech_runs_owner_history" });
// end collection: speech_runs

// collection: speech_presets
db.speech_presets.createIndex({ OwnerUserId: 1, Environment: 1, UpdatedAt: -1 }, { name: "idx_speech_presets_owner_environment" });
// end collection: speech_presets

// collection: mcp_call_logs
// 智能体接入台的调用记录。两个读法都很热：
//   1. 面板按「我的 + 本部署 + 时间倒序」翻页（Overview 与 calls 列表）
//   2. 日额度由 mcp_usage_counters 的确定性 _id 承担，不查这张表；这里的索引服务的是接入台面板的翻页与筛选
// 没有索引时，第 2 条会随着记录增长把每一次工具调用都拖慢。
db.mcp_call_logs.createIndex(
  { "OwnerUserId": 1, "DeploymentSlug": 1, "CreatedAt": -1 },
  { name: "idx_mcp_call_logs_owner_scope_created" }
)
db.mcp_call_logs.createIndex(
  { "KeyId": 1, "CreatedAt": -1 },
  { name: "idx_mcp_call_logs_key_created" }
)
// end collection: mcp_call_logs

// collection: mcp_usage_counters
// 接入台的当日用量计数器。_id 是确定性的 `{keyId}:{yyyyMMdd}:{kind}`，
// 读写都按主键定位，不需要查询索引。
//
// 但它需要一条 TTL：每把密钥每天每种额度各留一行，而读的只有「今天」那几行
// （闸门与面板都按当天的确定性 _id 直接定位，从不扫历史）。没有回收路径的话，
// 这个集合只会随「这个库见过多少把密钥、过了多少天」单向变大，且长出来的全是死数据。
// 90 天远超唯一的读路径（当天），留这么久只是为了人工排查上个月的用量还查得到。
db.mcp_usage_counters.createIndex(
  { "DayUtc": 1 },
  {
    name: "ttl_mcp_usage_counters_90d",
    expireAfterSeconds: 7776000
  }
)
// end collection: mcp_usage_counters

// mcp_call_logs 的保留期（可选 TTL）
// 注意别把下面这段写成 `// collection: mcp_call_logs` —— 上面那个段落标记是守卫用来定位的
// 调用记录是用户的审计流水，删多久算合适是产品决定（用户要能回看自己的智能体做过什么），
// 不在这里替他定。库大到要治的时候由 DBA 按策略开这一行（示例 180 天）：
// db.mcp_call_logs.createIndex({ "CreatedAt": 1 }, { expireAfterSeconds: 15552000 })


// collection: active_task_entries
// 活动任务清单（人维度：此刻在做什么 / 备用粮草 / 历史）。三条读路径：
// 1) 个人任务台：按 userId + state 取在途，再按 OrderKey 排备用队列
// 2) 团队此刻：按 state 扫全员在途（人数量级，不分页）
// 3) 走过的路：按 userId + DoneAt 倒序翻历史
db.active_task_entries.createIndex(
  { "UserId": 1, "State": 1, "OrderKey": 1 },
  { name: "idx_active_tasks_user_state_order" }
)
db.active_task_entries.createIndex(
  { "State": 1, "UpdatedAt": -1 },
  { name: "idx_active_tasks_state_updated" }
)
db.active_task_entries.createIndex(
  { "UserId": 1, "DoneAt": -1 },
  { name: "idx_active_tasks_user_done" }
)
// end collection: active_task_entries

// collection: active_task_suggestions
// 建议收件箱（和派活是两码事：提了不会变成任务，等收件人自己吸取）。两条读路径：
// 1) 我的收件箱：按 TargetUserId + State 取待处理，按时间倒序
// 2) 发件回溯：按 FromUserId 看我提出去的那些后来怎么了
db.active_task_suggestions.createIndex(
  { "TargetUserId": 1, "State": 1, "CreatedAt": -1 },
  { name: "idx_active_task_suggestions_target_state" }
)
db.active_task_suggestions.createIndex(
  { "FromUserId": 1, "CreatedAt": -1 },
  { name: "idx_active_task_suggestions_from" }
)
// end collection: active_task_suggestions

// collection: active_task_debts
// 债务（doc/debt.*.md 推过来的那一份）。三条读路径：
// 1) Key 唯一 —— 同步靠它幂等，重复推同一条只更新不会长出第二条。这条是**唯一索引**，
//    不是为了查得快，是为了让「撞车」在写入那一刻就失败，而不是静默互相覆盖
// 2) 面板：按状态过滤掉已了结的，按模块 + 编号排
// 3) 「我认领的」：按 owner + 状态
db.active_task_debts.createIndex(
  { "Key": 1 },
  { name: "idx_active_task_debts_key", unique: true }
)
db.active_task_debts.createIndex(
  { "State": 1, "Module": 1, "Num": 1 },
  { name: "idx_active_task_debts_state_module" }
)
db.active_task_debts.createIndex(
  { "OwnerUserId": 1, "State": 1 },
  { name: "idx_active_task_debts_owner" }
)
// end collection: active_task_debts

// collection: active_task_absorb_preferences
// 吸取建议时的个人偏好（上次引用了哪几个知识库）。一人一行，_id 就是 UserId，
// 只按主键读，不需要额外索引。
// end collection: active_task_absorb_preferences

// collection: active_task_board_settings
// 面板设置是全局单行（_id 固定为 "active-task-board"），按主键定位，不需要查询索引。
// end collection: active_task_board_settings

// collection: bookshelf_progress
// 藏书阁的阅读进度：一个人一行（已读书目、书摘笔记、结业考结果）。
// 唯一索引不是为了查得快，是为了兜住并发首存：保存走的是 upsert，
// 两个请求同时为同一个人插入时，代码路径挡不住两行都写进去——之后
// FirstOrDefault 读到哪一行是随机的，团队看板还会把同一个人数两遍。
//
// 用 ensureTightenedUniqueIndex 而不是直接 createIndex：库里若已经有
// 重复行，它会先把重复组报出来让人清理，而不是抛一个没头没尾的建索引失败。
ensureTightenedUniqueIndex("bookshelf_progress",
  { "UserId": 1 },
  {
    name: "idx_bookshelf_progress_user",
    unique: true
  }
)
// end collection: bookshelf_progress


// collection: book_digests
// 藏书阁精读稿：一本书一篇，全队读同一份。
// 唯一索引同样是为了兜住并发首次生成：两个人同时点开一本还没有稿子的书，
// 两条 SSE 都查到「库里没有」，随后两个 upsert 都走 insert 分支，库里就有了
// 两篇。之后 FirstOrDefault 读到哪一篇是随机的，「重新生成」替换的可能是
// 另一篇——那篇公共稿子从此不确定。
//
// 有了这条索引，后落地的那一方会撞 E11000，代码把它当成「别人已经写好了」
// 处理（见 BookshelfController 的保存处），不再写第二篇。
// 复合而不是只按 BookId：同一个 CDS 项目下所有分支共用一个 Mongo，
// 一本书在每个部署作用域各有一行（权威部署那行的 DeploymentSlug 是 null）。
// 只按 BookId 唯一的话，第二条分支第一次生成就会撞键，永远存不下自己那篇。
//
// **名字必须沿用 idx_book_digests_book，不能另起一个。** 这一版之前先落过一版
// 只按 BookId 的同名索引；换个名字建复合索引不会动到旧的那条，于是已经执行过
// 早先清单的环境里旧索引还在，换一个 DeploymentSlug 插同一本书照样 E11000——
// 而代码把撞键当成「别人先写成了」判成功，那条分支的稿子就永远存不下、
// 每次点开都重烧一篇。一个把永久失败伪装成正常的组合。
//
// 第四个参数是这个 helper 专为此设的：同名但定义不同时，若命中已知的旧定义，
// 就走 replaceLegacyUniqueIndex 迁移，而不是报「定义与清单不符」。
ensureTightenedUniqueIndex("book_digests",
  { "BookId": 1, "DeploymentSlug": 1 },
  {
    name: "idx_book_digests_book",
    unique: true
  },
  [{
    keys: { "BookId": 1 }
  }]
)
// end collection: book_digests


// ── llmgw 网关库 ──
//
// 网关的库通常与应用库分开（llmgw 有自己的连接串与库名），所以这一段只在**当前库确实是
// 网关库**时才跑。不加这个判断的话，对着应用库跑一次脚本会凭空建出一堆空的 llmgw_* 集合，
// 而真正的网关库反而还是没有索引。
//
// 判据有两个信号，满足其一即认：
//   · 库里已经有 llmgw_* 集合——对着跑了一段时间的网关库跑，最常见的那种；
//   · 操作者用环境变量明确点名。**第一次建网关库时库还是空的**，前一个信号必然不成立，
//     只靠它的话照文档跑一遍会打印跳过、一条约束都建不出来（第 65 轮 review）。
//     库是不是网关库只有操作者知道，脚本猜不出来，所以由他说：
//       PRD_GATEWAY_DB=1 mongosh <uri>/<网关库名> scripts/mongodb-indexes.js
//     下面这几条 createIndex 会顺带把缺的集合建出来，空库也能一次到位。
//
// 这五条以前由进程启动时自动创建，2026-09-17 起改成启动只查不建（no-auto-index），
// 于是它们必须在这份可执行清单里有一份，否则「按文档跑一遍」跑不出这几条约束，
// 而并发保存就会写出两个默认、两个认领、两条补登、两份契约，
// 且代码里那些撞键翻 409 的恢复路径永远不会被走到。
const gatewayCollectionInfos = db.getCollectionInfos({ name: { $regex: "^llmgw_" } })
const gatewayDbDeclared = typeof process !== "undefined" && process.env
  ? ["1", "true", "yes"].indexOf(String(process.env.PRD_GATEWAY_DB || "").trim().toLowerCase()) >= 0
  : false
if (gatewayCollectionInfos.length === 0 && !gatewayDbDeclared) {
  print("[skip] 当前库里没有任何 llmgw_* 集合，判定不是网关库，跳过网关索引。\n" +
    "        网关库要单独跑一次：mongosh <uri>/<网关库名> scripts/mongodb-indexes.js\n" +
    "        网关库是空的（第一次建）时集合还不存在，这时用环境变量点名：\n" +
    "        PRD_GATEWAY_DB=1 mongosh <uri>/<网关库名> scripts/mongodb-indexes.js")
} else {
  // 网关日志翻页、操作筛选和审计查询。沿用已有索引名和排序方向。
  ensureCatalogIndex("llmrequestlogs",
    { "TenantId": 1, "StartedAt": -1, "_id": 1 },
    { name: "idx_llmgw_logs_tenant_started_id" })
  ensureCatalogIndex("llmrequestlogs",
    { "TenantId": 1, "Operation": 1, "StartedAt": -1 },
    { name: "idx_llmgw_logs_tenant_operation_started" })
  ensureCatalogIndex("llmgw_operation_audits",
    { "TenantId": 1, "Action": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_audits_tenant_action_created" })
  // 调用链查询只使用持久化编号；这些索引由 DBA 执行，应用启动只巡检。
  for (const field of ["RequestId", "RunId", "LogicalRequestId", "ProviderRequestId", "ProviderTaskId",
    "ProviderAttempts.AttemptId", "ProviderAttempts.ProviderRequestId", "ProviderAttempts.ProviderTaskId"]) {
    ensureCatalogIndex("llmrequestlogs",
      { "TenantId": 1, [field]: 1, "StartedAt": 1, "_id": 1 },
      { name: "idx_llmgw_trace_" + field })
  }
  ensureCatalogIndex("llmrequestlogs",
    { "WriterInstanceId": 1, "Status": 1, "StartedAt": 1 },
    { name: "idx_llmgw_logs_writer_lifecycle" })
  ensureCatalogIndex("llmgw_log_writer_leases",
    { "LastScannedAt": 1, "ExpiresAt": 1 },
    { name: "idx_llmgw_writer_lease_scan" })
  // collection: llmgw_logical_models
  // 同一个租户、同一个用途下最多一个默认模型。
  ensureTightenedUniqueIndex("llmgw_logical_models",
    { "TenantId": 1, "ModelType": 1 },
    {
      name: "uniq_llmgw_logical_default_per_type",
      unique: true,
      partialFilterExpression: { "IsDefaultForType": true }
    }
  )
  // 同一个租户、同一个用途下，一个调用方最多被一个模型认领。
  // 认领存在数组里，走多键唯一索引；部分过滤器判「数组里至少有一个字符串元素」——
  // 空数组在多键索引里记成 undefined，不排除的话所有「一个都没认领」的模型会互相撞车，
  // 索引根本建不起来。
  ensureTightenedUniqueIndex("llmgw_logical_models",
    { "TenantId": 1, "ModelType": 1, "DefaultForAppCallerCodes": 1 },
    {
      name: "uniq_llmgw_logical_claim_per_type",
      unique: true,
      partialFilterExpression: { "DefaultForAppCallerCodes": { $type: "string" } }
    }
  )
  // end collection: llmgw_logical_models

  // collection: llmgw_model_catalog_entries
  // 规范标识与等价写法共用一个键空间，同样走多键唯一索引 + 同样的部分过滤器。
  //
  // 集合名必须与控制台写入的那一个逐字相同。上一版写成 llmgw_catalog_entries（少了 model_），
  // 而 CRUD 写的是 llmgw_model_catalog_entries：照文档跑一遍，真正那张表一条约束都没有，
  // 并发补登可以写出两条抢同一个标识的记录（选哪一条看运气），而代码里那些撞键翻 409 的
  // 恢复路径永远走不到；顺带还凭空建出一个空集合（第 74 轮 review）。
  ensureTightenedUniqueIndex("llmgw_model_catalog_entries",
    { "TenantId": 1, "Keys": 1 },
    {
      name: "uniq_llmgw_catalog_entry_key",
      unique: true,
      partialFilterExpression: { "Keys": { $type: "string" } }
    }
  )
  // end collection: llmgw_model_catalog_entries

  // collection: llmgw_imagegen_model_configs
  // 同一个租户下一个匹配模式最多一条契约。
  ensureTightenedUniqueIndex("llmgw_imagegen_model_configs",
    { "TenantId": 1, "ModelIdPattern": 1 },
    { name: "uniq_llmgw_imagegen_tenant_pattern", unique: true }
  )
  // end collection: llmgw_imagegen_model_configs

  // collection: llmgw_model_offerings
  // 线路身份里必须带上「打给上游的是哪一个模型」：一个兑换所底下挂着多个别名时，
  // 同一个对外模型可能同时指向其中好几个，那是合法拓扑。
  ensureTightenedUniqueIndex("llmgw_model_offerings",
    {
      "TenantId": 1,
      "LogicalModelId": 1,
      "TargetKind": 1,
      "TargetId": 1,
      "UpstreamModelId": 1,
      "SupersededByOfferingId": 1
    },
    { name: "uniq_llmgw_offering_tenant_logical_target_v3", unique: true }
  )
  // 旧版身份索引比新版**更严**（少一个字段），留着它等于新索引白建：同一个兑换所的第二条
  // 别名照样撞 E11000。所以在新索引确认建好之后再丢旧的——顺序不能反，反了会有一段时间
  // 线路身份完全没有唯一约束。
  //
  // 「确认建好」的判据**不能只看名字在不在**。上面那次 ensureTightenedUniqueIndex 可能没成：
  // 同名但定义不同、prepareUnique 转换失败、存量还有重复组——这几种它都只往
  // tightenedUniqueIndexMigrationFailures 里记一笔就返回，索引名照样在（那是失败前就存在的
  // 那一条）。只认名字的话，这里会把货真价实的 v2 与更早那条丢掉，脚本最后再抛错退出，
  // 而库里只剩一条定义不对或根本不唯一的 v3 ——线路身份从此没有有效约束，重复的在跑线路
  // 能直接写进去（第 73 轮 review；形状 8：拿一份不成立的证据当证明）。
  //
  // 所以重新读一遍索引，逐项核对：键要逐字相同、unique 必须为 true、而且这一趟没有为
  // 这个集合记下任何失败。三条都成立才谈得上丢旧的。
  const offerings = db.getCollection("llmgw_model_offerings")
  const offeringIndexes = db.getCollectionInfos({ name: "llmgw_model_offerings" }).length > 0
    ? offerings.getIndexes()
    : []
  const offeringIndexNames = offeringIndexes.map(index => index.name)
  const offeringIdentityKeys = {
    "TenantId": 1,
    "LogicalModelId": 1,
    "TargetKind": 1,
    "TargetId": 1,
    "UpstreamModelId": 1,
    "SupersededByOfferingId": 1
  }
  const v3Index = offeringIndexes.find(index => index.name === "uniq_llmgw_offering_tenant_logical_target_v3")
  const offeringMigrationFailed = tightenedUniqueIndexMigrationFailures
    .some(message => String(message).indexOf("llmgw_model_offerings.") === 0)
  const v3Verified = !!v3Index
    && v3Index.unique === true
    && JSON.stringify(v3Index.key) === JSON.stringify(offeringIdentityKeys)
    && !offeringMigrationFailed
  if (!v3Verified) {
    print("[skip] v3 线路身份索引没有确认就绪（不存在 / 定义不符 / 不是唯一索引 / 本轮有迁移失败），" +
      "旧索引原样留着——丢了它们而 v3 又不生效的话，线路身份会完全没有唯一约束。")
  }
  if (v3Verified) {
    for (const legacyName of [
      "uniq_llmgw_offering_tenant_logical_target_v2",
      "uniq_llmgw_offering_tenant_logical_target"
    ]) {
      if (!offeringIndexNames.includes(legacyName)) continue
      try {
        offerings.dropIndex(legacyName)
        print(`[ok] 已丢弃更严的旧线路身份索引 ${legacyName}（v3 已就位）`)
      } catch (error) {
        tightenedUniqueIndexMigrationFailures.push(
          `llmgw_model_offerings.${legacyName}: drop failed: ${error.message || error}`
        )
      }
    }
  }
  // end collection: llmgw_model_offerings

  // collection: llmgw_runtime_grants
  // OpenDesign 每个任务只拿一把短期授权：明文只在当前调用栈里出现，库里按哈希鉴权。
  // 唯一索引防止哈希身份重复；TTL 清理过期授权；租户 + run 索引服务审计与撤销。
  // 这三条只能由 DBA 清单在维护窗口创建，应用启动时不得建索引。
  ensureTightenedUniqueIndex("llmgw_runtime_grants",
    { "KeyHash": 1 },
    { name: "uniq_llmgw_runtime_grant_hash", unique: true }
  )
  ensureCatalogIndex("llmgw_runtime_grants",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_runtime_grants", expireAfterSeconds: 0 }
  )
  ensureCatalogIndex("llmgw_runtime_grants",
    { "TenantId": 1, "RunId": 1 },
    { name: "idx_llmgw_runtime_grant_tenant_run" }
  )
  // end collection: llmgw_runtime_grants

  // collection: llmgw_consumption_rate_windows
  // 共享计数依赖内建唯一_id；以下仅用于人工维护过期清理和有界历史查询，不由请求触发DDL。
  ensureCatalogIndex("llmgw_consumption_rate_windows",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_consumption_windows", expireAfterSeconds: 0 }
  )
  ensureCatalogIndex("llmgw_consumption_rate_windows",
    { "TenantId": 1, "AppCallerCode": 1, "RequestType": 1, "Scope": 1, "Origin": 1,
      "WindowSeconds": 1, "WindowStart": -1 },
    { name: "idx_llmgw_consumption_baseline_scope_window" }
  )
  // end collection: llmgw_consumption_rate_windows

  // collection: llmgw_consumption_alerts
  ensureCatalogIndex("llmgw_consumption_alerts",
    { "TenantId": 1, "Status": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_consumption_alerts_tenant_status_created" }
  )
  // end collection: llmgw_consumption_alerts

  // collection: llmgw_consumption_retries
  ensureCatalogIndex("llmgw_consumption_retries",
    { "TenantId": 1, "AlertId": 1, "State": 1 },
    { name: "idx_llmgw_consumption_retry_alert" }
  )
  ensureCatalogIndex("llmgw_consumption_retries",
    { "TenantId": 1, "ServiceKeyId": 1, "AppCallerCode": 1, "State": 1, "ReadyAt": 1 },
    { name: "idx_llmgw_consumption_retry_worker" }
  )
  ensureCatalogIndex("llmgw_consumption_retries",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_consumption_retry", expireAfterSeconds: 0 }
  )
  // end collection: llmgw_consumption_retries

  // collection: llmgw_key_rotation_tests
  // 上游密钥替换后自动测试任务（30 天 TTL + 租户查询与多实例租约领取）。启动期不建索引。
  ensureCatalogIndex("llmgw_key_rotation_tests",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_key_rotation_tests", expireAfterSeconds: 0 }
  )
  ensureCatalogIndex("llmgw_key_rotation_tests",
    { "TenantId": 1, "TargetType": 1, "TargetId": 1, "StartedAt": -1 },
    { name: "idx_llmgw_key_rotation_tests_target_started" }
  )
  ensureCatalogIndex("llmgw_key_rotation_tests",
    { "Status": 1, "LeaseUntil": 1, "StartedAt": 1 },
    { name: "idx_llmgw_key_rotation_tests_worker" }
  )
  // end collection: llmgw_key_rotation_tests

  // collection: llmgw_upstream_call_evidence
  // 第三方上游调用脱敏响应证据（30 天 TTL + correlationId / requestId 追溯查询）。
  ensureCatalogIndex("llmgw_upstream_call_evidence",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_upstream_call_evidence", expireAfterSeconds: 0 }
  )
  ensureCatalogIndex("llmgw_upstream_call_evidence",
    { "TenantId": 1, "CorrelationId": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_upstream_evidence_tenant_corr" }
  )
  ensureCatalogIndex("llmgw_upstream_call_evidence",
    { "TenantId": 1, "RequestId": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_upstream_evidence_tenant_req" }
  )
  // end collection: llmgw_upstream_call_evidence

  // collection: llmgw_model_tests
  // 型号测试与定时探测记录（30 天 TTL + 按型号查询最新 30 条历史）。
  ensureCatalogIndex("llmgw_model_tests",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_model_tests", expireAfterSeconds: 0 }
  )
  ensureCatalogIndex("llmgw_model_tests",
    { "TenantId": 1, "ModelId": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_model_tests_tenant_model_created" }
  )
  // end collection: llmgw_model_tests

  // collection: llmgw_key_loop_alerts
  // 定时鉴权与型号探测连续失败告警记录。
  ensureCatalogIndex("llmgw_key_loop_alerts",
    { "TenantId": 1, "TargetType": 1, "TargetId": 1, "Status": 1, "CreatedAt": -1 },
    { name: "idx_llmgw_key_loop_alerts_target_status" }
  )
  // end collection: llmgw_key_loop_alerts

  // collection: llmgw_key_pocket_groups
  // 上游多额度口袋组（1号主力 / 2号超限 / 3号兜底）按租户与平台查询，以及后台充值回血扫描。
  ensureCatalogIndex("llmgw_key_pocket_groups",
    { "TenantId": 1, "PlatformId": 1, "IsDefault": -1, "CreatedAt": 1 },
    { name: "idx_llmgw_key_pocket_groups_tenant_platform" }
  )
  ensureCatalogIndex("llmgw_key_pocket_groups",
    { "Enabled": 1, "Pockets.State": 1, "Pockets.NextRefillAt": 1 },
    { name: "idx_llmgw_key_pocket_groups_refill_due" }
  )
  // end collection: llmgw_key_pocket_groups

  // collection: llmgw_bark_deliveries
  // Bark 手机推送第三方响应脱敏审计回执（30 天自动过期 + 按租户时间倒序查询）。
  ensureCatalogIndex("llmgw_bark_deliveries",
    { "StartedAt": 1 },
    { name: "ttl_llmgw_bark_deliveries_30d", expireAfterSeconds: 2592000 }
  )
  ensureCatalogIndex("llmgw_bark_deliveries",
    { "TenantId": 1, "StartedAt": -1 },
    { name: "idx_llmgw_bark_deliveries_tenant_started" }
  )
  // end collection: llmgw_bark_deliveries

  // collection: llmgw_bark_cooldowns
  // Bark 同类事件防轰炸冷却去重键到期自动清理。
  ensureCatalogIndex("llmgw_bark_cooldowns",
    { "ExpiresAt": 1 },
    { name: "ttl_llmgw_bark_cooldowns", expireAfterSeconds: 0 }
  )
  // end collection: llmgw_bark_cooldowns
}


if (tightenedUniqueIndexMigrationFailures.length > 0) {
  throw new Error(
    `Tightened unique index migrations require attention:\n${tightenedUniqueIndexMigrationFailures.join("\n")}`
  )
}

// collection: hosted_document_groups
// 一份文档只允许归属一个关联组，防止并发创建重复导航。
db.hosted_document_groups.createIndex(
  { SiteIds: 1 },
  { unique: true, name: "ux_hosted_document_groups_member" }
);
// end collection: hosted_document_groups

// 评论反向引用查询；原评论授权仍独立校验。
db.hosted_site_comments.createIndex({ ReferencedSiteIds: 1, CreatedAt: -1 }, { name: "idx_hosted_comments_references" });
db.hosted_site_comments.createIndex(
  { AiReplyDeployment: 1, AiReplyDueAt: 1 },
  { name: "idx_hosted_comment_ai_reply_due", partialFilterExpression: { AiReplyDueAt: { $type: "date" } } }
);

// collection: emergence_*
// 涌现探索：按一次涌现取材料、讨论、方向和作品；执行器按部署作用域领取排队中的生成。仅 DBA 手动执行。
db.emergence_trees.createIndex({ OwnerId: 1, UpdatedAt: -1 }, { name: "idx_emergence_trees_owner_updated" });
db.emergence_nodes.createIndex({ TreeId: 1, CreatedAt: 1 }, { name: "idx_emergence_nodes_tree_created" });
db.emergence_materials.createIndex({ TreeId: 1, Order: 1 }, { name: "idx_emergence_materials_tree_order" });
db.emergence_messages.createIndex({ TreeId: 1, CreatedAt: 1 }, { name: "idx_emergence_messages_tree_created" });
db.emergence_works.createIndex({ TreeId: 1 }, { name: "idx_emergence_works_tree" });
db.emergence_works.createIndex({ OwnerId: 1, Kind: 1, UpdatedAt: -1 }, { name: "idx_emergence_works_owner_kind" });
db.emergence_lenses.createIndex({ OwnerId: 1, CreatedAt: -1 }, { name: "idx_emergence_lenses_owner" });
db.emergence_probes.createIndex({ TreeId: 1, CreatedAt: 1 }, { name: "idx_emergence_probes_tree" });
db.emergence_runs.createIndex({ TreeId: 1, CreatedAt: -1 }, { name: "idx_emergence_runs_tree" });
db.emergence_runs.createIndex({ Status: 1, DeploymentSlug: 1, CreatedAt: 1 }, { name: "idx_emergence_runs_queue" });
db.emergence_runs.createIndex({ Kind: 1, Status: 1, CreatedAt: -1 }, { name: "idx_emergence_runs_timing" });
db.design_artifact_runs_v2.createIndex({ EmergenceWorkId: 1 }, { name: "idx_design_run_v2_emergence_work", sparse: true });
db.review_submissions.createIndex({ EmergenceWorkId: 1 }, { name: "idx_review_submission_emergence_work", sparse: true });
db.image_gen_runs.createIndex({ OwnerAdminId: 1, WorkspaceId: 1, CreatedAt: -1 }, { name: "idx_image_gen_runs_owner_workspace" });
// end collection: emergence_*
