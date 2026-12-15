/**
 * Layer 5: General-Purpose Dynamic Tool Router
 *
 * Exposes a clean catalog of general backend capabilities that the Ollama
 * Reasoning Engine can select and combine dynamically (single tool or Mixed
 * Reasoning Mode chaining multiple tools).
 *
 * Every tool is strictly backend-controlled, permission-aware, read-only by
 * default, and validated before results are returned.
 */

import type { FullDatabaseProfile, LoadedDatabaseDataset } from '../localAiAnalytics.ts';
import type { AggregateSnapshot } from '../localLlm.ts';
import { runCalculationTool } from './calculationEngine.ts';
import { runConversationRecallTool } from './contextManager.ts';
import { runSubjectFailurePatternAnalysis } from './databaseIntelligence.ts';
import type { PerformanceTracker } from './perfLogger.ts';
import { wasLastRagIndexCached } from './ragEngine.ts';
import {
  runCurriculumSearchTool,
  runDatabaseAnalyticsTool,
  runDataVerificationTool,
  runDocumentAnalysisTool,
  runExaminationAnalysisTool,
  runGeneralKnowledgeTool,
  runRagKnowledgeSearchTool,
  runReportGeneratorTool,
  runResultsAnalysisTool,
  runStudentSearchTool,
} from './tools.ts';
import type {
  AiStoredMessage,
  DiscoveredDatabaseSchema,
  DynamicQuerySpec,
  PrintableReportData,
  QueryPlan,
  SourceReference,
  ToolExecutionBundle,
  UploadedAttachmentInput,
} from './types.ts';
import { executeValidatedDynamicQuery, withValidationPrompt } from './validationEngine.ts';

/**
 * Concise, general tool catalog injected into the Ollama Reasoning Engine prompt
 * so the LLM selects and combines general capabilities dynamically.
 */
export const GENERAL_TOOL_CATALOG_PROMPT = `AVAILABLE GENERAL TOOLS (select 0 for pure conversation/clarification, or 1–3 to combine in mixed_reasoning):
1. "query_database": Dynamic, parameterized read-only SQL retrieval over ANY discovered academic table (students, results, exam_schedules, readmission_orders, readmission_history, sync_logs) and ANY attribute (bloodGroup, gender, course, batch, caste, district, cgpa, arrearsCount, status, scholarship, admissionCategory, mobile, email, etc.). Supports simultaneous multi-condition filters, counts, grouped counts, comparisons, sorting, and pagination (offset).
2. "analyze_data": Deep analytical comparisons, distributions, trends, and root-cause pattern analysis (e.g., why students fail more in a subject, course/batch performance comparisons, internal vs. external mark gaps).
3. "results_analysis": Semester-wise and subject-wise pass/fail %, grade distribution, supplementary vs. regular performance.
4. "examination_analysis": Examination schedules, exam dates, result declaration turnaround days, pending results.
5. "curriculum_search": Official AKNU LL.B. (3-Year) and B.A. LL.B. (5-Year) course structure, subjects, credits, marking scheme.
6. "data_verification": Audit duplicates, spelling/Aadhaar mismatches, missing fields, data completeness.
7. "calculate": Deterministic math, percentages, averages, CGPA conversions, attendance 75% shortage calculations.
8. "rag_knowledge_search": Search locally indexed regulations, AKNU circulars, readmission rules, and legal reference docs.
9. "document_analysis": Read, extract, interpret, and cross-verify attached PDF, Word (.docx), Excel, image, or text files.
10. "prepare_task_output": Format printable student lists/reports, exportable summaries, or draft official notices/reports.
11. "conversation_recall": Recall earlier questions or recap the current conversation thread.
12. "general_knowledge": General legal, educational, or conceptual explanations (NEVER pair with database queries unless user asks to compare with RGIL data).`;

