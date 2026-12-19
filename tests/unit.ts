// Deterministic tests: criterion parsing, arithmetic re-check, decision and
// evidence selection, output validation and input normalisation. No model calls.
import assert from "node:assert/strict";
import { parseCriterion, recheck, decide, finalise, type Analysis, type Criterion } from "../src/core/solve.js";
import { normaliseCase } from "../src/core/parse.js";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : e}`);
  }
}

// ---------- parseCriterion ----------
const P: Array<[string, string | null, number | null]> = [
  ["CGPA >= 7.0", ">=", 7],
  ["CGPA ≥ 7.5", ">=", 7.5],
  ["CGPA of at least 7.0", ">=", 7],
  ["minimum CGPA 6.5", ">=", 6.5],
  ["at least 60% in Class 12", ">=", 60],
  ["Class 12 marks at least 60%", ">=", 60],
  ["CGPA 7.0 or above", ">=", 7],
  ["no fewer than 75% attendance", ">=", 75],
  ["no less than 7 CGPA", ">=", 7],
  ["no more than 1 active backlog", "<=", 1],
  ["not more than 2 backlogs", "<=", 2],
  ["at most 2 active backlogs", "<=", 2],
  ["maximum of 1 backlog", "<=", 1],
  ["2 backlogs or fewer", "<=", 2],
  ["up to 3 gap years", "<=", 3],
  ["more than 6.0 CGPA", ">", 6],
  ["CGPA greater than 6.0", ">", 6],
  ["fewer than 2 backlogs", "<", 2],
  ["age under 25", "<", 25],
  ["zero active backlogs", "==", 0],
  ["no active backlogs", "==", 0],
  ["exactly 0 backlogs", "==", 0],
  ["branch must be CS or IT", null, null],
  ["graduating batch 2027", null, null],
];
for (const [text, op, th] of P) {
  test(`parse "${text}"`, () => {
    const r = parseCriterion(text);
    if (op === null) assert.equal(r, null);
    else assert.deepEqual(r, { op, threshold: th });
  });
}

// ---------- recheck ----------
const crit = (o: Partial<Criterion>): Criterion => ({ criterion: "", policy_id: "D1", status: "met", proof_ids: ["D3"], conflict_ids: [], ...o });
test("recheck fixes 6.6 >= 6.5 marked failed", () => assert.equal(recheck(crit({ criterion: "CGPA >= 6.5", value: "6.6", status: "failed" })).status, "met"));
test("recheck fixes no-more-than-1 with 1 marked failed", () => assert.equal(recheck(crit({ criterion: "no more than 1 active backlog", value: "1", status: "failed" })).status, "met"));
test("recheck fails 2 backlogs vs no more than 1", () => assert.equal(recheck(crit({ criterion: "no more than 1 active backlog", value: "2", status: "met" })).status, "failed"));
test("recheck keeps 7.0 >= 7.0 met", () => assert.equal(recheck(crit({ criterion: "CGPA of at least 7.0", value: "7.0" })).status, "met"));
test("recheck zero backlogs with 1 fails", () => assert.equal(recheck(crit({ criterion: "zero active backlogs", value: "1", status: "met" })).status, "failed"));
test("recheck leaves missing alone", () => assert.equal(recheck(crit({ criterion: "CGPA >= 7", value: "8", status: "missing" })).status, "missing"));
test("recheck leaves non-numeric alone", () => assert.equal(recheck(crit({ criterion: "branch CS or IT", value: "CS", status: "met" })).status, "met"));
test("recheck uses model check when text has no number", () =>
  assert.equal(recheck(crit({ criterion: "backlog rule", value: "2", status: "met", check: { op: "<=", threshold: 1, actual: 2 } })).status, "failed"));

// ---------- decide ----------
const known = new Set(["D1", "D2", "D3", "D4", "D5", "D6"]);
const A = (criteria: Criterion[], extra: Partial<Analysis> = {}): Analysis => ({ governing_policy_ids: ["D1"], ignored: [], criteria, ...extra });
test("eligible: policy + one proof per criterion", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "7.2", proof_ids: ["D3"] }), crit({ criterion: "zero backlogs", value: "0", proof_ids: ["D5"] })]), known);
  assert.equal(r.decision, "eligible");
  assert.deepEqual(r.evidence, ["D1", "D3", "D5"]);
});
test("eligible: one record proving two criteria is cited once", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "8", proof_ids: ["D3", "D4"] }), crit({ criterion: "zero backlogs", value: "0", proof_ids: ["D3"] })]), known);
  assert.deepEqual(r.evidence, ["D1", "D3"]);
});
test("ineligible: single disqualifier only", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "6.8", status: "failed", proof_ids: ["D3"] }), crit({ criterion: "zero backlogs", value: "0", proof_ids: ["D5"] })]), known);
  assert.equal(r.decision, "ineligible");
  assert.deepEqual(r.evidence, ["D1", "D3"]);
});
test("failed without proof is not a disqualifier", () => {
  const r = decide(A([crit({ criterion: "zero backlogs", status: "failed", proof_ids: [] })]), known);
  assert.equal(r.decision, "insufficient_info");
});
test("conflict cites policy and both records", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", status: "conflict", proof_ids: [], conflict_ids: ["D2", "D4"] })]), known);
  assert.equal(r.decision, "insufficient_info");
  assert.deepEqual(r.evidence, ["D1", "D2", "D4"]);
});
test("missing cites policy only", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "8", proof_ids: ["D2"] }), crit({ criterion: "zero backlogs", status: "missing", proof_ids: [] })]), known);
  assert.deepEqual([r.decision, r.evidence], ["insufficient_info", ["D1"]]);
});
test("disqualifier beats missing", () => {
  const r = decide(A([crit({ criterion: "zero backlogs", status: "missing", proof_ids: [] }), crit({ criterion: "CGPA >= 7", value: "6", status: "failed", proof_ids: ["D2"] })]), known);
  assert.equal(r.decision, "ineligible");
});
test("ignored originals are dropped from proof", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "6.7", status: "failed", proof_ids: ["D2", "D4"] })], { ignored: [{ id: "D2", why: "superseded" }] }), known);
  assert.deepEqual(r.evidence, ["D1", "D4"]);
});
test("correction preferred over the record it corrects", () => {
  const texts: Record<string, string> = { D2: "Registrar: CGPA 7.4", D4: "Registrar erratum: corrected CGPA 6.7, supersedes earlier" };
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "6.7", status: "failed", proof_ids: ["D2", "D4"] })]), known, (id) => texts[id] ?? "");
  assert.deepEqual(r.evidence, ["D1", "D4"]);
});
test("unknown ids from the model are dropped", () => {
  const r = decide(A([crit({ criterion: "CGPA >= 7", value: "8", proof_ids: ["D99", "D3"] })]), known);
  assert.deepEqual(r.evidence, ["D1", "D3"]);
});
test("arithmetic re-check flips the decision", () => {
  const r = decide(A([crit({ criterion: "no more than 1 active backlog", value: "1", status: "failed", proof_ids: ["D4"] })]), known);
  assert.equal(r.decision, "eligible");
});

// ---------- finalise (validity rules) ----------
const C = normaliseCase({ case_id: "x", question: "q", documents: [{ id: "D1", text: "final policy: cgpa 7" }, { id: "D2", text: "b" }, { id: 7, text: "numeric id" }] });
test("finalise dedupes, drops unknown, caps 5", () => assert.deepEqual(finalise(C, "eligible", ["D1", "D1", "D9", "D2"]).evidence, ["D1", "D2"]));
test("finalise keeps numeric ids numeric", () => assert.deepEqual(finalise(C, "eligible", ["7"]).evidence, [7]));
test("finalise never returns empty evidence", () => assert.equal(finalise(C, "eligible", []).evidence.length, 1));
test("finalise coerces unknown decision", () => assert.equal(finalise(C, "maybe", ["D1"]).decision, "insufficient_info"));
const many = normaliseCase({ documents: Array.from({ length: 9 }, (_, i) => ({ id: `D${i + 1}`, text: "x" })) });
test("finalise caps at five", () => assert.equal(finalise(many, "eligible", many.docs.map((d) => d.key)).evidence.length, 5));

// ---------- normaliseCase ----------
test("parse camelCase + records map", () => {
  const c = normaliseCase({ caseId: "A1", query: "q?", records: { D1: "one", D2: { content: "two", type: "policy" } } });
  assert.equal(c.caseId, "A1");
  assert.equal(c.question, "q?");
  assert.deepEqual(c.docs.map((d) => [d.key, d.text]), [["D1", "one"], ["D2", "two"]]);
  assert.equal(c.docs[1].meta.type, "policy");
});
test("parse envelope", () => {
  const c = normaliseCase({ case: { case_id: "E", question: "q", documents: [{ doc_id: "R1", body: "x" }] } });
  assert.equal(c.caseId, "E");
  assert.equal(c.docs[0].key, "R1");
});
test("parse array of strings with ids", () => {
  const c = normaliseCase({ documents: ["D1: alpha", "D2 - beta"] });
  assert.deepEqual(c.docs.map((d) => [d.key, d.text]), [["D1", "alpha"], ["D2", "beta"]]);
});
test("parse duplicate ids keeps first", () => assert.equal(normaliseCase({ documents: [{ id: "D1", text: "a" }, { id: "D1", text: "b" }] }).docs.length, 1));

console.log(`${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log("  FAIL " + f);
process.exit(failures.length ? 1 : 0);
