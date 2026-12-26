import React, { useEffect, useMemo, useState } from 'react';
import { AddStudentModal } from '../components/AddStudentModal';
import { TableSkeletonRows } from '../components/RecordsLoadingState';
import { useRecords } from '../context/RecordsContext';
import {
  currentAcademicSession,
  generateBatchOptions,
  generateBatchOptionsForCourse,
  isBatchValidForCourse,
} from '../data/aknuCatalog';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { normalizeAcademicYear } from '../utils/examFeeNormalization';
import {
  parseEnumParam,
  parsePositiveIntParam,
} from '../utils/navigationState';
import { exportFilteredStudents } from '../utils/spreadsheet';

const PAGE_SIZE = 10;
const MONTH_OPTIONS = [
  { value: '1', label: 'January', abbr: 'jan' },
  { value: '2', label: 'February', abbr: 'feb' },
  { value: '3', label: 'March', abbr: 'mar' },
  { value: '4', label: 'April', abbr: 'apr' },
  { value: '5', label: 'May', abbr: 'may' },
  { value: '6', label: 'June', abbr: 'jun' },
  { value: '7', label: 'July', abbr: 'jul' },
  { value: '8', label: 'August', abbr: 'aug' },
  { value: '9', label: 'September', abbr: 'sep' },
  { value: '10', label: 'October', abbr: 'oct' },
  { value: '11', label: 'November', abbr: 'nov' },
  { value: '12', label: 'December', abbr: 'dec' },
];

type StudentSortField =
  | 'regNo'
  | 'fullName'
  | 'courseBatch'
  | 'mobile'
  | 'cgpa'
  | 'arrearsCount'
  | 'status';

const SORT_FIELD_LABELS: Record<StudentSortField, string> = {
  regNo: 'Register No.',
  fullName: 'Student Name',
  courseBatch: 'Course & Batch',
  mobile: 'Mobile',
  cgpa: 'CGPA',
  arrearsCount: 'Arrears',
  status: 'Status',
};

const VALID_COURSES = ['All courses', 'LL.B. (3-Year)', 'B.A. LL.B. (5-Year)'] as const;
const VALID_GENDERS = ['All genders', 'Male', 'Female', 'Other'] as const;
const VALID_STATUSES = ['Any', 'Final', 'Provisional', 'Arrears', 'Discontinued'] as const;
const VALID_CASTES = ['All castes', 'OC', 'BC-A', 'BC-B', 'BC-D', 'SC', 'ST'] as const;
const VALID_FEE_STATUSES = ['Any', 'Paid', 'Not paid'] as const;
const VALID_SORT_FIELDS: readonly StudentSortField[] = [
  'regNo',
  'fullName',
  'courseBatch',
  'mobile',
  'cgpa',
  'arrearsCount',
  'status',
];