function buildPrintableFromStudents(
  title: string,
  subtitle: string,
  students: ToolExecutionBundle['students'],
  requestedFields: string[] = [],
): PrintableReportData | undefined {
  if (!students || students.length === 0) return undefined;

  const baseCols: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center' }> = [
    { key: 'sno', label: '#', align: 'center' },
    { key: 'regNo', label: 'Register No.' },
    { key: 'fullName', label: 'Student Name' },
    { key: 'course', label: 'Course' },
    { key: 'batch', label: 'Batch' },
  ];

  const extraCandidates: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center' }> = [
    { key: 'gender', label: 'Gender' },
    { key: 'bloodGroup', label: 'Blood Group', align: 'center' },
    { key: 'caste', label: 'Caste' },
    { key: 'cgpa', label: 'CGPA', align: 'right' },
    { key: 'arrearsCount', label: 'Arrears', align: 'right' },
    { key: 'status', label: 'Status' },
  ];

  const reqSet = new Set(requestedFields.map((f) => f.toLowerCase()));
  const selectedExtras = extraCandidates.filter(
    (c) =>
      reqSet.size === 0 ||
      reqSet.has(c.key.toLowerCase()) ||
      reqSet.has(c.label.toLowerCase()) ||
      c.key === 'cgpa' ||
      c.key === 'arrearsCount',
  );

  const columns = [...baseCols, ...selectedExtras.slice(0, 4)];
  const rows = students.map((s, idx) => ({
    sno: idx + 1,
    regNo: s.regNo,
    fullName: s.fullName,
    course: s.course,
    batch: s.batch,
    gender: s.gender || '—',
    bloodGroup: s.bloodGroup || '—',
    caste: s.caste || '—',
    cgpa: s.cgpa > 0 ? s.cgpa.toFixed(2) : '—',
    arrearsCount: s.arrearsCount,
    status: s.status || '—',
  }));

  return {
    title,
    subtitle,
    generatedAt: new Date().toLocaleString(),
    columns,
    rows,
    footerNote: `Rajiv Gandhi Institute of Law (RGIL), Kakinada · Verified local database export (${students.length} record(s)).`,
  };
}

