import React, { useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam } from '../utils/navigationState';
import type { IssueType, StudentRecord } from '../types/academic';

type IssueFilter = 'All' | Exclude<IssueType, ''>;
type MergeField = 'district' | 'caste' | 'admissionCategory';
const VALID_ISSUE_FILTERS: readonly IssueFilter[] = [
  'All',
  'Missing Aadhaar',
  'District variant',
  'Missing mobile',
  'Missing DOB',
] as const;

interface EditableCellProps {
  value: string;
  placeholder?: string;
  highlight?: 'error' | 'warning' | 'none';
  mono?: boolean;
  readOnly?: boolean;
  onCommit: (nextVal: string) => void;
}

const EditableCell: React.FC<EditableCellProps> = ({
  value,
  placeholder,
  highlight = 'none',
  mono = false,
  readOnly = false,
  onCommit,
}) => {
  const [draft, setDraft] = useState(value);
  const [prevProp, setPrevProp] = useState(value);

  if (value !== prevProp) {
    setPrevProp(value);
    setDraft(value);
  }

  const stateClass =
    highlight === 'error'
      ? 'bg-light-error-container border border-light-error text-light-on-error-container'
      : highlight === 'warning'
        ? 'bg-warning-container border border-warning text-on-warning-container'
        : 'bg-light-surface-container-low border border-transparent hover:border-light-outline-variant focus:bg-light-surface-container-lowest focus:border-light-primary';

  return (
    <input
      type="text"
      value={draft}
      placeholder={placeholder}
      readOnly={readOnly}
      disabled={readOnly}
      onChange={(e) => {
        if (!readOnly) setDraft(e.target.value);
      }}
      onBlur={() => {
        if (readOnly) return;
        const trimmed = draft.trim();
        if (trimmed !== value.trim()) {
          onCommit(trimmed);
        }
      }}
      className={`w-full px-2.5 py-1.5 rounded-xs ${stateClass} ${
        mono ? 'font-mono text-mono-md' : 'font-body text-body-md'
      } disabled:opacity-80 disabled:cursor-default`}
    />
  );
};

