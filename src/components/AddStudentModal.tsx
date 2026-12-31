import React, { useEffect, useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import {
  cleanAdmissionCategory,
  courseKeyOf,
  decodeRegNo,
  defaultBatchForCourse,
  DISCONTINUATION_REASONS,
  formatBatchForStartYear,
  generateBatchOptionsForCourse,
  isBatchValidForCourse,
  parseBatchSpan,
} from '../data/aknuCatalog';
import type { StudentRecord, StudentStatus } from '../types/academic';
import {
  extractDigitsClient,
  isMaskedAadhaarFormatClient,
  isValidVerhoeffAadhaarClient,
} from '../utils/aadhaar';

const DEFAULT_ADMISSION_QUOTAS = ['Convener', 'Management', 'Spot'];
const DEFAULT_SPECIAL_CATEGORIES = [
  'None',
  'CAP (Children of Armed Personnel)',
  'PH (Physically Handicapped)',
  'EWS (Economically Weaker Section)',
  'NCC',
  'Sports',
];

const INTER_BOARD_OPTIONS = [
  'BIEAP (Board of Intermediate Education, AP)',
  'TS BIE (Telangana State Board of Intermediate Education)',
  'SBTET AP (State Board of Technical Education & Training)',
  'CBSE (Central Board of Secondary Education)',
  'ISC / CISCE',
  'NIOS (National Institute of Open Schooling)',
  'Other',
];

const SSC_BOARD_OPTIONS = [
  'BSEAP (Board of Secondary Education, AP)',
  'TS BSE (Telangana State Board of Secondary Education)',
  'CBSE (Central Board of Secondary Education)',
  'ICSE / CISCE',
  'NIOS (National Institute of Open Schooling)',
  'Other',
];

const CUSTOM_QUOTAS_KEY = 'rgil_custom_admission_quotas_v1';
const CUSTOM_SPECIAL_CATS_KEY = 'rgil_custom_special_categories_v1';

function loadCustomList(storageKey: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => String(v || '').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function saveCustomList(storageKey: string, items: string[]): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
}

function normalizeScholarshipValue(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(yes|y|true|eligible)$/i.test(s)) return 'Yes';
  if (/^(no|n|false|not\s*eligible|nil|none)$/i.test(s)) return 'No';
  return s;
}

function matchBoardOption(raw: string, options: string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const exact = options.find((opt) => opt.toLowerCase() === trimmed.toLowerCase());
  if (exact) return exact;
  const upper = trimmed.toUpperCase();
  if (
    upper === 'BIEAP' ||
    upper === 'BIEAP (AP)' ||
    upper === 'AP INTER' ||
    upper.includes('BIEAP') ||
    upper.includes('BOARD OF INTERMEDIATE EDUCATION, AP')
  ) {
    return options[0];
  }
  if (
    upper === 'BSEAP' ||
    upper === 'BSEAP (AP)' ||
    upper === 'AP SSC' ||
    upper === 'SSC' ||
    upper.includes('BSEAP') ||
    upper.includes('BOARD OF SECONDARY EDUCATION, AP')
  ) {
    return options[0];
  }
  if (upper === 'TSBIE' || upper === 'TS BIE') return options[1];
  if (upper === 'TSBSE' || upper === 'TS BSE') return options[1];
  if (upper === 'SBTET' || upper === 'SBTET AP') {
    const found = options.find((o) => o.startsWith('SBTET'));
    if (found) return found;
  }
  if (upper === 'CBSE') {
    const found = options.find((o) => o.startsWith('CBSE'));
    if (found) return found;
  }
  if (upper === 'ICSE' || upper === 'ISC' || upper === 'CISCE') {
    const found = options.find((o) => o.includes('CISCE'));
    if (found) return found;
  }
  if (upper === 'NIOS') {
    const found = options.find((o) => o.startsWith('NIOS'));
    if (found) return found;
  }
  return trimmed;
}

interface AddStudentModalProps {
  open: boolean;
  onClose: () => void;
  editingStudent?: StudentRecord | null;
}

type ModalTab = 'identity' | 'contact' | 'education';

interface StudentFormState {
  regNo: string;
  admissionNo: string;
  fullName: string;
  course: string;
  batch: string;
  status: StudentStatus;
  discontinuedReason: string;
  discontinuedSemester: number;
  breakOfStudyAvailed: boolean;
  lawcetHallTicket: string;
  lawcetRank: string;
  gender: string;
  dob: string;
  aadhaarMasked: string;
  aadhaarName: string;
  aadhaarConsentNote: string;
  identificationMarks: string;
  apaarId: string;
  bloodGroup: string;
  caste: string;
  subCaste: string;
  scholarship: string;
  admissionCategory: string;
  specialCategory: string;
  fatherName: string;
  motherName: string;
  parentMobile: string;
  occupation: string;
  mobile: string;
  alternateMobile: string;
  email: string;
  doorNo: string;
  street: string;
  areaLocation: string;
  villageTown: string;
  mandal: string;
  district: string;
  state: string;
  pinCode: string;
  degreeCourseName: string;
  degreeBranch: string;
  degreeHallTicket: string;
  degreeCgpaPercentage: string;
  degreePassedYearMonth: string;
  degreeCollegeName: string;
  degreeUniversity: string;
  interBoardName: string;
  interOtherBoardName: string;
  interHallTicket: string;
  interMarks: string;
  interPassedYearMonth: string;
  interInstitution: string;
  sscBoardName: string;
  sscOtherBoardName: string;
  sscHallTicket: string;
  sscGpa: string;
  sscPassedYearMonth: string;
  sscSchool: string;
}

