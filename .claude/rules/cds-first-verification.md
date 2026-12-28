---
paths:
  - ".github/workflows/{ci,branch-image,cds,cds-prebuilt,cds-skill}.yml"
  - "prd-api/*.sln"
  - "doc/rule.platform.test-organization.md"
  - "prd-admin/src/lib/bookshelf/__tests__/bookshelfContext.test.ts"
  - ".claude/skills/{dev-setup,cds-build}/SKILL.md"
---

# 编译、测试和运行的验证依据

**一句话**：每条结论对应实际执行的检查、版本与范围，明确哪些仍未验证。
**什么时候撞上**：改可执行代码、配置或脚本，或者准备报告编译、测试与部署状态时。

## 判据

当前分支 CI 有三条范围规则。`Server Solution Build` 验证分支的 sln 编译，受影响的主干提交由 `Server Build & Test (execution)` 运行非集成、非手工 xUnit。分支 Web 用类型检查与单测，预览镜像负责 Vite 构建。CDS 分支用类型检查和关键契约，涉及 CDS 的 main 提交才运行完整套件与浏览器演练。三个必过检查名继续汇总它们各自的真实结果，证据以实际执行的子作业为准。

先读当前 `.github/workflows/` 的事件、分支、路径过滤、条件与失败处理，再查对应提交的运行记录。路径可能由上级目录通配，不能靠搜索完整文件名断言没有检查。作业被跳过、只回显提示、复用了不同内容或只看见汇总绿灯，都不能证明本次目标已执行。

| 对象 | 需要核对的证据 |
|---|---|
| API 镜像 | `branch-image.yml` 的对应构建确实成功，并产出 `sha-<commit>`。分支 push 会触发工作流，组件可能按路径跳过。预览可回退到主干镜像，必须另核运行指纹。 |
| 后端解决方案 | 分支以同提交 `Server Solution Build` 验证 sln 编译，受影响的 main 提交以 `Server Build & Test (execution)` 验证 sln 和 `Category!=Integration&Category!=Manual` 的 xUnit 结果。API 镜像只证明 API 编译。 |
| Integration / Manual | 按 `--filter "FullyQualifiedName=完整测试名"` 精确点选受影响用例，不能按整个类别或类名模糊匹配。核对 MongoDB、ffmpeg、真实服务、数据和费用授权。生图等用例会真实扣费，禁止移除过滤全跑。 |
| 管理后台 | 本地 `pnpm tsc --noEmit`、`pnpm lint`，改 CSS 加 `pnpm build`，有测试跑 `pnpm test`。分支验证类型检查与单测，预览镜像负责 Vite 构建。核对 `Admin Dashboard Build` 下实际运行的作业。lint 和指定浏览器用例单独核对。 |
| CDS | 查 `CDS Build & Test`、`CDS CI`、`CDS Prebuilt` 与受影响专项工作流的实际分片、SSH 依赖、复用内容及结果。演练、浏览器冒烟和单测分开报告。`cds/web` 的 lint 若仅回显，标为未执行。 |
| llmgw | 按 [模块约定](../../llmgw/AGENTS.md) 校验。分别核对 console-api、serving、web 的镜像和测试。确认 sln 直接引用和测试项目传递编译的覆盖范围。 |
| 发布与技能脚本 | 对照 `ci.yml` 中 `release_scripts` 过滤器和 `Production Release Script Test` 的执行清单。未接入的脚本按实际语言做语法与行为验证。 |
| 容器与基础设施 | 按实际 Dockerfile 和工作流核验。`cds/Dockerfile.dist` 不能覆盖 `cds/Dockerfile`。Compose 可用 `config --quiet` 检查，避免打印展开后的密钥。第三方与无约定门禁的路径说明实际检查和缺口。 |
| 接口和页面 | 在交付版本的真实预览域名断言端点结果、走用户路径、核对最终产物与截图。正式验收另按根规则 §8。 |

## 何时能下结论

- 推送前按根规则 §2、§5.2 做本地检查。SDK 不在 PATH 时按当前系统核查安装位置。环境错误也保留失败结论，先查证依赖和回归原因。只在本地执行的检查报告命令、退出码和范围，不等不存在的 CI。
- 检查 `PrdAgent.Tests` 的链接编译项。该测试项目不直接引用 `PrdAgent.Api`，漏链 API 源文件可能导致只有测试编译失败。
- 仅在获准推送后核对远端。`ci.yml` 按 main、develop、hotfix/**、codex/hotfix-* 的 push、面向 main/develop 的 PR 或手动 dispatch 触发。自动 CI 执行到汇总限十分钟，超时失败。优先复用当前 SHA 已触发的任务，只有相应授权才补发或开 PR。无法取得结果就写清未执行、失败或待核验，不能将非集成非手工通过写成全量通过。
- 引用具体提交、工作流与作业结果。CDS 负责运行分支镜像，不能代替解决方案编译或 xUnit。页面、接口和正式发布各自验证。推送后发现问题按授权修复并重验。

## 适用例外

纯文档、规则、注释、changelog、技能元数据按根规则 §8 查契约、链接和相关生成物。技能目录中的可执行脚本及构建配置仍按上表验证。

修改书架引用的规则时，核对[精读稿上下文测试](../../prd-admin/src/lib/bookshelf/__tests__/bookshelfContext.test.ts)。每本关联规则的书至少保留一段可追溯的真实案例。导读或案例变化时由该测试重新生成后端书目资源，并在关闭更新模式后复验一致性。

## 历史背景

2026 年 9 月，API 镜像构建成功，分支新增的 14 条 xUnit 检查却从未编译。镜像只构建 API 项目，当时的分支也没有触发解决方案检查。补跑 CI 后才暴露 CS0234，团队据此把镜像、解决方案和测试执行分开核验。
