// Styles iOS 12's Safari doesn't know, written in ways it does.

/** A space between flex items ("gap"), as margins on the items. */
function gaps(root, { Rule }) {
  const made = [];
  root.walkRules((r) => {
    if (r.parent.name?.endsWith('keyframes')) return;
    const v = {};
    r.walkDecls((d) => { v[d.prop] = d; });
    if (!v.gap || !/^(inline-)?flex$/.test(v.display?.value || '')) return;
    const [row, col = row] = v.gap.value.split(/\s+(?![^(]*\))/), m = new Rule({ selector: '' });
    const wrap = v['flex-wrap']?.value === 'wrap' || /wrap/.test(v['flex-flow']?.value || ''), down = v['flex-direction']?.value === 'column';
    m.selector = r.selectors.map((s) => `${s} > *${wrap ? '' : ' + *'}`).join(', ');
    if (wrap) m.append({ prop: 'margin', value: `calc(${row} / 2) calc(${col} / 2)` });
    else m.append({ prop: down ? 'margin-top' : 'margin-left', value: down ? row : col });
    // (kept inside the same @media)
    made.push(r.parent.type === 'atrule' ? r.parent.clone({ nodes: [m] }) : m);
  });
  // (an icon in front of plain words: words alone can't be given a margin)
  made.push(new Rule({ selector: '.pill > svg:first-child', nodes: [] }).append({ prop: 'margin-right', value: '6px' }));
  made.push(new Rule({ selector: '.pill > svg + *', nodes: [] }).append({ prop: 'margin-left', value: '0' }));
  made.push(new Rule({ selector: '.spots-left b', nodes: [] }).append({ prop: 'margin-right', value: '5px' }));
  // first in the file, so an item's own margin wins
  root.prepend(made);
}

export default function oldSafari() {
  return {
    postcssPlugin: 'old-safari',
    Once(root, tools) {
      gaps(root, tools);
      root.walkDecls((d) => {
        if (d.prop === 'inset') {
          const [t, r = t, b = t, l = r] = d.value.split(/\s+/);
          d.replaceWith({ prop: 'top', value: t }, { prop: 'right', value: r }, { prop: 'bottom', value: b }, { prop: 'left', value: l });
        } else if (d.prop === 'aspect-ratio') { d.prop = '--ar'; d.value = d.value.replace(/\s/g, ''); }
        else if (d.prop === 'touch-action') {
          d.cloneBefore({ prop: '--ta', value: d.value === 'pan-x pan-y' ? 'auto' : d.value });
          d.value = 'manipulation';
        } else if (d.value.includes('dvh')) d.remove();
        else if (d.value.includes('color-mix(')) {
          // the second color alone, or a light tint where it was see-through
          d.value = d.value.replace(/color-mix\(in srgb, (?:var\([^)]*\)|[^,]+) [\d.]+%, (var\([^)]*\)|[^)]+)\)/g, (_, b) => (b.trim() === 'transparent' ? 'rgba(255, 255, 255, .14)' : b));
        }
        while (d.value?.includes('clamp(')) {
          const at = d.value.indexOf('clamp('), args = [];
          let i = at + 6, from = i, deep = 0;
          for (; i < d.value.length; i++) {
            const c = d.value[i];
            if (c === '(') deep++;
            else if (c === ')' && !deep--) break;
            else if (c === ',' && !deep) { args.push(d.value.slice(from, i)); from = i + 1; }
          }
          args.push(d.value.slice(from, i));
          d.value = `${d.value.slice(0, at)}max(${args[0]}, min(${args[1]}, ${args[2]}))${d.value.slice(i + 1)}`;
        }
      });
    },
  };
}
oldSafari.postcss = true;
