// The pipeline: normalise input -> model extracts per-criterion facts ->
// deterministic code picks the decision and the minimal evidence set ->
// validator guarantees a scoreable response (1-5 distinct, known IDs).

import { normaliseCase, type NormCase, type DocId } from "./parse.js";
import { SYSTEM_PROMPT, renderCase } from "./prompt.js";
import { complete, extractJson, modelInfo } from "./llm.js";

export type Decision = "eligible" | "ineligible" | "insufficient_info";

export interface Criterion {
  criterion: string;
  policy_id: string | null;
  status: "met" | "failed" | "missing" | "conflict";
  value?: string;
  proof_ids: string[];
  conflict_ids: string[];
  reason?: string;
  check?: { op: string; threshold: number | null; actual: number | null } | null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const m = v.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
    return m ? Number(m[0]) : null;
  }
  return null;
}

const OPS: Record<string, (a: number, t: number) => boolean> = {
  ">=": (a, t) => a >= t, "≥": (a, t) => a >= t, "<=": (a, t) => a <= t, "≤": (a, t) => a <= t,
  ">": (a, t) => a > t, "<": (a, t) => a < t, "==": (a, t) => a === t, "=": (a, t) => a === t,
};

/**
 * Derive operator and threshold from the criterion text. Negated phrases
 * ("no more than", "no fewer than") are tried before the plain comparatives.
 */
export function parseCriterion(text: string): { op: string; threshold: number } | null {
  const t = " " + text.toLowerCase().replace(/\s+/g, " ") + " ";
  const N = "(-?\\d+(?:\\.\\d+)?)";
  const W = "(?<![a-z])"; // phrase must start at a word boundary
  const rules: Array<[string, string]> = [
    [">=", `(?:>=|≥|=>|${W}at least|${W}minimum of|${W}minimum|${W}min\\.|${W}not less than|${W}no less than|${W}no fewer than|${W}not fewer than|${W}not below)`],
    ["<=", `(?:<=|≤|=<|${W}at most|${W}maximum of|${W}maximum|${W}max\\.|${W}not more than|${W}no more than|${W}not exceeding|${W}no greater than|${W}not greater than|${W}not above|${W}up to)`],
    ["==", `(?:${W}exactly|${W}equal to)`],
    [">", `(?:>|${W}more than|${W}greater than|${W}above|${W}over|${W}exceeding)`],
    ["<", `(?:<|${W}less than|${W}fewer than|${W}below|${W}under)`],
  ];
  for (const [op, phrase] of rules) {
    const m = t.match(new RegExp(phrase + "\\s*(?:[a-z().%/-]+\\s+){0,3}?" + N));
    if (m) return { op, threshold: Number(m[1]) };
  }
  // "7.0 or above", "2 backlogs or fewer"
  const post = t.match(new RegExp(N + "\\s*%?\\s*(?:[a-z]+\\s+){0,2}?(or above|or more|or higher|or greater|or below|or less|or fewer|or lower)(?![a-z])"));
  if (post) return { op: /above|more|higher|greater/.test(post[2]) ? ">=" : "<=", threshold: Number(post[1]) };
  // "zero active backlogs", "no active backlogs"
  if (/ (zero|nil) /.test(t) || / no (?!more |less |fewer |greater )[a-z]/.test(t)) return { op: "==", threshold: 0 };
  return null;
}

/**
 * Code checks the arithmetic: models occasionally misjudge 6.6 >= 6.5 or
 * "no more than 1" with a value of 1. The criterion text wins over the model's
 * own check object because it is parsed deterministically.
 */
