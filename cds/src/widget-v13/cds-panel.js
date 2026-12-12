/* CDS 操纵面板 —— 无依赖。
   const panel = mountCdsPanel(host, { login, action, reload, hole, look });
     // 都可选。login 返回 Promise；reload 默认刷新页面；
     // hole 传 mountCdsHole（用 <script> 引入 cds-hole.js 时不用传，会自动找到）；look 默认是 'hole'
   panel.destroy();                         // 卸载：移除监听和定时器，清空 host
   panel.update({
     project, branch,                       // branch 可以为空（没有分支上下文）
     stage,                                 // pushed | ci_wait | building | build_failed | deploying | deployed
     deploymentVersionUnverified,           // 部署有完成回执，但尚无可确认的统一运行版本，可选
     since,                                 // 进入当前阶段的时间戳（毫秒），可选，用来显示已用时长
     target:  { sha, msg },                 // 这次要部署的提交；msg 是提交说明，可选
     running: { sha },                      // 预览里实际在跑的提交，只在确认新版本运行后才由调用方更新
     ciUrl,                                 // GitHub 构建记录
     links: { monitor, report },            // 监控、验收报告的地址，面板会带上 project / branch 参数
     log, onLoginPage, sessionValid
   });

   收起 / 展开：部署完成（正常）默认是圆环；进行中和失败默认展开成徽章。
   点圆环直接打开面板；展开后点 CDS 全部收起，点分支名开合面板。
   手动收起后，本轮进行中的阶段不再自动弹开，失败或新一次推送会重新展开。
   运行版本在页面打开之后变了，说明眼前的页面是旧的：不自动收起，给出「刷新」。
   按住 CDS 可以把入口拖到别处，位置记在 localStorage 里。
*/
function mountCdsPanel(host, on = {}) {
  const STAGE = {            // [状态名, 进度 0–1]
    pushed: ['已推送', .1], ci_wait: ['等待 CI', .25], building: ['构建中', .5],
    build_failed: ['构建失败', .5], deploying: ['部署中', .75], deployed: ['部署完成', 1]
  };
  const RING = 'A11.9 11.9 0 0 1 ';
  const ico = (d, cls = '') => `<svg class="cds-ico ${cls}" viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
  const I = {
    branch:  ico('<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.4-3.6 2.2-6.4 3.5"/>'),
    monitor: ico('<path d="M1.5 8.5h3l2-5 3 9 2-4h3"/>'),
    report:  ico('<path d="M6 2.5h4v2H6zM6 3.5H3.5v10h9v-10H10M5.8 9l1.6 1.6 3-3.2"/>'),
    log:     ico('<path d="M3 4h10M3 8h10M3 12h6"/>'),
    deploy:  ico('<path d="M8 10.5V3M5 5.8l3-3 3 3M3 13h10"/>'),
    ext:     ico('<path d="M5 11l6-6M6 5h5v5"/>'),
    chev:    ico('<path d="M4 6l4 4 4-4"/>', 'cds-chev')
  };
  host.innerHTML = `
<div class="cds">
  <div class="cds-panel" role="dialog" aria-label="CDS 操纵面板">
    <section class="cds-now">
      <div class="cds-hero">
        <span class="cds-mark">
          <canvas></canvas>
          <svg class="cds-badge" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r="8"/><path class="cds-ok" d="M5.5 9.3l2.4 2.4 4.6-5"/><path class="cds-bad" d="M6.2 6.2l5.6 5.6M11.8 6.2l-5.6 5.6"/><path class="cds-spin" d="M9 4.8a4.2 4.2 0 1 1-4.2 4.2"/>
          </svg>
        </span>
        <strong class="cds-head"></strong><span class="cds-time"></span>
        <p class="cds-sub"></p>
        <p class="cds-msg"></p>
      </div>
      <div class="cds-rail">
        <span class="cds-end"><small>正在运行</small><code class="cds-from"></code></span>
        <ol class="cds-segs"><li>等待 CI</li><li>构建</li><li>部署</li></ol>
        <span class="cds-end"><small>目标</small><code class="cds-to"></code></span>
      </div>
      <a class="cds-act cds-ci" target="_blank" rel="noopener">查看 GitHub 构建记录${I.ext}</a>
      <button type="button" class="cds-act cds-fresh">刷新页面，查看新版本</button>
    </section>
    <nav class="cds-links">
      <div class="cds-scope"><code class="cds-proj"></code><span class="cds-seg"><button type="button" data-all="">当前分支</button><button type="button" data-all="1">全部</button></span></div>
      <a class="cds-row cds-monitor" target="_blank" rel="noopener">${I.monitor}<span>监控</span>${I.ext}</a>
      <a class="cds-row cds-report" target="_blank" rel="noopener">${I.report}<span>验收报告</span>${I.ext}</a>
    </nav>
    <div class="cds-foot">
      <details><summary class="cds-row">${I.log}<span>服务日志</span>${I.chev}</summary><pre class="cds-log"></pre></details>
      <details><summary class="cds-row">${I.deploy}<span>手动部署</span>${I.chev}</summary>
        <div class="cds-acts"><button type="button" data-act="redeploy">重新部署</button><button type="button" data-act="rollback">回滚到上一版</button></div>
      </details>
    </div>
  </div>
  <div class="cds-bar">
    <div class="cds-entry">
      <button type="button" class="cds-fold">
        <svg class="cds-ink" viewBox="0 0 64 34" aria-hidden="true">
          <path class="cds-t" d="M16.08 5.506${RING}9.92 28.494${RING}16.08 5.506${RING}24.9 17C24.9 19.2 23.24 20.17 21.96 21.71A4.3 6.15 0 1 1 21.96 12.29"/>
          <path class="cds-t" d="M21.415 25.415${RING}4.585 8.585${RING}21.415 8.585C22.69 9.86 25.9 10.85 28.1 10.85H31.4A4.9 6.15 0 0 1 31.4 23.15H28.1V10.85"/>
          <path class="cds-t" d="M1.506 20.08${RING}17.07 5.818C25.53 8.9 35.49 15.18 41.52 21.84A4 3.075 0 1 0 44.8 17A3.8 3.075 0 1 1 47.91 12.16"/>
          <circle class="cds-arc" cx="13" cy="17" r="11.9" pathLength="1"/>
          <g class="cds-core"><circle cx="13" cy="17" r="13.4"/><circle cx="13" cy="17" r="13.4"/></g>
          <defs><radialGradient id="cds-gloss" cx=".32" cy=".24" r=".85">
            <stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".22"/>
          </radialGradient></defs>
        </svg>
        <canvas class="cds-gl"></canvas>
      </button>
      <svg class="cds-alert" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="8"/><path d="M6.2 6.2l5.6 5.6M11.8 6.2l-5.6 5.6"/></svg>
      <span class="cds-more"><button type="button" class="cds-open" aria-expanded="false">
        ${I.branch}<span class="cds-branch"></span><span class="cds-status"></span>${I.chev}
      </button></span>
    </div>
    <button type="button" class="cds-cta cds-refresh" hidden>刷新</button>
    <button type="button" class="cds-cta cds-login" hidden>一键登录</button>
  </div>
</div>`;

  const $ = sel => host.querySelector(sel);
  const root = $('.cds'), entry = $('.cds-entry'), fold = $('.cds-fold'), more = $('.cds-open'), login = $('.cds-login');
  const mountHole = on.hole || window.mountCdsHole;            // 可选的黑洞渲染，见 cds-hole.js
  const glCanvas = $('.cds-gl'), hole = mountHole && mountHole(glCanvas);
  root.classList.toggle('gl', !!hole);
  if (on.look !== undefined ? on.look : hole) root.dataset.look = on.look || 'hole';
  const off = new AbortController();                           // destroy() 时一次性撤掉挂在 document 上的监听
  let holeTimer = 0, wasFolded;
  const hero = hole && mountHole($('.cds-mark canvas'));    // 面板里的大标记是同一个黑洞
  const paint = () => {
    if (!glCanvas.isConnected) return;                         // 组件已经被移走
    const color = getComputedStyle(glCanvas).color.match(/[\d.]+/g).slice(0, 3).map(n => n / 255);
    hole(color, folded ? 1 : 0);
    if (hero) hero(color, 1);
  };
  let s = null, label = '', loaded, folded = true, userFolded = false, open = false, timer = 0, all = false;

  const sync = () => {
    root.classList.toggle('x', !folded);
    root.classList.toggle('open', open);
    more.setAttribute('aria-expanded', open);
    more.tabIndex = folded ? -1 : 0;
    fold.title = folded ? `CDS，${label}。点击打开，按住可拖动` : '点击收起，按住可拖动';
    fold.setAttribute('aria-label', fold.title);
    if (hole) {                                                // 收起：等三根线绕成环之后盘才向外长；展开：盘立刻收回去
      clearTimeout(holeTimer);
      if (folded && wasFolded === false) holeTimer = setTimeout(paint, 620); else paint();
      wasFolded = folded;
    }
  };
  // 内容变了才换，并让新内容升上来。parts 里可以混着放文字和节点
  const set = (sel, ...parts) => {
    const el = $(sel), text = parts.map(p => p.textContent || p).join('');
    if (el.textContent === text) return false;
    el.replaceChildren(...parts);
    el.animate([{ opacity: 0, transform: 'translateY(.45em)' }, {}], { duration: 300, easing: 'cubic-bezier(.3,0,0,1)' });
    return true;
  };
  const code = sha => Object.assign(document.createElement('code'), { textContent: sha });
  const clock = () => {
    const sec = s && s.since && root.dataset.stage !== 'deployed' ? Math.max(0, (Date.now() - s.since) / 1000 | 0) : -1;
    $('.cds-time').textContent = sec < 0 ? '' : String(sec / 60 | 0).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  };
  const tick = setInterval(clock, 1000);

  // 拖动：按住 CDS 移动超过 5px 才算拖。位置按离得最近的那个角来记，窗口变大变小也不会跑出去
  let drag = null, dragged = false;
  const place = pos => {
    root.dataset.h = pos.h; root.dataset.v = pos.v;
    Object.assign(root.style, { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto', [pos.h]: pos.x + 'px', [pos.v]: pos.y + 'px' });
  };
  try { const saved = JSON.parse(localStorage.getItem('cds-pos')); if (saved) place(saved); } catch (e) {}
  fold.onpointerdown = e => { drag = { x: e.clientX, y: e.clientY }; fold.setPointerCapture(e.pointerId); };
  fold.onpointermove = e => {
    if (!drag || (!drag.pos && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5)) return;
    const fixed = getComputedStyle(root).position === 'fixed';
    const box = fixed ? { left: 0, top: 0, width: innerWidth, height: innerHeight } : root.offsetParent.getBoundingClientRect();
    const x = e.clientX - box.left, y = e.clientY - box.top, half = entry.offsetHeight / 2;
    const h = x < box.width / 2 ? 'left' : 'right', v = y < box.height / 2 ? 'top' : 'bottom';
    const edge = (d, max) => Math.round(Math.min(Math.max(d - half, 8), max - half * 2 - 8));
    place(drag.pos = { h, v, x: edge(h === 'left' ? x : box.width - x, box.width), y: edge(v === 'top' ? y : box.height - y, box.height) });
  };
  fold.onpointerup = fold.onpointercancel = () => {
    if (drag && drag.pos) { dragged = true; try { localStorage.setItem('cds-pos', JSON.stringify(drag.pos)); } catch (e) {} }
    drag = null;
  };

  fold.onclick = () => {                                       // CDS：像按钮一样按下去
    if (dragged) return dragged = false;                       // 刚拖完的这一下不算点击
    clearTimeout(timer);
    open = folded;                                             // 从圆环点开时直接带出面板；展开状态下点是全部收起
    folded = userFolded = !folded;
    entry.animate([{ scale: 1 }, { scale: .9, offset: .3 }, { scale: 1.04, offset: .7 }, { scale: 1 }], { duration: 380, easing: 'ease-out' });
    sync();
  };
  more.onclick = () => { open = !open; sync(); };              // 分支名那一段：开合面板
  document.addEventListener('pointerdown', e => { if (open && !root.contains(e.target)) { open = false; sync(); } }, { signal: off.signal });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && open) { open = false; sync(); } }, { signal: off.signal });

  const reload = () => on.reload ? on.reload() : location.reload();
  $('.cds-refresh').onclick = $('.cds-fresh').onclick = reload;
  login.onclick = async () => {
    login.disabled = true; login.textContent = '登录中…';
    const ok = await Promise.resolve().then(() => on.login && on.login()).then(() => true, () => false);
    login.disabled = false; login.textContent = ok ? '一键登录' : '登录失败，重试';
  };
  $('.cds-seg').onclick = e => { if (e.target.dataset.all !== undefined) { all = !!e.target.dataset.all; update(s); } };
  $('.cds-acts').onclick = e => {                               // 手动部署有后果：第一下只是变成确认，3 秒内再点才执行
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const reset = () => { delete b.dataset.sure; b.textContent = b.dataset.name; };
    if (b.dataset.sure) { reset(); on.action && on.action(b.dataset.act); }
    else { b.dataset.name = b.textContent; b.dataset.sure = 1; b.textContent = '再点一次确认'; setTimeout(() => b.dataset.sure && reset(), 3000); }
  };

  function update(next) {
    s = next;
    const t = s.target.sha, r = s.running.sha;
    if (loaded === undefined) loaded = r;                      // 页面打开时在跑的版本
    const confirmed = r === t;
    const completedUnverified = s.stage === 'deployed' && s.deploymentVersionUnverified && !confirmed;
    const confirming = s.stage === 'deployed' && !confirmed && !completedUnverified;
    const stage = confirming ? 'deploying' : s.stage;
    const stale = stage === 'deployed' && confirmed && r !== loaded;        // 新版本已经在跑，但眼前的页面还是旧的
    const first = !root.dataset.stage, changed = root.dataset.stage !== stage;
    const f = confirming ? .88 : STAGE[stage][1];
    label = stale ? '新版本已上线' : STAGE[stage][0];

    root.dataset.stage = stage;
    root.toggleAttribute('data-live', /ci_wait|building|deploying/.test(stage));
    root.style.setProperty('--f', f);
    $('.cds-branch').textContent = s.branch || s.project;
    set('.cds-status', label);

    set('.cds-head', label);
    set('.cds-sub', ...{
      pushed:       [code(t), ' 已推送，等 CI 接手'],
      ci_wait:      [code(t), ' 在排队等 CI'],
      building:     [code(t), ' 正在构建，预览仍是 ', code(r)],
      build_failed: [code(t), ' 没能上线，预览仍是 ', code(r)],
      deploying:    confirming ? [code(t), ' 已部署，正在确认它跑起来了'] : [code(t), ' 正在部署，预览仍是 ', code(r)],
      deployed:     completedUnverified ? [code(t), ' 已完成部署，运行版本待确认']
        : stale ? [code(t), ' 已在运行，这个页面还是旧的'] : [code(t), ' 正在运行，已是最新提交']
    }[stage]);
    clock();

    set('.cds-msg', s.target.msg || '');
    const rail = $('.cds-rail'), now = { pushed: 0, ci_wait: 0, building: 1, build_failed: 1, deploying: 2 }[stage];
    rail.hidden = confirmed;                                   // 没有在路上的提交，就不画这条轨道
    rail.classList.toggle('confirming', confirming);
    $('.cds-from').textContent = r;
    $('.cds-to').textContent = t;
    host.querySelectorAll('.cds-segs li').forEach((li, i) => {
      li.className = confirming || completedUnverified || i < now ? 'done' : i === now ? 'now' : '';
      if (i === 1) li.textContent = stage === 'build_failed' ? '构建失败' : '构建';
    });
    const ci = $('.cds-ci');
    ci.hidden = !s.ciUrl || !/building|build_failed/.test(stage);
    ci.href = s.ciUrl || '';
    $('.cds-fresh').hidden = $('.cds-refresh').hidden = !stale;

    const byBranch = !!s.branch && !all;
    const query = '?project=' + encodeURIComponent(s.project) + (byBranch ? '&branch=' + encodeURIComponent(s.branch) : '');
    $('.cds-monitor').href = s.links.monitor + query;
    $('.cds-report').href = s.links.report + query;
    $('.cds-proj').textContent = s.project;
    $('.cds-seg').hidden = !s.branch;
    host.querySelectorAll('.cds-seg button').forEach(b => b.setAttribute('aria-pressed', !!b.dataset.all === all));

    $('.cds-log').textContent = s.log || '暂无日志';
    login.hidden = !(s.onLoginPage && s.sessionValid);

    if (changed) {
      clearTimeout(timer);
      if (/pushed|build_failed|deployed/.test(stage)) userFolded = false;       // 新一轮、失败、完成：忘掉上次的手动收起
      folded = first ? stage === 'deployed' : userFolded;
      if (stage === 'deployed' && !first && !stale)                             // 完成且页面不旧：亮一会儿，再自己收成圆环
        timer = setTimeout(() => { if (!open) { folded = true; sync(); } }, 2600);
    }
    sync();
  }
  const destroy = () => { off.abort(); clearInterval(tick); clearTimeout(timer); clearTimeout(holeTimer); host.innerHTML = ''; };
  return { update, destroy };
}