function summarizeConditions(spec: DynamicQuerySpec): string {
  const parts = spec.conditions.map((c) => {
    if (c.label) return c.label;
    if (c.op === 'is_null') return `${c.field} is empty`;
    if (c.op === 'is_not_null') return `${c.field} is populated`;
    return `${c.field} ${c.op} ${String(c.value ?? '')}`;
  });
  if (spec.failedSubjectQuery) {
    parts.push(`Failed subject contains "${spec.failedSubjectQuery}"`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'All active records';
}

function runValidatedDatabaseQueryTool(
  plan: QueryPlan,
  prompt: string,
  profile: FullDatabaseProfile,
  schema: DiscoveredDatabaseSchema,
  perf?: PerformanceTracker,
): ToolExecutionBundle {
  const spec: DynamicQuerySpec = plan.dynamicQuery || {
    table: 'students',
    operation: plan.shouldShowStudentList ? 'list' : 'count',
    conditions: [],
    limit: 100,
    offset: 0,
  };

  perf?.start('sql');
  const { execution: result, validation, blockedByValidation } = executeValidatedDynamicQuery(
    withValidationPrompt(spec, prompt),
    profile,
    schema,
    prompt,
  );
  perf?.end('sql');
  if (validation.retried) {
    perf?.recordRetry('sql_relaxed_text_retry');
  }
  const conditionText = summarizeConditions(result.spec);

  const sources: SourceReference[] = [
    {
      id: `db-dynamic-${result.spec.table}`,
      title: `RGIL SQLite Database (${result.spec.table})`,
      sourceType: 'database',
      section: conditionText,
      detail: `${result.totalMatched.toLocaleString()} verified matching record(s) · ${validation.summary}`,
    },
  ];

  // If validation caught unavailable fields or blocked an unfiltered default dump
  if (blockedByValidation || !validation.passed) {
    const missingList = validation.unavailableFields.join(', ');
    return {
      tool: 'query_database',
      ok: false,
      summary: missingList
        ? `I could not complete that filter because the requested attribute(s) **${missingList}** are not available in the current RGIL database schema.`
        : 'I could not map that filter to a stored student column in the RGIL database, so an unfiltered student list was blocked. Please specify a stored field such as course, batch, gender, blood group, arrears, CGPA, caste, scholarship, or district.',
      methodology: `Inspected live SQLite schema (${schema.tables.length} tables) and blocked returning an unfiltered default list.`,
      limitations: validation.issues.map((i) => i.message),
      validation,
      sources,
      appliedDynamicQuery: result.spec,
      rawContextForLlm: missingList
        ? `Unavailable field(s): ${missingList}. Live student count: ${schema.liveCounts.students}.`
        : 'Validation blocked unfiltered dump.',
    };
  }

  // Format crisp summary based on operation
  let summary = '';
  if (result.totalMatched === 0) {
    summary = `No records in **${result.spec.table}** matched all requested conditions (${conditionText}).`;
  } else if (result.spec.operation === 'count') {
    summary = `There are **${result.totalMatched.toLocaleString()}** matching record(s) in **${result.spec.table}** for: ${conditionText}.`;
  } else if (result.spec.groupBy && result.tables.length > 0) {
    const topRow = result.tables[0].rows[0];
    const secondRow = result.tables[0].rows[1];
    summary = topRow
      ? `Across **${result.totalMatched.toLocaleString()}** matching record(s) (${conditionText}), **${topRow.group}** has the highest count with **${topRow.count}** (${topRow.share || 'top group'})${
          secondRow ? `, followed by **${secondRow.group}** with **${secondRow.count}**` : ''
        }.`
      : `Grouped **${result.totalMatched.toLocaleString()}** matching record(s) by ${result.spec.groupBy}.`;
  } else if (result.spec.table === 'students') {
    const shown = result.students.length;
    const offset = result.spec.offset || 0;
    if (offset > 0 && shown === 0) {
      summary = `All **${result.totalMatched.toLocaleString()}** matching student record(s) (${conditionText}) have already been displayed—there are no remaining students.`;
    } else if (offset > 0) {
      summary = `Showing students **${offset + 1}–${offset + shown}** of **${result.totalMatched.toLocaleString()}** matching records (${conditionText}).`;
    } else {
      summary = `Found **${result.totalMatched.toLocaleString()}** verified student record(s) matching: ${conditionText}.`;
    }
  } else {
    summary = `Retrieved **${result.totalMatched.toLocaleString()}** verified record(s) from **${result.spec.table}** (${conditionText}).`;
  }

  const printableReport =
    plan.wantsPrintable && result.students.length > 0
      ? buildPrintableFromStudents(
          `RGIL Student List — ${conditionText}`,
          `Verified database printout · ${result.totalMatched.toLocaleString()} matching student(s)`,
          result.students,
          plan.requestedFields,
        )
      : undefined;

  const rawContextLines = [
    summary,
    `SQL Execution: ${result.sqlSummary}`,
    `Validation: ${validation.summary}`,
  ];
  if (result.tables.length > 0) {
    rawContextLines.push(
      `Breakdown rows:\n${result.tables[0].rows
        .slice(0, 12)
        .map((r) => JSON.stringify(r))
        .join('\n')}`,
    );
  }
  if (result.metrics.length > 0) {
    rawContextLines.push(
      `Metrics: ${result.metrics.map((m) => `${m.label}=${m.value}`).join(', ')}`,
    );
  }

  return {
    tool: 'query_database',
    ok: true,
    summary,
    methodology: `Executed strictly parameterized read-only SQL on \`${result.spec.table}\` (${conditionText}) and verified every returned row against all requested conditions.`,
    limitations:
      validation.issues.length > 0 ? validation.issues.map((i) => i.message) : undefined,
    metrics: result.spec.operation === 'list' && !result.spec.groupBy ? undefined : result.metrics,
    tables: result.tables,
    students: result.students,
    totalMatchedStudents: result.spec.table === 'students' ? result.totalMatched : undefined,
    appliedDynamicQuery: result.spec,
    validation,
    printableReport,
    sources,
    rawContextForLlm: rawContextLines.join('\n'),
  };
}

function runAnalyzeDataTool(
  plan: QueryPlan,
  prompt: string,
  profile: FullDatabaseProfile,
  getFullDataset: () => LoadedDatabaseDataset,
  schema: DiscoveredDatabaseSchema,
  perf?: PerformanceTracker,
): ToolExecutionBundle {
  const low = plan.resolvedQuery.toLowerCase();

  // Failure-pattern root-cause analysis ("why are students failing more in ...")
  if (/\b(why|reason|cause|pattern|failing\s+more|high\s+fail|backlog\s+reason|hardest|toughest)\b/i.test(low) &&
      /\b(fail|failing|backlog|arrear|subject|paper|exam|pass)\b/i.test(low)) {
    perf?.start('sql');
    const analysis = runSubjectFailurePatternAnalysis({
      courseHint: plan.courseHint,
      batchHint: plan.batchHint,
      subjectHint: plan.studentFilters.failedSubject || null,
    });
    perf?.end('sql');
    return {
      tool: 'analyze_data',
      ok: true,
      summary: analysis.summary,
      methodology: 'Analyzed live results joined with students: subject-wise failure/absent rates, internal vs. external average marks among failing scripts.',
      metrics: analysis.metrics,
      tables: analysis.tables,
      sources: [
        {
          id: 'db-failure-pattern',
          title: 'RGIL Examination Results Pattern Analysis',
          sourceType: 'database',
          detail: 'Cross-table analysis of results and student cohorts.',
        },
      ],
      rawContextForLlm: analysis.rawContext,
    };
  }

  // If the planner supplied a grouped dynamicQuery, execute & validate it directly via SQLite (ZERO full dataset load!)
  if (plan.dynamicQuery && (plan.dynamicQuery.groupBy || plan.dynamicQuery.operation === 'compare' || plan.dynamicQuery.operation === 'aggregate')) {
    return runValidatedDatabaseQueryTool(plan, prompt, profile, schema, perf);
  }

  // Otherwise delegate to the verified cohort analytics engine (lazy-loaded & cached)
  return runDatabaseAnalyticsTool(getFullDataset(), plan);
}

/**
 * Executes every tool in the dynamic execution plan (supports single-tool and Mixed Reasoning Mode).
 */
export async function executePlannedTools(options: {
  plan: QueryPlan;
  prompt: string;
  history: AiStoredMessage[];
  profile?: FullDatabaseProfile;
  getFullDataset?: () => LoadedDatabaseDataset;
  dataset?: LoadedDatabaseDataset;
  schema?: DiscoveredDatabaseSchema | null;
  attachment?: UploadedAttachmentInput | null;
  ollamaOnline: boolean;
  buildSnapshot?: (course: string, batch: string) => AggregateSnapshot;
  perf?: PerformanceTracker;
}): Promise<{ bundles: ToolExecutionBundle[]; ragBundle?: ToolExecutionBundle }> {
  const { plan, prompt, history, attachment, ollamaOnline, perf } = options;

  // Clarification or Pending Confirmation need zero tool execution
  if (plan.mode === 'clarification' || plan.pendingConfirmation || plan.selectedTools.length === 0) {
    return { bundles: [] };
  }

  const getFullDataset = (): LoadedDatabaseDataset => {
    if (options.dataset) return options.dataset;
    if (options.getFullDataset) return options.getFullDataset();
    throw new Error('Dataset loader not provided for in-memory analytics tool.');
  };
  const getProfile = (): FullDatabaseProfile => options.profile || getFullDataset().profile;
  const getSchema = (): DiscoveredDatabaseSchema => {
    if (!options.schema) throw new Error('Schema not provided for database tool.');
    return options.schema;
  };

  const bundles: ToolExecutionBundle[] = [];
  let ragBundle: ToolExecutionBundle | undefined;

  if (plan.selectedTools.includes('rag_knowledge_search')) {
    perf?.start('rag');
    ragBundle = await runRagKnowledgeSearchTool(plan.resolvedQuery);
    perf?.end('rag');
    perf?.markCache('ragIndex', wasLastRagIndexCached());
    bundles.push(ragBundle);
  }

  for (const tool of plan.selectedTools) {
    if (tool === 'rag_knowledge_search') continue;

    switch (tool) {
      case 'conversation_recall':
        bundles.push(runConversationRecallTool(history));
        break;

      case 'calculate':
        bundles.push(
          runCalculationTool({
            prompt: plan.resolvedQuery,
            expression: plan.calculationExpression,
          }),
        );
        break;

      case 'query_database':
        bundles.push(runValidatedDatabaseQueryTool(plan, prompt, getProfile(), getSchema(), perf));
        break;

      case 'analyze_data':
        bundles.push(runAnalyzeDataTool(plan, prompt, getProfile(), getFullDataset, getSchema(), perf));
        break;

      case 'curriculum_search':
        bundles.push(runCurriculumSearchTool(plan));
        break;

      case 'student_search': {
        // Use validated dynamic SQL engine if dynamicQuery conditions exist; fallback to universal filter
        if (plan.dynamicQuery && plan.dynamicQuery.conditions.length > 0) {
          bundles.push(runValidatedDatabaseQueryTool(plan, prompt, getProfile(), getSchema(), perf));
        } else {
          bundles.push(runStudentSearchTool(getFullDataset(), plan.studentFilters));
        }
        break;
      }

      case 'database_analytics':
        bundles.push(runAnalyzeDataTool(plan, prompt, getProfile(), getFullDataset, getSchema(), perf));
        break;

      case 'results_analysis':
        bundles.push(runResultsAnalysisTool(getFullDataset(), plan));
        break;

      case 'examination_analysis':
        bundles.push(runExaminationAnalysisTool(plan));
        break;

      case 'data_verification':
        bundles.push(runDataVerificationTool(getFullDataset()));
        break;

      case 'document_analysis':
        if (attachment) {
          perf?.start('documentExtraction');
          const docBundle = await runDocumentAnalysisTool({
            attachment,
            prompt,
            dataset: getFullDataset(),
            ollamaOnline,
          });
          perf?.end('documentExtraction');
          bundles.push(docBundle);
        }
        break;

      case 'prepare_task_output': {
        const existingWithStudents = bundles.find((b) => b.students && b.students.length > 0);
        if (existingWithStudents) {
          const printable = buildPrintableFromStudents(
            `RGIL Printable Student Report`,
            `Prepared on ${new Date().toLocaleDateString()} · ${existingWithStudents.students!.length} record(s)`,
            existingWithStudents.students,
            plan.requestedFields,
          );
          if (printable) {
            existingWithStudents.printableReport = printable;
          }
        } else if (plan.dynamicQuery) {
          const dbBundle = runValidatedDatabaseQueryTool(
            { ...plan, wantsPrintable: true, dynamicQuery: { ...plan.dynamicQuery, operation: 'list' } },
            prompt,
            getProfile(),
            getSchema(),
            perf,
          );
          bundles.push(dbBundle);
        } else if (options.buildSnapshot) {
          const snap = options.buildSnapshot(plan.courseHint || 'ALL', plan.batchHint || 'ALL');
          bundles.push(await runReportGeneratorTool({ prompt, snapshot: snap }));
        }
        break;
      }

      case 'report_generator': {
        if (options.buildSnapshot) {
          const snap = options.buildSnapshot(plan.courseHint || 'ALL', plan.batchHint || 'ALL');
          bundles.push(await runReportGeneratorTool({ prompt, snapshot: snap }));
        }
        break;
      }

      case 'general_knowledge':
        bundles.push(
          await runGeneralKnowledgeTool({
            prompt,
            ollamaOnline,
            ragBundle,
          }),
        );
        break;
    }
  }

  return { bundles, ragBundle };
}
