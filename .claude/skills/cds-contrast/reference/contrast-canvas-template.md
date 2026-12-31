# `/cds-contrast` 双列对照画面与便携画布模板

## 目录

- [1. 单屏内置审阅 Tips 控制坞与批注样式片段](#1-单屏内置审阅-tips-控制坞与批注样式片段)
- [2. CDS 草稿纸张精准双列坐标公式（Mode A）](#2-cds-草稿纸张精准双列坐标公式mode-a)
- [3. 无 CDS 项目通用单文件双列对照画布骨架（Mode B）](#3-无-cds-项目通用单文件双列对照画布骨架mode-b)

---

## 1. 单屏内置审阅 Tips 控制坞与批注样式片段

将以下 CSS 与控制坞嵌入每一张 Before / After 对照 HTML 画面中（注意：若目标框架为 `FW-CDS-UI` 85% 根字号模式，所有 `>= 4px` 的长度一律使用 `rem`，仅 `1px–3px` 细线使用 `px`，正文中写「80 像素」而非 `80px` 以通过 `G-REM-SCALE` 严格门禁）：

```html
<style>
  /* 为右下角悬浮审阅坞预留安全底距，绝不压盖底栏卷轴、脚注或按钮 */
  body {
    padding-bottom: 3.875rem;
  }
  /* 右下角悬浮审阅 Tips 控制坞（置于底角安全留白区，绝不遮挡顶栏与底栏控件） */
  .contrast-tips-dock {
    position: fixed;
    right: 1.25rem;
    bottom: 1.125rem;
    z-index: 95;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.3125rem 0.5rem;
    border-radius: 999rem;
    background: hsl(var(--surface-raised) / 0.92);
    color: hsl(var(--foreground));
    box-shadow: 0 0 0 1px hsl(var(--foreground) / 0.1), 0 0.5rem 1.5rem hsl(var(--foreground) / 0.14);
    backdrop-filter: blur(12px);
    font-size: 0.75rem;
  }
  .contrast-tips-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    padding: 0.1875rem 0.5rem;
    border-radius: 999rem;
    font-weight: 650;
  }
  .contrast-tips-badge[data-side='before'] {
    background: hsl(var(--bad-soft));
    color: hsl(var(--bad));
  }
  .contrast-tips-badge[data-side='after'] {
    background: hsl(var(--ok-soft));
    color: hsl(var(--ok-ink));
  }
  .contrast-tips-dot {
    width: 0.375rem;
    height: 0.375rem;
    border-radius: 999rem;
    background: currentColor;
  }
  .contrast-tips-btn {
    height: 1.625rem;
    padding: 0 0.5625rem;
    border: 0;
    border-radius: 999rem;
    background: hsl(var(--surface-sunken));
    color: hsl(var(--foreground));
    font: inherit;
    font-size: 0.75rem;
    font-weight: 550;
    cursor: pointer;
  }
  .contrast-tips-btn:hover {
    background: hsl(var(--accent));
  }

  /* 问题红标与改版绿标批注层：一键隐去后零残留 */
  body[data-hide-tips='true'] .tip-annot {
    display: none !important;
  }
  body[data-hide-tips='true'] .tip-outline-bad,
  body[data-hide-tips='true'] .tip-outline-good {
    outline: none !important;
    box-shadow: none !important;
  }
  .tip-outline-bad {
    outline: 1.5px dashed hsl(var(--bad) / 0.78);
    outline-offset: 2px;
  }
  .tip-pin {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.15rem 0.5rem;
    border-radius: 999rem;
    font-size: 0.6875rem;
    font-weight: 650;
    line-height: 1.35;
    white-space: nowrap;
    pointer-events: none;
    box-shadow: 0 2px 6px rgb(0 0 0 / 0.12);
  }
  .tip-pin--bad {
    background: hsl(var(--bad));
    color: #ffffff;
  }
  .tip-pin--good {
    background: hsl(var(--ok));
    color: #ffffff;
  }
</style>

<div class="contrast-tips-dock" role="region" aria-label="对照审阅工具">
  <span class="contrast-tips-badge" data-side="after">
    <i class="contrast-tips-dot"></i>
    <span>改造后 After · 4 项收敛</span>
  </span>
  <button type="button" class="contrast-tips-btn" id="toggle-tips-btn">隐去改版绿标</button>
  <button type="button" class="contrast-tips-btn" id="toggle-theme-btn">切换深浅主题</button>
</div>

<script>
  (function () {
    var tipsBtn = document.getElementById('toggle-tips-btn');
    var themeBtn = document.getElementById('toggle-theme-btn');
    var isBefore = document.querySelector('.contrast-tips-badge[data-side="before"]') !== null;
    if (tipsBtn) {
      tipsBtn.addEventListener('click', function () {
        var hidden = document.body.getAttribute('data-hide-tips') === 'true';
        if (hidden) {
          document.body.removeAttribute('data-hide-tips');
          tipsBtn.textContent = isBefore ? '隐去问题红标' : '隐去改版绿标';
        } else {
          document.body.setAttribute('data-hide-tips', 'true');
          tipsBtn.textContent = isBefore ? '显示问题红标' : '显示改版绿标';
        }
      });
    }
    if (themeBtn) {
      themeBtn.addEventListener('click', function () {
        var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', cur);
      });
    }
  })();
</script>
```

---

## 2. CDS 草稿纸张精准双列坐标公式（Mode A）

在 CDS 草稿（`BRD-*`）中创建对照纸张时，将纸张 `defaultLayout` 设为 `freeform`，按以下固定网格坐标逐帧写入，可确保打开画布首屏即呈现横平竖直的 `N 行 x 2 列` 对照矩阵：

- 顶部总说明便签（1 张，`kind: "decision"`）：`x = 60, y = 20, width = 1440`
- 第 `r` 行（`r = 0, 1, 2, ...`）：
  - 左列现状帧（`Before`）：`order = 2*r + 1`，`width = 1440, height = 900`，`x = 60`，`y = 150 + r * 1040`
  - 右列改版帧（`After`）：`order = 2*r + 2`，`width = 1440, height = 900`，`x = 1610`，`y = 150 + r * 1040`
- 若附加移动端 `375 x 812` 成对验证帧，放在桌面行下方成对并列：`x = 60`（移动 Before）与 `x = 520`（移动 After），`y = 150 + N * 1040`。

---

## 3. 无 CDS 项目通用单文件双列对照画布骨架（Mode B）

当外部用户在非 CDS 项目中使用 `/cds-contrast` 时，直接生成一份自包含的 `contrast-<slug>.html`，内置「双列平铺对照」与「1:1 原地翻页演示」两种视图及全局 Tips 开关，双击或上传网页托管即可审阅：

```html
<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>视觉对照先行审阅画布 · Before vs After</title>
  <style>
    :root, [data-theme='light'] {
      --bg: #f4f1ec; --card: #ffffff; --sunken: #ebe6df; --ink: #241d18; --muted: #6b5f56;
      --accent: #ea6a12; --ok: #059467; --bad: #c23a3a; --ring: rgba(36, 29, 24, 0.08);
    }
    [data-theme='dark'] {
      --bg: #0c0e12; --card: #161920; --sunken: #101319; --ink: #eceef2; --muted: #939aa8;
      --accent: #ff7a33; --ok: #3fb974; --bad: #f06565; --ring: rgba(255, 255, 255, 0.1);
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif; background: var(--bg); color: var(--ink); }
    .topbar {
      position: sticky; top: 0; z-index: 50; display: flex; flex-wrap: wrap; align-items: center;
      justify-content: space-between; gap: 12px; padding: 10px 20px;
      background: color-mix(in srgb, var(--card) 88%, transparent); backdrop-filter: blur(12px);
      box-shadow: 0 1px 0 var(--ring);
    }
    .topbar-title { display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 650; }
    .topbar-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .tool-btn {
      height: 30px; padding: 0 12px; border: 0; border-radius: 999px;
      background: var(--sunken); color: var(--ink); font: inherit; font-size: 12.5px; font-weight: 550; cursor: pointer;
    }
    .tool-btn[aria-pressed='true'] { background: var(--accent); color: #14161a; font-weight: 650; }
    .matrix { display: grid; gap: 28px; padding: 24px; max-width: 1880px; margin: 0 auto; }
    .pair-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; align-items: start; }
    .frame-wrap { display: grid; gap: 8px; min-width: 0; }
    .frame-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; font-weight: 600; }
    .frame-tag { padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 650; color: #fff; }
    .frame-tag--before { background: var(--bad); }
    .frame-tag--after { background: var(--ok); }
    .frame-stage {
      width: 100%; aspect-ratio: 16 / 10; border: 0; border-radius: 12px;
      background: var(--card); box-shadow: 0 0 0 1px var(--ring), 0 12px 28px -12px rgba(0,0,0,0.18);
    }
    body[data-mode='flip'] .matrix { max-width: 1360px; }
    body[data-mode='flip'] .pair-row { grid-template-columns: minmax(0, 1fr); }
    @media (max-width: 960px) { .pair-row { grid-template-columns: minmax(0, 1fr); } }
  </style>
</head>
<body data-mode="matrix">
  <header class="topbar">
    <div class="topbar-title">
      <span>视觉对照先行审阅台</span>
      <small style="color:var(--muted);font-weight:450">左列现状 Before / 右列改造后 After · 按左右方向键可在翻页模式下原地对比</small>
    </div>
    <div class="topbar-tools">
      <button type="button" class="tool-btn" id="btn-matrix" aria-pressed="true">双列平铺总览</button>
      <button type="button" class="tool-btn" id="btn-flip" aria-pressed="false">1:1 原地翻页演示</button>
      <button type="button" class="tool-btn" id="btn-tips">隐去全部红绿标</button>
      <button type="button" class="tool-btn" id="btn-theme">切换深浅主题</button>
    </div>
  </header>
  <main class="matrix" id="contrast-matrix">
    <!-- 按行填入成对的 Before / After iframe srcdoc 画面（左列加 data-side="before"，右列加 data-side="after"） -->
  </main>
  <script>
    (function () {
      var btnMatrix = document.getElementById('btn-matrix');
      var btnFlip = document.getElementById('btn-flip');
      var btnTips = document.getElementById('btn-tips');
      var btnTheme = document.getElementById('btn-theme');
      var flipSide = 'after';
      var tipsHidden = false;

      function syncFlipVisibility() {
        var isFlip = document.body.getAttribute('data-mode') === 'flip';
        Array.prototype.forEach.call(document.querySelectorAll('.frame-wrap[data-side]'), function (el) {
          el.style.display = !isFlip || el.getAttribute('data-side') === flipSide ? '' : 'none';
        });
        if (btnFlip) {
          btnFlip.textContent = isFlip
            ? (flipSide === 'before' ? '1:1 翻页中（当前：现状 Before）' : '1:1 翻页中（当前：改造后 After）')
            : '1:1 原地翻页演示';
        }
      }

      function setMode(mode) {
        document.body.setAttribute('data-mode', mode);
        if (btnMatrix) btnMatrix.setAttribute('aria-pressed', String(mode === 'matrix'));
        if (btnFlip) btnFlip.setAttribute('aria-pressed', String(mode === 'flip'));
        syncFlipVisibility();
      }

      function eachFrameDoc(fn) {
        Array.prototype.forEach.call(document.querySelectorAll('iframe.frame-stage'), function (frame) {
          try {
            if (frame.contentDocument) fn(frame.contentDocument);
          } catch (_err) {
            /* ignore cross-origin frames if any */
          }
        });
      }

      if (btnMatrix) btnMatrix.addEventListener('click', function () { setMode('matrix'); });
      if (btnFlip) {
        btnFlip.addEventListener('click', function () {
          if (document.body.getAttribute('data-mode') === 'flip') {
            flipSide = flipSide === 'before' ? 'after' : 'before';
            syncFlipVisibility();
          } else {
            setMode('flip');
          }
        });
      }
      if (btnTips) {
        btnTips.addEventListener('click', function () {
          tipsHidden = !tipsHidden;
          btnTips.textContent = tipsHidden ? '显示全部红绿标' : '隐去全部红绿标';
          eachFrameDoc(function (doc) {
            if (tipsHidden) doc.body.setAttribute('data-hide-tips', 'true');
            else doc.body.removeAttribute('data-hide-tips');
          });
        });
      }
      if (btnTheme) {
        btnTheme.addEventListener('click', function () {
          var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
          document.documentElement.setAttribute('data-theme', next);
          eachFrameDoc(function (doc) {
            doc.documentElement.setAttribute('data-theme', next);
          });
        });
      }
      function handleFlipKey(e) {
        if (document.body.getAttribute('data-mode') !== 'flip') return;
        var tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
        if (e.key === 'ArrowLeft') { flipSide = 'before'; syncFlipVisibility(); }
        if (e.key === 'ArrowRight') { flipSide = 'after'; syncFlipVisibility(); }
      }

      window.addEventListener('keydown', handleFlipKey);
      Array.prototype.forEach.call(document.querySelectorAll('iframe.frame-stage'), function (frame) {
        function bindFrameKeys() {
          try {
            if (frame.contentWindow) {
              frame.contentWindow.removeEventListener('keydown', handleFlipKey);
              frame.contentWindow.addEventListener('keydown', handleFlipKey);
            }
            if (frame.contentDocument) {
              frame.contentDocument.documentElement.setAttribute(
                'data-theme',
                document.documentElement.getAttribute('data-theme') || 'light',
              );
              if (tipsHidden) frame.contentDocument.body.setAttribute('data-hide-tips', 'true');
            }
          } catch (_err) {
            /* ignore cross-origin frames if any */
          }
        }
        frame.addEventListener('load', bindFrameKeys);
        bindFrameKeys();
      });
    })();
  </script>
</body>
</html>
```
