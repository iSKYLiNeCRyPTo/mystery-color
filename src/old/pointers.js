// Pointer events (finger and Pencil in one) out of plain touch events: iOS
// 12's Safari doesn't have them, and it knows no touch-action beyond "none of
// my business". The build writes each touch-action into the styles again as
// --ta, which is followed here.

if (!window.PointerEvent) {
  const live = new Map(); // touch id -> { target, x, y, ta, state }
  const held = new Map(); // touch id -> element that captured it

  const send = (type, t, target, bubbles = true) => {
    const e = new MouseEvent(type, { bubbles, cancelable: true, view: window, clientX: t.clientX, clientY: t.clientY, screenX: t.screenX, screenY: t.screenY, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerdown' || type === 'pointermove' ? 1 : 0 });
    const pen = t.touchType === 'stylus';
    const more = { pointerId: t.identifier, pointerType: pen ? 'pen' : 'touch', pressure: type === 'pointerup' ? 0 : t.force || 0.5, width: pen ? 1 : 2 * (t.radiusX || 10), height: pen ? 1 : 2 * (t.radiusY || 10), isPrimary: live.size < 2, tiltX: 0, tiltY: 0, twist: 0 };
    for (const k of Object.keys(more)) Object.defineProperty(e, k, { value: more[k] });
    (target.isConnected === false || !document.contains(target) ? document : target).dispatchEvent(e);
  };
  const end = (t, type) => {
    const l = live.get(t.identifier);
    if (!l) return;
    const to = held.get(t.identifier) || l.target;
    if (l.state !== 'page') send(type, t, to);
    live.delete(t.identifier);
    if (held.delete(t.identifier)) send('lostpointercapture', t, to);
    if (l.state !== 'page') { send('pointerout', t, to); send('pointerleave', t, to, false); }
  };

  const move = (e) => {
    let mine = e.touches.length > 1 && [...e.touches].some((t) => live.get(t.identifier)?.ta === 'none');
    for (const t of e.changedTouches) {
      const l = live.get(t.identifier);
      if (!l || l.state === 'page') continue;
      if (l.state === 'new') {
        const dx = Math.abs(t.clientX - l.x), dy = Math.abs(t.clientY - l.y);
        // (the page mustn't start to scroll before it's known whose it is)
        if (l.ta !== 'none' && l.ta !== 'pan-x' && dx + dy < 8) continue;
        if (l.ta === 'pan-x' && dx + dy < 4) { mine = true; continue; }
        if (l.ta === 'none' || (l.ta === 'pan-x' && dy > dx * 0.6)) l.state = 'app';
        else {
          // the page scrolls: the app is told this touch is over
          send('pointercancel', t, held.get(t.identifier) || l.target);
          held.delete(t.identifier);
          l.state = 'page';
          continue;
        }
      }
      mine = true;
      send('pointermove', t, held.get(t.identifier) || l.target);
    }
    if (mine && e.cancelable) e.preventDefault();
  };
  const up = (e) => { for (const t of e.changedTouches) end(t, 'pointerup'); };
  const gone = (e) => { for (const t of e.changedTouches) end(t, 'pointercancel'); };

  const watched = new WeakSet();
  document.addEventListener('touchstart', (e) => {
    // touches that ended without saying so
    const on = new Set([...e.touches].map((t) => t.identifier));
    for (const id of [...live.keys()]) if (!on.has(id)) { live.delete(id); held.delete(id); }
    for (const t of e.changedTouches) {
      const target = t.target.nodeType === 1 ? t.target : t.target.parentElement;
      // an element that leaves the page mid-drag keeps getting its touch, but
      // the page no longer hears of it: followed on the element itself then
      if (!watched.has(target)) {
        watched.add(target);
        const left = (fn) => (ev) => { if (!document.contains(target)) fn(ev); };
        target.addEventListener('touchmove', left(move), { passive: false });
        target.addEventListener('touchend', left(up));
        target.addEventListener('touchcancel', left(gone));
      }
      live.set(t.identifier, { target, x: t.clientX, y: t.clientY, ta: getComputedStyle(target).getPropertyValue('--ta').trim(), state: 'new' });
      send('pointerover', t, target);
      send('pointerdown', t, target);
    }
  }, { capture: true, passive: false });
  // Listening from the start, not once a touch has begun: the browser settles
  // at the first touch whether the page may stop it from scrolling or zooming.
  document.addEventListener('touchmove', move, { capture: true, passive: false });
  document.addEventListener('touchend', up, true);
  document.addEventListener('touchcancel', gone, true);

  Element.prototype.setPointerCapture = function setPointerCapture(id) { if (live.has(id)) held.set(id, this); };
  Element.prototype.releasePointerCapture = function releasePointerCapture(id) { if (held.get(id) === this) held.delete(id); };
  Element.prototype.hasPointerCapture = function hasPointerCapture(id) { return held.get(id) === this; };
}
