/**
 * Safe Deterministic Calculation Engine (Layer 6/7 Support)
 *
 * Evaluates arithmetic expressions, percentages, CGPA conversions, attendance
 * thresholds, and statistical summaries using a strict recursive-descent parser.
 * ZERO eval() / ZERO new Function() / ZERO shell execution.
 */

import type { AiKeyMetric, StructuredTable, ToolExecutionBundle } from './types.ts';

type Token =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' };

function tokenizeMath(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const s = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');

  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      let dots = 0;
      while (i < s.length && /[0-9.]/.test(s[i])) {
        if (s[i] === '.') dots++;
        if (dots > 1) throw new Error('Invalid number format.');
        numStr += s[i++];
      }
      const val = Number(numStr);
      if (!Number.isFinite(val)) throw new Error('Invalid numeric literal.');
      tokens.push({ type: 'num', value: val });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = '';
      while (i < s.length && /[a-zA-Z0-9_]/.test(s[i])) {
        ident += s[i++];
      }
      tokens.push({ type: 'ident', value: ident.toLowerCase() });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    throw new Error(`Unsupported character "${ch}" in expression.`);
  }
  return tokens;
}

const SAFE_MATH_FUNCTIONS: Record<string, (args: number[]) => number> = {
  sum: (a) => a.reduce((acc, v) => acc + v, 0),
  avg: (a) => (a.length ? a.reduce((acc, v) => acc + v, 0) / a.length : 0),
  mean: (a) => (a.length ? a.reduce((acc, v) => acc + v, 0) / a.length : 0),
  min: (a) => (a.length ? Math.min(...a) : 0),
  max: (a) => (a.length ? Math.max(...a) : 0),
  abs: (a) => (a.length === 1 ? Math.abs(a[0]) : NaN),
  sqrt: (a) => (a.length === 1 && a[0] >= 0 ? Math.sqrt(a[0]) : NaN),
  round: (a) => {
    if (a.length === 1) return Math.round(a[0]);
    if (a.length === 2) {
      const f = Math.pow(10, Math.min(6, Math.max(0, Math.round(a[1]))));
      return Math.round(a[0] * f) / f;
    }
    return NaN;
  },
  pct: (a) => (a.length === 2 && a[1] !== 0 ? (a[0] / a[1]) * 100 : NaN),
};