function emptyFormState(): StudentFormState {
  const defaultCourse = 'LL.B. (3-Year)';
  return {
    regNo: '',
    admissionNo: '',
    fullName: '',
    course: defaultCourse,
    batch: defaultBatchForCourse(defaultCourse),
    status: 'Provisional',
    discontinuedReason: '',
    discontinuedSemester: 0,
    breakOfStudyAvailed: false,
    lawcetHallTicket: '',
    lawcetRank: '',
    gender: '',
    dob: '',
    aadhaarMasked: '',
    aadhaarName: '',
    aadhaarConsentNote: '',
    identificationMarks: '',
    apaarId: '',
    bloodGroup: '',
    caste: '',
    subCaste: '',
    scholarship: '',
    admissionCategory: '',
    specialCategory: 'None',
    fatherName: '',
    motherName: '',
    parentMobile: '',
    occupation: '',
    mobile: '',
    alternateMobile: '',
    email: '',
    doorNo: '',
    street: '',
    areaLocation: '',
    villageTown: '',
    mandal: '',
    district: '',
    state: 'Andhra Pradesh',
    pinCode: '',
    degreeCourseName: '',
    degreeBranch: '',
    degreeHallTicket: '',
    degreeCgpaPercentage: '',
    degreePassedYearMonth: '',
    degreeCollegeName: '',
    degreeUniversity: '',
    interBoardName: '',
    interOtherBoardName: '',
    interHallTicket: '',
    interMarks: '',
    interPassedYearMonth: '',
    interInstitution: '',
    sscBoardName: '',
    sscOtherBoardName: '',
    sscHallTicket: '',
    sscGpa: '',
    sscPassedYearMonth: '',
    sscSchool: '',
  };
}

function formStateFromStudent(s: StudentRecord): StudentFormState {
  return {
    regNo: s.regNo || '',
    admissionNo: s.admissionNo || '',
    fullName: s.fullName || '',
    course: s.course || 'LL.B. (3-Year)',
    batch: s.batch || defaultBatchForCourse(s.course || 'LL.B. (3-Year)'),
    status: s.status || 'Provisional',
    discontinuedReason: s.discontinuedReason || '',
    discontinuedSemester: s.discontinuedSemester || 0,
    breakOfStudyAvailed: Boolean(s.breakOfStudyAvailed),
    lawcetHallTicket: s.lawcetHallTicket || '',
    lawcetRank: s.lawcetRank ? String(s.lawcetRank) : '',
    gender: s.gender || '',
    dob: s.dob || '',
    aadhaarMasked: s.aadhaarMasked || '',
    aadhaarName: s.aadhaarName || '',
    aadhaarConsentNote: s.aadhaarConsentNote || '',
    identificationMarks: s.identificationMarks || '',
    apaarId: s.apaarId || '',
    bloodGroup: s.bloodGroup || '',
    caste: s.caste || '',
    subCaste: s.subCaste || '',
    scholarship: normalizeScholarshipValue(s.scholarship),
    admissionCategory: s.admissionCategory ? cleanAdmissionCategory(s.admissionCategory) : '',
    specialCategory: s.specialCategory || 'None',
    fatherName: s.fatherName || '',
    motherName: s.motherName || '',
    parentMobile: s.parentMobile || '',
    occupation: s.occupation || '',
    mobile: s.mobile || '',
    alternateMobile: s.alternateMobile || '',
    email: s.email || s.formEmail || '',
    doorNo: s.doorNo || '',
    street: s.street || '',
    areaLocation: s.areaLocation || '',
    villageTown: s.villageTown || '',
    mandal: s.mandal || '',
    district: s.district || '',
    state: s.state || 'Andhra Pradesh',
    pinCode: s.pinCode || '',
    degreeCourseName: s.degreeCourseName || '',
    degreeBranch: s.degreeBranch || '',
    degreeHallTicket: s.degreeHallTicket || '',
    degreeCgpaPercentage: s.degreeCgpaPercentage || '',
    degreePassedYearMonth: s.degreePassedYearMonth || '',
    degreeCollegeName: s.degreeCollegeName || '',
    degreeUniversity: s.degreeUniversity || '',
    interBoardName: matchBoardOption(s.interBoardName || '', INTER_BOARD_OPTIONS),
    interOtherBoardName: s.interOtherBoardName || '',
    interHallTicket: s.interHallTicket || '',
    interMarks: s.interMarks || s.interPercentage || '',
    interPassedYearMonth: s.interPassedYearMonth || '',
    interInstitution: s.interInstitution || '',
    sscBoardName: matchBoardOption(s.sscBoardName || '', SSC_BOARD_OPTIONS),
    sscOtherBoardName: s.sscOtherBoardName || '',
    sscHallTicket: s.sscHallTicket || '',
    sscGpa: s.sscGpa || '',
    sscPassedYearMonth: s.sscPassedYearMonth || '',
    sscSchool: s.sscSchool || '',
  };
}

const INPUT_CLASS =
  'px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md disabled:bg-light-surface-container-low disabled:opacity-75';

const MONO_INPUT_CLASS =
  'px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-mono text-mono-md disabled:bg-light-surface-container-low disabled:opacity-75';

