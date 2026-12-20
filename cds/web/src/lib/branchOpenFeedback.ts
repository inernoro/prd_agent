/** Give the clicked card one paint before committing the drawer and resizing the grid.
 * The caller starts the data read and the code import without waiting for this signal.
 * It does not mark the drawer ready. */
export function showBranchOpenFeedback(source: HTMLElement | null, cancel: () => void) {
  if (!source?.matches('article[data-branch-card-id]') || document.hidden || !source.isConnected) return;
  const card = source;
  const prior = card.getAttribute('aria-busy');
  card.setAttribute('aria-busy', 'true');
  card.setAttribute('data-branch-opening', '');
  let resume!: () => void;
  const painted = new Promise<void>(resolve => { resume = resolve; });
  let task: number | undefined;
  // A tab may lose its frame callback between the input and the next frame.
  const fallback = window.setTimeout(release, 120);
  const frame = window.requestAnimationFrame(() => { task = window.setTimeout(release, 0); });
  function release() {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(task);
    window.clearTimeout(fallback);
    resume();
  }
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    release();
    document.removeEventListener('keydown', onKey);
    card.removeAttribute('data-branch-opening');
    if (prior === null) card.removeAttribute('aria-busy');
    else card.setAttribute('aria-busy', prior);
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    finish();
    cancel();
  }
  document.addEventListener('keydown', onKey);
  return { painted, finish };
}
