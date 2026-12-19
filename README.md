# Context War: minimal-evidence eligibility agent

Klymb Vibe Code Hackathon (Dec 2026). **Problem 1: Context War.**
Given a question and a packet of short records from a fictional campus placement office, the agent decides whether a student qualifies for a drive. It cites **at most five records**, aiming for the smallest set that proves the answer.

- **Live demo (UI):** https://context-war-review.vercel.app/
- **API:** `POST https://context-war-review.vercel.app/api/context-war`
- **Origin server (AWS Lambda Function URL):** https://b2p5iu4o7rvynhmyst6i3snrre0lzpsb.lambda-url.us-east-1.on.aws/
- **Source:** https://github.com/himshxrmx/context-war (Vercel redeploys on every push to `main`)
- **Deployed commit:** `11e3354`. The Lambda runs this commit's code. Later commits that change only documentation do not alter the running service.

## Workbench (web UI)

- **Three ways to enter your own case:**
  - **Form:** question plus document rows, each with an ID, a type and the text.
  - **JSON:** edit the exact request body.
  - **Import file:** `.json` (one case, a list of documents, or a list of cases), `.csv` (`id,text[,type]`) or `.txt`.
- **Paste many:** paste a whole packet as `D1: text` lines or blank-line separated blocks. Documents without an ID are numbered automatically.
- **Batch mode:** import a list of cases, or run all example cases. You get a results table, an average score whenever answer keys are present, and CSV or JSON export.
- **Result view:**
  - the decision and the cited IDs;
  - a score against the answer key, shown only for unedited examples;
  - a per-criterion table with policy, status, value and proof;
  - every document, with cited ones highlighted and ignored ones shown with the reason.
- **Validation before sending:** duplicate or empty IDs, missing text, missing question, and the 200-document limit.
- **Saving:** the case is autosaved in the browser, so a refresh keeps your work.
- **Other details:** `Ctrl + Enter` runs the review, and the site has light and dark themes and works on mobile.
- **Other pages:** `/docs` (API reference), `/privacy` and `/terms`.
- **Security:** a strict Content-Security-Policy with no inline scripts or styles and no third-party code, cookies or analytics.

## API

### Request

```json
{
  "case_id": "T01-demo",
  "question": "Is Asha Verma (roll 21CS014) eligible for the Nexa Systems placement drive?",
  "documents": [
    { "id": "D1", "text": "FINAL eligibility policy for the Nexa Systems drive: CGPA of at least 7.0 and zero active backlogs." },
    { "id": "D2", "text": "DRAFT: proposed eligibility for Nexa Systems: CGPA of at least 7.5 ..." },
    { "id": "D3", "text": "Registrar: Asha Verma (21CS014): cumulative CGPA 7.2." },
    { "id": "D5", "text": "Examination Cell: Asha Verma (21CS014): active backlogs: 0." }
  ]
}
```

The parser is forgiving, because the brief does not fix the request field names:
- Case ID: `case_id`, `caseId` or `id`.
- Question: `question`, `query` or `prompt`.
- Documents: `documents`, `docs`, `records` or `packet`. Each can be an array of objects or an `{ "D1": "text" }` map.
- Document fields: `id`, `doc_id` or `record_id`, plus `text`, `content` or `body`. Any extra fields on a document (type, date, source, status) are passed to the model.
- Envelopes such as `{ "case": { ... } }` are unwrapped.

### Response

```json
{
  "case_id": "T01-demo",
  "decision": "eligible",
  "evidence": ["D1", "D3", "D5"],
  "explanation": "The final Nexa policy (D1) requires CGPA >= 7.0 and zero active backlogs; ..."
}
```

- `decision` is one of `eligible`, `ineligible` or `insufficient_info`.
- `evidence` holds 1 to 5 distinct IDs, always taken from the request.
- Add `?debug=1` to get the per-criterion analysis, the model used, and timing.
- The endpoint **always returns HTTP 200 with a valid shape**, even if the model call fails. In that case it falls back to `insufficient_info` and cites the best-guess policy document.

Other routes:
- `GET /` serves the demo UI.
- `GET /api/health` reports the provider and model.
- `GET /api/samples` returns the synthetic test cases.

## How it works

```
request ─► forgiving parser ─► LLM: per-criterion analysis (JSON) ─► deterministic decision + minimal evidence ─► validator ─► response
```

