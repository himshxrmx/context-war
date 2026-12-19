// Forgiving input normalisation. The hackathon brief fixes the endpoint and the
// output shape but not the exact request field names, so accept every
// reasonable spelling instead of rejecting a judge's request with a 400.

export type DocId = string | number;

export interface NormDoc {
  id: DocId; // original value, echoed back exactly as received
  key: string; // String(id), used for matching
  text: string; // body text
  meta: Record<string, unknown>; // every other field (type, date, source, status...)
}

export interface NormCase {
  caseId: string | number | null;
  question: string;
  docs: NormDoc[];
  extra: Record<string, unknown>; // unknown top-level fields, shown to the model
}

const CASE_ID_KEYS = ["case_id", "caseId", "caseID", "case", "id", "case_number", "caseNumber"];
const QUESTION_KEYS = ["question", "query", "prompt", "q", "task", "ask"];
const DOCS_KEYS = ["documents", "docs", "records", "packet", "evidence_packet", "context", "items", "files", "data"];
const DOC_ID_KEYS = ["id", "doc_id", "docId", "document_id", "documentId", "record_id", "recordId", "ref", "key", "code"];
const DOC_TEXT_KEYS = ["text", "content", "body", "contents", "value", "message", "description", "summary", "details", "record"];
const WRAPPER_KEYS = ["case", "input", "payload", "request", "data", "body"];

function pick(obj: Record<string, unknown>, keys: string[]): [string, unknown] | null {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return [k, obj[k]];
  // case-insensitive second pass
  const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
  for (const k of keys) {
    const real = lower.get(k.toLowerCase());
    if (real && obj[real] !== undefined && obj[real] !== null && obj[real] !== "") return [real, obj[real]];
  }
  return null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function looksLikeDocs(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) {
    const vals = Object.values(v);
    return vals.length > 0 && vals.every((x) => typeof x === "string" || isObj(x));
  }
  return typeof v === "string" && /\b[A-Z]{1,3}-?\d+\b/.test(v);
}

function stringifyText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  return JSON.stringify(v);
}

function normDoc(raw: unknown, index: number, fallbackId?: string): NormDoc | null {
  if (typeof raw === "string") {
    // "D1: text" / "[D1] text" / "D1 - text"
    const m = raw.match(/^\s*\[?([A-Za-z]{0,4}[-_]?\d{1,4})\]?\s*[:\-–—)]\s*([\s\S]*)$/);
    if (m && !fallbackId) return { id: m[1], key: m[1], text: m[2].trim(), meta: {} };
    const id = fallbackId ?? `D${index + 1}`;
    return { id, key: String(id), text: raw, meta: {} };
  }
  if (!isObj(raw)) return null;
  const idHit = pick(raw, DOC_ID_KEYS);
  const id = (idHit ? (idHit[1] as DocId) : fallbackId ?? `D${index + 1}`) as DocId;
  const textHit = pick(raw, DOC_TEXT_KEYS);
  const meta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (idHit && k === idHit[0]) continue;
    if (textHit && k === textHit[0]) continue;
    meta[k] = v;
  }
  let text = textHit ? stringifyText(textHit[1]) : "";
  if (!text) text = JSON.stringify(meta);
  return { id: typeof id === "number" || typeof id === "string" ? id : String(id), key: String(id), text, meta };
}

function normDocs(v: unknown): NormDoc[] {
  const out: NormDoc[] = [];
  if (Array.isArray(v)) {
    v.forEach((d, i) => {
      const n = normDoc(d, i);
      if (n) out.push(n);
    });
  } else if (isObj(v)) {
    Object.entries(v).forEach(([k, d], i) => {
      const n = isObj(d) && pick(d, DOC_ID_KEYS) ? normDoc(d, i) : normDoc(d, i, k);
      if (n) out.push(n);
    });
  } else if (typeof v === "string") {
    // A single blob: split on lines that start with an ID.
    const parts = v.split(/\n(?=\s*\[?[A-Za-z]{0,4}[-_]?\d{1,4}\]?\s*[:\-–—)])/);
    parts.forEach((p, i) => {
      const n = normDoc(p.trim(), i);
      if (n && n.text) out.push(n);
    });
  }
  // de-duplicate ids (keep first)
  const seen = new Set<string>();
  return out.filter((d) => (seen.has(d.key) ? false : (seen.add(d.key), true)));
}

export function normaliseCase(body: unknown): NormCase {
  let obj: Record<string, unknown> = isObj(body) ? body : {};
  if (Array.isArray(body)) obj = { documents: body };

  // unwrap {"case": {...}} style envelopes when the envelope holds the documents
  for (let depth = 0; depth < 2; depth++) {
    if (pick(obj, DOCS_KEYS) && looksLikeDocs(pick(obj, DOCS_KEYS)![1])) break;
    const w = WRAPPER_KEYS.map((k) => obj[k]).find((v) => isObj(v) && pick(v as Record<string, unknown>, DOCS_KEYS));
    if (!w) break;
    obj = { ...obj, ...(w as Record<string, unknown>) };
  }

  const docsHit = (() => {
    for (const k of DOCS_KEYS) {
      const h = pick(obj, [k]);
      if (h && looksLikeDocs(h[1])) return h;
    }
    return null;
  })();
  const caseHit = pick(obj, CASE_ID_KEYS.filter((k) => !(isObj(obj[k]) || Array.isArray(obj[k]))));
  const qHit = pick(obj, QUESTION_KEYS);

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if ([docsHit?.[0], caseHit?.[0], qHit?.[0]].includes(k)) continue;
    if (WRAPPER_KEYS.includes(k) && isObj(v)) continue;
    extra[k] = v;
  }

  const caseId = caseHit && (typeof caseHit[1] === "string" || typeof caseHit[1] === "number") ? (caseHit[1] as string | number) : null;
  return {
    caseId,
    question: qHit ? stringifyText(qHit[1]) : "",
    docs: docsHit ? normDocs(docsHit[1]) : [],
    extra,
  };
}
