import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { claimEscape } from '@/components/ui/shared/BaseModal/useModalLayer';

// Portal-anchored panel that escapes overflow-clipping ancestors (useDropdown can't).
// Placed after the panel renders, so computePos can keep it on screen by its measured size.
export function useAnchoredPanel<T extends HTMLElement = HTMLButtonElement>(
  computePos: (triggerRect: DOMRect, panelRect: DOMRect) => { top: number; left: number },
) {
  const triggerRef = useRef<T>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  const toggle = useCallback(() => setIsOpen((open) => !open), []);

  const close = useCallback(() => setIsOpen(false), []);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    setPos(computePos(trigger.getBoundingClientRect(), panel.getBoundingClientRect()));
  }, [computePos]);

  useLayoutEffect(() => {
    if (isOpen) place();
  }, [isOpen, place]);

  useEffect(() => {
    if (!isOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (claimEscape(e, triggerRef.current)) setIsOpen(false);
    };
    // Resize only — document scroll thrashes layout, and any real scroll
    // closes the panel via the mousedown handler anyway.
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', place);
    };
  }, [isOpen, place]);

  return { isOpen, pos, triggerRef, panelRef, toggle, close };
}