export function evaluateSafeMathExpression(expression: string): number {
  const clean = expression.trim();
  if (!clean || clean.length > 240) {
    throw new Error('Expression is empty or exceeds maximum length.');
  }
  const tokens = tokenizeMath(clean);
  if (tokens.length === 0) throw new Error('No mathematical tokens found.');

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseAddSub(): number {
    let left = parseMulDiv();
    while (peek()?.type === 'op' && ((peek() as { value: string }).value === '+' || (peek() as { value: string }).value === '-')) {
      const op = (consume() as { type: 'op'; value: '+' | '-' }).value;
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parsePower();
    while (
      peek()?.type === 'op' &&
      ((peek() as { value: string }).value === '*' ||
        (peek() as { value: string }).value === '/' ||
        (peek() as { value: string }).value === '%')
    ) {
      const op = (consume() as { type: 'op'; value: '*' | '/' | '%' }).value;
      const right = parsePower();
      if ((op === '/' || op === '%') && right === 0) {
        throw new Error('Division by zero is undefined.');
      }
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  function parsePower(): number {
    let base = parseUnary();
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '^') {
      consume();
      const exp = parsePower();
      base = Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary(): number {
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '-') {
      consume();
      return -parseUnary();
    }
    if (peek()?.type === 'op' && (peek() as { value: string }).value === '+') {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) throw new Error('Unexpected end of expression.');

    if (t.type === 'num') {
      consume();
      return t.value;
    }

    if (t.type === 'ident') {
      consume();
      const fn = SAFE_MATH_FUNCTIONS[t.value];
      if (!fn) throw new Error(`Unknown function "${t.value}".`);
      if (peek()?.type !== 'lparen') throw new Error(`Expected "(" after ${t.value}.`);
      consume();
      const args: number[] = [];
      if (peek()?.type !== 'rparen') {
        args.push(parseAddSub());
        while (peek()?.type === 'comma') {
          consume();
          args.push(parseAddSub());
        }
      }
      if (peek()?.type !== 'rparen') throw new Error(`Missing closing ")" for ${t.value}.`);
      consume();
      const res = fn(args);
      if (!Number.isFinite(res)) throw new Error(`Invalid arguments to ${t.value}().`);
      return res;
    }

    if (t.type === 'lparen') {
      consume();
      const val = parseAddSub();
      if (peek()?.type !== 'rparen') throw new Error('Unmatched opening parenthesis.');
      consume();
      return val;
    }

    throw new Error('Unexpected token in expression.');
  }

  const result = parseAddSub();
  if (pos < tokens.length) {
    throw new Error('Unexpected trailing tokens in expression.');
  }
  if (!Number.isFinite(result)) {
    throw new Error('Result is not a finite number.');
  }
  return result;
}

function formatNum(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString();
  return Number(n.toFixed(4)).toLocaleString(undefined, { maximumFractionDigits: 4 });
}

export function runCalculationTool(options: {
  prompt: string;
  expression?: string | null;
}): ToolExecutionBundle {
  const prompt = options.prompt.trim();
  const low = prompt.toLowerCase();
  const metrics: AiKeyMetric[] = [];
  const tables: StructuredTable[] = [];

  // 1. Attendance calculation ("attended 42 out of 60 classes", "how many classes needed for 75%")
  const attMatch = /(\d+(?:\.\d+)?)\s*(?:out\s+of|\/)\s*(\d+(?:\.\d+)?)\s*(?:classes|lectures|days|sessions|hours)?/i.exec(
    prompt,
  );
  if (attMatch && /\b(attendance|classes|lectures|75%|shortage|condonation)\b/i.test(low)) {
    const attended = Number(attMatch[1]);
    const total = Number(attMatch[2]);
    if (total > 0 && attended >= 0) {
      const pct = (attended / total) * 100;
      const target = 0.75;
      const neededFor75 =
        pct >= 75 ? 0 : Math.max(0, Math.ceil((target * total - attended) / (1 - target)));
      metrics.push(
        { label: 'Attendance %', value: `${pct.toFixed(2)}%`, sublabel: `${attended} / ${total}` },
        {
          label: 'BCI Eligibility (75%)',
          value: pct >= 75 ? 'Eligible' : pct >= 65 ? 'Condonation Band' : 'Shortage',
          sublabel: pct >= 75 ? 'Meets 75% norm' : `Need ${neededFor75} consecutive classes`,
        },
      );
      const summary =
        pct >= 75
          ? `Attendance is **${pct.toFixed(2)}%** (${attended} of ${total}), which meets the 75% Bar Council of India / AKNU requirement.`
          : `Attendance is **${pct.toFixed(2)}%** (${attended} of ${total}), which is **${(75 - pct).toFixed(2)}%** below the 75% requirement. Attending **${neededFor75} additional consecutive classes** will bring attendance to at least 75%.`;
      return {
        tool: 'calculate',
        ok: true,
        summary,
        methodology: 'Computed attendance percentage = (attended / total) × 100 and solved (attended + x) / (total + x) ≥ 0.75.',
        metrics,
        sources: [
          {
            id: 'calc-attendance',
            title: 'Deterministic Calculation Engine',
            sourceType: 'calculation',
            detail: `Attendance calculation on ${attended}/${total} classes.`,
          },
        ],
        rawContextForLlm: summary,
      };
    }
  }

  // 2. CGPA <-> Percentage conversion
  const cgpaConvMatch = /\b(\d(?:\.\d{1,3})?)\s*cgpa\b|\bcgpa\s*(?:of|is|=|:)?\s*(\d(?:\.\d{1,3})?)\b/i.exec(low);
  if (cgpaConvMatch && /\b(percent|percentage|%|convert|equivalent|marks)\b/i.test(low)) {
    const cgpa = Number(cgpaConvMatch[1] ?? cgpaConvMatch[2]);
    if (cgpa >= 0 && cgpa <= 10) {
      const aknuDirect = cgpa * 10;
      const cbcsMinusHalf = Math.max(0, (cgpa - 0.5) * 10);
      const classification =
        cgpa >= 7.5
          ? 'First Class with Distinction'
          : cgpa >= 6.0
            ? 'First Class'
            : cgpa >= 5.0
              ? 'Second Class'
              : cgpa >= 4.0
                ? 'Pass Class'
                : 'Fail';
      metrics.push(
        { label: 'CGPA Input', value: cgpa.toFixed(2), sublabel: classification },
        { label: 'AKNU Equivalent % (×10)', value: `${aknuDirect.toFixed(2)}%`, sublabel: 'Standard 10-point scale' },
        { label: 'Alt CBCS Formula (CGPA−0.5)×10', value: `${cbcsMinusHalf.toFixed(2)}%`, sublabel: 'Where applicable' },
      );
      const summary = `A CGPA of **${cgpa.toFixed(2)}** corresponds to **${aknuDirect.toFixed(2)}%** on the standard 10-point AKNU scale (**${classification}**). Note: some external forms use the (CGPA − 0.5) × 10 formula, which yields **${cbcsMinusHalf.toFixed(2)}%**.`;
      return {
        tool: 'calculate',
        ok: true,
        summary,
        methodology: 'Applied deterministic 10-point CGPA conversion and AKNU class classification thresholds.',
        metrics,
        sources: [
          {
            id: 'calc-cgpa',
            title: 'Deterministic Academic Calculator',
            sourceType: 'calculation',
            detail: `CGPA ${cgpa.toFixed(2)} conversion.`,
          },
        ],
        rawContextForLlm: summary,
      };
    }
  }

  // 3. Natural percentage ("X% of Y", "what percent is X of Y", "X out of Y")
  const pctOfMatch = /(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)/i.exec(low);
  if (pctOfMatch) {
    const p = Number(pctOfMatch[1]);
    const base = Number(pctOfMatch[2]);
    const val = (p / 100) * base;
    return {
      tool: 'calculate',
      ok: true,
      summary: `**${p}% of ${formatNum(base)}** is **${formatNum(val)}**.`,
      methodology: `Computed (${p} / 100) × ${base} = ${formatNum(val)}.`,
      metrics: [{ label: `${p}% of ${formatNum(base)}`, value: formatNum(val) }],
      sources: [
        {
          id: 'calc-pct-of',
          title: 'Deterministic Calculation Engine',
          sourceType: 'calculation',
          detail: `(${p} / 100) × ${base}`,
        },
      ],
      rawContextForLlm: `${p}% of ${base} = ${formatNum(val)}`,
    };
  }

  const formatPct = (val: number): string => {
    const rounded = Math.round(val * 100) / 100;
    return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(2)}%`;
  };

  const outOfMatch = /(\d+(?:\.\d+)?)\s*(?:out\s+of|\/)\s*(\d+(?:\.\d+)?)/i.exec(low);
  if (
    outOfMatch &&
    /\b(percent|percentage|%|score|marks|pass(?:ed|ing)?|fail(?:ed|ing)?|rate|ratio|proportion|fraction|students?|candidates?|questions?|correct)\b/i.test(
      low,
    )
  ) {
    const rawPart = Number(outOfMatch[1]);
    const whole = Number(outOfMatch[2]);
    if (whole > 0) {
      // Detect complement wording: e.g., "percentage of students who failed if 60 out of 150 passed"
      const asksFailPct = /\b(?:fail(?:ed|ure|ing)?\s+percent(?:age)?|percent(?:age)?\s+(?:of\s+\w+\s+)?(?:who\s+)?fail(?:ed|ing)?)\b/i.test(low);
      const givenPassed = /\bif\s+\d+(?:\.\d+)?\s*(?:out\s+of|\/)\s*\d+(?:\.\d+)?(?:\s+\w+){0,3}\s+pass(?:ed)?\b/i.test(low);
      const asksPassPct = /\b(?:pass(?:ed|ing)?\s+percent(?:age)?|percent(?:age)?\s+(?:of\s+\w+\s+)?(?:who\s+)?pass(?:ed|ing)?)\b/i.test(low);
      const givenFailed = /\bif\s+\d+(?:\.\d+)?\s*(?:out\s+of|\/)\s*\d+(?:\.\d+)?(?:\s+\w+){0,3}\s+fail(?:ed)?\b/i.test(low);

      const useComplement = (asksFailPct && givenPassed) || (asksPassPct && givenFailed);
      const effectivePart = useComplement ? Math.max(0, whole - rawPart) : rawPart;
      const pct = (effectivePart / whole) * 100;
      const pctStr = formatPct(pct);
      const label = asksFailPct ? 'Fail Percentage' : asksPassPct ? 'Pass Percentage' : 'Percentage';

      const summary = useComplement
        ? `If **${formatNum(rawPart)} out of ${formatNum(whole)}** ${givenPassed ? 'passed' : 'failed'}, then **${formatNum(effectivePart)}** ${asksFailPct ? 'failed' : 'passed'} — which is **${pctStr}** (${formatNum(effectivePart)} ÷ ${formatNum(whole)} × 100).`
        : `**${formatNum(effectivePart)} out of ${formatNum(whole)}** is **${pctStr}** (${formatNum(effectivePart)} ÷ ${formatNum(whole)} × 100 = ${pctStr}).`;

      return {
        tool: 'calculate',
        ok: true,
        summary,
        methodology: `Computed (${effectivePart} / ${whole}) × 100 = ${pctStr}.`,
        metrics: [
          { label, value: pctStr, sublabel: `${formatNum(effectivePart)} / ${formatNum(whole)}` },
        ],
        sources: [
          {
            id: 'calc-ratio',
            title: 'Deterministic Calculation Engine',
            sourceType: 'calculation',
            detail: `(${effectivePart} / ${whole}) × 100 = ${pctStr}`,
          },
        ],
        rawContextForLlm: `${effectivePart} / ${whole} = ${pctStr}`,
      };
    }
  }

  // 4. Average / Sum / Min / Max over list of numbers in prompt
  const listFuncMatch = /\b(average|avg|mean|sum|total|min|minimum|max|maximum)\s+(?:of\s+)?([0-9.,\s]+(?:and\s+[0-9.]+)?)/i.exec(
    low,
  );
  if (listFuncMatch) {
    const nums = (listFuncMatch[2].match(/\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite);
    if (nums.length >= 2) {
      const sum = nums.reduce((a, b) => a + b, 0);
      const avg = sum / nums.length;
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      const fn = listFuncMatch[1];
      const primaryVal =
        fn === 'sum' || fn === 'total'
          ? sum
          : fn === 'min' || fn === 'minimum'
            ? min
            : fn === 'max' || fn === 'maximum'
              ? max
              : avg;
      metrics.push(
        { label: 'Result', value: formatNum(primaryVal), sublabel: `${fn} of ${nums.length} values` },
        { label: 'Average', value: formatNum(avg) },
        { label: 'Sum', value: formatNum(sum) },
        { label: 'Min / Max', value: `${formatNum(min)} / ${formatNum(max)}` },
      );
      tables.push({
        title: 'Calculation Summary',
        columns: [
          { key: 'metric', label: 'Metric' },
          { key: 'value', label: 'Value', align: 'right' },
        ],
        rows: [
          { metric: 'Count', value: nums.length },
          { metric: 'Sum', value: formatNum(sum) },
          { metric: 'Average (Mean)', value: formatNum(avg) },
          { metric: 'Minimum', value: formatNum(min) },
          { metric: 'Maximum', value: formatNum(max) },
        ],
        defaultExpanded: true,
      });
      return {
        tool: 'calculate',
        ok: true,
        summary: `The **${fn}** of the ${nums.length} values (${nums.join(', ')}) is **${formatNum(primaryVal)}**.`,
        methodology: 'Computed deterministically over the extracted numeric series.',
        metrics,
        tables,
        sources: [
          {
            id: 'calc-series',
            title: 'Deterministic Calculation Engine',
            sourceType: 'calculation',
            detail: `${fn}(${nums.join(', ')})`,
          },
        ],
        rawContextForLlm: `${fn} of [${nums.join(', ')}] = ${formatNum(primaryVal)} (sum=${sum}, avg=${avg.toFixed(4)}, min=${min}, max=${max})`,
      };
    }
  }

  // 5. General arithmetic expression (provided by LLM planner or extracted from prompt)
  const candidateExpr =
    (options.expression && options.expression.trim()) ||
    (() => {
      const m = /(?:(?:avg|sum|min|max|sqrt|round|abs|pct)\s*\([^)]+\)|[\d.(][\d.\s+\-*/%^×÷()]{1,120}[\d.)])/.exec(
        prompt,
      );
      return m ? m[0].trim() : '';
    })();

  if (candidateExpr) {
    try {
      const val = evaluateSafeMathExpression(candidateExpr);
      return {
        tool: 'calculate',
        ok: true,
        summary: `**${candidateExpr}** = **${formatNum(val)}**`,
        methodology: `Evaluated safely via deterministic recursive-descent arithmetic parser.`,
        metrics: [{ label: 'Calculated Result', value: formatNum(val), sublabel: candidateExpr }],
        sources: [
          {
            id: 'calc-expr',
            title: 'Deterministic Calculation Engine',
            sourceType: 'calculation',
            detail: `${candidateExpr} = ${formatNum(val)}`,
          },
        ],
        rawContextForLlm: `${candidateExpr} = ${formatNum(val)}`,
      };
    } catch (err) {
      return {
        tool: 'calculate',
        ok: false,
        summary: `Could not evaluate "${candidateExpr}": ${err instanceof Error ? err.message : 'invalid expression'}.`,
        limitations: ['Please provide a valid arithmetic expression or specify which database values to calculate.'],
        sources: [],
        rawContextForLlm: '',
      };
    }
  }

  return {
    tool: 'calculate',
    ok: false,
    summary: 'Please provide the numbers or formula you would like me to calculate (for example, "42 out of 60 attendance percentage" or "(7.4 + 8.1 + 6.9) / 3").',
    sources: [],
    rawContextForLlm: '',
  };
}
