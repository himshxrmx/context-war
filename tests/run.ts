try { process.loadEnvFile(); } catch { /* no .env */ }
// Scores the solver on tests/cases.ts with the official formula:
//   decision 40 pts; evidence = 120 * matching / (submitted + expected), max 60,
//   best match among accepted evidence sets; invalid response scores 0.
// Usage: npm test            (calls the model, in-process)
//        npm test -- --url https://.../api/context-war   (hits a deployed endpoint)
//        npm test -- --only T05

import { CASES, type TestCase } from "./cases.js";

const args = process.argv.slice(2);
const urlArg = args.includes("--url") ? args[args.indexOf("--url") + 1] : null;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;

export function scoreCase(tc: TestCase, res: { decision?: unknown; evidence?: unknown }) {
  const ids = new Set(tc.documents.map((d) => d.id));
  const ev = res.evidence;
  const valid =
    ["eligible", "ineligible", "insufficient_info"].includes(String(res.decision)) &&
    Array.isArray(ev) &&
    ev.length >= 1 &&
    ev.length <= 5 &&
    new Set(ev.map(String)).size === ev.length &&
    ev.every((x) => ids.has(String(x)));
  if (!valid) return { total: 0, decisionPts: 0, evidencePts: 0, valid };
  const decisionPts = res.decision === tc.expected.decision ? 40 : 0;
  const sub = (ev as unknown[]).map(String);
  const evidencePts = Math.max(
    ...tc.expected.evidence_sets.map((set) => {
      const m = sub.filter((x) => set.includes(x)).length;
      return Math.min(60, (120 * m) / (sub.length + set.length));
    }),
  );
  return { total: decisionPts + evidencePts, decisionPts, evidencePts, valid };
}

async function callSolver(tc: TestCase) {
  const body = { case_id: tc.case_id, question: tc.question, documents: tc.documents };
  if (urlArg) {
    const r = await fetch(urlArg + (urlArg.includes("?") ? "&" : "?") + "debug=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.json();
  }
  const { solve } = await import("../src/core/solve.js");
  return solve(body, { debug: true });
}

async function main() {
  const cases = CASES.filter((c) => !only || c.case_id.startsWith(only));
  const t0 = Date.now();
  // small concurrency to keep wall time down without hammering rate limits
  const results: Array<{ tc: TestCase; res: any; s: ReturnType<typeof scoreCase>; ms: number }> = [];
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const tc = queue.shift()!;
        const s0 = Date.now();
        let res: any;
        try {
          res = await callSolver(tc);
        } catch (e) {
          res = { error: String(e) };
        }
        results.push({ tc, res, s: scoreCase(tc, res), ms: Date.now() - s0 });
      }
    }),
  );
  results.sort((a, b) => a.tc.case_id.localeCompare(b.tc.case_id));
  let sum = 0;
  for (const { tc, res, s, ms } of results) {
    sum += s.total;
    const flag = s.total === 100 ? "PASS" : s.decisionPts ? "PART" : "FAIL";
    console.log(
      `${flag} ${tc.case_id.padEnd(28)} ${s.total.toFixed(0).padStart(3)}  got ${String(res.decision).padEnd(17)} ${JSON.stringify(res.evidence)}  want ${tc.expected.decision} ${JSON.stringify(tc.expected.evidence_sets[0])}  ${(ms / 1000).toFixed(1)}s`,
    );
    if (s.total < 100 && res.debug) {
      console.log(`     rule=${res.debug.rule} model_decision=${res.debug.model_decision} err=${res.debug.error ?? ""}`);
      for (const c of res.debug.analysis?.criteria ?? []) console.log(`     - ${c.criterion} [${c.policy_id}] ${c.status} proof=${c.proof_ids} conflict=${c.conflict_ids}`);
    }
  }
  console.log(`\nAverage: ${(sum / results.length).toFixed(1)} / 100 over ${results.length} cases in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main();
