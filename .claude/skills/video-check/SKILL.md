---
name: video-check
version: 0.2.0
description: 用真实浏览器操作录制简短验收视频，按明确时间区间剪掉等待，通过 create-visual-test-to-kb 归档并验证播放。触发词：/video-check、视频验收、实走录屏。
---

# 视频验收

用于展示改动从入口、关键操作到结果的实际表现。一条主路径就能说明问题时，先录这一条。需要证明新老用户、角色或设备差异时，再录独立会话。若验收对象本身是视频功能，应按用户要求验证实际产物的生成或播放，并写清录屏演示的终点。

调用示例：`/video-check 网页托管的视频小技巧，录到切换为视频并放入示例稿件，省略等待刷新`。

## 实走与剪辑

1. 读取 [create-visual-test-to-kb](../create-visual-test-to-kb/SKILL.md)，按其要求选择用例、截图和报告档位。
2. 用既有 `harness.mjs` 的 `launch(cfg, { recordVideoDir, storageState })` 或 `createMobileContext(browser, cfg, { recordVideoDir, storageState })` 录制。先在未录制的会话登录，从 `ctx.storageState()` 获取内存登录态，再传给录制会话。按用户真实入口操作，保留关键点击、结果、报错和影响结论的加载状态。结束时用 `finalizeVideo(page, ctx, outDir, 'walkthrough')` 保存录屏。录屏、剪好的文件和验收产物写到仓库外。
3. 有重复等待时，用播放器确认需要保留的区间，再拼成一个无声 MP4。视频中的剪辑与验收实际操作顺序应一致。计时本身属于验收断言时，保留完整区间并按实际耗时下结论。

录制会话自动显示真实指针。桌面通过 `clickWithPointer(page, locator)` 操作自定义控件，导航和分步截图可直接用 `gotoByClick` 与 `stepClick`。光标箭头跟随鼠标，青色短轨迹记录实际移动，黄色圈显示实际按下的位置。手机只显示真实触点。回看至少一次移动和点击，确认箭头尖端、黄圈中心和控件响应一致。

```bash
python3 .claude/skills/video-check/scripts/prepare_video.py \
  --clip "$OUT/walkthrough.webm" 0 8 \
  --clip "$OUT/walkthrough.webm" 22 end \
  --output "$OUT/walkthrough.mp4"
```

区间单位是秒，可用 `end` 表示片段结束。按顺序传多个 `--clip` 可拼接桌面或手机录像。也可用一个从 `0` 到 `end` 的区间只做转码。脚本依赖 `ffmpeg`、`ffprobe` 和 H.264 编码器 `libx264`。

## 同报告归档

复用 `create-visual-test-to-kb` 的标准 `archive_report.py` 参数，追加 `--video "$OUT/walkthrough.mp4" --video-note '保留入口、关键点击和结果，省略等待刷新'`。说明按实际剪辑和验收终点改写。CDS HTML 报告直接显示播放器，MP4 上限 5 MiB，报告沿用 CDS 登录和项目权限。归档前回看剪好的片段，确认录屏里没有凭据或与验收无关的敏感数据。

仍按标准报告核对截图、断言和结果。用 `verify-open.mjs <报告链接> "<报告标题>" <最少截图数> --video` 实际解码播放，核对截图与录屏均可用。交付时给报告链接、被验收路径和到达的结果。