export const CorrectionsView: React.FC = () => {
  const {
    activeStudents,
    flaggedStudents,
    isLoadingRecords,
    updateStudent,
    mergeFieldValues,
    autoTidyRecords,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    hasPermission,
  } = useRecords();
  const canEdit = hasPermission('canEdit');
  const qObj = useMemo(
    () => (currentRoute.routeKey === 'corrections' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const filter: IssueFilter = parseEnumParam(qObj.issue, VALID_ISSUE_FILTERS, 'All');
  const [tidying, setTidying] = useState(false);

  useRouteRestoration({
    routeKey: 'corrections',
    ready: !(isLoadingRecords && activeStudents.length === 0),
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const [mergeField, setMergeField] = useState<MergeField>('district');
  const [mergeTarget, setMergeTarget] = useState('Kakinada');
  const [selectedVariants, setSelectedVariants] = useState<string[]>([]);

  const counts = useMemo(() => {
    const aadhaar = flaggedStudents.filter((s) => s.flaggedIssue === 'Missing Aadhaar').length;
    const district = flaggedStudents.filter((s) => s.flaggedIssue === 'District variant').length;
    const mobile = flaggedStudents.filter((s) => s.flaggedIssue === 'Missing mobile').length;
    const dob = flaggedStudents.filter((s) => s.flaggedIssue === 'Missing DOB').length;
    return { total: flaggedStudents.length, aadhaar, district, mobile, dob };
  }, [flaggedStudents]);

  const visibleRows = useMemo(() => {
    if (filter === 'All') return flaggedStudents;
    return flaggedStudents.filter((s) => s.flaggedIssue === filter);
  }, [filter, flaggedStudents]);

  const fieldValueCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of activeStudents) {
      const val = s[mergeField] || '(Blank)';
      map.set(val, (map.get(val) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [activeStudents, mergeField]);

  const handleFieldChange = (nextField: MergeField) => {
    setMergeField(nextField);
    if (nextField === 'district') {
      setMergeTarget('Kakinada');
      setSelectedVariants([]);
    } else if (nextField === 'caste') {
      setMergeTarget('OC');
      setSelectedVariants([]);
    } else {
      setMergeTarget('LAWCET Convener');
      setSelectedVariants([]);
    }
  };

  const toggleVariant = (val: string) => {
    setSelectedVariants((prev) =>
      prev.includes(val) ? prev.filter((item) => item !== val) : [...prev, val],
    );
  };

  const handleMerge = async () => {
    if (!mergeTarget.trim() || selectedVariants.length === 0) return;
    await mergeFieldValues(mergeField, selectedVariants, mergeTarget.trim());
    setSelectedVariants([]);
  };

  const handleCellUpdate = (student: StudentRecord, patch: Partial<StudentRecord>) => {
    void updateStudent(student.id, patch);
  };

  const handleAutoTidy = async () => {
    setTidying(true);
    try {
      await autoTidyRecords();
    } finally {
      setTidying(false);
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      <header className="pb-gutter-sm border-b border-light-outline-variant flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">Corrections</h1>
          <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
            {canEdit
              ? 'Click any cell and type to fix it; changes save automatically when you leave the cell.'
              : 'Supervise mode: inspect flagged records below. Ask the Super Admin to grant Edit permission to modify values.'}
          </p>
        </div>
        {canEdit && (
          <button
            type="button"
            onClick={handleAutoTidy}
            disabled={tidying}
            className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer self-start sm:self-auto disabled:opacity-60"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              auto_fix_high
            </span>
            <span>{tidying ? 'Standardizing...' : 'Standardize spellings'}</span>
          </button>
        )}
      </header>

      {/* Issue Category Chips */}
      <div className="flex flex-wrap items-center gap-gutter-sm">
        {(
          [
            { key: 'All', label: `All issues (${counts.total})` },
            { key: 'Missing Aadhaar', label: `Missing Aadhaar (${counts.aadhaar})` },
            { key: 'District variant', label: `District spelling (${counts.district})` },
            { key: 'Missing mobile', label: `Missing mobile (${counts.mobile})` },
            { key: 'Missing DOB', label: `Missing DOB (${counts.dob})` },
          ] as { key: IssueFilter; label: string }[]
        ).map((btn) => {
          const active = filter === btn.key;
          return (
            <button
              key={btn.key}
              type="button"
              onClick={() =>
                updateRouteQuery({
                  ...qObj,
                  issue: btn.key === 'All' ? undefined : btn.key,
                })
              }
              className={`inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm font-label text-label-md cursor-pointer transition-colors duration-state-change ${
                active
                  ? 'bg-light-primary text-light-on-primary'
                  : 'bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container-low'
              }`}
            >
              {btn.label}
            </button>
          );
        })}
        {filter !== 'All' && (
          <button
            type="button"
            onClick={() => resetRouteFilters('corrections')}
            className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer"
          >
            Reset filters
          </button>
        )}
      </div>

      {/* Inline Editable Grid */}
      <section
        aria-label="Editable corrections table"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden"
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                <th scope="col" className="px-4 py-2.5 min-w-28 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">Register No.</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">Student Name</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">Mobile</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">District</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">DOB</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">Aadhaar</span>
                </th>
                <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                  <span className="font-label text-label-md">Flagged Issue</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-light-outline-variant">
              {visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center font-body text-body-md text-success">
                    All flagged records in this category have been resolved.
                  </td>
                </tr>
              ) : (
                visibleRows.map((s) => (
                  <tr key={s.id} data-nav-row-id={s.id}>
                    <td className="px-4 py-2.5 font-mono text-mono-md text-light-primary tabular-nums">
                      <button
                        type="button"
                        onClick={() =>
                          navigate('student-details', {
                            studentId: s.id,
                            rowId: s.id,
                            peerStudentIds: visibleRows.map((r) => r.id),
                          })
                        }
                        className="hover:underline cursor-pointer"
                      >
                        {s.regNo || s.admissionNo || 'Register No pending'}
                      </button>
                    </td>
                    <td className="px-4 py-2.5 min-w-44">
                      <EditableCell
                        value={s.fullName}
                        readOnly={!canEdit}
                        onCommit={(fullName) => handleCellUpdate(s, { fullName })}
                      />
                    </td>
                    <td className="px-4 py-2.5 min-w-36">
                      <EditableCell
                        value={s.mobile}
                        placeholder="10-digit mobile"
                        mono
                        readOnly={!canEdit}
                        highlight={s.flaggedIssue === 'Missing mobile' ? 'error' : 'none'}
                        onCommit={(mobile) => handleCellUpdate(s, { mobile })}
                      />
                    </td>
                    <td className="px-4 py-2.5 min-w-40">
                      <EditableCell
                        value={s.district}
                        readOnly={!canEdit}
                        highlight={s.flaggedIssue === 'District variant' ? 'warning' : 'none'}
                        onCommit={(district) => handleCellUpdate(s, { district })}
                      />
                    </td>
                    <td className="px-4 py-2.5 min-w-32">
                      <EditableCell
                        value={s.dob}
                        placeholder="DD MMM YYYY"
                        readOnly={!canEdit}
                        highlight={s.flaggedIssue === 'Missing DOB' ? 'error' : 'none'}
                        onCommit={(dob) => handleCellUpdate(s, { dob })}
                      />
                    </td>
                    <td className="px-4 py-2.5 min-w-40">
                      <EditableCell
                        value={s.aadhaarMasked}
                        placeholder="12-digit Aadhaar"
                        mono
                        readOnly={!canEdit}
                        highlight={s.flaggedIssue === 'Missing Aadhaar' ? 'error' : 'none'}
                        onCommit={(aadhaarMasked) => handleCellUpdate(s, { aadhaarMasked })}
                      />
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-xs font-label text-label-md ${
                          s.flaggedIssue === 'District variant'
                            ? 'bg-warning-container text-on-warning-container'
                            : 'bg-light-error-container text-light-on-error-container'
                        }`}
                      >
                        {s.flaggedIssue}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Merge Values Tool */}
      {canEdit && (
      <section
        aria-label="Merge spelling variants"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
      >
        <header>
          <h2 className="font-title text-title-md text-light-on-surface">Merge values</h2>
          <p className="font-body text-body-md text-light-on-surface-variant">
            Standardize spelling variants such as a mandal or shorthand entered in the District field. Click variants below to select them.
          </p>
        </header>
        <div className="grid grid-cols-1 md:grid-cols-12 gap-gutter-sm items-end">
          <label className="md:col-span-3 flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Field</span>
            <select
              value={mergeField}
              onChange={(e) => handleFieldChange(e.target.value as MergeField)}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="district">District</option>
              <option value="caste">Caste</option>
              <option value="admissionCategory">Admission category</option>
            </select>
          </label>
          <label className="md:col-span-7 flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Merge selected into</span>
            <input
              type="text"
              value={mergeTarget}
              onChange={(e) => setMergeTarget(e.target.value)}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            />
          </label>
          <div className="md:col-span-2">
            <button
              type="button"
              onClick={handleMerge}
              disabled={selectedVariants.length === 0 || !mergeTarget.trim()}
              className="w-full inline-flex items-center justify-center gap-gutter-xs px-4 py-2 rounded-sm bg-success text-on-success font-label text-label-lg cursor-pointer disabled:opacity-50"
            >
              Merge
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-gutter-xs">
          {fieldValueCounts.map(([val, count]) => {
            const isSelected = selectedVariants.includes(val);
            const isKnownVariant = val === 'Kakinada Urban' || val === 'E.G. Dist';
            return (
              <button
                key={val}
                type="button"
                onClick={() => toggleVariant(val)}
                className={`inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm border font-body text-body-md cursor-pointer transition-colors duration-state-change ${
                  isSelected || isKnownVariant
                    ? 'bg-warning-container border-warning text-on-warning-container'
                    : 'bg-light-surface-container-low border-light-outline-variant text-light-on-surface hover:bg-light-surface-container'
                }`}
              >
                <span>
                  {val} ({count})
                </span>
                {isSelected && (
                  <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                    check
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>
      )}
    </div>
  );
};
