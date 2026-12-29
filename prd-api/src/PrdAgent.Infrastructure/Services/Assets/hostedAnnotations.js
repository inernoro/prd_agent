/* Hosted page annotation layer. No credentials, network writes or page layout mutations. */
(function () {
  'use strict';
  if (window.__mapAnnotationsV1 || window.parent === window) return;
  window.__mapAnnotationsV1 = true;
  // Mobile browsers may finish loading a covered frame before laying out the article.
  // Stop restoring as soon as the reader interacts, including when the new page is shorter.
  function restoreReadingPosition() {
    var script = document.querySelector('script[data-map-annotations][data-reading-top]');
    var readingTop = Number(script && script.getAttribute('data-reading-top'));
    if (!Number.isFinite(readingTop) || readingTop <= 0) return;
    var observer, timer, check, paints = 0;
    var events = ['pointerdown', 'wheel', 'keydown', 'pagehide'];
    function stop() {
      if (observer) observer.disconnect();
      clearTimeout(timer);
      cancelAnimationFrame(check);
      window.removeEventListener('resize', restore);
      events.forEach(function (name) { window.removeEventListener(name, stop, true); });
    }
    function restore() {
      // A zero-width iframe can temporarily scroll thousands of pixels, then snap
      // to zero when the browser calculates the real line breaks.
      if (!innerWidth || !innerHeight) return;
      if (Math.abs(scrollY - readingTop) >= 1) window.scrollTo({ top: readingTop, behavior: 'instant' });
      // A cached frame may ignore the first scroll without producing a resize.
      if (!check && (paints < 2 || Math.abs(scrollY - readingTop) < 1)) {
        check = requestAnimationFrame(function () {
          check = 0;
          paints++;
          if (innerWidth && innerHeight && Math.abs(scrollY - readingTop) < 1) stop();
          else restore();
        });
      }
    }
    window.addEventListener('resize', restore);
    events.forEach(function (name) { window.addEventListener(name, stop, true); });
    timer = setTimeout(stop, 2500);
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      observer = new ResizeObserver(restore);
      observer.observe(document.body);
    }
    restore();
  }
  var context = null, host = null, shadow = null, flowLayer = null, hover = null, reticle = null, frame = 0;
  var currentHover = null, pending = null, lastLocations = '', activeId = null;
  var records = new Map(), structureDirty = true, geometryDirty = true, hoverDirty = true, threadsKey = '';
  var viewportAnchors = false, wheelAck = 0;
  var pendingBoxes = [], pointer = null;
  var previewId = null, dismissedPreview = null, previewLast = '';
  var previewsHidden = false, revealedPreviews = new Set();
  var dismissedPreviews = new Set(), previewsLast = '';
  var paragraphIndices = new Map(), readingLast, paragraphsLast = '', markerStateDirty = true;
  var headerTints = [], headerTintsLast = '';
  var selectionFrame = 0, selectionLast = '';
  // 提问栏收起会让正文重新排版。只测量刚选中的 DOM Range，不能按相同文本另找一处。
  var editSerial = 0, editTarget = null, editPosition = '';
  function rememberTarget(range) {
    editTarget = { id: ++editSerial, range: range.cloneRange(), text: range.toString() };
    editPosition = '';
    return editSerial;
  }
  function publishEditPosition() {
    if (!editTarget || context.editId !== editTarget.id) return;
    var r = editTarget.range;
    var rect = r.commonAncestorContainer.isConnected && !r.collapsed && r.toString() === editTarget.text
      ? previewRect(r.getBoundingClientRect()) : null;
    var position = { editId: editTarget.id, rect: rect, width: innerWidth, height: innerHeight };
    var key = JSON.stringify(position);
    if (key !== editPosition) { editPosition = key; post('map-annotation-edit-position', position); }
  }
  var excluded = 'script,style,noscript,input,textarea,select,option,[contenteditable="true"]';
  function post(type, extra) {
    if (!context) return;
    window.parent.postMessage(Object.assign({ type: type, siteId: context.siteId, nonce: context.nonce }, extra || {}), '*');
  }
  // Published revisions use immutable storage directories, but represent the same logical page.
  function logicalPath(value) {
    return value.replace(/(\/web-hosting\/sites\/[^/]+)\/\.versions\/[^/]+(?=\/)/, '$1');
  }
  function path() {
    var url = new URL(location.protocol === 'about:' ? context.siteUrl : location.href);
    if (/\/\.map-review-[a-f0-9]{24}\.html$/.test(url.pathname)) url.pathname = new URL(context.siteUrl).pathname;
    url.searchParams.delete('v'); url.searchParams.delete('_map_bridge');
    return logicalPath(url.pathname) + url.search + (/^#\//.test(url.hash) ? url.hash : '');
  }
  function text(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }
  function fingerprint(el) {
    return (text(el) || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title')
      || el.getAttribute('src') || el.getAttribute('href') || ('<' + el.tagName.toLowerCase() + '>')).slice(0, 1000);
  }
  function selectable(el) {
    return el instanceof Element && el !== host && el !== document.body && el !== document.documentElement
      && !el.closest(excluded) && !el.closest('[data-map-annotation-layer]');
  }
  function selector(el) {
    var parts = [];
    while (el && el !== document.documentElement) {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        parts.unshift('#' + CSS.escape(el.id)); break;
      }
      var name = el.tagName.toLowerCase(), index = 1, prev = el.previousElementSibling;
      while (prev) { if (prev.tagName === el.tagName) index++; prev = prev.previousElementSibling; }
      parts.unshift(name + ':nth-of-type(' + index + ')'); el = el.parentElement;
    }
    return parts.join(' > ');
  }
  function baseAnchor(el) {
    return { kind: 'element', pagePath: path(), selector: selector(el), tagName: el.tagName.toLowerCase(),
      text: fingerprint(el), elementText: fingerprint(el), prefix: '', suffix: '', contentVersion: context.contentVersion || '' };
  }
  function selectedTextAnchor(el, range) {
    var anchor = baseAnchor(el);
    anchor.kind = 'text'; anchor.text = range.toString();
    var before = range.cloneRange(); before.selectNodeContents(el); before.setEnd(range.startContainer, range.startOffset);
    var after = range.cloneRange(); after.selectNodeContents(el); after.setStart(range.endContainer, range.endOffset);
    anchor.prefix = before.toString().slice(-100); anchor.suffix = after.toString().slice(0, 100);
    return anchor;
  }
  // 与 SiteTextChanges.Read 的片段顺序一致。选项和可编辑控件的文字也占序号，
  // 但不能作为改写目标。保留已有版本的片段下标，外层仍核对原文、总数和版本。
  var skippedFragments = 'script,style,template,noscript,textarea,title,iframe,xmp,noembed,noframes,plaintext,svg,math,[data-map-annotation-layer]';
  function editOccurrence(range, text) {
    var value = text.trim();
    if (!value || !range || !document.body || value.length > 8000) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var node, index = -1, total = 0;
    while ((node = walker.nextNode())) {
      var from = node.data.indexOf(value);
      if (from < 0 || !node.parentElement || node.parentElement.closest(skippedFragments) || node.data.trim().length > 8000) continue;
      while (from >= 0) {
        // 跨标签划词可能与节点后面另一个完整短语相同。起点和终点都在选区里才能命中。
        if (index < 0 && range.comparePoint(node, from) === 0 && range.comparePoint(node, from + value.length) === 0
          && !node.parentElement.closest(excluded)) index = total;
        total++;
        from = node.data.indexOf(value, from + 1);
      }
    }
    return index >= 0 ? { index: index, total: total } : undefined;
  }
  var choiceInputs = 'input[type=checkbox i],input[type=radio i]';
  var choiceContainer = 'fieldset,div,form,ul,ol,section,article,td,[role=group],[role=radiogroup]';
  function choiceOwner(input) {
    for (var parent = input.parentElement; parent; parent = parent.parentElement) {
      if (parent.matches(choiceContainer) && parent.querySelectorAll(choiceInputs).length >= 2) return parent;
    }
  }
  function choiceAt(target) {
    if (!context?.pickingText || !(target instanceof Element) || target.closest('[data-map-annotation-layer]')) return;
    var input = target.matches(choiceInputs) ? target : target.closest('label')?.control;
    var box = input?.matches(choiceInputs) ? choiceOwner(input) : target.matches(choiceContainer) ? target
      : target.matches('legend,h1,h2,h3,h4,h5,h6,strong') ? target.parentElement : null;
    if (!box || !selectable(box)) return;
    var items = Array.from(box.querySelectorAll(choiceInputs));
    if (items.length < 2 || items.length > 80 || !items.every(function (x) {
      return x.type === items[0].type && x.form === items[0].form && choiceOwner(x) === box;
    })) return;
    return { box: box, items: items };
  }
  // 只发回控件的可见标签和页面序号。禁止把 iframe 中的 HTML 或源坐标用于保存。
  function choiceHit(choice) {
    var all = Array.from(document.querySelectorAll(choiceInputs));
    return { first: all.indexOf(choice.items[0]), total: all.length, type: choice.items[0].type,
      labels: choice.items.map(function (input) {
        return (input.closest('label')?.textContent || input.labels?.[0]?.textContent || input.getAttribute('aria-label') || '')
          .trim().replace(/\s+/g, ' ').slice(0, 501);
      }) };
  }
  function editBlock(target) {
    var choice = choiceAt(target);
    if (choice) return choice.box;
    if (!selectable(target) || !context.pickingText) return target;
    return target.closest('p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote,figcaption') || target;
  }
  function clearSelectionCandidate() {
    if (!selectionLast) return;
    selectionLast = '';
    post('map-annotation-selection', { anchor: null });
  }
  // 三击时 Chromium 会把选区末端放到下一段的起点。取实际有字的首尾位置，
  // 使几何、同文序号和段落判断都不受尾部换行或缩进影响，跨段仍不得合并。
  function trimRange(range) {
    var root = range.commonAncestorContainer;
    // 同段原生 Range 保留原容器，换版或替换了子节点时浏览器会自动让定位失效。
    if (root.nodeType === Node.TEXT_NODE || root.matches?.('p,h1,h2,h3,h4,h5,h6,td,th,pre,figcaption')) return range;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node = walker.nextNode();
    var trimmed = null;
    while (node) {
      if (range.intersectsNode(node)) {
        var start = node === range.startContainer ? range.startOffset : 0;
        var end = node === range.endContainer ? range.endOffset : node.length;
        var raw = node.data.slice(start, end);
        if (raw.trim()) {
          if (!trimmed) {
            trimmed = document.createRange();
            trimmed.setStart(node, start + raw.length - raw.trimStart().length);
          }
          trimmed.setEnd(node, start + raw.trimEnd().length);
        }
      } else if (trimmed) break;
      node = walker.nextNode();
    }
    return trimmed || range;
  }
  function updateSelectionCandidate() {
    selectionFrame = 0;
    var selection = window.getSelection();
    if (!context?.suggestSelection || context.enabled || context.pending || !selection || selection.isCollapsed || selection.rangeCount !== 1)
      return clearSelectionCandidate();
    var range = trimRange(selection.getRangeAt(0)), value = range.toString();
    if (value.trim().length < (context.canRewrite ? 1 : 2) || value.length > (context.canRewrite ? 8000 : 1000)) return clearSelectionCandidate();
    var common = range.commonAncestorContainer;
    var el = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
    var paragraph = el?.closest('p');
    if (context.canRewrite && !paragraph && common.nodeType === Node.TEXT_NODE)
      paragraph = el.closest('li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote,figcaption') || el;
    if (!selectable(paragraph)) return clearSelectionCandidate();
    var rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > innerHeight) return clearSelectionCandidate();
    var candidate = { anchor: selectedTextAnchor(paragraph, range), rect: previewRect(rect) };
    if (context.canRewrite) {
      candidate.occurrence = editOccurrence(range, value);
      if (value.length > 1000) {
        if (!candidate.occurrence) return clearSelectionCandidate();
        candidate.editText = value;
        candidate.anchor.text = value.slice(0, 1000);
      }
    }
    var key = JSON.stringify(candidate);
    if (key !== selectionLast) {
      selectionLast = key;
      if (candidate.occurrence) candidate.editId = rememberTarget(range);
      post('map-annotation-selection', candidate);
    }
  }
  function textRange(el, anchor) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: function (node) {
      return node.parentElement && !node.parentElement.closest(excluded) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    } });
    var nodes = [], full = '', node;
    while ((node = walker.nextNode())) { nodes.push({ node: node, start: full.length }); full += node.textContent; }
    var matches = [], start = full.indexOf(anchor.text);
    while (start >= 0) {
      if ((!anchor.prefix || full.slice(0, start).endsWith(anchor.prefix))
        && (!anchor.suffix || full.slice(start + anchor.text.length).startsWith(anchor.suffix))) matches.push(start);
      start = full.indexOf(anchor.text, start + 1);
    }
    if (matches.length !== 1) return null;
    var from = matches[0], to = from + anchor.text.length, range = document.createRange();
    var first = nodes.find(function (n) { return n.start + n.node.length > from; });
    var last = nodes.find(function (n) { return n.start + n.node.length >= to; });
    if (!first || !last) return null;
    range.setStart(first.node, from - first.start); range.setEnd(last.node, to - last.start);
    return range;
  }
  function resolve(anchor) {
    if (!anchor || logicalPath(anchor.pagePath) !== path()) return null;
    var el;
    try { el = document.querySelector(anchor.selector); } catch (_) { return null; }
    function valid(candidate) {
      if (!selectable(candidate) || candidate.tagName.toLowerCase() !== anchor.tagName) return null;
      if (anchor.kind === 'text') { var range = textRange(candidate, anchor); return range ? { el: candidate, range: range } : null; }
      // IDs survive copy edits. Positional selectors require a matching fingerprint.
      return (anchor.selector.indexOf('#') === 0 && anchor.selector.indexOf(' > ') < 0)
        || (anchor.elementText && fingerprint(candidate) === anchor.elementText) ? { el: candidate } : null;
    }
    var found = el && valid(el);
    var stableId = anchor.selector.indexOf('#') === 0 && anchor.selector.indexOf(' > ') < 0;
    var sameVersion = !anchor.contentVersion || anchor.contentVersion === (context.contentVersion || '');
    if (found && (stableId || sameVersion)) return found;
    var candidates = [];
    // Unique semantic match only; repeated or empty elements are never guessed.
    if (!/^[a-z][a-z0-9-]*$/.test(anchor.tagName)) return null;
    document.querySelectorAll(anchor.tagName).forEach(function (candidate) {
      var match = valid(candidate);
      if (match && (anchor.kind === 'text' || fingerprint(candidate) === anchor.elementText)) candidates.push(match);
    });
    return candidates.length === 1 ? candidates[0] : null;
  }
  function mount() {
    if (!document.body) return;
    if (host) { if (!host.isConnected) document.body.appendChild(host); return; }
    host = document.createElement('div'); host.setAttribute('data-map-annotation-layer', '');
    host.style.cssText = 'all:initial;position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483646;';
    shadow = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = ':host{all:initial}*{box-sizing:border-box}'
      + '.outline,.highlight{z-index:0;position:absolute;pointer-events:none;border-radius:3px}'
      + '.outline{border:1px solid #ad6a2359}'
      + '.rewrite-reticle{pointer-events:none;position:fixed;z-index:9;width:17px;height:17px;border:2px solid #a15b08;border-radius:50%;background:#ffefc9bb;box-shadow:0 0 0 1px white}'
      + '.rewrite-reticle:before,.rewrite-reticle:after{content:"";position:absolute;top:6px;left:-4px;width:21px;height:1px;background:#713700}'
      + '.rewrite-reticle:after{transform:rotate(90deg)}'
      + '.highlight{background:#efb24b30;border-bottom:1px solid #b6690b}'
      + '.outline.active,.highlight.active{border:1px solid #a15b08;background:#efb24b4d}'
      + '.pin{z-index:2;position:absolute;pointer-events:auto;width:25px;height:25px;border-radius:50%;border:2px solid #fff;background:#f3d08a;color:#392509;font:650 12px/1 system-ui;box-shadow:0 1px 4px #0002;cursor:pointer}'
      + '.pin.active{background:#262526;color:#fff}.pin:focus-visible{outline:2px solid #2563eb}'
      + ':host([data-dual-column]){--mark:#f0aa2833;--mark-selected:#f0aa2870;--mark-line:#d29312;--mark-ring:#a06400;--pin:#fbe1a6;--pin-ink:#5a3a00;--pin-selected:#1b1c1f;--pin-selected-ink:#fff;--paper:#fff;--deemphasis:#181a1f2b}'
      + ':host([data-dual-column][data-dark-paper]){--mark:#f5b94226;--mark-selected:#f5b94254;--mark-line:#dda232;--mark-ring:#f4c35c;--pin:#4b3a16;--pin-ink:#fbde9e;--pin-selected:#f4c35c;--pin-selected-ink:#1a1305;--paper:#17181b;--deemphasis:#ffffff29}'
      + ':host([data-dual-column]) [data-pen]{--mark:hsl(var(--pen) 73% 49%/.16);--mark-selected:hsl(var(--pen) 73% 49%/.28);--mark-line:hsl(var(--pen) 68% 34%);--mark-ring:hsl(var(--pen) 68% 31%);--pin:hsl(var(--pen) 78% 88%);--pin-ink:hsl(var(--pen) 73% 20%);--pin-selected:var(--mark-ring)}'
      + ':host([data-dual-column][data-dark-paper]) [data-pen]{--mark:hsl(var(--pen) 80% 72%/.14);--mark-selected:hsl(var(--pen) 80% 72%/.27);--mark-line:hsl(var(--pen) 80% 70%);--mark-ring:hsl(var(--pen) 88% 78%);--pin:hsl(var(--pen) 52% 24%);--pin-ink:hsl(var(--pen) 89% 90%);--pin-selected:var(--mark-ring);--pin-selected-ink:#15171a}'
      + ':host([data-dual-column]) .outline:not(.hover){border:1px solid var(--mark-line);background:var(--mark)}'
      + ':host([data-dual-column]) .highlight{border:0;background:var(--mark);box-shadow:inset 0 -1.5px var(--mark-line);border-radius:2px}'
      + ':host([data-dual-column]) .highlight.active,:host([data-dual-column]) .outline.active{background:var(--mark-selected);box-shadow:0 0 0 1.5px var(--mark-ring);border:0}'
      + ':host([data-dual-column]) .highlight.first.active{box-shadow:-1.5px 0 var(--mark-ring),0 -1.5px var(--mark-ring),0 1.5px var(--mark-ring)}'
      + ':host([data-dual-column]) .highlight.middle.active{box-shadow:0 -1.5px var(--mark-ring),0 1.5px var(--mark-ring)}'
      + ':host([data-dual-column]) .highlight.last.active{box-shadow:1.5px 0 var(--mark-ring),0 -1.5px var(--mark-ring),0 1.5px var(--mark-ring)}'
      + ':host([data-dual-column]) .highlight.dim,:host([data-dual-column]) .outline.dim{background:transparent;box-shadow:inset 0 -1px var(--deemphasis);border:0}'
      + ':host([data-dual-column]) .pending-mark{position:absolute;pointer-events:none;border-radius:2px;background:#2a5bd71a;box-shadow:inset 0 -1.5px #2a5bd7}'
      + ':host([data-dual-column][data-dark-paper]) .pending-mark{background:#86a8ff24;box-shadow:inset 0 -1.5px #86a8ff}'
      + ':host([data-dual-column]) .pin{display:grid;place-items:center;padding:0;border:0;box-shadow:none;border-radius:20px;background:var(--pin);color:var(--pin-ink);font:600 11px/1 Inter,system-ui,sans-serif;font-variant-numeric:tabular-nums}'
      + ':host([data-dual-column]) .pin.active{background:var(--pin-selected);color:var(--pin-selected-ink);box-shadow:0 0 0 2px var(--paper)}'
      + ':host([data-dual-column]) .pin[hidden]{display:none}'
      + '@media(max-width:767px){:host([data-dual-column]) .pin{font-size:12px}:host([data-dual-column]) .pin::after{position:absolute;content:"";inset:-9px -3px}}'
      + '.hover{border:1px dashed #ad6a23;background:#efb24b1a}';
    shadow.appendChild(style);
    flowLayer = document.createElement('div');
    flowLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    shadow.appendChild(flowLayer); document.body.appendChild(host);
    reticle = document.createElement('div'); reticle.className = 'rewrite-reticle'; reticle.hidden = true; shadow.appendChild(reticle);
    hover = document.createElement('div'); hover.className = 'outline hover'; hover.hidden = true; flowLayer.appendChild(hover);
  }
  function mountMark(mark, viewportPositioned) {
    var parent = viewportPositioned ? shadow : flowLayer;
    if (mark.parentNode !== parent) parent.appendChild(mark);
  }
  function place(box, rect, origin) {
    box.style.transform = 'translate(' + (rect.left - origin.left) + 'px,' + (rect.top - origin.top) + 'px)';
    box.style.left = '0'; box.style.top = '0';
    box.style.width = rect.width + 'px'; box.style.height = rect.height + 'px';
  }
  function closedSections(node) {
    var sections = [];
    for (var details = node.parentElement?.closest('details:not([open])'); details;
      details = details.parentElement?.closest('details:not([open])')) {
      var summary = Array.from(details.children).find(function (child) { return child.tagName === 'SUMMARY'; });
      if (!summary?.contains(node)) sections.push(details);
    }
    return sections;
  }
  function canPaintAnchor(node) {
    if (closedSections(node).length) return false;
    var style = getComputedStyle(node);
    return style.visibility === 'visible' && (style.display === 'contents'
      || node.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false);
  }
  function scrollToAnchor(found) {
    if (context.dualColumn) closedSections(found.el).reverse().forEach(function (section) { section.open = true; });
    var behavior = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'instant' : 'smooth';
    if (!context.dualColumn || nestedScroller(found.el)) {
      found.el.scrollIntoView({ block: 'center', behavior: behavior });
      return;
    }
    var rect = found.range?.getClientRects()[0] || found.el.getBoundingClientRect();
    var top = Math.max(0, scrollY + rect.top - innerHeight * .32);
    if (Math.abs(top - scrollY) > 1) window.scrollTo({ top: top, behavior: behavior });
  }
  // 修改后原来的选区已失效。只定位到完整匹配且唯一的正文节点，不创建批注或更改原文。
  function revealEditedText(value) {
    if (!document.body || typeof value !== 'string' || !value.trim() || value.length > 8000) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var node, target;
    while ((node = walker.nextNode())) {
      if (node.data.trim() !== value.trim() || !selectable(node.parentElement)) continue;
      if (target) return;
      target = node.parentElement;
    }
    if (!target) return;
    scrollToAnchor({ el: target });
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      target.animate?.([{ backgroundColor: '#efb24b55' }, { backgroundColor: '#efb24b00' }], { duration: 1500 });
    }
  }
  function nestedScroller(el) {
    for (var parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return true;
    }
    return false;
  }
  function activate(record, type) {
    activeId = previewId = record.thread.id;
    revealedPreviews.add(activeId); dismissedPreview = null; dismissedPreviews.delete(activeId); previewLast = ''; previewsLast = '';
    markerStateDirty = true;
    post(type || (context.displayMode === 'bubble' ? 'map-annotation-preview-select' : 'map-annotation-activate'), { id: activeId });
    schedule(false);
  }
  function setPen(node, hue) {
    var colored = Number.isInteger(hue) && hue >= 0 && hue < 360;
    node.toggleAttribute('data-pen', colored);
    if (colored) node.style.setProperty('--pen', String(hue));
    else node.style.removeProperty('--pen');
  }
  function reconcile() {
    var keep = new Set();
    (context.threads || []).forEach(function (thread, index) {
      if (!thread.anchor || logicalPath(thread.anchor.pagePath) !== path()) return;
      keep.add(thread.id);
      var record = records.get(thread.id);
      if (!record) {
        var pin = document.createElement('button'); pin.type = 'button'; pin.setAttribute('data-mark', '');
        pin.onclick = function (event) {
          event.stopPropagation();
          activate(record);
        };
        flowLayer.appendChild(pin);
        record = { boxes: [], pin: pin }; records.set(thread.id, record);
      }
      record.thread = thread; record.index = index; record.found = resolve(thread.anchor);
      setPen(record.pin, thread.penHue);
      record.boxes.forEach(function (box) { setPen(box, thread.penHue); });
      record.pin.textContent = String(index + 1);
      record.pin.setAttribute('aria-label', '打开批注 ' + (index + 1));
    });
    records.forEach(function (record, id) {
      if (!keep.has(id)) { record.pin.remove(); record.boxes.forEach(function (box) { box.remove(); }); records.delete(id); }
    });
    reconcileParagraphs();
    structureDirty = false;
  }
  function reconcileParagraphs() {
    paragraphIndices.clear();
    if (!context.dualColumn) return;
    var content = document.querySelector('main,article,[role="main"]') || document.body;
    var wanted = new Set();
    records.forEach(function (record) {
      record.paragraph = record.found?.el.closest('p');
      if (record.paragraph) wanted.add(record.paragraph);
    });
    if (!wanted.size) return;
    // Indices identify groups in the discussion, with no labels in the document gutter.
    content.querySelectorAll('p').forEach(function (el, index) {
      if (wanted.has(el) && selectable(el)) paragraphIndices.set(el, index + 1);
    });
  }
  function hidePreview() {
    if (previewLast) post('map-annotation-preview-hide');
    previewLast = '';
  }
  function hidePreviews() {
    hidePreview();
    if (previewsLast) post('map-annotation-previews', { items: [] });
    previewsLast = '';
  }
  function previewRect(rect) { return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }; }
  function viewportGeometry(record, key) {
    if (!record.geometry) return null;
    var rect = record.geometry[key];
    if (!rect) return null;
    var left = rect.left - (scrollX - record.geometry.x), top = rect.top - (scrollY - record.geometry.y);
    return { left: left, top: top, width: rect.width, height: rect.height, right: left + rect.width, bottom: top + rect.height };
  }
  function surroundingGeometry() {
    // Sample the viewport, never scan the full document on scroll. Work is independent
    // of article length and preview text remains entirely in the trusted host.
    var boxes = [], seen = new Set(), anchors = new Set();
    if (!document.elementFromPoint) return boxes;
    records.forEach(function (record) { if (record.found) anchors.add(record.found.el); });
    for (var row = 0; row < 8; row++) for (var column = 0; column < 6; column++) {
      var target = document.elementFromPoint((column + 0.5) * innerWidth / 6, (row + 0.5) * innerHeight / 8);
      var element = target && target.closest('h1,h2,h3,h4,p,li,button,a,img,input,pre,table,blockquote');
      if (!element || element === host || host.contains(element) || anchors.has(element) || seen.has(element)) continue;
      seen.add(element);
      var rect = element.getBoundingClientRect();
      if (rect.width && rect.height) boxes.push(previewRect(rect));
    }
    return boxes;
  }
  function publishPreview(force, topInset) {
    var show = context.displayMode === 'bubble' && !context.enabled && !context.pending && (!previewsHidden || revealedPreviews.size);
    if (!show && !context.dualColumn) { hidePreviews(); return; }
    var items = [], markers = [];
    if (show) records.forEach(function (item) {
      if (!item.found || !item.found.el.isConnected) return;
      if (context.dualColumn && item.thread.isResolved && item.thread.id !== activeId) return;
      var pin = viewportGeometry(item, 'pin');
      if (pin && pin.bottom > (item.viewportPositioned ? 0 : topInset) && pin.top < innerHeight) markers.push(previewRect(pin));
      if (dismissedPreviews.has(item.thread.id) || (previewsHidden && !revealedPreviews.has(item.thread.id))) return;
      var rect = viewportGeometry(item, 'anchor');
      // Let the open card follow its anchor out past the top of the clipped rail.
      var topLimit = context.dualColumn && item.thread.id === activeId ? -Math.max(innerHeight, 720)
        : item.viewportPositioned ? 0 : topInset;
      if (rect && rect.width && rect.height && rect.bottom > topLimit && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth)
        items.push({ id: item.thread.id, rect: previewRect(rect), obstacles: [], viewportPositioned: item.viewportPositioned });
    });
    var surrounding = items.length ? surroundingGeometry() : [];
    var documentScroll = context.dualColumn ? { top: Math.max(0, scrollY), max: Math.max(0, (document.scrollingElement?.scrollHeight || 0) - innerHeight),
      predict: !viewportAnchors && !pendingViewportPositioned, ack: wheelAck } : undefined;
    var itemsKey = JSON.stringify([items, surrounding, markers, documentScroll, topInset]);
    if (force || itemsKey !== previewsLast) {
      previewsLast = itemsKey;
      post('map-annotation-previews', { items: items, obstacles: surrounding, markers: markers, documentScroll: documentScroll, topInset: topInset });
    }
    var record = records.get(previewId || activeId) || (items.length ? records.get(items[0].id) : null);
    if (record) previewId = record.thread.id;
    if (!record || !items.some(function (item) { return item.id === record.thread.id; }) || dismissedPreview === record.thread.id) { hidePreview(); return; }
    var rect = previewRect(viewportGeometry(record, 'anchor')), key = record.thread.id + JSON.stringify(rect);
    if (!force && key === previewLast) return;
    previewLast = key;
    post('map-annotation-preview', { id: record.thread.id, rect: rect, obstacles: surrounding });
  }
  function viewportPositioned(el) {
    for (var node = el; node && node !== document.documentElement; node = node.parentElement) {
      var position = getComputedStyle(node).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  }
  function readTopInset() {
    if (!context.dualColumn || !document.elementsFromPoint) return 0;
    var seen = new Set(), inset = 0;
    // Only the viewport's top edge is sampled. Narrow sidebars and full-height
    // positioned app shells do not occlude the document's reading area.
    [.2, .5, .8].forEach(function (column) {
      document.elementsFromPoint(innerWidth * column, 1).forEach(function (hit) {
        for (var node = hit; node && node !== document.body && node !== document.documentElement && !seen.has(node); node = node.parentElement) {
          seen.add(node);
          if (node === host) continue;
          var position = getComputedStyle(node).position;
          if (position !== 'sticky' && position !== 'fixed') continue;
          var rect = node.getBoundingClientRect();
          if (rect.left <= innerWidth * .05 && rect.right >= innerWidth * .95 && rect.top <= 1 && rect.bottom > 0 && rect.height <= innerHeight / 2)
            inset = Math.max(inset, rect.bottom);
        }
      });
    });
    return inset;
  }
  function readPaper() {
    for (var node of [document.body, document.documentElement]) {
      var color = readRgb(getComputedStyle(node).backgroundColor);
      if (color) return color;
    }
    return [255, 255, 255];
  }
  function readRgb(value) {
    var match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([.\d]+)\s*)?\)$/.exec(value);
    if (!match || (match[4] && Number(match[4]) < .2)) return null;
    var rgb = match.slice(1, 4).map(Number);
    return rgb.every(function (part) { return part <= 255; }) ? rgb : null;
  }
  function layoutHeaderTints() {
    headerTints = Array.from(document.querySelectorAll('header,[role="banner"]')).slice(0, 8).flatMap(function (header) {
      var rect = header.getBoundingClientRect();
      if (rect.width < innerWidth * .7 || rect.height < 36 || viewportPositioned(header)) return [];
      var style = getComputedStyle(header), linear = style.backgroundImage.lastIndexOf('linear-gradient(');
      var gradient = linear >= 0 ? style.backgroundImage.slice(linear) : style.backgroundImage;
      var colors = (gradient.match(/rgba?\([^)]*\)/g) || []).map(readRgb).filter(Boolean);
      var color = readRgb(style.backgroundColor);
      if (!colors.length && color) colors.push(color);
      return colors.length ? [{ top: rect.top + scrollY, bottom: rect.bottom + scrollY, colors: [colors[0], colors.at(-1)] }] : [];
    });
  }
  function publishHeaderTints() {
    var visible = headerTints.find(function (item) { return item.top <= scrollY + 3 && item.bottom > scrollY + 3; });
    var colors = visible ? visible.colors : null, key = JSON.stringify(colors);
    if (key !== headerTintsLast) { headerTintsLast = key; post('map-annotation-header-tints', { colors: colors }); }
  }
  function layoutParagraphs() {
    if (!context.dualColumn) return;
    var right = 0, items = [];
    paragraphIndices.forEach(function (_, element) { right = Math.max(right, element.getBoundingClientRect().right); });
    records.forEach(function (record) {
      var paragraph = paragraphIndices.get(record.paragraph);
      if (paragraph) items.push({ id: record.thread.id, group: 'p:' + paragraph, paragraph: paragraph });
      if (!paragraph && record.found) right = Math.max(right, record.found.el.getBoundingClientRect().right);
    });
    var paper = readPaper();
    host.toggleAttribute('data-dark-paper', .2126 * paper[0] + .7152 * paper[1] + .0722 * paper[2] < 100);
    var state = { items: items, contentRight: Math.round(right), paper: paper };
    var key = JSON.stringify(state);
    if (key !== paragraphsLast) { paragraphsLast = key; post('map-annotation-paragraphs', state); }
  }
  function publishReadingPosition(topInset) {
    if (!context.dualColumn) return;
    var nearest = null, distance = Infinity;
    records.forEach(function (record) {
      if (record.thread.isResolved) return;
      var box = viewportGeometry(record, 'anchor');
      var visibleTop = record.viewportPositioned ? 0 : topInset;
      if (!box || box.bottom <= visibleTop || box.top >= innerHeight) return;
      var current = Math.abs((Math.max(box.top, visibleTop) + box.bottom) / 2 - (topInset + (innerHeight - topInset) * .35));
      if (current < distance) { distance = current; nearest = record; }
    });
    var id = nearest ? nearest.thread.id : null;
    if (id === readingLast) return;
    readingLast = id;
    post('map-annotation-reading', { id: id });
  }
  function reviewPin(last, range, occupied, lines) {
    var size = innerWidth < 768 ? 22 : 18, step = size + 3;
    var right = Math.max(2, Math.min(innerWidth, document.documentElement.scrollWidth - scrollX) - size - 2);
    var left = Math.max(2, Math.min(right, last.right + (range ? 4 : -size / 2)));
    var minTop = 2 - scrollY;
    var top = Math.max(minTop, range ? last.top + (last.height - size) / 2 : last.top - size / 2);
    function placePin(x, y, avoidText) {
      if (occupied.some(function (pin) { return Math.abs(pin.top - y) < size + 1 && Math.abs(pin.left - x) < size + 1; })) return null;
      if (avoidText && lines.some(function (box) { return box.left < x + size && box.right > x && box.top < y + size && box.bottom > y; })) return null;
      var pin = { left: x, top: y, width: size, height: size };
      occupied.push(pin);
      return pin;
    }
    function searchRow(y, avoidText) {
      for (var offset = 0; left - offset >= 2 || (range && left + offset <= right); offset += step) {
        var before = left - offset >= 2 ? placePin(left - offset, y, avoidText) : null;
        if (before) return before;
        var after = range && offset && left + offset <= right ? placePin(left + offset, y, avoidText) : null;
        if (after) return after;
      }
      return null;
    }
    // No inline space is reserved in an author's document. Recheck the text on
    // every alternate row, including the line immediately above the selection.
    var above = Math.max(minTop, last.top - size);
    var placed = placePin(left, top, range) || (range && above < top ? placePin(left, above, true) : null);
    if (placed) return placed;
    for (var row = 0; row < 10; row++) {
      var y = (range && row ? above : top) - row * step;
      if (y >= minTop) placed = searchRow(y, range);
      if (!placed && range && row) placed = searchRow(top + row * step, true);
      if (placed) return placed;
    }
    // In dense passages, extend below the anchor so every numbered target can be opened.
    for (var collisionRow = 0; !placed; collisionRow++) placed = searchRow(top + collisionRow * step, false);
    return placed;
  }
  var pendingViewportPositioned = false;
  function paint() {
    frame = 0;
    if (!context) return;
    mount(); if (!shadow) return;
    host.style.display = context.displayMode === 'hidden' && !context.enabled ? 'none' : 'block';
    host.setAttribute('data-display-mode', context.displayMode || 'bubble');
    host.toggleAttribute('data-dual-column', !!context.dualColumn);
    if (structureDirty) { reconcile(); geometryDirty = true; }
    publishEditPosition();
    // Read all geometry before writing. On ordinary document scroll the absolute layer
    // moves with the page natively; no DOM lookup, layout read or marker update is needed.
    var origin = host.getBoundingClientRect(), topInset = readTopInset(), updates = [], missing = [], pinCounts = new Map(), occupiedPins = [];
    if (geometryDirty) {
      viewportAnchors = false;
      var textLines = new Map();
      records.forEach(function (record) {
        var found = record.found;
        record.viewportPositioned = !!found && viewportPositioned(found.el);
        if (record.viewportPositioned) viewportAnchors = true;
        if (!found || !found.el.isConnected) { missing.push(record.thread.id); updates.push({ record: record, rects: [] }); return; }
        // Range geometry may still be non-empty inside collapsed details.
        // Keep the anchor for discussion, but never paint it over unrelated text.
        if (!canPaintAnchor(found.el)) { updates.push({ record: record, rects: [] }); return; }
        var rect = found.range ? found.range.getBoundingClientRect() : found.el.getBoundingClientRect();
        if (!rect.width || !rect.height) { missing.push(record.thread.id); updates.push({ record: record, rects: [] }); return; }
        var count = pinCounts.get(found.el) || 0; pinCounts.set(found.el, count + 1);
        var rects = found.range ? Array.from(found.range.getClientRects()).filter(function (box) { return box.width && box.height; }) : [rect];
        var lines = [];
        if (context.dualColumn && found.range) {
          var paragraph = record.paragraph || found.el;
          if (!textLines.has(paragraph)) {
            var contents = document.createRange();
            contents.selectNodeContents(paragraph);
            textLines.set(paragraph, Array.from(contents.getClientRects()));
          }
          lines = textLines.get(paragraph);
        }
        var pin = context.dualColumn ? reviewPin(rects.at(-1) || rect, !!found.range, occupiedPins, lines) :
          { left: Math.max(-scrollX, Math.min(rect.right - 12 - count * 28, document.documentElement.scrollWidth - scrollX - 27)),
            top: Math.max(record.viewportPositioned ? 2 : -scrollY + 2, rect.top - 12), width: 25, height: 25 };
        updates.push({ record: record, anchor: previewRect(rect), rects: rects, pin: pin });
      });
    }
    var pendingRects = [];
    if (geometryDirty) {
      pendingViewportPositioned = false;
      if (pending) {
        var selected = resolve(pending);
        if (selected && canPaintAnchor(selected.el)) {
          pendingRects = context.dualColumn && selected.range ? Array.from(selected.range.getClientRects()) : [selected.el.getBoundingClientRect()];
          pendingViewportPositioned = viewportPositioned(selected.el);
        }
      }
    }
    if (hoverDirty && context.enabled && pointer) {
      var target = document.elementFromPoint ? document.elementFromPoint(pointer.x, pointer.y) : currentHover;
      currentHover = selectable(target) || choiceAt(target) ? editBlock(target) : null;
    }
    var hoverRect = currentHover && context.enabled && currentHover.isConnected ? currentHover.getBoundingClientRect() : null;
    var hoverViewportPositioned = !!hoverRect && viewportPositioned(currentHover);
    // The absolute marks keep following the native document scroll. Translate only
    // the clip edge into the mark layer's coordinates instead of moving the marks.
    flowLayer.style.clipPath = topInset ? 'inset(' + (topInset - origin.top) + 'px -' + (innerWidth * 2 + Math.abs(origin.left))
      + 'px -' + (innerHeight * 2 + Math.abs(origin.top)) + 'px)' : '';
    updates.forEach(function (update) {
      var record = update.record;
      record.located = !!update.pin;
      record.geometry = update.pin ? { anchor: update.anchor, pin: update.pin, rects: update.rects.map(previewRect), x: scrollX, y: scrollY } : null;
      if (update.pin) { mountMark(record.pin, record.viewportPositioned); place(record.pin, update.pin, origin); }
      while (record.boxes.length > update.rects.length) record.boxes.pop().remove();
      update.rects.forEach(function (rect, index) {
        var box = record.boxes[index];
        if (!box) {
          box = document.createElement('div'); box.setAttribute('data-mark', ''); setPen(box, record.thread.penHue);
          record.boxes.push(box);
        }
        mountMark(box, record.viewportPositioned);
        box.className = record.found.range ? 'highlight' : 'outline';
        if (record.found.range && update.rects.length > 1) box.classList.add(index === 0 ? 'first' : index === update.rects.length - 1 ? 'last' : 'middle');
        place(box, rect, origin);
      });
    });
    if (geometryDirty || markerStateDirty) {
      var selectedRecord = records.get(activeId), paintedBoxes = new Set();
      function paintRecord(record) {
        var selected = record.thread.id === activeId, resolved = context.dualColumn && record.thread.isResolved;
        var visible = record.located && (!resolved || selected);
        if (record.pin.hidden === visible) record.pin.hidden = !visible;
        var pinClass = 'pin' + (selected ? ' active' : '');
        if (record.pin.className !== pinClass) record.pin.className = pinClass;
        var muted = context.dualColumn && (resolved || (previewsHidden && !selected && !revealedPreviews.has(record.thread.id)));
        record.boxes.forEach(function (box) {
          var key = box.style.transform + ':' + box.style.width + ':' + box.style.height + ':' + (record.found?.range ? 'range' : 'element');
          box.hidden = !visible || (context.dualColumn && paintedBoxes.has(key));
          if (!box.hidden && context.dualColumn) paintedBoxes.add(key);
          box.classList.toggle('active', selected);
          box.classList.toggle('dim', !!muted);
        });
      }
      if (selectedRecord) paintRecord(selectedRecord);
      records.forEach(function (record) { if (record !== selectedRecord) paintRecord(record); });
    }
    if (geometryDirty) {
      layoutParagraphs();
      if (context.dualColumn) layoutHeaderTints();
      while (pendingBoxes.length > pendingRects.length) pendingBoxes.pop().remove();
      pendingRects.forEach(function (rect, index) {
        var box = pendingBoxes[index];
        if (!box) { box = document.createElement('div'); pendingBoxes.push(box); }
        mountMark(box, pendingViewportPositioned);
        box.className = context.dualColumn ? 'pending-mark' : 'outline';
        place(box, rect, origin);
      });
      var serialized = JSON.stringify(missing.sort());
      if (serialized !== lastLocations) { lastLocations = serialized; post('map-annotation-locations', { missingIds: missing }); }
    }
    reticle.hidden = !(context.pickingText && hoverRect && pointer);
    if (!reticle.hidden) { reticle.style.left = pointer.x + 12 + 'px'; reticle.style.top = pointer.y + 12 + 'px'; }
    hover.hidden = !hoverRect; if (hoverRect) { mountMark(hover, hoverViewportPositioned); place(hover, hoverRect, origin); }
    if (context.dualColumn) publishHeaderTints();
    publishReadingPosition(topInset);
    publishPreview(geometryDirty, topInset);
    geometryDirty = false; hoverDirty = false; markerStateDirty = false;
  }
  function schedule(geometry) {
    if (geometry !== false) geometryDirty = true;
    if (!frame) frame = requestAnimationFrame(paint);
  }
  function followDocumentScroll() {
    if (context.enabled) hoverDirty = true;
    if (pendingViewportPositioned || viewportAnchors) { schedule(); return; }
    if (context.dualColumn && !geometryDirty && !context.enabled) {
      // Let the host move its existing rail before rebuilding the visible
      // geometry. This is only valid for anchors that scroll with the document.
      post('map-annotation-scroll', { top: Math.max(0, scrollY), ack: wheelAck });
      schedule(false);
    } else if (context.enabled || context.displayMode === 'bubble' || context.dualColumn) schedule(false);
  }
  function invalidate() { structureDirty = true; schedule(); }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== window.parent || !data || typeof data !== 'object') return;
    if (data.type === 'map-annotation-init') {
      if (typeof data.nonce !== 'string' || data.nonce.length > 100 || !data.nonce || typeof data.siteId !== 'string' || !data.siteId) return;
      try { new URL(data.siteUrl); } catch (_) { return; }
      // The first validated handshake also covers cached documents whose load
      // event ran before the parent could attach the new frame.
      if (!context) restoreReadingPosition();
      if (!context || context.displayMode !== data.displayMode || context.contentVersion !== data.contentVersion) { previewId = null; dismissedPreview = null; dismissedPreviews.clear(); hidePreview(); }
      var nextKey = JSON.stringify(data.threads || []);
      if (!context || context.nonce !== data.nonce) { paragraphsLast = ''; readingLast = undefined; headerTintsLast = ''; wheelAck = 0; }
      if (!context || context.siteUrl !== data.siteUrl || context.contentVersion !== data.contentVersion || context.dualColumn !== data.dualColumn || nextKey !== threadsKey) structureDirty = true;
      if (typeof data.previewsHidden === 'boolean') { previewsHidden = data.previewsHidden; revealedPreviews = new Set(Array.isArray(data.revealedPreviewIds) ? data.revealedPreviewIds.slice(0, 500) : []); }
      if (Array.isArray(data.dismissedPreviewIds)) dismissedPreviews = new Set(data.dismissedPreviewIds.slice(0, 500).filter(function (id) { return typeof id === 'string'; }));
      if (editTarget && (context?.nonce !== data.nonce || context.contentVersion !== data.contentVersion
        || (editTarget.id === context.editId && context.editId !== data.editId))) editTarget = null;
      var pendingChanged = !!context?.pending !== !!data.pending;
      threadsKey = nextKey; context = data; activeId = data.activeId || null; if (!data.pending) pending = null;
      markerStateDirty = true;
      if (!context.suggestSelection || context.enabled || context.pending) clearSelectionCandidate();
      mount(); observe(); post('map-annotation-ready'); schedule(structureDirty || pendingChanged); return;
    }
    if (!context || data.siteId !== context.siteId || data.nonce !== context.nonce) return;
    if (data.type === 'map-annotation-scroll-document' && context.dualColumn
      && Number.isFinite(data.delta) && Math.abs(data.delta) <= innerHeight * 2) {
      if (Number.isSafeInteger(data.sequence) && data.sequence > 0) wheelAck = data.sequence;
      var beforeWheel = scrollY;
      window.scrollBy({ top: data.delta, behavior: 'instant' });
      if (scrollY === beforeWheel) followDocumentScroll();
      return;
    }
    if (data.type === 'map-annotation-preview-dismiss') {
      dismissedPreview = data.id || previewId || activeId;
      if (dismissedPreview) { dismissedPreviews.add(dismissedPreview); revealedPreviews.delete(dismissedPreview); }
      markerStateDirty = true; hidePreview(); schedule(false); return;
    }
    if (data.type === 'map-annotation-previews-hide') { previewsHidden = true; revealedPreviews.clear(); markerStateDirty = true; hidePreviews(); schedule(false); return; }
    if (data.type === 'map-annotation-previews-show') { previewsHidden = false; revealedPreviews.clear(); dismissedPreviews.clear(); dismissedPreview = null; previewsLast = ''; markerStateDirty = true; schedule(false); return; }
    if (data.type === 'map-annotation-accept-selection' && context.suggestSelection && data.anchor?.kind === 'text') {
      if (resolve(data.anchor)) {
        pending = data.anchor; clearSelectionCandidate(); window.getSelection()?.removeAllRanges(); schedule();
      }
      return;
    }
    if (data.type === 'map-annotation-dismiss-selection' && context.suggestSelection) {
      clearSelectionCandidate(); window.getSelection()?.removeAllRanges(); return;
    }
    if (data.type === 'map-annotation-reveal-text') {
      revealEditedText(data.text); return;
    }
    if (data.type === 'map-annotation-focus') {
      var thread = (context.threads || []).find(function (item) { return item.id === data.id; });
      var found = thread && resolve(thread.anchor);
      if (found) { activeId = thread.id; previewId = thread.id; revealedPreviews.add(thread.id); dismissedPreview = null; dismissedPreviews.delete(thread.id); structureDirty = true; scrollToAnchor(found); schedule(); }
      else post('map-annotation-locations', { missingIds: [data.id] });
    }
  });
  document.addEventListener('pointerdown', function (event) {
    if (context && context.dualColumn && event.isTrusted) post('map-annotation-pointerdown');
  }, true);
  document.addEventListener('pointermove', function (event) {
    if (!context || !context.enabled) return;
    pointer = { x: event.clientX, y: event.clientY }; currentHover = selectable(event.target) ? event.target : null; hoverDirty = true; schedule(false);
  }, true);
  document.addEventListener('pointerleave', function () {
    if (!context?.pickingText) return;
    pointer = null; currentHover = null; schedule(false);
  });
  document.addEventListener('click', function (event) {
    if (!context || event.composedPath().indexOf(host) >= 0) return;
    var choice = context.enabled && choiceAt(event.target);
    if (!selectable(event.target) && !choice) {
      if (context.enabled && context.pickingText && event.target instanceof Element && event.target.matches(choiceInputs)) {
        event.preventDefault(); event.stopImmediatePropagation();
        post('map-annotation-selected', { anchor: baseAnchor(event.target), editText: '', choice: { unsupported: true } });
      }
      return;
    }
    if (!context.enabled) {
      if (!context.dualColumn || context.displayMode === 'hidden' || event.ctrlKey || event.metaKey || event.shiftKey
        || !window.getSelection()?.isCollapsed) return;
      var matches = [];
      records.forEach(function (record) {
        var shape = record.geometry;
        if (!record.found?.range || !shape || !record.found.el.contains(event.target)
          || (record.thread.isResolved && record.thread.id !== activeId)) return;
        var x = event.clientX + scrollX - shape.x, y = event.clientY + scrollY - shape.y;
        if (shape.rects.some(function (rect) { return x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height; })) matches.push(record);
      });
      if (matches.length) {
        event.preventDefault(); event.stopImmediatePropagation();
        var selected = matches.find(function (record) { return record.thread.id === activeId; });
        activate(matches[(matches.indexOf(selected) + 1) % matches.length]);
      }
      return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    var selection = window.getSelection(), anchor, el = event.target;
    if (selection && !selection.isCollapsed && selection.toString().trim()) {
      var range = trimRange(selection.getRangeAt(0)), common = range.commonAncestorContainer;
      el = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
      if (!selectable(el) || range.toString().length > (context.pickingText ? 8000 : 1000)) return;
      anchor = selectedTextAnchor(el, range);
      choice = null;
    } else if (choice) {
      el = choice.box;
      range = document.createRange();
      range.selectNodeContents(el);
      anchor = baseAnchor(el);
    } else if (context.pickingText) {
      el = editBlock(el);
      range = document.createRange();
      range.selectNodeContents(el);
      // 点到带内联标签的段落时只选实际命中的文字节点，绝不跨标签替换、破坏链接。
      if (el.childElementCount) {
        var hit = document.caretPositionFromPoint?.(event.clientX, event.clientY)?.offsetNode
          || document.caretRangeFromPoint?.(event.clientX, event.clientY)?.startContainer;
        if (hit?.nodeType === Node.TEXT_NODE && event.target.contains(hit)) range.selectNodeContents(hit);
        else if (!event.target.childElementCount) range.selectNodeContents(event.target);
      }
      anchor = selectedTextAnchor(el, range);
    } else anchor = baseAnchor(el);
    // 改写选区由阅读器高亮，不借用批注草稿，否则取消后一段正文仍有蓝色下划线。
    if (!context.pickingText) pending = anchor;
    context.enabled = false; currentHover = null;
    // 仅回传本次选择在预览中的位置。保存仍由外层按正文版本和原文校验。
    var result = { anchor: anchor, rect: previewRect((range || el).getBoundingClientRect()) };
    if (choice) {
      result.choice = choiceHit(choice);
      result.editId = rememberTarget(range);
    } else if (context.pickingText) {
      result.occurrence = editOccurrence(range, anchor.text);
      if (result.occurrence) result.editId = rememberTarget(range);
      result.editText = result.occurrence ? anchor.text.slice(0, 8001) : '';
      anchor.text = anchor.text.slice(0, 1000);
    }
    post('map-annotation-selected', result);
    schedule();
  }, true);
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') clearSelectionCandidate();
    if (context && context.enabled && event.key === 'Escape') { context.enabled = false; currentHover = null; post('map-annotation-cancel'); schedule(); }
  }, true);
  window.addEventListener('scroll', function (event) {
    if (!context) return;
    clearSelectionCandidate();
    if (event.target === document || event.target === window) {
      followDocumentScroll();
      return;
    }
    schedule();
  }, { capture: true, passive: true });
  document.addEventListener('selectionchange', function () {
    if (context?.suggestSelection && !selectionFrame) selectionFrame = requestAnimationFrame(updateSelectionCandidate);
  });
  window.addEventListener('resize', function () { schedule(); }, { passive: true });
  document.addEventListener('load', function () { schedule(); }, true);
  document.addEventListener('toggle', function (event) {
    if (context && event.target instanceof HTMLDetailsElement) schedule();
  }, true);
  window.addEventListener('hashchange', invalidate);
  var observer = new MutationObserver(function (changes) {
    var relevant = changes.filter(function (record) {
      if (record.target === host || host?.contains(record.target)) return false;
      return record.type !== 'childList' || Array.from(record.addedNodes).concat(Array.from(record.removedNodes)).some(function (node) { return node !== host; });
    });
    if (!context || !relevant.length) return;
    if (relevant.some(function (record) { return record.type !== 'attributes' || record.attributeName === 'id'; })) structureDirty = true;
    schedule();
  });
  function observe() {
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'id'] });
  }
  observe();
  window.addEventListener('pagehide', function () {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    if (selectionFrame) cancelAnimationFrame(selectionFrame);
    frame = selectionFrame = 0; context = null;
  });
})();