export const StudentsView: React.FC = () => {
  const {
    activeStudents,
    examFees,
    isLoadingRecords,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    hasPermission,
  } = useRecords();
  const canAdd = hasPermission('canAdd');
  const canExport = hasPermission('canExport');

  const qObj = currentRoute.routeKey === 'students' ? currentRoute.query : {};
  const search = qObj.q || '';
  const course = parseEnumParam(qObj.course, VALID_COURSES, 'All courses');
  const batch = qObj.batch || 'All batches';
  const status = parseEnumParam(qObj.status, VALID_STATUSES, 'Any');
  const gender = parseEnumParam(qObj.gender, VALID_GENDERS, 'All genders');
  const caste = parseEnumParam(qObj.caste, VALID_CASTES, 'All castes');
  const district = qObj.district || 'All districts';
  const birthMonthNum = parsePositiveIntParam(qObj.birthMonth, 0, 1, 12);
  const birthMonth = birthMonthNum > 0 ? String(birthMonthNum) : 'Any';
  const minCgpa = qObj.minCgpa || '';
  const feeStatus = parseEnumParam(qObj.feeStatus, VALID_FEE_STATUSES, 'Any');
  const feeAcademicYear = qObj.feeAy || 'All years';
  const showAdvancedFilters =
    qObj.adv === '1' ||
    birthMonth !== 'Any' ||
    caste !== 'All castes' ||
    district !== 'All districts' ||
    Boolean(minCgpa);
  const sortField = qObj.sort
    ? parseEnumParam(qObj.sort, VALID_SORT_FIELDS, 'regNo')
    : null;
  const sortDir = parseEnumParam(qObj.dir, ['asc', 'desc'] as const, 'asc');
  const page = parsePositiveIntParam(qObj.page, 1, 1, 10000);

  const [searchInput, setSearchInput] = useState(search);
  const [addModalOpen, setAddModalOpen] = useState(false);

  // Keep local search input synced when Back/Forward or Reset updates URL
  useEffect(() => {
    setSearchInput((prev) => (prev.trim() === search ? prev : search));
  }, [search, navigationNonce]);

  useRouteRestoration({
    routeKey: 'students',
    ready: !isLoadingRecords,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const commitQuery = (patch: Record<string, string | number | boolean | null | undefined>) => {
    const merged: Record<string, string | number | boolean | null | undefined> = {
      q: search || undefined,
      course: course !== 'All courses' ? course : undefined,
      batch: batch !== 'All batches' ? batch : undefined,
      status: status !== 'Any' ? status : undefined,
      gender: gender !== 'All genders' ? gender : undefined,
      caste: caste !== 'All castes' ? caste : undefined,
      district: district !== 'All districts' ? district : undefined,
      birthMonth: birthMonth !== 'Any' ? birthMonth : undefined,
      minCgpa: minCgpa || undefined,
      feeStatus: feeStatus !== 'Any' ? feeStatus : undefined,
      feeAy: feeAcademicYear !== 'All years' ? feeAcademicYear : undefined,
      adv: showAdvancedFilters ? '1' : undefined,
      sort: sortField || undefined,
      dir: sortField ? sortDir : undefined,
      page: page > 1 ? page : undefined,
      ...patch,
    };
    updateRouteQuery(merged);
  };

  const hasActiveFiltersOrSort =
    Boolean(search) ||
    course !== 'All courses' ||
    batch !== 'All batches' ||
    status !== 'Any' ||
    gender !== 'All genders' ||
    caste !== 'All castes' ||
    district !== 'All districts' ||
    birthMonth !== 'Any' ||
    Boolean(minCgpa) ||
    feeStatus !== 'Any' ||
    feeAcademicYear !== 'All years' ||
    Boolean(sortField);

  const handleResetFilters = () => {
    setSearchInput('');
    resetRouteFilters('students');
  };

  const toggleSort = (field: StudentSortField) => {
    if (sortField === field) {
      commitQuery({ dir: sortDir === 'asc' ? 'desc' : 'asc', page: undefined });
      return;
    }
    // Default numeric performance columns to highest-first on first click
    const nextDir = field === 'cgpa' || field === 'arrearsCount' ? 'desc' : 'asc';
    commitQuery({ sort: field, dir: nextDir, page: undefined });
  };

  const batchesList = useMemo(() => {
    const existing = activeStudents
      .filter((st) => course === 'All courses' || st.course === course)
      .map((st) => st.batch)
      .filter(Boolean);
    if (batch !== 'All batches') existing.push(batch);
    if (course !== 'All courses') {
      return generateBatchOptionsForCourse(course, existing);
    }
    return generateBatchOptions(existing);
  }, [activeStudents, batch, course]);

  const districtsList = useMemo(() => {
    const s = new Set<string>();
    activeStudents.forEach((st) => {
      if (st.district) s.add(st.district);
    });
    return Array.from(s).sort();
  }, [activeStudents]);

  const feeAcademicYears = useMemo(() => {
    const set = new Set<string>([currentAcademicSession()]);
    for (const f of examFees) {
      const ay = normalizeAcademicYear(f.academicYear, f.receiptDate);
      if (ay) set.add(ay);
    }
    return Array.from(set).sort().reverse();
  }, [examFees]);

  const paidStudentKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const f of examFees) {
      if (f.feeType !== 'Regular' && f.feeType !== 'Supplementary') continue;
      if (feeAcademicYear !== 'All years') {
        const ay = normalizeAcademicYear(f.academicYear, f.receiptDate);
        if (ay !== feeAcademicYear) continue;
      }
      if (f.matchedStudentId) keys.add(`id:${f.matchedStudentId}`);
      const roll = String(f.rollNo || '').trim().toUpperCase().replace(/\s+/g, '');
      if (roll) keys.add(`roll:${roll}`);
    }
    return keys;
  }, [examFees, feeAcademicYear]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const minC = minCgpa ? Number(minCgpa) : 0;
    return activeStudents.filter((st) => {
      if (q) {
        const hay = `${st.fullName} ${st.regNo} ${st.admissionNo} ${st.mobile} ${st.fatherName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (course !== 'All courses' && st.course !== course) return false;
      if (batch !== 'All batches' && st.batch !== batch) return false;
      if (status !== 'Any' && st.status !== status) return false;
      if (gender !== 'All genders') {
        const g = (st.gender || '').trim().toLowerCase();
        if (g !== gender.toLowerCase()) return false;
      }
      if (caste !== 'All castes' && st.caste !== caste) return false;
      if (district !== 'All districts' && st.district !== district) return false;
      if (birthMonth !== 'Any') {
        const m = Number(birthMonth);
        const abbr = MONTH_OPTIONS[m - 1]?.abbr || '';
        if (st.dobMonth !== m && !(abbr && st.dob.toLowerCase().includes(abbr))) {
          return false;
        }
      }
      if (minC > 0 && st.cgpa < minC) return false;
      if (feeStatus !== 'Any') {
        const normRoll = String(st.regNo || '').trim().toUpperCase().replace(/\s+/g, '');
        const hasPaid =
          paidStudentKeys.has(`id:${st.id}`) ||
          (normRoll ? paidStudentKeys.has(`roll:${normRoll}`) : false);
        if (feeStatus === 'Paid' && !hasPaid) return false;
        if (feeStatus === 'Not paid' && hasPaid) return false;
      }
      return true;
    });
  }, [activeStudents, batch, birthMonth, caste, course, district, feeStatus, gender, minCgpa, paidStudentKeys, search, status]);

  const sortedFiltered = useMemo(() => {
    if (!sortField) return filtered;
    const list = [...filtered];
    const dir = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      switch (sortField) {
        case 'regNo':
          return (
            String(a.regNo || '').localeCompare(String(b.regNo || ''), undefined, {
              numeric: true,
              sensitivity: 'base',
            }) * dir
          );
        case 'fullName':
          return (
            String(a.fullName || '').localeCompare(String(b.fullName || ''), undefined, {
              sensitivity: 'base',
            }) * dir
          );
        case 'courseBatch': {
          const ka = `${a.course || ''} ${a.batch || ''}`.trim();
          const kb = `${b.course || ''} ${b.batch || ''}`.trim();
          return ka.localeCompare(kb, undefined, { numeric: true, sensitivity: 'base' }) * dir;
        }
        case 'mobile': {
          const ma = String(a.mobile || '').trim();
          const mb = String(b.mobile || '').trim();
          if (!ma && !mb) return 0;
          if (!ma) return 1;
          if (!mb) return -1;
          return ma.localeCompare(mb, undefined, { numeric: true }) * dir;
        }
        case 'cgpa':
          return (Number(a.cgpa || 0) - Number(b.cgpa || 0)) * dir;
        case 'arrearsCount':
          return (Number(a.arrearsCount || 0) - Number(b.arrearsCount || 0)) * dir;
        case 'status':
          return (
            String(a.status || '').localeCompare(String(b.status || ''), undefined, {
              sensitivity: 'base',
            }) * dir
          );
        default:
          return 0;
      }
    });
    return list;
  }, [filtered, sortField, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedFiltered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageSlice = sortedFiltered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const summary = useMemo(() => {
    const total = filtered.length;
    const discontinued = filtered.filter((s) => s.status === 'Discontinued').length;
    const arrears = filtered.filter((s) => s.arrearsCount > 0 || s.status === 'Arrears').length;
    const cleared = Math.max(0, total - arrears - discontinued);
    const ranked = filtered.filter((s) => s.cgpa > 0);
    const avgCgpa =
      ranked.length > 0
        ? (ranked.reduce((acc, s) => acc + s.cgpa, 0) / ranked.length).toFixed(2)
        : '0.00';
    return { total, cleared, arrears, discontinued, avgCgpa };
  }, [filtered]);

  const statusBadge = (stStatus: string, reason?: string) => {
    if (stStatus === 'Final') {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-md">
          Final
        </span>
      );
    }
    if (stStatus === 'Provisional') {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md">
          Provisional
        </span>
      );
    }
    if (stStatus === 'Discontinued') {
      return (
        <span
          title={reason || 'Discontinued (AKNU Rule 3 / Readmission required)'}
          className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container border border-light-error/30 font-label text-label-md"
        >
          Discontinued
        </span>
      );
    }
    return (
      <span className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md">
        Arrears
      </span>
    );
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-gutter-md pb-gutter-sm border-b border-light-outline-variant">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
            Students
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
            Filter by caste, date of birth, marks, arrears and more. Select a row for the full profile.
          </p>
        </div>
        {canAdd && (
          <button
            type="button"
            onClick={() => setAddModalOpen(true)}
            className="inline-flex items-center justify-center gap-gutter-sm px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container transition-colors duration-state-change cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              person_add
            </span>
            <span className="font-label text-label-lg whitespace-nowrap">Add student</span>
          </button>
        )}
      </header>

      {/* Filter Toolbar */}
      <section
        aria-label="Student filters"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-[minmax(200px,2fr)_repeat(4,minmax(125px,1fr))_auto] gap-gutter-sm items-end">
          <label className="sm:col-span-2 xl:col-span-1 flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Search</span>
            <div className="relative flex items-center">
              <span
                className="material-symbols-outlined text-light-on-surface-variant text-[18px] absolute left-3 pointer-events-none"
                aria-hidden="true"
              >
                search
              </span>
              <input
                type="search"
                value={searchInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setSearchInput(val);
                  commitQuery({ q: val.trim() || undefined, page: undefined });
                }}
                placeholder="Name, register no., admission no., mobile, father's name"
                className="w-full pl-9 pr-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
              />
            </div>
          </label>
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Course</span>
            <select
              value={course}
              onChange={(e) => {
                const nextCourse = e.target.value;
                const clearBatch =
                  nextCourse !== 'All courses' &&
                  batch !== 'All batches' &&
                  !isBatchValidForCourse(batch, nextCourse);
                commitQuery({
                  course: nextCourse !== 'All courses' ? nextCourse : undefined,
                  batch: clearBatch ? undefined : batch !== 'All batches' ? batch : undefined,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
            >
              <option>All courses</option>
              <option>LL.B. (3-Year)</option>
              <option>B.A. LL.B. (5-Year)</option>
            </select>
          </label>
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Batch</span>
            <select
              value={batch}
              onChange={(e) => {
                const v = e.target.value;
                commitQuery({ batch: v !== 'All batches' ? v : undefined, page: undefined });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
            >
              <option>All batches</option>
              {batchesList.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Gender</span>
            <select
              value={gender}
              onChange={(e) => {
                const v = e.target.value;
                commitQuery({ gender: v !== 'All genders' ? v : undefined, page: undefined });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
            >
              <option>All genders</option>
              <option>Male</option>
              <option>Female</option>
              <option>Other</option>
            </select>
          </label>
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Result status
            </span>
            <select
              value={status}
              onChange={(e) => {
                const v = e.target.value;
                commitQuery({ status: v !== 'Any' ? v : undefined, page: undefined });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
            >
              <option>Any</option>
              <option>Final</option>
              <option>Provisional</option>
              <option>Arrears</option>
              <option>Discontinued</option>
            </select>
          </label>
          <div className="flex items-center justify-end gap-gutter-xs">
            <button
              type="button"
              onClick={() => commitQuery({ adv: showAdvancedFilters ? undefined : '1' })}
              aria-expanded={showAdvancedFilters}
              className={`inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm border transition-colors cursor-pointer ${
                showAdvancedFilters
                  ? 'bg-light-primary text-light-on-primary border-light-primary'
                  : 'bg-light-surface-container-lowest text-light-primary border-light-outline-variant hover:bg-light-surface-container-low'
              }`}
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                tune
              </span>
              <span className="font-label text-label-md whitespace-nowrap">Filters</span>
            </button>
            {hasActiveFiltersOrSort && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer whitespace-nowrap"
              >
                Reset filters
              </button>
            )}
            {canExport && (
              <button
                type="button"
                onClick={() => exportFilteredStudents(sortedFiltered)}
                className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  download
                </span>
                <span className="font-label text-label-md whitespace-nowrap">Export</span>
              </button>
            )}
          </div>
        </div>

        {showAdvancedFilters && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant items-end">
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Caste</span>
              <select
                value={caste}
                onChange={(e) => {
                  const v = e.target.value;
                  commitQuery({ caste: v !== 'All castes' ? v : undefined, page: undefined });
                }}
                className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option>All castes</option>
                <option>OC</option>
                <option>BC-A</option>
                <option>BC-B</option>
                <option>BC-D</option>
                <option>SC</option>
                <option>ST</option>
              </select>
            </label>

            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">District</span>
              <select
                value={district}
                onChange={(e) => {
                  const v = e.target.value;
                  commitQuery({ district: v !== 'All districts' ? v : undefined, page: undefined });
                }}
                className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option>All districts</option>
                {districtsList.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">
                Birth month
              </span>
              <select
                value={birthMonth}
                onChange={(e) => {
                  const v = e.target.value;
                  commitQuery({ birthMonth: v !== 'Any' ? v : undefined, page: undefined });
                }}
                className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option value="Any">Any month</option>
                {MONTH_OPTIONS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex items-end gap-gutter-sm">
                <label className="flex-1 flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Min CGPA
                  </span>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="10"
                    value={minCgpa}
                    onChange={(e) => {
                      const v = e.target.value;
                      commitQuery({ minCgpa: v.trim() || undefined, page: undefined });
                    }}
                    placeholder="e.g. 8.0"
                    className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-mono text-mono-md"
                  />
                </label>
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer whitespace-nowrap"
                >
                  Reset
                </button>
              </div>
            </div>
          )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant items-end">
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Exam fee status
            </span>
            <select
              value={feeStatus}
              onChange={(e) => {
                const v = e.target.value as 'Any' | 'Paid' | 'Not paid';
                commitQuery({ feeStatus: v !== 'Any' ? v : undefined, page: undefined });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="Any">All fee statuses</option>
              <option value="Paid">Fee paid (Regular / Supply)</option>
              <option value="Not paid">Not paid</option>
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Fee academic year
            </span>
            <select
              value={feeAcademicYear}
              onChange={(e) => {
                const v = e.target.value;
                commitQuery({ feeAy: v !== 'All years' ? v : undefined, page: undefined });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="All years">All academic years</option>
              {feeAcademicYears.map((ay) => (
                <option key={ay} value={ay}>
                  {ay}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      {/* Summary Strip */}
      <div className="flex flex-wrap items-center gap-gutter-sm">
        {isLoadingRecords && activeStudents.length === 0 ? (
          <span className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-light-primary animate-pulse">
            Loading student counts...
          </span>
        ) : (
          <>
            <span className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-light-on-surface tabular-nums">
              {summary.total} students
            </span>
            <span className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-success tabular-nums">
              {summary.cleared} cleared all
            </span>
            <span className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-light-error tabular-nums">
              {summary.arrears} with arrears
            </span>
            {summary.discontinued > 0 && (
              <button
                type="button"
                onClick={() => {
                  const next = status === 'Discontinued' ? 'Any' : 'Discontinued';
                  commitQuery({ status: next !== 'Any' ? next : undefined, page: undefined });
                }}
                className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-error-container border border-light-error/30 font-label text-label-md text-light-on-error-container tabular-nums cursor-pointer"
              >
                {summary.discontinued} discontinued
              </button>
            )}
            <span className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-light-on-surface-variant tabular-nums">
              Avg CGPA {summary.avgCgpa}
            </span>
          </>
        )}
        {sortField && (
          <button
            type="button"
            onClick={() => {
              commitQuery({ sort: undefined, dir: undefined, page: undefined });
            }}
            className="inline-flex items-center gap-gutter-xs px-3 py-1 rounded-sm bg-light-surface-container-lowest border border-light-primary/40 font-label text-label-md text-light-primary hover:bg-light-surface-container-low cursor-pointer"
          >
            <span>
              Ordered by {SORT_FIELD_LABELS[sortField]} ({sortDir === 'asc' ? 'A→Z / Low→High' : 'Z→A / High→Low'})
            </span>
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              close
            </span>
          </button>
        )}
      </div>

      {/* Student Directory Table */}
      <section
        aria-label="Students directory"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden"
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                {(
                  [
                    { field: 'regNo', label: 'Register No.', align: 'left' },
                    { field: 'fullName', label: 'Student Name', align: 'left' },
                    { field: 'courseBatch', label: 'Course & Batch', align: 'left' },
                    { field: 'mobile', label: 'Mobile', align: 'left' },
                    { field: 'cgpa', label: 'CGPA', align: 'right' },
                    { field: 'arrearsCount', label: 'Arrears', align: 'right' },
                    { field: 'status', label: 'Status', align: 'left' },
                  ] as const
                ).map((col) => {
                  const isActive = sortField === col.field;
                  const iconName = isActive
                    ? sortDir === 'asc'
                      ? 'arrow_upward'
                      : 'arrow_downward'
                    : 'unfold_more';
                  return (
                    <th
                      key={col.field}
                      scope="col"
                      aria-sort={
                        isActive ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
                      }
                      className={`px-4 py-2.5 uppercase ${
                        col.align === 'right' ? 'text-right' : 'text-left'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(col.field)}
                        title={`Sort by ${col.label}`}
                        className={`inline-flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors duration-state-change focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary rounded-xs ${
                          col.align === 'right' ? 'flex-row-reverse' : ''
                        } ${
                          isActive
                            ? 'text-light-primary font-semibold'
                            : 'text-light-on-surface-variant hover:text-light-on-surface'
                        }`}
                      >
                        <span className="font-label text-label-md">{col.label}</span>
                        <span
                          className={`material-symbols-outlined text-[16px] ${
                            isActive ? 'text-light-primary' : 'text-light-on-surface-variant/70'
                          }`}
                          aria-hidden="true"
                        >
                          {iconName}
                        </span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-light-outline-variant">
              {isLoadingRecords && activeStudents.length === 0 ? (
                <TableSkeletonRows rows={6} cols={7} label="Loading students from RGIL server..." />
              ) : pageSlice.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center font-body text-body-md text-light-on-surface-variant">
                    {activeStudents.length === 0
                      ? 'No students uploaded yet. Use Bulk upload, Fetch from AKNU, or Add student to get started.'
                      : 'No students match the selected filters.'}
                  </td>
                </tr>
              ) : (
                pageSlice.map((st) => (
                  <tr
                    key={st.id}
                    data-nav-row-id={st.id}
                    onClick={() =>
                      navigate('student-details', {
                        studentId: st.id,
                        rowId: st.id,
                        peerStudentIds: sortedFiltered.map((s) => s.id),
                      })
                    }
                    className="hover:bg-light-surface-container-low cursor-pointer transition-colors duration-state-change"
                  >
                    <td className="px-4 py-3 font-mono text-mono-md text-light-primary tabular-nums">
                      {st.regNo ? (
                        st.regNo
                      ) : (
                        <div className="flex flex-col items-start gap-1">
                          <span>{st.admissionNo || '—'}</span>
                          <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-[11px]">
                            Register No pending
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-body text-body-md text-light-on-surface font-semibold">
                      <div className="flex items-center gap-3">
                        {st.passportPhotoUrl &&
                        /^\/api\/students\/[a-zA-Z0-9_%-]+\/photo(?:\?v=\d+)?$/.test(st.passportPhotoUrl) ? (
                          <img
                            src={st.passportPhotoUrl}
                            alt={st.fullName}
                            loading="lazy"
                            className="w-12 h-14 object-cover object-top rounded-sm border border-light-outline-variant bg-light-surface-container-low shadow-xs shrink-0"
                          />
                        ) : null}
                        <span>{st.fullName}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-body text-body-md text-light-on-surface-variant">
                      <div>
                        {st.course.replace(' (5-Year)', '')} · <span className="text-light-on-surface">{st.batch}</span>
                      </div>
                      {(st.originalBatch && st.originalBatch !== st.batch) || st.transferStatus ? (
                        <div className="font-mono text-[11px] text-light-primary mt-0.5">
                          {st.originalBatch && st.originalBatch !== st.batch ? `Orig. ${st.originalBatch}` : ''}
                          {st.originalBatch && st.originalBatch !== st.batch && st.transferStatus ? ' · ' : ''}
                          {st.transferStatus === 'Readmitted'
                            ? 'Readmitted'
                            : st.transferStatus === 'Transferred In'
                              ? 'Transferred In'
                              : st.transferStatus === 'Transferred Out'
                                ? 'Transferred Out'
                                : ''}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                      {st.mobile || '—'}
                    </td>
                    <td className="px-4 py-3 font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                      {st.cgpa.toFixed(2)}
                    </td>
                    <td
                      className={`px-4 py-3 font-mono text-mono-md text-right tabular-nums ${
                        st.arrearsCount > 0 ? 'text-light-error' : 'text-light-on-surface-variant'
                      }`}
                    >
                      {st.arrearsCount}
                    </td>
                    <td className="px-4 py-3">{statusBadge(st.status, st.discontinuedReason)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <footer className="px-4 py-3 border-t border-light-outline-variant bg-light-surface-container-low flex items-center justify-between gap-gutter-md">
          <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
            Showing {filtered.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, filtered.length)} of {filtered.length} students
          </span>
          <div className="flex items-center gap-gutter-sm">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => {
                const nextP = Math.max(1, safePage - 1);
                commitQuery({ page: nextP > 1 ? nextP : undefined });
              }}
              className="px-3 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container disabled:bg-light-surface-container disabled:text-light-on-surface-variant disabled:cursor-not-allowed font-label text-label-md cursor-pointer"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => {
                const nextP = Math.min(totalPages, safePage + 1);
                commitQuery({ page: nextP > 1 ? nextP : undefined });
              }}
              className="px-3 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container disabled:bg-light-surface-container disabled:text-light-on-surface-variant disabled:cursor-not-allowed font-label text-label-md cursor-pointer"
            >
              Next
            </button>
          </div>
        </footer>
      </section>

      <AddStudentModal open={addModalOpen} onClose={() => setAddModalOpen(false)} />
    </div>
  );
};
