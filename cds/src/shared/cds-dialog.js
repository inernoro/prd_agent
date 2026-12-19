// Compiled into the preview's private closure. Classic scripts on standalone
// pages load this file directly. No globals on the host application are patched.
function createCdsDialogs(logo, preview) {
  let next = 0;
  const el = (tag, name, text) => {
    const node = document.createElement(tag);
    node.className = name;
    if (text != null) node.textContent = text;
    return node;
  };
  function button(label, primary) {
    const action = el('button', 'dd-btn', label);
    action.type = 'button';
    if (primary) action.setAttribute('data-primary', '');
    return action;
  }
  function frame(spec, compact) {
    const id = spec.id || 'cds-decision-' + ++next;
    const box = el(compact ? 'aside' : 'dialog', 'cds-decision' + (compact ? ' cds-decision-compact' : ''));
    box.id = id;
    box.dataset.danger = String(!!spec.danger);
    if (preview) {
      box.dataset.preview = '';
      box.setAttribute('data-page-agent-ignore', '');
    }
    box.setAttribute('aria-labelledby', id + '-title');
    const head = el('div', 'dd-head');
    const title = el('h2', 'dd-title', spec.title);
    title.id = id + '-title';
    if (spec.danger) {
      const warning = el('span', 'dd-warning');
      warning.setAttribute('aria-hidden', 'true');
      warning.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10.3 4 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/></svg>';
      head.append(warning);
    } else if (logo) {
      const mark = el('img', 'dd-mark');
      mark.src = logo;
      mark.alt = '';
      head.append(mark);
    }
    head.append(title);
    box.append(head);
    if (spec.description) {
      const copy = el('p', 'dd-copy', spec.description);
      copy.id = id + '-description';
      box.setAttribute('aria-describedby', copy.id);
      box.append(copy);
    }
    if (spec.detail) box.append(el('div', 'dd-detail', spec.detail));
    if (spec.accounts) {
      const pair = el('div', 'dd-accounts');
      spec.accounts.forEach(([label, name], i) => {
        if (i) {
          const link = el('span', 'dd-link');
          link.setAttribute('aria-hidden', 'true');
          link.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2"><path d="M9 7H7a5 5 0 0 0 0 10h2m6-10h2a5 5 0 1 1 0 10h-2m-7-5h8"/></svg>';
          pair.append(link);
        }
        const cell = el('div', 'dd-account');
        // Keep the label and account distinct in plain text as well as in the grid.
        cell.append(el('span', '', label), ' ', el('bdi', '', name));
        pair.append(cell);
        if (name.length > 18) pair.dataset.stack = '';
      });
      box.append(pair);
    }
    const field = spec.initial != null ? el('input', 'dd-field') : null;
    if (field) {
      field.setAttribute('aria-label', spec.description || spec.title);
      field.type = spec.secret ? 'password' : 'text';
      field.autocomplete = 'off';
      field.value = spec.initial;
      box.append(field);
    }
    const actions = el('footer', 'dd-actions');
    const cancel = button(spec.cancel || '取消');
    const accept = button(spec.accept || '确认', true);
    if (!spec.notice) actions.append(cancel);
    actions.append(accept);
    box.append(actions);
    return { box, head, field, accept, cancel };
  }

  // A saving dialog remains locked until its owner receives a result.
  function open(spec, answer) {
    const { box, head, field, accept, cancel } = frame(spec, false);
    const close = button('');
    close.className = 'dd-close';
    close.setAttribute('aria-label', '关闭');
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M6 18 18 6"/></svg>';
    head.append(close);
    let done = false;
    function finish(yes) {
      if (done || !box.isConnected) return;
      done = true;
      const value = yes ? field ? field.value : '' : null;
      if (yes && spec.busy) {
        cancel.disabled = accept.disabled = close.disabled = true;
        accept.setAttribute('aria-busy', 'true');
        accept.textContent = spec.busy;
      } else {
        box.close();
        box.remove();
      }
      answer(value);
    }
    close.onclick = cancel.onclick = () => finish(false);
    box.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
    accept.onclick = () => finish(true);
    if (field) field.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
        event.preventDefault();
        finish(true);
      }
    };
    const target = field || (spec.notice ? accept : cancel);
    target.autofocus = true;
    document.body.append(box);
    box.showModal();
    target.focus({ preventScroll: true });
    if (field) field.select();
    return box;
  }
  function ask(spec) { return new Promise(resolve => open(spec, resolve)); }
  return {
    open,
    card: spec => frame(spec, true),
    decide: async (description, options) => (await ask({ title: '确认操作', description, ...options })) !== null,
    notice: description => ask({ title: '操作提示', description, notice: true, accept: '知道了' }),
    input: (description, initial = '', secret = false) => ask({ title: '填写信息', description, initial, secret }),
  };
}
