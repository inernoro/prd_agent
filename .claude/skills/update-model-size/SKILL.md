---
name: update-model-size
description: "明确请求 /update-model-size、核对或更新特定生图模型的尺寸和分辨率约束时使用。优先比对官方版本资料，查证与配置写入分开，不涉及助手模型选择。"
---

# 更新生图模型尺寸配置

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/update-model-size`、"更新模型尺寸"、"更新生图模型尺寸配置"、"update model size"

## 用途

核对指定生图模型和版本的官方尺寸约束，与 `ImageGenModelConfigs.cs` 真实配置比较。仅在确认修改后更新。

## 触发

- "更新 [模型名] 的尺寸"
- "更新大模型尺寸"
- "update model size"
- "更新生图模型尺寸配置"

## 资料与差异

优先读取模型提供商针对目标版本的官方文档、发布说明或用户提供的可核实资料。记录链接、日期、模型版本和适用端点。没有权威依据的字段明确标为未知，资料冲突时保留现有值。

只有无法取得所需资料时，才请用户提供缺失页或摘录。需要交给外部调研工具时只给公开模型名、版本和要核对的约束，不附项目配置或凭据。

### 对照实际配置

1. Read the current configuration from `ImageGenModelConfigs.cs`
2. Identify the model by pattern matching (e.g., `doubao-seedream-4-5*`)
3. Compare each field:
   - SizesByResolution (grouped by 1k/2k/4k)
   - SizeConstraintType
   - Max/Min Width/Height
   - MaxPixels
   - MustBeDivisibleBy

### 报告差异

Present the changes in a clear format:

```
## 配置变更对比：[MODEL_NAME]

### 新增尺寸
- [1K] 新增：1920x1080 (16:9)

### 移除尺寸
- [2K] 移除：2048x1536 (4:3)

### 属性变更
| 属性 | 旧值 | 新值 |
|------|------|------|
| MaxPixels | 16777216 | 25000000 |

### 官方文档
- URL: [新文档链接]
- LastUpdated: [日期]
```

### 按确认的差异修改

仅在用户已确认变更范围时更新目标条目、`LastUpdated` 与已核实的 `OfficialDocUrl`。保留其他模型配置和匹配优先级，按下方验证要求复核。

## Configuration File Location

```
prd-api/src/PrdAgent.Infrastructure/LLM/ImageGenModelConfigs.cs
```

## Example Configuration Structure

```csharp
new ImageGenModelAdapterConfig
{
    ModelIdPattern = "doubao-seedream-4-5*",
    DisplayName = "豆包 Seedream 4.5",
    Provider = "字节跳动 (火山引擎)",
    OfficialDocUrl = "https://www.volcengine.com/docs/6791/1361006",
    LastUpdated = "2026-01-29",
    SizeConstraintType = SizeConstraintTypes.Range,
    SizesByResolution = new Dictionary<string, List<SizeOption>>
    {
        ["1k"] = new(), // 不支持 1K
        ["2k"] = new()
        {
            new("2048x2048", "1:1"),
            new("2560x1440", "16:9"),
            // ...
        },
        ["4k"] = new()
        {
            new("4096x4096", "1:1"),
            // ...
        },
    },
    // ...
}
```

## Verification

After applying changes, run:

```bash
cd prd-api && dotnet test tests/PrdAgent.Tests/PrdAgent.Tests.csproj \
  --filter "FullyQualifiedName=PrdAgent.Tests.ImageGenAdapterConfigTests.PrintAllAdapterSizeConfigs&Category!=Integration&Category!=Manual" \
  --logger "console;verbosity=detailed"
```

Verify the selected test ran and compare the size and ratio values against current official documentation. Report only relevant discrepancies, without private configuration or credentials.

## Notes

- Always preserve the existing model ID pattern format
- Ensure all sizes use "WxH" format (e.g., "1024x1024", not "1024*1024")
- Ensure all aspect ratios use "W:H" format (e.g., "16:9", not "16/9")
- The 1k/2k/4k tiers are based on total pixel count:
  - 1K: ~1 million pixels (e.g., 1024x1024)
  - 2K: ~4 million pixels (e.g., 2048x2048)
  - 4K: ~16 million pixels (e.g., 4096x4096)