export const AddStudentModal: React.FC<AddStudentModalProps> = ({
  open,
  onClose,
  editingStudent,
}) => {
  const { activeStudents, addStudent, updateStudent } = useRecords();
  const [activeTab, setActiveTab] = useState<ModalTab>('identity');
  const [form, setForm] = useState<StudentFormState>(emptyFormState);
  const [errorMsg, setErrorMsg] = useState('');
  const [saving, setSaving] = useState(false);

  const [customQuotas, setCustomQuotas] = useState<string[]>(() => loadCustomList(CUSTOM_QUOTAS_KEY));
  const [addingQuota, setAddingQuota] = useState(false);
  const [newQuotaInput, setNewQuotaInput] = useState('');

  const [customSpecialCategories, setCustomSpecialCategories] = useState<string[]>(() =>
    loadCustomList(CUSTOM_SPECIAL_CATS_KEY),
  );
  const [addingSpecialCat, setAddingSpecialCat] = useState(false);
  const [newSpecialCatInput, setNewSpecialCatInput] = useState('');

  const isFiveYearCourse = courseKeyOf(form.course) === 'BALLB';

  const batchOptions = useMemo(() => {
    const existing = activeStudents
      .filter((s) => courseKeyOf(s.course, s.regNo) === courseKeyOf(form.course))
      .map((s) => s.batch)
      .filter(Boolean);
    if (editingStudent?.batch && isBatchValidForCourse(editingStudent.batch, form.course)) {
      existing.push(editingStudent.batch);
    }
    return generateBatchOptionsForCourse(form.course, existing);
  }, [activeStudents, editingStudent?.batch, form.course]);

  const admissionQuotaOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const addUnique = (val?: string) => {
      const clean = String(val || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean);
    };
    DEFAULT_ADMISSION_QUOTAS.forEach(addUnique);
    customQuotas.forEach(addUnique);
    activeStudents.forEach((s) => {
      if (s.admissionCategory) addUnique(cleanAdmissionCategory(s.admissionCategory));
    });
    if (form.admissionCategory) addUnique(form.admissionCategory);
    return out;
  }, [activeStudents, customQuotas, form.admissionCategory]);

  const specialCategoryOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const addUnique = (val?: string) => {
      const clean = String(val || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean);
    };
    DEFAULT_SPECIAL_CATEGORIES.forEach(addUnique);
    customSpecialCategories.forEach(addUnique);
    activeStudents.forEach((s) => {
      if (s.specialCategory) addUnique(s.specialCategory);
    });
    if (form.specialCategory) addUnique(form.specialCategory);
    return out;
  }, [activeStudents, customSpecialCategories, form.specialCategory]);

  const interBoardDropdownOptions = useMemo(() => {
    const cur = form.interBoardName.trim();
    if (cur && !INTER_BOARD_OPTIONS.includes(cur)) {
      return [cur, ...INTER_BOARD_OPTIONS];
    }
    return INTER_BOARD_OPTIONS;
  }, [form.interBoardName]);

  const sscBoardDropdownOptions = useMemo(() => {
    const cur = form.sscBoardName.trim();
    if (cur && !SSC_BOARD_OPTIONS.includes(cur)) {
      return [cur, ...SSC_BOARD_OPTIONS];
    }
    return SSC_BOARD_OPTIONS;
  }, [form.sscBoardName]);

  useEffect(() => {
    if (!open) return;
    setActiveTab('identity');
    setErrorMsg('');
    setAddingQuota(false);
    setNewQuotaInput('');
    setAddingSpecialCat(false);
    setNewSpecialCatInput('');
    if (editingStudent) {
      const nextForm = formStateFromStudent(editingStudent);
      if (!isBatchValidForCourse(nextForm.batch, nextForm.course)) {
        const parsed = parseBatchSpan(nextForm.batch);
        nextForm.batch = parsed
          ? formatBatchForStartYear(parsed.startYear, nextForm.course)
          : defaultBatchForCourse(nextForm.course);
      }
      setForm(nextForm);
    } else {
      setForm(emptyFormState());
    }
  }, [editingStudent, open]);

  if (!open) return null;

  const handleAddCustomQuota = () => {
    const cleaned = newQuotaInput.trim();
    if (!cleaned) return;
    const existing = admissionQuotaOptions.find((q) => q.toLowerCase() === cleaned.toLowerCase());
    if (existing) {
      setField('admissionCategory', existing);
    } else {
      const next = [...customQuotas, cleaned];
      setCustomQuotas(next);
      saveCustomList(CUSTOM_QUOTAS_KEY, next);
      setField('admissionCategory', cleaned);
    }
    setNewQuotaInput('');
    setAddingQuota(false);
  };

  const handleAddCustomSpecialCategory = () => {
    const cleaned = newSpecialCatInput.trim();
    if (!cleaned) return;
    const existing = specialCategoryOptions.find((c) => c.toLowerCase() === cleaned.toLowerCase());
    if (existing) {
      setField('specialCategory', existing);
    } else {
      const next = [...customSpecialCategories, cleaned];
      setCustomSpecialCategories(next);
      saveCustomList(CUSTOM_SPECIAL_CATS_KEY, next);
      setField('specialCategory', cleaned);
    }
    setNewSpecialCatInput('');
    setAddingSpecialCat(false);
  };

  const isDiscontinuedLocked = editingStudent?.status === 'Discontinued';

  const setField = <K extends keyof StudentFormState>(key: K, value: StudentFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanReg = form.regNo.trim();
    const cleanAdm = form.admissionNo.trim();
    const cleanLawcet = form.lawcetHallTicket.trim();
    const cleanName = form.fullName.trim();
    if ((!cleanReg && !cleanAdm && !cleanLawcet) || !cleanName) {
      setActiveTab('identity');
      setErrorMsg(
        'Register Number (or Admission Number for first-year students) and Full Name as per SSC are required.',
      );
      return;
    }
    if (!isBatchValidForCourse(form.batch, form.course)) {
      setActiveTab('identity');
      setErrorMsg(
        `Selected batch (${form.batch}) does not match ${form.course}. Please select a valid ${
          isFiveYearCourse ? '5-year' : '3-year'
        } batch.`,
      );
      return;
    }

    setErrorMsg('');
    setSaving(true);
    try {
      const effectiveStatus: StudentStatus = isDiscontinuedLocked ? 'Discontinued' : form.status;
      const cleanReason = effectiveStatus === 'Discontinued' ? form.discontinuedReason.trim() : '';
      const cleanDiscSem = effectiveStatus === 'Discontinued' ? Number(form.discontinuedSemester) || 0 : 0;
      const parsedRank = Number.parseInt(form.lawcetRank.replace(/[^\d]/g, ''), 10) || 0;

      const composedDoorStreet =
        [form.doorNo.trim(), form.street.trim()].filter(Boolean).join(', ') ||
        editingStudent?.doorStreet ||
        '';
      const composedAreaMandal =
        [form.areaLocation.trim(), form.villageTown.trim(), form.mandal.trim()]
          .filter(Boolean)
          .join(', ') ||
        editingStudent?.areaMandal ||
        '';
      const composedInterBoardYear =
        [form.interBoardName.trim() || form.interOtherBoardName.trim(), form.interPassedYearMonth.trim()]
          .filter(Boolean)
          .join(' · ') ||
        editingStudent?.interBoardYear ||
        '';
      const composedSscBoardYear =
        [form.sscBoardName.trim() || form.sscOtherBoardName.trim(), form.sscPassedYearMonth.trim()]
          .filter(Boolean)
          .join(' · ') ||
        editingStudent?.sscBoardYear ||
        '';

      const sharedPayload: Partial<StudentRecord> = {
        admissionNo: form.admissionNo.trim() || editingStudent?.admissionNo || '',
        fullName: cleanName,
        course: form.course,
        batch: form.batch,
        status: effectiveStatus,
        discontinuedReason: cleanReason,
        discontinuedSemester: cleanDiscSem,
        breakOfStudyAvailed: form.breakOfStudyAvailed,
        lawcetHallTicket: form.lawcetHallTicket.trim(),
        lawcetRank: parsedRank,
        gender: form.gender,
        dob: form.dob.trim(),
        aadhaarMasked: form.aadhaarMasked.trim(),
        aadhaarName: form.aadhaarName.trim(),
        aadhaarConsentNote: form.aadhaarConsentNote.trim(),
        identificationMarks: form.identificationMarks.trim(),
        apaarId: form.apaarId.trim(),
        bloodGroup: form.bloodGroup,
        caste: form.caste,
        subCaste: form.subCaste.trim(),
        passportPhotoUrl: editingStudent?.passportPhotoUrl || '',
        scholarship: form.scholarship.trim(),
        allotmentOrderUrl: editingStudent?.allotmentOrderUrl || '',
        admissionCategory: form.admissionCategory.trim(),
        specialCategory: form.specialCategory.trim() || 'None',
        fatherName: form.fatherName.trim(),
        motherName: form.motherName.trim(),
        parentMobile: form.parentMobile.trim(),
        occupation: form.occupation.trim(),
        mobile: form.mobile.trim(),
        alternateMobile: form.alternateMobile.trim(),
        email: form.email.trim().toLowerCase(),
        formEmail: editingStudent?.formEmail || '',
        doorNo: form.doorNo.trim(),
        street: form.street.trim(),
        areaLocation: form.areaLocation.trim(),
        villageTown: form.villageTown.trim(),
        mandal: form.mandal.trim(),
        doorStreet: composedDoorStreet,
        areaMandal: composedAreaMandal,
        district: form.district.trim(),
        state: form.state.trim(),
        pinCode: form.pinCode.trim(),
        degreeCourseName: isFiveYearCourse ? '' : form.degreeCourseName.trim(),
        degreeBranch: isFiveYearCourse ? '' : form.degreeBranch.trim(),
        degreeHallTicket: isFiveYearCourse ? '' : form.degreeHallTicket.trim(),
        degreeCgpaPercentage: isFiveYearCourse ? '' : form.degreeCgpaPercentage.trim(),
        degreePassedYearMonth: isFiveYearCourse ? '' : form.degreePassedYearMonth.trim(),
        degreeCollegeName: isFiveYearCourse ? '' : form.degreeCollegeName.trim(),
        degreeUniversity: isFiveYearCourse ? '' : form.degreeUniversity.trim(),
        interBoardName: form.interBoardName.trim(),
        interOtherBoardName: form.interOtherBoardName.trim(),
        interHallTicket: form.interHallTicket.trim(),
        interMarks: form.interMarks.trim(),
        interPercentage: form.interMarks.trim() || editingStudent?.interPercentage || '',
        interPassedYearMonth: form.interPassedYearMonth.trim(),
        interInstitution: form.interInstitution.trim(),
        interBoardYear: composedInterBoardYear,
        sscBoardName: form.sscBoardName.trim(),
        sscOtherBoardName: form.sscOtherBoardName.trim(),
        sscHallTicket: form.sscHallTicket.trim(),
        sscGpa: form.sscGpa.trim(),
        sscPassedYearMonth: form.sscPassedYearMonth.trim(),
        sscSchool: form.sscSchool.trim(),
        sscBoardYear: composedSscBoardYear,
      };

      if (editingStudent) {
        const statusChanged =
          effectiveStatus !== editingStudent.status ||
          cleanReason !== (editingStudent.discontinuedReason || '') ||
          cleanDiscSem !== (editingStudent.discontinuedSemester || 0);
        await updateStudent(editingStudent.id, {
          ...sharedPayload,
          ...(!editingStudent.regNo && cleanReg ? { regNo: cleanReg } : {}),
          statusManuallyEdited: statusChanged ? true : Boolean(editingStudent.statusManuallyEdited),
        });
      } else {
        await addStudent({
          ...sharedPayload,
          regNo: cleanReg || (!cleanAdm ? cleanLawcet : ''),
          fullName: cleanName,
          course: form.course,
          batch: form.batch,
          status: form.status,
          statusManuallyEdited: form.status === 'Discontinued',
        });
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save student record.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="student-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-gutter-md"
    >
      <div className="w-full max-w-3xl max-h-[92vh] overflow-hidden bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant rounded shadow-lg flex flex-col">
        <header className="flex items-center justify-between gap-gutter-sm px-gutter-lg py-gutter-md border-b border-light-outline-variant shrink-0">
          <div>
            <h2 id="student-modal-title" className="font-headline text-headline-md text-light-on-surface">
              {editingStudent ? 'Edit Student Details' : 'Add New Student'}
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              {editingStudent
                ? editingStudent.regNo
                  ? `Updating register no. ${editingStudent.regNo}`
                  : `Updating admission no. ${editingStudent.admissionNo || 'Register No pending'}`
                : 'Complete RGIL admission profile (identity, LAWCET, address, degree, inter & SSC)'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1.5 rounded-sm text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </header>

        {/* Section Tabs */}
        <div
          role="tablist"
          aria-label="Student form sections"
          className="flex flex-wrap items-center gap-gutter-xs px-gutter-lg pt-gutter-sm border-b border-light-outline-variant bg-light-surface-container-low shrink-0"
        >
          {(
            [
              { id: 'identity', label: '1. Enrollment & Identity', icon: 'badge' },
              { id: 'contact', label: '2. Parents, Contact & Address', icon: 'home_pin' },
              {
                id: 'education',
                label: isFiveYearCourse ? '3. Inter (10+2) & 10th / SSC' : '3. Degree, Inter & 10th / SSC',
                icon: 'school',
              },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 border-b-2 font-label text-label-md transition-colors cursor-pointer ${
                  active
                    ? 'border-light-primary text-light-primary bg-light-surface-container-lowest'
                    : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
                }`}
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  {tab.icon}
                </span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="overflow-y-auto px-gutter-lg py-gutter-md flex flex-col gap-gutter-md flex-1">
            {errorMsg && (
              <div className="p-gutter-sm rounded-sm bg-light-error-container text-light-on-error-container font-body text-body-md">
                {errorMsg}
              </div>
            )}

            {activeTab === 'identity' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Register Number
                  </span>
                  <input
                    type="text"
                    disabled={Boolean(editingStudent?.regNo)}
                    value={form.regNo}
                    onChange={(e) => setField('regNo', e.target.value)}
                    placeholder="Leave blank if pending (1st year)"
                    className={MONO_INPUT_CLASS}
                  />
                  <span className="font-body text-[11px] text-light-on-surface-variant">
                    {(() => {
                      const rawReg = form.regNo.trim();
                      if (!rawReg) {
                        return 'Optional for 1st-year students. Format: YY + 902 (RGIL) + 97 (LL.B.) / 96 (B.A. LL.B.) + alphabetical roll no.';
                      }
                      const decoded = decodeRegNo(rawReg);
                      return decoded.summary
                        ? decoded.summary
                        : 'Format: YY + 902 (RGIL) + 97 (LL.B.) or 96 (B.A. LL.B.) + alphabetical roll no.';
                    })()}
                  </span>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Admission Number
                  </span>
                  <input
                    type="text"
                    value={form.admissionNo}
                    onChange={(e) => setField('admissionNo', e.target.value)}
                    placeholder="e.g. RGIL/2025/001"
                    className={MONO_INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Full Name as per SSC (in Capital Letters) *
                  </span>
                  <input
                    type="text"
                    required
                    value={form.fullName}
                    onChange={(e) => setField('fullName', e.target.value)}
                    placeholder="e.g. PRASANNA KUMAR KALAPUREDDY"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Course</span>
                  <select
                    value={form.course}
                    onChange={(e) => {
                      const nextCourse = e.target.value;
                      setForm((prev) => {
                        let nextBatch = prev.batch;
                        if (!isBatchValidForCourse(nextBatch, nextCourse)) {
                          const parsed = parseBatchSpan(prev.batch);
                          nextBatch = parsed
                            ? formatBatchForStartYear(parsed.startYear, nextCourse)
                            : defaultBatchForCourse(nextCourse);
                        }
                        return {
                          ...prev,
                          course: nextCourse,
                          batch: nextBatch,
                        };
                      });
                    }}
                    className={INPUT_CLASS}
                  >
                    <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
                    <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Batch ({isFiveYearCourse ? '5-Year Course' : '3-Year Course'})
                  </span>
                  <select
                    value={batchOptions.includes(form.batch) ? form.batch : batchOptions[0] || ''}
                    onChange={(e) => setField('batch', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    {batchOptions.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Academic Status {isDiscontinuedLocked ? '(Locked)' : ''}
                  </span>
                  <select
                    value={isDiscontinuedLocked ? 'Discontinued' : form.status}
                    disabled={isDiscontinuedLocked}
                    onChange={(e) => {
                      if (isDiscontinuedLocked) return;
                      const next = e.target.value as StudentStatus;
                      setForm((prev) => ({
                        ...prev,
                        status: next,
                        discontinuedReason:
                          next === 'Discontinued' && !prev.discontinuedReason
                            ? DISCONTINUATION_REASONS[0]
                            : prev.discontinuedReason,
                      }));
                    }}
                    className={INPUT_CLASS}
                  >
                    <option value="Provisional">Provisional</option>
                    <option value="Final">Final</option>
                    <option value="Arrears">Arrears</option>
                    <option value="Discontinued">Discontinued</option>
                  </select>
                  {isDiscontinuedLocked && (
                    <span className="font-body text-[12px] text-light-error">
                      Locked: Upload a legitimate, original AKNU Readmission Order (PDF/scan) to change status from Discontinued.
                    </span>
                  )}
                </label>

                <div className="flex flex-col gap-gutter-xs">
                  <label className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">
                      Admission Quota
                    </span>
                    <select
                      value={addingQuota ? '__add_new__' : form.admissionCategory}
                      onChange={(e) => {
                        if (e.target.value === '__add_new__') {
                          setAddingQuota(true);
                          setNewQuotaInput('');
                        } else {
                          setAddingQuota(false);
                          setField('admissionCategory', e.target.value);
                        }
                      }}
                      className={INPUT_CLASS}
                    >
                      <option value="">Select admission quota</option>
                      {admissionQuotaOptions.map((q) => (
                        <option key={q} value={q}>
                          {q}
                        </option>
                      ))}
                      <option value="__add_new__">+ Add new quota...</option>
                    </select>
                  </label>
                  {addingQuota && (
                    <div className="flex items-center gap-gutter-xs mt-1">
                      <input
                        type="text"
                        value={newQuotaInput}
                        onChange={(e) => setNewQuotaInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddCustomQuota();
                          }
                        }}
                        placeholder="Enter new quota name"
                        autoFocus
                        className={`flex-1 min-w-0 ${INPUT_CLASS}`}
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomQuota}
                        className="px-3 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer shrink-0"
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAddingQuota(false);
                          setNewQuotaInput('');
                        }}
                        className="px-2.5 py-2 rounded-sm border border-light-outline-variant text-light-on-surface-variant hover:bg-light-surface-container font-label text-label-md cursor-pointer shrink-0"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>

                {(isDiscontinuedLocked || form.status === 'Discontinued') && (
                  <>
                    <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                      <span className="font-label text-label-md text-light-error">
                        Discontinuation Reason (AKNU Rules 2–5)
                      </span>
                      <select
                        value={
                          DISCONTINUATION_REASONS.includes(form.discontinuedReason)
                            ? form.discontinuedReason
                            : '__custom__'
                        }
                        onChange={(e) => {
                          if (e.target.value !== '__custom__') {
                            setField('discontinuedReason', e.target.value);
                          }
                        }}
                        className={INPUT_CLASS}
                      >
                        {DISCONTINUATION_REASONS.map((reason) => (
                          <option key={reason} value={reason}>
                            {reason}
                          </option>
                        ))}
                        <option value="__custom__">Custom reason (type below)</option>
                      </select>
                      <input
                        type="text"
                        value={form.discontinuedReason}
                        onChange={(e) => setField('discontinuedReason', e.target.value)}
                        placeholder="Reason or notification reference"
                        className={`mt-1 ${INPUT_CLASS}`}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Discontinued Semester
                      </span>
                      <select
                        value={form.discontinuedSemester}
                        onChange={(e) => setField('discontinuedSemester', Number(e.target.value) || 0)}
                        className={INPUT_CLASS}
                      >
                        <option value={0}>Not specified</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((sem) => (
                          <option key={sem} value={sem}>
                            Semester {sem}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex items-center gap-gutter-sm pt-6 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.breakOfStudyAvailed}
                        onChange={(e) => setField('breakOfStudyAvailed', e.target.checked)}
                        className="w-4 h-4 accent-light-primary"
                      />
                      <span className="font-body text-body-md text-light-on-surface">
                        One-time break of study availed (Rule 5, max 2 yrs)
                      </span>
                    </label>
                  </>
                )}

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    AP LAWCET Hall Ticket Number
                  </span>
                  <input
                    type="text"
                    value={form.lawcetHallTicket}
                    onChange={(e) => setField('lawcetHallTicket', e.target.value)}
                    placeholder="e.g. 2401001234"
                    className={MONO_INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    AP LAWCET Rank
                  </span>
                  <input
                    type="text"
                    value={form.lawcetRank}
                    onChange={(e) => setField('lawcetRank', e.target.value)}
                    placeholder="e.g. 1245"
                    className={MONO_INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Gender</span>
                  <select
                    value={form.gender}
                    onChange={(e) => setField('gender', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">Not specified</option>
                    <option value="Male">Male</option>
                    <option value="Female">Female</option>
                    <option value="Other">Other</option>
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Date of Birth (DD/MM/YYYY)
                  </span>
                  <input
                    type="text"
                    value={form.dob}
                    onChange={(e) => setField('dob', e.target.value)}
                    placeholder="e.g. 14/08/2003"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Aadhaar Number
                  </span>
                  <input
                    type="text"
                    value={form.aadhaarMasked}
                    onChange={(e) => setField('aadhaarMasked', e.target.value)}
                    placeholder="e.g. 1234 5678 9012"
                    className={MONO_INPUT_CLASS}
                  />
                  {(() => {
                    const rawVal = form.aadhaarMasked.trim();
                    if (!rawVal) return null;
                    if (isMaskedAadhaarFormatClient(rawVal)) {
                      return (
                        <span className="font-body text-[11px] text-light-on-surface-variant">
                          Stored Aadhaar is encrypted. Type a new 12-digit number only to replace it.
                        </span>
                      );
                    }
                    const digits = extractDigitsClient(rawVal);
                    if (digits.length === 12 && isValidVerhoeffAadhaarClient(digits)) {
                      return (
                        <span className="font-body text-[11px] text-emerald-800">
                          Valid 12-digit Aadhaar checksum (will be encrypted &amp; masked on save).
                        </span>
                      );
                    }
                    return (
                      <span className="font-body text-[11px] text-amber-800">
                        Enter a valid 12-digit Aadhaar number (UIDAI Verhoeff check failed).
                      </span>
                    );
                  })()}
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Name as per Aadhaar Card
                  </span>
                  <input
                    type="text"
                    value={form.aadhaarName}
                    onChange={(e) => setField('aadhaarName', e.target.value)}
                    placeholder="Name printed on Aadhaar"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Aadhaar Consent / Verification Note
                  </span>
                  <input
                    type="text"
                    value={form.aadhaarConsentNote}
                    onChange={(e) => setField('aadhaarConsentNote', e.target.value)}
                    placeholder="e.g. Obtained student consent form at admission desk"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Identification Marks (Moles as per SSC)
                  </span>
                  <input
                    type="text"
                    value={form.identificationMarks}
                    onChange={(e) => setField('identificationMarks', e.target.value)}
                    placeholder="e.g. 1. A mole on the right cheek, 2. A mole on the left forearm"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">APAAR ID</span>
                  <input
                    type="text"
                    value={form.apaarId}
                    onChange={(e) => setField('apaarId', e.target.value)}
                    placeholder="12-digit APAAR ID"
                    className={MONO_INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Blood Group</span>
                  <select
                    value={form.bloodGroup}
                    onChange={(e) => setField('bloodGroup', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">Not specified</option>
                    <option value="O+">O+</option>
                    <option value="B+">B+</option>
                    <option value="A+">A+</option>
                    <option value="AB+">AB+</option>
                    <option value="O-">O-</option>
                    <option value="B-">B-</option>
                    <option value="A-">A-</option>
                    <option value="AB-">AB-</option>
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Caste</span>
                  <select
                    value={form.caste}
                    onChange={(e) => setField('caste', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">Not specified</option>
                    <option value="OC">OC</option>
                    <option value="BC-A">BC-A</option>
                    <option value="BC-B">BC-B</option>
                    <option value="BC-C">BC-C</option>
                    <option value="BC-D">BC-D</option>
                    <option value="BC-E">BC-E</option>
                    <option value="EWS">EWS</option>
                    <option value="SC">SC</option>
                    <option value="ST">ST</option>
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Sub-Caste</span>
                  <input
                    type="text"
                    value={form.subCaste}
                    onChange={(e) => setField('subCaste', e.target.value)}
                    placeholder="e.g. Kapu, Mala, Reddy"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Scholarship Eligible
                  </span>
                  <select
                    value={form.scholarship}
                    onChange={(e) => setField('scholarship', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">Not specified</option>
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                    {form.scholarship &&
                      form.scholarship !== 'Yes' &&
                      form.scholarship !== 'No' && (
                        <option value={form.scholarship}>{form.scholarship}</option>
                      )}
                  </select>
                </label>

                <div className="flex flex-col gap-gutter-xs">
                  <label className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">
                      Special Category
                    </span>
                    <select
                      value={addingSpecialCat ? '__add_new__' : form.specialCategory}
                      onChange={(e) => {
                        if (e.target.value === '__add_new__') {
                          setAddingSpecialCat(true);
                          setNewSpecialCatInput('');
                        } else {
                          setAddingSpecialCat(false);
                          setField('specialCategory', e.target.value);
                        }
                      }}
                      className={INPUT_CLASS}
                    >
                      {specialCategoryOptions.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                      <option value="__add_new__">+ Add new special category...</option>
                    </select>
                  </label>
                  {addingSpecialCat && (
                    <div className="flex items-center gap-gutter-xs mt-1">
                      <input
                        type="text"
                        value={newSpecialCatInput}
                        onChange={(e) => setNewSpecialCatInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddCustomSpecialCategory();
                          }
                        }}
                        placeholder="e.g. Minority / NSS / Orphan"
                        autoFocus
                        className={`flex-1 min-w-0 ${INPUT_CLASS}`}
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomSpecialCategory}
                        className="px-3 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer shrink-0"
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAddingSpecialCat(false);
                          setNewSpecialCatInput('');
                        }}
                        className="px-2.5 py-2 rounded-sm border border-light-outline-variant text-light-on-surface-variant hover:bg-light-surface-container font-label text-label-md cursor-pointer shrink-0"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'contact' && (
              <div className="flex flex-col gap-gutter-md">
                <div>
                  <h3 className="font-title text-title-sm text-light-on-surface mb-gutter-sm">
                    Parents &amp; Contact Information
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Father&apos;s Name (as per SSC/10th Board)
                      </span>
                      <input
                        type="text"
                        value={form.fatherName}
                        onChange={(e) => setField('fatherName', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Mother&apos;s Name (as per SSC/10th Board)
                      </span>
                      <input
                        type="text"
                        value={form.motherName}
                        onChange={(e) => setField('motherName', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Mobile Number
                      </span>
                      <input
                        type="text"
                        value={form.mobile}
                        onChange={(e) => setField('mobile', e.target.value)}
                        placeholder="10-digit student mobile"
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Alternate Mobile / WhatsApp Number
                      </span>
                      <input
                        type="text"
                        value={form.alternateMobile}
                        onChange={(e) => setField('alternateMobile', e.target.value)}
                        placeholder="WhatsApp / alternate number"
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Student Email ID
                      </span>
                      <input
                        type="email"
                        value={form.email}
                        onChange={(e) => setField('email', e.target.value)}
                        placeholder="student@example.com"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Parent Mobile (Optional)
                      </span>
                      <input
                        type="text"
                        value={form.parentMobile}
                        onChange={(e) => setField('parentMobile', e.target.value)}
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Parent Occupation (Optional)
                      </span>
                      <input
                        type="text"
                        value={form.occupation}
                        onChange={(e) => setField('occupation', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                  </div>
                </div>

                <div className="pt-gutter-sm border-t border-light-outline-variant">
                  <h3 className="font-title text-title-sm text-light-on-surface mb-gutter-sm">
                    Permanent Residence Address
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">Door No</span>
                      <input
                        type="text"
                        value={form.doorNo}
                        onChange={(e) => setField('doorNo', e.target.value)}
                        placeholder="e.g. 12-4-56"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">Street</span>
                      <input
                        type="text"
                        value={form.street}
                        onChange={(e) => setField('street', e.target.value)}
                        placeholder="e.g. Main Road, Gandhi Nagar"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Area / Location
                      </span>
                      <input
                        type="text"
                        value={form.areaLocation}
                        onChange={(e) => setField('areaLocation', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Village / Town
                      </span>
                      <input
                        type="text"
                        value={form.villageTown}
                        onChange={(e) => setField('villageTown', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">Mandal</span>
                      <input
                        type="text"
                        value={form.mandal}
                        onChange={(e) => setField('mandal', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">District</span>
                      <input
                        type="text"
                        value={form.district}
                        onChange={(e) => setField('district', e.target.value)}
                        placeholder="e.g. Kakinada"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">State</span>
                      <input
                        type="text"
                        value={form.state}
                        onChange={(e) => setField('state', e.target.value)}
                        placeholder="Andhra Pradesh"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">PIN Code</span>
                      <input
                        type="text"
                        value={form.pinCode}
                        onChange={(e) => setField('pinCode', e.target.value)}
                        placeholder="6-digit PIN"
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'education' && (
              <div className="flex flex-col gap-gutter-md">
                <div className="px-3 py-2 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-body text-body-md text-light-on-surface-variant">
                  {isFiveYearCourse
                    ? 'Qualifying Examination for B.A. LL.B. (5-Year): Intermediate (10+2) / Diploma and 10th / SSC.'
                    : 'Qualifying Examination for LL.B. (3-Year): Degree / Graduation, Intermediate (10+2) / Diploma, and 10th / SSC.'}
                </div>

                {/* Degree / Graduation — Only for 3-Year LL.B. */}
                {!isFiveYearCourse && (
                  <div>
                    <h3 className="font-title text-title-sm text-light-on-surface mb-gutter-sm">
                      Degree / Graduation Details (Qualifying Exam for 3-Year LL.B.)
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Name of the Degree Course
                        </span>
                        <input
                          type="text"
                          value={form.degreeCourseName}
                          onChange={(e) => setField('degreeCourseName', e.target.value)}
                          placeholder="e.g. B.Com, B.Sc, B.A., B.Tech"
                          className={INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Degree Branch / Specialization
                        </span>
                        <input
                          type="text"
                          value={form.degreeBranch}
                          onChange={(e) => setField('degreeBranch', e.target.value)}
                          placeholder="e.g. Computers, MPCS, General"
                          className={INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Degree Hall Ticket Number
                        </span>
                        <input
                          type="text"
                          value={form.degreeHallTicket}
                          onChange={(e) => setField('degreeHallTicket', e.target.value)}
                          className={MONO_INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Degree CGPA / Percentage
                        </span>
                        <input
                          type="text"
                          value={form.degreeCgpaPercentage}
                          onChange={(e) => setField('degreeCgpaPercentage', e.target.value)}
                          placeholder="e.g. 7.8 CGPA or 74%"
                          className={MONO_INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Degree Passed Out Year &amp; Month
                        </span>
                        <input
                          type="text"
                          value={form.degreePassedYearMonth}
                          onChange={(e) => setField('degreePassedYearMonth', e.target.value)}
                          placeholder="e.g. May 2024"
                          className={INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Name of the University
                        </span>
                        <input
                          type="text"
                          value={form.degreeUniversity}
                          onChange={(e) => setField('degreeUniversity', e.target.value)}
                          placeholder="e.g. Adikavi Nannaya University"
                          className={INPUT_CLASS}
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs sm:col-span-2">
                        <span className="font-label text-label-md text-light-on-surface-variant">
                          Degree College Name
                        </span>
                        <input
                          type="text"
                          value={form.degreeCollegeName}
                          onChange={(e) => setField('degreeCollegeName', e.target.value)}
                          className={INPUT_CLASS}
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Intermediate / Diploma */}
                <div className={isFiveYearCourse ? '' : 'pt-gutter-sm border-t border-light-outline-variant'}>
                  <h3 className="font-title text-title-sm text-light-on-surface mb-gutter-sm">
                    Intermediate (10+2) / Diploma Details{isFiveYearCourse ? ' (Qualifying Exam)' : ''}
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Intermediate / 12th Board Name
                      </span>
                      <select
                        value={form.interBoardName}
                        onChange={(e) => setField('interBoardName', e.target.value)}
                        className={INPUT_CLASS}
                      >
                        <option value="">Select Intermediate / Diploma board</option>
                        {interBoardDropdownOptions.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        If &lsquo;Other&rsquo;, Specify Board Name
                      </span>
                      <input
                        type="text"
                        value={form.interOtherBoardName}
                        onChange={(e) => setField('interOtherBoardName', e.target.value)}
                        placeholder={form.interBoardName === 'Other' ? 'Enter board name' : 'Optional if Other selected'}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Intermediate / Diploma Hall Ticket Number
                      </span>
                      <input
                        type="text"
                        value={form.interHallTicket}
                        onChange={(e) => setField('interHallTicket', e.target.value)}
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Intermediate / Diploma CGPA / Marks
                      </span>
                      <input
                        type="text"
                        value={form.interMarks}
                        onChange={(e) => setField('interMarks', e.target.value)}
                        placeholder="e.g. 892 / 1000 or 8.9"
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Intermediate / Diploma Passed Out Year &amp; Month
                      </span>
                      <input
                        type="text"
                        value={form.interPassedYearMonth}
                        onChange={(e) => setField('interPassedYearMonth', e.target.value)}
                        placeholder="e.g. March 2021"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Intermediate / Diploma College Name
                      </span>
                      <input
                        type="text"
                        value={form.interInstitution}
                        onChange={(e) => setField('interInstitution', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                  </div>
                </div>

                {/* 10th / SSC */}
                <div className="pt-gutter-sm border-t border-light-outline-variant">
                  <h3 className="font-title text-title-sm text-light-on-surface mb-gutter-sm">
                    10th / SSC Details
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        10th / SSC Board Name
                      </span>
                      <select
                        value={form.sscBoardName}
                        onChange={(e) => setField('sscBoardName', e.target.value)}
                        className={INPUT_CLASS}
                      >
                        <option value="">Select 10th / SSC board</option>
                        {sscBoardDropdownOptions.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Other Than AP State / Specify Board Name
                      </span>
                      <input
                        type="text"
                        value={form.sscOtherBoardName}
                        onChange={(e) => setField('sscOtherBoardName', e.target.value)}
                        placeholder={form.sscBoardName === 'Other' ? 'Enter board name' : 'Optional if Other selected'}
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        10th / SSC Hall Ticket Number
                      </span>
                      <input
                        type="text"
                        value={form.sscHallTicket}
                        onChange={(e) => setField('sscHallTicket', e.target.value)}
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        10th / SSC CGPA / Marks
                      </span>
                      <input
                        type="text"
                        value={form.sscGpa}
                        onChange={(e) => setField('sscGpa', e.target.value)}
                        placeholder="e.g. 9.5 GPA or 540 / 600"
                        className={MONO_INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        10th / SSC Passed Out Year &amp; Month
                      </span>
                      <input
                        type="text"
                        value={form.sscPassedYearMonth}
                        onChange={(e) => setField('sscPassedYearMonth', e.target.value)}
                        placeholder="e.g. March 2019"
                        className={INPUT_CLASS}
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        10th / SSC School Name
                      </span>
                      <input
                        type="text"
                        value={form.sscSchool}
                        onChange={(e) => setField('sscSchool', e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          <footer className="flex items-center justify-between gap-gutter-sm px-gutter-lg py-gutter-md border-t border-light-outline-variant bg-light-surface-container-low shrink-0">
            <div className="flex items-center gap-gutter-xs">
              {activeTab !== 'identity' && (
                <button
                  type="button"
                  onClick={() => setActiveTab(activeTab === 'education' ? 'contact' : 'identity')}
                  className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                >
                  Previous section
                </button>
              )}
              {activeTab !== 'education' && (
                <button
                  type="button"
                  onClick={() => setActiveTab(activeTab === 'identity' ? 'contact' : 'education')}
                  className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                >
                  Next section
                </button>
              )}
            </div>
            <div className="flex items-center gap-gutter-sm">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                {saving ? 'Saving...' : editingStudent ? 'Save details' : 'Add student'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
};
