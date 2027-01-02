// Heights from a shape (aspect-ratio): the build writes each one as --ar, and
// the boxes are given that height here.

if (!('aspectRatio' in document.documentElement.style)) {
  let rules = null, due = false;
  const find = (list, out = []) => {
    for (const r of list) {
      if (r.cssRules && r.type !== 1) find(r.cssRules, out);
      else if (r.style?.getPropertyValue('--ar')) out.push(r.selectorText);
    }
    return out;
  };
  const shape = () => {
    due = false;
    if (!rules?.length) { rules = []; for (const s of document.styleSheets) { try { rules.push(...find(s.cssRules)); } catch { /* not ours */ } } }
    if (!rules.length) return;
    const jobs = [];
    for (const el of document.querySelectorAll(rules.join(','))) {
      const w = el.offsetWidth;
      if (!w || el.__w === w) continue;
      const [a, b = 1] = getComputedStyle(el).getPropertyValue('--ar').split('/').map(Number);
      if (a) jobs.push([el, w, (w * b) / a]);
    }
    for (const [el, w, h] of jobs) { el.__w = w; el.style.height = `${h}px`; }
  };
  const soon = () => { if (!due) { due = true; requestAnimationFrame(shape); } };
  new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  for (const t of ['resize', 'orientationchange', 'load']) window.addEventListener(t, () => { soon(); setTimeout(soon, 400); });
}