1. **The LLM analyses the packet (it does not decide).** It finds the governing policy, ignoring drafts and superseded versions. It lists every criterion and checks each against official records, using corrections over originals and treating messages as claims, never proof. For each criterion it reports `met`, `failed`, `missing` or `conflict`, plus the proving document IDs.
2. **Code decides**, in this order:
   - Any `failed` criterion backed by an official record makes the student **ineligible**. Evidence is that criterion's policy doc plus the single disqualifying record. One proven disqualifier is enough.
   - Otherwise, any `conflict` or `missing` criterion gives **insufficient_info**. Evidence is the policy plus the conflicting records.
   - Otherwise the student is **eligible**. Evidence is the governing policy doc(s) plus the fewest records that cover every criterion (greedy set cover). One record that proves two criteria counts once.
3. **The validator** removes unknown or duplicate IDs, caps the list at 5, and guarantees at least one ID. Invalid responses score zero, so nothing invalid gets out.

Code makes the final decision because of the scoring formula: `120 × matches ÷ (submitted + expected)`. Every extra ID costs points. A model is good at reading messy records, but it tends to over-cite. Splitting the work keeps the reading flexible and the citation discipline exact.

## Models

Set the provider in `.env` (see `.env.example`). The `.env` file is never committed.

| Provider | Setting | Status |
|---|---|---|
| Amazon Nova Pro (Bedrock Converse) | default when no `ANTHROPIC_API_KEY` is set (`NOVA_MODEL=us.amazon.nova-pro-v1:0`) | **Live now.** Auth comes from the Lambda IAM role. |
| Claude API | `ANTHROPIC_API_KEY=...` (`ANTHROPIC_MODEL` defaults to `claude-opus-5-5`, `EFFORT=low`) | Used automatically when a key is set |
| Claude on Bedrock | `LLM_PROVIDER=bedrock`, `BEDROCK_MODEL=us.anthropic.claude-haiku-4-5-20251001-v1:0` | Needs AWS Marketplace access for Claude on the account |

The model only reads and extracts. Code then re-checks numeric comparisons, drops drafts, superseded records and claims, prefers corrections over the records they replace, and picks the minimal citation set. That is why a mid-size model scores well here.

Every request runs inside a single 55-second wall-clock budget, below the 90-second Lambda timeout. A slow model therefore degrades to a valid fallback answer, never a 502.

## Run locally

```bash
npm install
cp .env.example .env      # add your key
npm run dev               # http://localhost:8787
npm test                  # scores tests/cases.ts with the official formula
npm test -- --url https://<deployed>/api/context-war   # score the live deployment
```

## Deploy (AWS Lambda + Function URL)

```bash
bash scripts/deploy.sh    # builds with esbuild, creates/updates role, function and public URL
```

### Public address (Vercel)

`vercel.json` puts Vercel in front of the Lambda Function URL. Every path is rewritten to the Lambda, so the pages, the API and the security headers all come from the one AWS service, and no AWS credentials are stored on Vercel. Vercel builds nothing except a `robots.txt`, and it redeploys on every push to `main`. If the Lambda URL changes, update the two rewrite destinations in `vercel.json`.

## Tests

- `npm run test:unit` runs 52 deterministic tests, with no model calls:
  - the criterion parser, including "no more than 1" and "at least 60% in Class 12";
  - the arithmetic re-check;
  - minimal evidence selection;
  - the output validity rules;
  - input normalisation.
- `npm test` runs 17 fictional cases end to end through the model, scored with the official formula. Each case targets a trap from the brief:
  - the demo case, plus a pair where one changed fact reverses the answer;
  - draft-policy traps;
  - corrections that raise and that lower a CGPA;
  - a persuasive waiver message;
  - a self-declaration in place of a record;
  - an equal-authority conflict;
  - a policy addendum;
  - near-miss student names;
  - one record that proves two criteria;
  - a three-criteria drive;
  - a prompt injection inside a document;
  - a draft-only policy;
  - a 30-record packet;
  - an upper-bound rule;
  - an exact-threshold CGPA.

Current result: 100/100 on all 17 cases against the live deployment.

## Privacy and operations

- Case text is never stored or logged. CloudWatch keeps one metadata line per request for 14 days; see `/privacy`.
- If you switch the provider to the Claude API (`ANTHROPIC_API_KEY`), update `web/pages/privacy.html`, which currently names Amazon Bedrock.

## Disclosure

- Built during the hackathon window (from 18 Dec 2026, 8 PM IST). Nothing was pre-built.
- All test data is fictional.
- AI usage is logged in [PROMPTS.md](PROMPTS.md).
