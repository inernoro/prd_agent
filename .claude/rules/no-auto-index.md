---
paths:
  - "prd-api/src/**/*.cs"
---

# 禁止自动创建 MongoDB 索引

**一句话**：应用启动时禁止自动建 MongoDB 索引；索引登记进 `scripts/mongodb-indexes.js`，由人在 CDS「MongoDB 待建索引」里看清单、点确定后由 CDS 代为执行。
**什么时候撞上**：想给新集合加索引，或看到启动路径上有建索引的代码。

应用启动时禁止自动创建任何 MongoDB 索引。建索引必须由人确认：默认在 CDS 分支详情「MongoDB 待建索引」里点确定，由 CDS 进 Mongo 容器执行；CDS 管不到的库（网关独立库、外部正式库）仍由有库权限的人用 mongosh 跑清单。

## 规则

1. `MongoDbContext` 构造函数中 `CreateIndexes()` 已注释，禁止取消注释
2. 禁止在任何 `IHostedService`、`BackgroundService`、启动逻辑中调用 `Indexes.CreateOne` / `Indexes.CreateMany`
3. 新增索引需求：登记进 `scripts/mongodb-indexes.js`（必要时在 `doc/guide.platform.mongodb-indexes.md` 说明用途），上线后到 CDS 待建索引确认执行
5. 禁止把索引脚本塞回部署链路（compose 一次性容器、`service_completed_successfully` 依赖），守卫见 `cds/tests/services/compose-no-index-job.test.ts`。CDS 的执行只在人点确定时发生，失败不影响任何服务启动
4. 索引定义源码保留在 `MongoDbContext.CreateIndexes()` 中作为参考（不执行）

## 原因

自动创建索引在以下场景会导致问题：
- 索引冲突导致应用启动失败（`IndexOptionsConflict`）
- 大集合上建索引阻塞写入，影响生产环境
- 多副本集环境下索引创建需要滚动执行，不能由应用触发

## 为什么是「人点确定」而不是全自动

- 唯一索引遇到重复数据会失败，必须先有人决定留哪条——CDS 会先查重，有重复直接拦下并说明怎么清
- 大表建索引占资源，CDS 列出文档数与预计影响，由人选时机
- 每次执行留审计（谁确认、建了哪些、结果）；发布中心对未建索引只提醒、不拦发布
