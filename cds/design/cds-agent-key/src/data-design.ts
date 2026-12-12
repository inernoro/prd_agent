/* 演示数据（唯一来源）：10 把虚构 Key，人名、编号和项目都是示例。原型（src/fixtures.ts）与实现取证共用这一份；时间以 now 为基准。
 * 只用于预览与取证，不属于源码差异。 */
export const demo = {
  "note": "虚构演示数据：人名、编号和项目均为示例。原型 dist/index.html 与实现取证共用这一份；时间以 now 为基准。",
  "now": "2026-11-25T02:00:00.000Z",
  "projects": [
    "prd-agent",
    "map-web",
    "cds-self",
    "llmgw",
    "demo-shop"
  ],
  "keys": [
    {
      "id": "a91c40e2",
      "kind": "project",
      "label": "Claude Code · prd-agent",
      "createdAt": "2026-11-25T01:48:00.000Z",
      "lastUsedAt": "2026-11-25T01:57:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "project",
        "projects": [
          "prd-agent"
        ],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "rw",
          "planningAccess": "read"
        }
      },
      "source": {
        "type": "agent",
        "via": "access-request",
        "agent": "Claude Code",
        "approvedBy": "owner-alice",
        "requestId": "req5e21a0"
      },
      "status": "active"
    },
    {
      "id": "5d07b3aa",
      "kind": "project",
      "label": "设计稿发布 · map-web",
      "createdAt": "2026-11-24T23:00:00.000Z",
      "lastUsedAt": "2026-11-25T01:20:00.000Z",
      "expiresAt": "2026-11-27T02:00:00.000Z",
      "expiry": "sliding",
      "access": {
        "scope": "project",
        "projects": [
          "map-web"
        ],
        "canCreateProjects": false,
        "grants": {
          "designAccess": "publish"
        }
      },
      "source": {
        "type": "agent",
        "via": "self-service",
        "agent": "Codex（li.wei 的工作站）",
        "credential": "uc_3f9a1c"
      },
      "status": "expiring"
    },
    {
      "id": "d84a17c6",
      "kind": "project",
      "label": "夜间清理脚本",
      "createdAt": "2026-11-24T12:30:00.000Z",
      "lastUsedAt": "2026-11-24T18:10:00.000Z",
      "expiresAt": "2027-02-22T15:59:00.000Z",
      "expiry": "fixed",
      "access": {
        "scope": "project",
        "projects": [
          "map-web"
        ],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "admin"
        }
      },
      "source": {
        "type": "user",
        "actor": "owner-alice"
      },
      "status": "active"
    },
    {
      "id": "e4410c9d",
      "kind": "project",
      "label": "建项目时签发 2026-11-24 08:50",
      "createdAt": "2026-11-24T00:00:00.000Z",
      "lastUsedAt": "2026-11-24T01:00:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "project",
        "projects": [
          "demo-shop"
        ],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "rw"
        }
      },
      "source": {
        "type": "agent",
        "via": "project-create",
        "agent": "Claude Code",
        "parentKey": "7b2e90f1"
      },
      "status": "active"
    },
    {
      "id": "7b2e90f1",
      "kind": "global",
      "label": "一次性新项目接入 (申请 9f00aa · Claude Code)",
      "createdAt": "2026-11-23T23:00:00.000Z",
      "revokedAt": "2026-11-24T00:00:00.000Z",
      "expiresAt": "2026-11-23T23:05:00.000Z",
      "expiry": "fixed",
      "access": {
        "scope": "create",
        "projects": [],
        "canCreateProjects": true,
        "oneTime": true,
        "grants": {}
      },
      "source": {
        "type": "agent",
        "via": "access-request",
        "agent": "Claude Code",
        "approvedBy": "owner-alice",
        "requestId": "9f00aa"
      },
      "status": "revoked"
    },
    {
      "id": "c3f8d215",
      "kind": "global",
      "label": "周报机器人",
      "createdAt": "2026-11-22T02:00:00.000Z",
      "lastUsedAt": "2026-11-24T12:00:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "all",
        "projects": [],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "rw"
        }
      },
      "source": {
        "type": "user",
        "actor": "li.wei"
      },
      "status": "active"
    },
    {
      "id": "19aa6b70",
      "kind": "project",
      "label": "授权密钥 (申请 a1b2c3 · Codex)",
      "createdAt": "2026-11-19T02:00:00.000Z",
      "revokedAt": "2026-11-20T02:00:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "project",
        "projects": [
          "cds-self"
        ],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "rw"
        }
      },
      "source": {
        "type": "agent",
        "via": "access-request",
        "agent": "Codex",
        "approvedBy": "li.wei",
        "requestId": "a1b2c3"
      },
      "status": "revoked"
    },
    {
      "id": "2c6e11b8",
      "kind": "project",
      "label": "llmgw 灰度巡检",
      "createdAt": "2026-11-13T02:00:00.000Z",
      "expiresAt": "2026-12-13T02:00:00.000Z",
      "expiry": "sliding",
      "access": {
        "scope": "project",
        "projects": [
          "llmgw"
        ],
        "canCreateProjects": false,
        "grants": {
          "projectAccess": "rw"
        }
      },
      "source": {
        "type": "agent",
        "via": "self-service",
        "agent": "Cursor",
        "credential": "uc_88d0e2"
      },
      "status": "principal-disabled"
    },
    {
      "id": "0f3d2a61",
      "kind": "project",
      "label": "签发于 2026-04-18 10:32",
      "createdAt": "2026-04-18T02:00:00.000Z",
      "lastUsedAt": "2026-10-15T02:00:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "project",
        "projects": [
          "prd-agent"
        ],
        "canCreateProjects": false,
        "grants": {},
        "legacyFullAccess": true
      },
      "source": {
        "type": "unknown",
        "recordedAccount": "li.wei",
        "claimedBy": "li.wei"
      },
      "status": "active"
    },
    {
      "id": "8be7c4f0",
      "kind": "global",
      "label": "bootstrap for prd-agent Claude",
      "createdAt": "2026-04-09T02:00:00.000Z",
      "lastUsedAt": "2026-11-23T02:00:00.000Z",
      "expiry": "never",
      "access": {
        "scope": "all",
        "projects": [],
        "canCreateProjects": true,
        "legacyFullAccess": true,
        "grants": {
          "projectAccess": "rw"
        }
      },
      "source": {
        "type": "unknown"
      },
      "status": "active"
    }
  ]
};