export function recheck(c: Criterion): Criterion {
  if (c.status !== "met" && c.status !== "failed") return c;
  const fromText = parseCriterion(c.criterion);
  const fromModel = c.check && OPS[c.check.op] && c.check.threshold !== null ? { op: c.check.op, threshold: c.check.threshold } : null;
  const parsed = fromText ?? fromModel;
  const actual = c.check?.actual ?? num(c.value);
  if (!parsed || actual === null || !OPS[parsed.op]) return c;
  const ok = OPS[parsed.op](actual, parsed.threshold);
  const status = ok ? "met" : "failed";
  return status === c.status
    ? c
    : { ...c, status, reason: `${c.reason ?? ""} (arithmetic re-checked: ${actual} ${parsed.op} ${parsed.threshold} is ${ok})`.trim() };
}

export interface Analysis {
  student?: string;
  drive?: string;
  governing_policy_ids: string[];
  ignored: Array<{ id: string; why: string }>;
  criteria: Criterion[];
  decision?: string;
  explanation?: string;
}

export interface SolveResponse {
  case_id: string | number | null;
  decision: Decision;
  evidence: DocId[];
  explanation: string;
  // internal: true when the model could not be used (stripped before responding)
  fallback?: boolean;
  // present only with ?debug=1
  debug?: Record<string, unknown>;
}

const MAX_EVIDENCE = 5;
const BUDGET_MS = Number(process.env.REQUEST_BUDGET_MS ?? 55000);
const RETRY_MIN_MS = 20000;

// ---------- helpers ----------

function asIdList(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap((x) => asIdList(x));
  if (typeof v === "string") return v.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (typeof v === "number") return [String(v)];
  return [];
}

function coerceAnalysis(raw: unknown): Analysis {
  const r = (raw ?? {}) as Record<string, unknown>;
  const crit = Array.isArray(r.criteria) ? r.criteria : [];
  const statuses = new Set(["met", "failed", "missing", "conflict"]);
  return {
    student: typeof r.student === "string" ? r.student : undefined,
    drive: typeof r.drive === "string" ? r.drive : undefined,
    governing_policy_ids: asIdList(r.governing_policy_ids),
    ignored: Array.isArray(r.ignored) ? (r.ignored as Array<{ id: string; why: string }>).filter((x) => x && x.id) : [],
    criteria: crit
      .map((c) => {
        const o = (c ?? {}) as Record<string, unknown>;
        let status = String(o.status ?? "missing").toLowerCase().trim();
        if (status === "not_met" || status === "fail" || status === "unmet") status = "failed";
        if (status === "unknown" || status === "insufficient") status = "missing";
        if (!statuses.has(status)) status = "missing";
        const chk = (o.check ?? null) as Record<string, unknown> | null;
        return {
          check:
            chk && typeof chk === "object"
              ? { op: String(chk.op ?? ""), threshold: num(chk.threshold), actual: num(chk.actual) }
              : null,
          criterion: String(o.criterion ?? ""),
          policy_id: asIdList(o.policy_id)[0] ?? null,
          status: status as Criterion["status"],
          value: o.value === undefined || o.value === null || o.value === "null" ? undefined : String(o.value),
          proof_ids: asIdList(o.proof_ids),
          conflict_ids: asIdList(o.conflict_ids),
          reason: o.reason === undefined || o.reason === null ? undefined : String(o.reason),
        };
      })
      .filter((c) => c.criterion || c.policy_id),
    decision: typeof r.decision === "string" ? r.decision : undefined,
    explanation: typeof r.explanation === "string" ? r.explanation : undefined,
  };
}

/** Greedy set cover: fewest proof docs that cover every met criterion. */
function coverProofs(criteria: Criterion[], known: Set<string>): string[] {
  const needs = criteria.map((c) => new Set(c.proof_ids.filter((id) => known.has(id))));
  const chosen: string[] = [];
  let open = needs.map((_, i) => i).filter((i) => needs[i].size > 0);
  while (open.length) {
    const counts = new Map<string, number>();
    for (const i of open) for (const id of needs[i]) counts.set(id, (counts.get(id) ?? 0) + 1);
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    chosen.push(best);
    open = open.filter((i) => !needs[i].has(best));
  }
  return chosen;
}

