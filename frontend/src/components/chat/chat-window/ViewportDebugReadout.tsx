import { useEffect, useState } from 'react';

const BUILD_MARKER = 'dbg-1';

const counts = { vvResize: 0, vvScroll: 0 };
globalThis.visualViewport?.addEventListener('resize', () => counts.vvResize++);
globalThis.visualViewport?.addEventListener('scroll', () => counts.vvScroll++);

function round(value: number | undefined): string {
  return value === undefined ? 'n/a' : String(Math.round(value * 100) / 100);
}

function readout(): string {
  const vv = window.visualViewport;
  const layout = document.getElementById('main-content')?.parentElement?.parentElement;
  const rect = layout?.getBoundingClientRect();
  return [
    `${BUILD_MARKER} vv:${vv ? 'yes' : 'no'} focus:${document.activeElement?.tagName ?? '-'}`,
    `inner ${window.innerHeight} client ${document.documentElement.clientHeight} outer ${window.outerHeight} screen ${screen.height}`,
    `vv h ${round(vv?.height)} top ${round(vv?.offsetTop)} pageTop ${round(vv?.pageTop)} scale ${round(vv?.scale)}`,
    `scrollY ${round(window.scrollY)} se.scrollTop ${round(document.scrollingElement?.scrollTop)}`,
    `--app-height ${document.documentElement.style.getPropertyValue('--app-height') || 'unset'}`,
    `layout top ${round(rect?.top)} h ${round(rect?.height)}`,
    `vv events resize ${counts.vvResize} scroll ${counts.vvScroll}`,
  ].join('\n');
}

export function ViewportDebugReadout() {
  const [text, setText] = useState(readout);

  useEffect(() => {
    const update = () => setText(readout());
    const vv = window.visualViewport;
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    const interval = setInterval(update, 500);
    return () => {
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
      clearInterval(interval);
    };
  }, []);

  return (
    <pre
      aria-hidden
      style={{
        margin: 0,
        padding: '2px 8px',
        fontFamily: 'monospace',
        fontSize: 10,
        lineHeight: 1.3,
        whiteSpace: 'pre-wrap',
        pointerEvents: 'none',
        userSelect: 'none',
        color: '#0f0',
        background: '#000',
      }}
    >
      {text}
    </pre>
  );
}
