import { useEffect, useRef } from 'react';
import type { RgilHistoryState, RouteKey } from '../utils/navigationState';

interface UseRouteRestorationOptions {
  routeKey: RouteKey;
  ready: boolean;
  historyState: RgilHistoryState | null;
  navigationNonce: number;
  onConsumeHighlight?: () => void;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

/**
 * Restores scroll position and briefly highlights the previously opened row
 * once the list view finishes loading and rendering DOM rows after popstate/Back.
 */
export function useRouteRestoration({
  routeKey,
  ready,
  historyState,
  navigationNonce,
  onConsumeHighlight,
}: UseRouteRestorationOptions): void {
  const restoredTokenRef = useRef<string>('');

  useEffect(() => {
    if (!ready || !historyState) return;
    if (historyState.routeKey !== routeKey) return;

    const targetScrollY = typeof historyState.scrollY === 'number' ? historyState.scrollY : 0;
    const highlightId = historyState.highlightId || '';
    if (targetScrollY <= 0 && !highlightId) return;

    const token = `${navigationNonce}:${routeKey}:${historyState.navSeq}:${highlightId}:${targetScrollY}`;
    if (restoredTokenRef.current === token) return;
    restoredTokenRef.current = token;

    let cancelled = false;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const applyRestoration = (attempt = 0) => {
      if (cancelled || typeof window === 'undefined') return;

      if (targetScrollY > 0) {
        window.scrollTo({ top: targetScrollY, behavior: 'auto' });
      }

      if (highlightId) {
        const selector = `[data-nav-row-id="${escapeAttrValue(highlightId)}"]`;
        const rowEl = document.querySelector<HTMLElement>(selector);
        if (!rowEl) {
          if (attempt < 4) {
            fallbackTimer = setTimeout(() => applyRestoration(attempt + 1), 70);
          }
          return;
        }

        const rect = rowEl.getBoundingClientRect();
        const viewportH = window.innerHeight || document.documentElement.clientHeight || 800;
        const isVisible = rect.top >= 48 && rect.bottom <= viewportH - 24;
        if (!isVisible) {
          rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        rowEl.classList.remove('rgil-nav-row-highlight');
        // Force reflow so repeating Back onto the same row triggers animation again
        void rowEl.offsetWidth;
        rowEl.classList.add('rgil-nav-row-highlight');

        clearTimer = setTimeout(() => {
          rowEl.classList.remove('rgil-nav-row-highlight');
        }, 2300);

        onConsumeHighlight?.();
      }
    };

    const rafId = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => applyRestoration(0));
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (clearTimer) clearTimeout(clearTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, [ready, routeKey, historyState, navigationNonce, onConsumeHighlight]);
}
