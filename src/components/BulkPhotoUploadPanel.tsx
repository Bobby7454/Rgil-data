import React, { useMemo, useRef, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import type { BulkPhotoUploadResult, StudentRecord } from '../types/academic';

const ALLOWED_EXT_RE = /\.(jpe?g|png|webp)$/i;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

interface PreviewFileMatch {
  file: File;
  stem: string;
  student: StudentRecord | null;
  matchedBy: 'regNo' | 'lawcetHallTicket' | null;
  error: string | null;
}

export const BulkPhotoUploadPanel: React.FC = () => {
  const { activeStudents, bulkUploadStudentPhotos, navigate, hasPermission } = useRecords();
  const canUpload = hasPermission('canBulkUpload') || hasPermission('canEdit');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<BulkPhotoUploadResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [onlyMatched, setOnlyMatched] = useState(true);

  const studentIndexes = useMemo(() => {
    const byReg = new Map<string, StudentRecord>();
    const byLawcet = new Map<string, StudentRecord>();
    for (const st of activeStudents) {
      const normReg = st.regNo.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      if (normReg) byReg.set(normReg, st);
      const normLawcet = (st.lawcetHallTicket || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      if (normLawcet && !byLawcet.has(normLawcet)) byLawcet.set(normLawcet, st);
    }
    return { byReg, byLawcet };
  }, [activeStudents]);

  const previews = useMemo<PreviewFileMatch[]>(() => {
    return selectedFiles.map((file) => {
      const baseName = file.name.split('/').pop() || file.name;
      const stem = baseName.replace(/\.[^.]+$/, '').trim();

      if (!ALLOWED_EXT_RE.test(baseName)) {
        return {
          file,
          stem,
          student: null,
          matchedBy: null,
          error: 'Only JPG, PNG, or WebP images are supported.',
        };
      }
      if (file.size > MAX_PHOTO_BYTES) {
        return {
          file,
          stem,
          student: null,
          matchedBy: null,
          error: 'Exceeds 5 MB size limit.',
        };
      }

      const normStem = stem.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      if (normStem && studentIndexes.byReg.has(normStem)) {
        return {
          file,
          stem,
          student: studentIndexes.byReg.get(normStem)!,
          matchedBy: 'regNo',
          error: null,
        };
      }
      if (normStem && studentIndexes.byLawcet.has(normStem)) {
        return {
          file,
          stem,
          student: studentIndexes.byLawcet.get(normStem)!,
          matchedBy: 'lawcetHallTicket',
          error: null,
        };
      }

      const digits = stem.match(/\d{8,14}/g) || [];
      for (const tok of digits) {
        if (studentIndexes.byReg.has(tok)) {
          return {
            file,
            stem,
            student: studentIndexes.byReg.get(tok)!,
            matchedBy: 'regNo',
            error: null,
          };
        }
        if (studentIndexes.byLawcet.has(tok)) {
          return {
            file,
            stem,
            student: studentIndexes.byLawcet.get(tok)!,
            matchedBy: 'lawcetHallTicket',
            error: null,
          };
        }
      }

      return {
        file,
        stem,
        student: null,
        matchedBy: null,
        error: null,
      };
    });
  }, [selectedFiles, studentIndexes]);

  const stats = useMemo(() => {
    let matchedCount = 0;
    let unmatchedCount = 0;
    let invalidCount = 0;
    for (const p of previews) {
      if (p.error) invalidCount++;
      else if (p.student) matchedCount++;
      else unmatchedCount++;
    }
    return { matchedCount, unmatchedCount, invalidCount };
  }, [previews]);

  const addIncomingFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming).filter((f) => !f.name.startsWith('.'));
    if (arr.length === 0) return;
    setErrorMsg(null);
    setResult(null);
    setSelectedFiles((prev) => {
      const seen = new Map<string, File>();
      for (const f of prev) seen.set(f.name.toLowerCase(), f);
      for (const f of arr) seen.set(f.name.toLowerCase(), f);
      return Array.from(seen.values());
    });
  };

  const handleUpload = async () => {
    const toUpload = onlyMatched
      ? previews.filter((p) => !p.error && p.student).map((p) => p.file)
      : previews.filter((p) => !p.error).map((p) => p.file);

    if (toUpload.length === 0) {
      setErrorMsg('No matching valid images ready to upload. Name each image using the student Register Number (e.g. 249029700066.jpg).');
      return;
    }

    setUploading(true);
    setErrorMsg(null);
    setProgress({ done: 0, total: toUpload.length });
    try {
      const res = await bulkUploadStudentPhotos(toUpload, (done, total) => {
        setProgress({ done, total });
      });
      setResult(res);
      setSelectedFiles([]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Bulk photo upload failed.');
    } finally {
      setUploading(false);
      setProgress(null);
    }
  };

  if (!canUpload) {
    return (
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex items-start gap-gutter-md">
        <span
          className="material-symbols-outlined text-light-on-surface-variant text-[24px] shrink-0"
          aria-hidden="true"
        >
          lock
        </span>
        <div className="flex flex-col gap-gutter-xs">
          <h2 className="font-title text-title-md text-light-on-surface">
            Upload permission required
          </h2>
          <p className="font-body text-body-md text-light-on-surface-variant">
            Ask the Super Admin to enable Bulk Upload or Edit Details permission to upload student photographs.
          </p>
        </div>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Upload Dropzone & Controls */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">
              Bulk Upload Student Photographs (Register Number as Image Name)
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Name each photo with the student&apos;s Register Number — e.g.{' '}
              <span className="font-mono text-mono-md text-light-primary">249029700066.jpg</span>,{' '}
              <span className="font-mono text-mono-md text-light-primary">249029700067.png</span> (AP LAWCET hall ticket number is also matched automatically if Register Number is not found).
            </p>
          </div>
          <span className="font-mono text-label-sm text-light-on-surface-variant whitespace-nowrap">
            JPG / PNG / WebP · Max 5 MB each
          </span>
        </div>

        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer.files?.length) addIncomingFiles(e.dataTransfer.files);
          }}
          className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-8 flex flex-col items-center justify-center gap-gutter-sm text-center transition-colors duration-state-change"
        >
          <span
            className="material-symbols-outlined text-light-primary text-[36px]"
            aria-hidden="true"
          >
            add_a_photo
          </span>
          <div className="font-title text-title-md text-light-on-surface">
            Drop multiple student photos here
          </div>
          <p className="font-body text-body-md text-light-on-surface-variant max-w-xl">
            Select dozens or hundreds of student passport photos at once, or choose an entire folder. Each image is automatically matched to its student record and saved permanently in the server database.
          </p>

          <div className="flex flex-wrap items-center justify-center gap-gutter-sm pt-1">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                photo_library
              </span>
              <span>Select multiple images</span>
            </button>

            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container font-label text-label-md cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                folder_open
              </span>
              <span>Select photo folder</span>
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
            onChange={(e) => {
              if (e.target.files?.length) addIncomingFiles(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            webkitdirectory=""
            onChange={(e) => {
              if (e.target.files?.length) addIncomingFiles(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="px-3 py-2 rounded-sm bg-light-error-container border border-light-error text-light-on-error-container font-body text-body-md"
          >
            {errorMsg}
          </div>
        )}

        {/* Live Pre-upload Matching Preview */}
        {previews.length > 0 && (
          <div className="flex flex-col gap-gutter-sm">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-xs">
              <div className="flex flex-wrap items-center gap-gutter-xs">
                <span className="px-2.5 py-1 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-on-surface tabular-nums">
                  {previews.length} selected
                </span>
                <span className="px-2.5 py-1 rounded-xs bg-success-container text-on-success-container font-label text-label-md tabular-nums">
                  {stats.matchedCount} matched to students
                </span>
                {stats.unmatchedCount > 0 && (
                  <span className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md tabular-nums">
                    {stats.unmatchedCount} unmatched Reg.No
                  </span>
                )}
                {stats.invalidCount > 0 && (
                  <span className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md tabular-nums">
                    {stats.invalidCount} invalid
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-gutter-sm">
                <label className="inline-flex items-center gap-1.5 font-body text-label-md text-light-on-surface-variant cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyMatched}
                    onChange={(e) => setOnlyMatched(e.target.checked)}
                    className="w-4 h-4 accent-light-primary"
                  />
                  <span>Upload matched files only</span>
                </label>

                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => {
                    setSelectedFiles([]);
                    setErrorMsg(null);
                  }}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                >
                  Clear list
                </button>

                <button
                  type="button"
                  disabled={uploading || stats.matchedCount === 0}
                  onClick={() => void handleUpload()}
                  className="inline-flex items-center gap-gutter-xs px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    cloud_upload
                  </span>
                  <span>
                    {uploading && progress
                      ? `Uploading ${progress.done} / ${progress.total}...`
                      : `Upload ${stats.matchedCount} matched photo${stats.matchedCount === 1 ? '' : 's'}`}
                  </span>
                </button>
              </div>
            </div>

            {uploading && progress && (
              <div className="w-full h-2 rounded-full bg-light-surface-container overflow-hidden">
                <div
                  className="h-full bg-light-primary transition-all duration-150"
                  style={{
                    width: `${progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%`,
                  }}
                />
              </div>
            )}

            <div className="border border-light-outline-variant rounded-sm overflow-x-auto max-h-80 overflow-y-auto">
              <table className="w-full border-collapse text-left">
                <thead className="sticky top-0 bg-light-surface-container-low border-b border-light-outline-variant">
                  <tr>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      File Name
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Size
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Matched Student
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Status
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">
                      Remove
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {previews.map((item) => (
                    <tr key={item.file.name} className="bg-light-surface-container-lowest">
                      <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface">
                        {item.file.name}
                      </td>
                      <td className="px-3 py-2 font-mono text-label-sm text-light-on-surface-variant tabular-nums">
                        {Math.max(1, Math.round(item.file.size / 1024))} KB
                      </td>
                      <td className="px-3 py-2 font-body text-body-md text-light-on-surface">
                        {item.student ? (
                          <div>
                            <span className="font-semibold">{item.student.fullName}</span>
                            <span className="ml-2 font-mono text-label-sm text-light-primary">
                              {item.student.regNo}
                            </span>
                            <span className="ml-2 font-body text-label-sm text-light-on-surface-variant">
                              ({item.student.course} · {item.student.batch})
                            </span>
                          </div>
                        ) : (
                          <span className="text-light-on-surface-variant">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {item.error ? (
                          <span className="px-2 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-sm">
                            {item.error}
                          </span>
                        ) : item.student ? (
                          <span className="px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                            Matched by {item.matchedBy === 'regNo' ? 'Reg.No' : 'LAWCET HT'}
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-sm">
                            No student found for &ldquo;{item.stem}&rdquo;
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedFiles((prev) => prev.filter((f) => f.name !== item.file.name))
                          }
                          aria-label={`Remove ${item.file.name}`}
                          className="p-1 rounded-xs text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                            close
                          </span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Post-Upload Result Summary */}
      {result && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md">
          <div className="flex flex-wrap items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
            <div>
              <h3 className="font-title text-title-md text-light-on-surface">Upload Summary</h3>
              <p className="font-body text-body-md text-light-on-surface-variant">
                {result.matched.length} saved to database · {result.unmatched.length} unmatched ·{' '}
                {result.invalid.length} rejected
              </p>
            </div>
          </div>

          {result.matched.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-gutter-sm">
              {result.matched.map((item) => (
                <button
                  key={item.studentId}
                  type="button"
                  onClick={() => navigate('student-details', { studentId: item.studentId })}
                  className="flex items-center gap-gutter-sm p-2.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low hover:border-light-primary text-left cursor-pointer transition-colors"
                >
                  <img
                    src={item.photoUrl}
                    alt={item.fullName}
                    className="w-12 h-14 object-cover rounded-xs border border-light-outline-variant bg-light-surface-container-lowest shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="font-label text-label-md text-light-on-surface truncate">
                      {item.fullName}
                    </div>
                    <div className="font-mono text-label-sm text-light-primary tabular-nums">
                      {item.regNo}
                    </div>
                    <div className="font-body text-label-sm text-light-on-surface-variant truncate">
                      {item.fileName} · {Math.max(1, Math.round(item.fileSize / 1024))} KB
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}

          {result.unmatched.length > 0 && (
            <div className="p-gutter-sm rounded-sm bg-warning-container/60 border border-warning/30 flex flex-col gap-1">
              <div className="font-label text-label-md text-on-warning-container">
                Unmatched filenames ({result.unmatched.length})
              </div>
              <div className="font-mono text-label-sm text-on-warning-container">
                {result.unmatched.map((u) => u.fileName).join(', ')}
              </div>
            </div>
          )}

          {result.invalid.length > 0 && (
            <div className="p-gutter-sm rounded-sm bg-light-error-container border border-light-error/30 flex flex-col gap-1">
              <div className="font-label text-label-md text-light-on-error-container">
                Rejected files ({result.invalid.length})
              </div>
              <ul className="font-body text-label-md text-light-on-error-container list-disc pl-5">
                {result.invalid.map((inv) => (
                  <li key={inv.fileName}>
                    <span className="font-mono">{inv.fileName}</span>: {inv.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
