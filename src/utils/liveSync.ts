export type LiveSyncConnectionStatus = 'live' | 'offline' | 'reconnecting';

export interface ExamLiveEventMessage {
  seq: number;
  type: string;
  notificationId?: string;
  studentIds?: string[];
  feeIds?: string[];
  count?: number;
  timestamp: string;
}

/**
 * Format an ISO timestamp or epoch milliseconds into local "hh:mm:ss" (24-hour).
 */
export function formatLiveSyncTime(isoOrMs: string | number | null | undefined): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '—';
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * 3s polling fallback runs only when the browser tab is visible AND the SSE stream
 * is not actively connected.
 */
export function shouldPollOnFallback(params: {
  status: LiveSyncConnectionStatus;
  isVisible: boolean;
}): boolean {
  return Boolean(params.isVisible) && params.status !== 'live';
}

export function captureWindowScrollAnchor(): number {
  if (typeof window === 'undefined') return 0;
  return Number(window.scrollY || 0);
}

export function restoreWindowScrollAnchor(scrollY: number): void {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
  if (!(scrollY > 0)) return;
  window.requestAnimationFrame(() => {
    if (Math.abs((window.scrollY || 0) - scrollY) > 8) {
      window.scrollTo({ top: scrollY, behavior: 'auto' });
    }
  });
}