/** Turn the model's per-criterion analysis into a decision + minimal evidence. */
const CORRECTION_RE = /\b(correct(ion|ed)|errat(um|a)|revised|reissued|amended|supersed(es|ed)|replaces)\b/i;

export function decide(
  a: Analysis,
  known: Set<string>,
  textOf: (id: string) => string = () => "",
): { decision: Decision; evidence: string[]; rule: string } {
  // If a criterion's proof includes an official correction, the record it corrects is not needed.
  const preferCorrections = (ids: string[]) => {
    if (ids.length < 2) return ids;
    const corr = ids.filter((id) => CORRECTION_RE.test(textOf(id)));
    return corr.length && corr.length < ids.length ? corr : ids;
  };
  const valid = (id: string | null | undefined): id is string => !!id && known.has(id);
  // Drafts, superseded records and claims the model itself flagged never count as proof
  // (unless dropping them would leave a criterion with no proof at all).
  const ignored = new Set(a.ignored.map((x) => String(x.id)));
  const pruneIgnored = (ids: string[]) => {
    const kept = ids.filter((id) => !ignored.has(id));
    return kept.length ? kept : ids;
  };
  const crit = a.criteria.map((c) =>
    recheck({
      ...c,
      proof_ids: preferCorrections(pruneIgnored(c.proof_ids.filter(valid))),
      conflict_ids: c.conflict_ids.filter(valid),
    }),
  );
  // A "failed" without an official proof is not a proven disqualifier.
  for (const c of crit) if (c.status === "failed" && c.proof_ids.length === 0) c.status = "missing";
  // A "met" without a proof is unproven.
  for (const c of crit) if (c.status === "met" && c.proof_ids.length === 0) c.status = "missing";

  const policyFor = (c: Criterion) => (valid(c.policy_id) ? c.policy_id : a.governing_policy_ids.find(valid) ?? null);

  // 1. A proven disqualifier is enough: cite its policy + the single proving record.
  const failed = crit.filter((c) => c.status === "failed");
  if (failed.length) {
    failed.sort((x, y) => x.proof_ids.length - y.proof_ids.length);
    const f = failed[0];
    const ev = [policyFor(f), ...f.proof_ids].filter(Boolean) as string[];
    return { decision: "ineligible", evidence: ev, rule: `disqualifier: ${f.criterion}` };
  }

  // 2. Conflicting equal-authority records or missing facts -> insufficient.
  const conflict = crit.filter((c) => c.status === "conflict");
  const missing = crit.filter((c) => c.status === "missing");
  if (conflict.length || missing.length) {
    const ev: string[] = [];
    for (const c of conflict) {
      const p = policyFor(c);
      if (p) ev.push(p);
      ev.push(...(c.conflict_ids.length ? c.conflict_ids : c.proof_ids));
    }
    for (const c of missing) {
      const p = policyFor(c);
      if (p) ev.push(p);
    }
    if (!ev.length) ev.push(...a.governing_policy_ids.filter(valid));
    return { decision: "insufficient_info", evidence: ev, rule: conflict.length ? "conflicting records" : "missing evidence" };
  }

  // 3. Everything met -> eligible: governing policy doc(s) + fewest proving records.
  if (crit.length) {
    const policies = [...new Set(crit.map(policyFor).filter(Boolean) as string[])];
    const proofs = coverProofs(crit, known).filter((id) => !policies.includes(id));
    return { decision: "eligible", evidence: [...policies, ...proofs], rule: "all criteria met" };
  }

  // 4. Model found no criteria at all.
  return { decision: "insufficient_info", evidence: a.governing_policy_ids.filter(valid), rule: "no criteria identified" };
}

