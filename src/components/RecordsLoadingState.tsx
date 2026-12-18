import React from 'react';
import { Loader2 } from 'lucide-react';

export const WorkspaceLoadingBanner: React.FC = () => (
  <div
    role="status"
    aria-live="polite"
    className="bg-light-surface-container-lowest border border-light-primary/30 rounded-sm overflow-hidden shadow-xs no-print"
  >
    <div className="px-4 py-2.5 flex items-center justify-between gap-gutter-sm">
      <div className="flex items-center gap-2.5 min-w-0">
        <Loader2 className="w-4 h-4 text-light-primary animate-spin shrink-0" aria-hidden="true" />
        <span className="font-label text-label-md text-light-on-surface truncate">
          Loading student records, examination results, and academic metrics from RGIL server...
        </span>
      </div>
      <span className="font-mono text-label-sm text-light-primary uppercase shrink-0 hidden sm:inline">
        Syncing
      </span>
    </div>
    <div className="h-1 w-full bg-light-surface-container overflow-hidden">
      <div className="h-full w-1/2 bg-light-primary animate-pulse rounded-r-full" />
    </div>
  </div>
);

export const DashboardLoadingSkeleton: React.FC = () => (
  <div className="flex flex-col gap-gutter-md" aria-busy="true" aria-label="Loading dashboard metrics">
    {/* 4-Metric KPI Strip Skeleton */}
    <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-md">
      {[0, 1, 2, 3].map((idx) => (
        <div
          key={idx}
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
        >
          <div className="flex items-center justify-between gap-gutter-sm">
            <div className="h-3.5 w-28 rounded-xs bg-light-surface-container-high animate-pulse" />
            <div className="h-5 w-5 rounded-full bg-light-surface-container-high animate-pulse" />
          </div>
          <div className="flex items-baseline justify-between gap-gutter-sm pt-1">
            <div className="h-8 w-20 rounded-xs bg-light-surface-container-high animate-pulse" />
            <div className="h-3.5 w-20 rounded-xs bg-light-surface-container animate-pulse" />
          </div>
        </div>
      ))}
    </section>

    {/* Programme & Batch Summary Skeleton */}
    <section className="flex flex-col gap-gutter-sm">
      <div className="flex items-center justify-between gap-gutter-md">
        <div className="flex flex-col gap-1.5">
          <div className="h-6 w-64 rounded-xs bg-light-surface-container-high animate-pulse" />
          <div className="h-4 w-80 max-w-full rounded-xs bg-light-surface-container animate-pulse" />
        </div>
        <div className="h-4 w-28 rounded-xs bg-light-surface-container-high animate-pulse" />
      </div>

      <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
        <div className="bg-light-surface-container-low border-b border-light-outline-variant px-4 py-3 flex items-center justify-between gap-4">
          <div className="h-3.5 w-36 rounded-xs bg-light-surface-container-high animate-pulse" />
          <div className="h-3.5 w-20 rounded-xs bg-light-surface-container-high animate-pulse hidden sm:block" />
          <div className="h-3.5 w-20 rounded-xs bg-light-surface-container-high animate-pulse hidden md:block" />
          <div className="h-3.5 w-20 rounded-xs bg-light-surface-container-high animate-pulse" />
        </div>
        <div className="divide-y divide-light-outline-variant">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="px-4 py-3.5 flex items-center justify-between gap-4">
              <div className="h-4 w-56 max-w-[55%] rounded-xs bg-light-surface-container-high animate-pulse" />
              <div className="h-4 w-12 rounded-xs bg-light-surface-container animate-pulse hidden sm:block" />
              <div className="h-4 w-14 rounded-xs bg-light-surface-container animate-pulse hidden md:block" />
              <div className="h-5 w-20 rounded-xs bg-light-surface-container-high animate-pulse" />
            </div>
          ))}
        </div>
      </div>
    </section>

    {/* Lower Panels Skeleton */}
    <section className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md">
      {[0, 1].map((panel) => (
        <div
          key={panel}
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
        >
          <div className="h-5 w-48 rounded-xs bg-light-surface-container-high animate-pulse" />
          <div className="h-3.5 w-64 max-w-full rounded-xs bg-light-surface-container animate-pulse" />
          <div className="flex flex-col gap-2.5 pt-2">
            {[0, 1, 2].map((item) => (
              <div
                key={item}
                className="h-10 w-full rounded-sm bg-light-surface-container-low animate-pulse"
              />
            ))}
          </div>
        </div>
      ))}
    </section>
  </div>
);

export const TableSkeletonRows: React.FC<{
  rows?: number;
  cols?: number;
  label?: string;
}> = ({ rows = 6, cols = 7, label = 'Loading records from server...' }) => (
  <>
    <tr>
      <td colSpan={cols} className="px-4 py-3 bg-light-surface-container-low border-b border-light-outline-variant">
        <div className="flex items-center justify-center gap-2 text-light-primary">
          <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
          <span className="font-label text-label-md">{label}</span>
        </div>
      </td>
    </tr>
    {Array.from({ length: rows }).map((_, rIdx) => (
      <tr key={rIdx} aria-hidden="true">
        {Array.from({ length: cols }).map((__, cIdx) => (
          <td key={cIdx} className="px-4 py-3.5">
            <div
              className={`h-4 rounded-xs bg-light-surface-container-high animate-pulse ${
                cIdx === 1 ? 'w-36' : cIdx === 0 ? 'w-24' : 'w-16'
              }`}
            />
          </td>
        ))}
      </tr>
    ))}
  </>
);