/** Last line of defence: response must be scoreable no matter what happened upstream. */
export function finalise(c: NormCase, decision: string, evidence: string[]): { decision: Decision; evidence: DocId[] } {
  const d: Decision = (["eligible", "ineligible", "insufficient_info"] as const).includes(decision as Decision)
    ? (decision as Decision)
    : "insufficient_info";
  const byKey = new Map(c.docs.map((doc) => [doc.key, doc.id] as const));
  const out: DocId[] = [];
  const seen = new Set<string>();
  for (const id of evidence) {
    const k = String(id).trim();
    if (!byKey.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(byKey.get(k)!);
    if (out.length === MAX_EVIDENCE) break;
  }
  if (!out.length) {
    const fallback = guessPolicyDoc(c);
    if (fallback !== null) out.push(fallback);
  }
  return { decision: d, evidence: out };
}

function guessPolicyDoc(c: NormCase): DocId | null {
  const score = (t: string) =>
    (/(final|approved|official)/i.test(t) ? 2 : 0) + (/(policy|eligibility|criteria|requires?)/i.test(t) ? 3 : 0) - (/draft/i.test(t) ? 2 : 0);
  const ranked = [...c.docs].sort((a, b) => score(b.text + JSON.stringify(b.meta)) - score(a.text + JSON.stringify(a.meta)));
  return ranked[0]?.id ?? null;
}

// ---------- entry point ----------

export async function solve(body: unknown, opts: { debug?: boolean; maxDocs?: number } = {}): Promise<SolveResponse> {
  const t0 = Date.now();
  const c = normaliseCase(body);
  const known = new Set(c.docs.map((d) => d.key));

  if (!c.docs.length) {
    return { case_id: c.caseId, decision: "insufficient_info", evidence: [], explanation: "No documents were supplied.", fallback: true };
  }
  if (opts.maxDocs && c.docs.length > opts.maxDocs) {
    const fin = finalise(c, "insufficient_info", []);
    return {
      case_id: c.caseId,
      ...fin,
      explanation: `The packet has ${c.docs.length} documents; the limit is ${opts.maxDocs}. Split the case and resubmit.`,
      fallback: true,
    };
  }

  let analysis: Analysis | null = null;
  let modelText = "";
  let error: string | null = null;
  let usage: unknown;
  // One wall-clock budget for the whole request, well under the Lambda timeout,
  // so a slow model degrades to a valid fallback instead of a 502.
  const deadline = t0 + BUDGET_MS;
  for (let attempt = 0; attempt < 2 && !analysis; attempt++) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < RETRY_MIN_MS) break;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), remaining);
    try {
      const r = await Promise.race([
        complete(SYSTEM_PROMPT, renderCase(c), ac.signal),
        new Promise<never>((_, rej) => ac.signal.addEventListener("abort", () => rej(new Error("time budget exceeded")))),
      ]);
      clearTimeout(timer);
      modelText = r.text;
      usage = r.usage;
      analysis = coerceAnalysis(extractJson(r.text));
    } catch (e) {
      clearTimeout(timer);
      error = e instanceof Error ? e.message : String(e);
    }
  }

  let decision: string = "insufficient_info";
  let evidence: string[] = [];
  let rule = "fallback";
  if (analysis) {
    const texts = new Map(c.docs.map((d) => [d.key, d.text + " " + JSON.stringify(d.meta)]));
    const r = decide(analysis, known, (id) => texts.get(id) ?? "");
    ({ decision, evidence, rule } = r);
  }
  const fin = finalise(c, decision, evidence);

  const explanation =
    analysis?.explanation ||
    (error ? "The analysis service was unavailable, so the case is marked insufficient_info for human review." : "");

  const res: SolveResponse = { case_id: c.caseId, decision: fin.decision, evidence: fin.evidence, explanation, fallback: !analysis };
  if (opts.debug) {
    res.debug = {
      ...modelInfo(),
      ms: Date.now() - t0,
      rule,
      model_decision: analysis?.decision,
      analysis,
      error,
      usage,
      parsed_docs: c.docs.length,
      raw: analysis ? undefined : modelText.slice(0, 4000),
    };
  }
  return res;
}
