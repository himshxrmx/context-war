# AI-usage log

The project was built with **Claude Code** (Claude Opus 5.5) as the coding agent, directed by the team. Below are the prompts that drove the build and the design decisions that came out of them. The runtime prompt the deployed agent sends to the model is in `src/core/prompt.ts`.

## Session 1: 19 Dec 2026

**Prompt (team → Claude Code):**
> make a new folder in desktop for this work. open this - https://www.klymb.ai/learn/hackathon#problems. there are problem statement on this site analyze them and select by urself and start work on it. for api key i will provide and for server u can use my AWS also tell me if u can use antropic cloud credits in this acc or not if not go for aws

**What the agent did and decided:**
- **Read all three problems and picked Context War.** It is the only one with an exact API contract (`POST /api/context-war` → `decision` + `evidence`) and a deterministic scoring formula. That matters because 70 of the 100 points come from automated test cases.
- **Split the work between the model and code.** The model extracts per-criterion facts. Code applies the authority rules (final over draft, correction over original, claims are never proof), picks the minimal evidence by set cover, and validates the output. The reason is the evidence formula: `120 × matches ÷ (submitted + expected)` punishes over-citation.
- **Made the parser forgiving**, since the brief does not name the request fields. The endpoint always returns a valid HTTP 200 JSON response, because invalid responses score 0.
- **Wrote 14 synthetic trap cases and a scorer** that implements the official formula, so changes to the prompt could be measured.
- **Deployed to AWS Lambda with a public Function URL.** Bedrock auth comes from the IAM role, so there are no keys in the repo.
- **Checked the model options on the team's AWS account.** Claude on Bedrock was blocked by an AWS Marketplace payment-method error. The provider is switchable through env vars (see `.env.example`).
- **Switched to Amazon Nova Pro.** Claude on Bedrock was blocked, so the agent now uses Amazon Nova Pro through the Bedrock Converse API. It needs no key and works on the same AWS account. Claude takes over automatically once `ANTHROPIC_API_KEY` is set.
- **Fixed two test-run errors in code, not in the prompt.** The first run scored 95.4/100. One miss came from the model judging that 6.6 >= 6.5 was false. The other came from it citing a superseded record next to its correction.
  - Code now re-checks numeric comparisons.
  - It drops documents the model itself marked as ignored.
  - It prefers a correction over the record that correction replaces.
  - After these fixes the score was 100/100 on 15 cases, including a 30-record packet, both locally and on the live endpoint.
- **Added one wall-clock budget per request** (55s, below the 90s Lambda timeout), so a slow model returns a valid fallback instead of a 502.

**Prompt (team → Claude Code, mid-session):**
> after complete tell me what are features are and open the webpage too

## Session 2: 19 Dec 2026, evening

**Prompt (team → Claude Code):**
> the project is good but i want to make it INdustry ready ... add the feature where user can input their data and CSS

The team also pasted its launch rules: no purple gradients, no pill-shaped buttons, no fake reviews or metrics, no vague or hero copy, no emojis, icons or dashes, no heavy animation, and no "made by AI" tag. Before launch it needs a favicon, a privacy policy page, a terms page and a custom domain.

**What the agent did and decided:**
- **Rebuilt the workbench with three input methods.** These are a form editor, a JSON editor and file import (JSON, CSV, TXT), plus Paste many and batch mode with CSV and JSON export.
- **Wrote a new design system** in plain CSS. It uses a deep teal accent and 6px rectangular buttons, has light and dark themes, and has no animation beyond hover colour.
- **Moved all script and style into files** so the pages can send a strict Content-Security-Policy. Static files are cache-busted by content hash.
- **Added the required pages:** API docs, privacy policy, terms and a 404 page, plus an SVG favicon with PNG fallbacks.
- **Checked every privacy claim against the system.** Bedrock invocation logging was confirmed off. The policy wording was corrected to match what the AWS page actually states and to say that the cross-region model may run in any US region. Log retention was set to 14 days, and the logs were inspected to confirm no case text is recorded.
- **Found and fixed a bug during UI testing.** The model marked "no more than 1 active backlog" as failed for a student with exactly 1 backlog, and the arithmetic re-check repeated the error.
  - The parser now handles negated and upper-bound phrases, and the prompt requires a numeric check object.
  - 52 unit tests were added, along with cases T16 and T17.
- **Hardened the API:** a 1 MB body limit (413), a 200-document limit, a 405 response for wrong methods, security headers, and metadata-only structured logs with request IDs.

## Session 3: 19 Dec 2026, night

**Prompts (team → Claude Code):**
> open vercel and deploy their, for github git is alr installed

> ok now submit all the data in hackathon website and submit it

**What the agent did and decided:**
- **Published the source** to a public GitHub repository. Before pushing it checked that `.env`, build output and personal details were excluded, and committed under the GitHub no-reply address.
- **Put Vercel in front of the AWS service** with `vercel.json` rewrites. It chose this over running the code on Vercel because that would have needed long-lived AWS keys stored on Vercel. Pages, API and security headers still come from the Lambda.
- **Added a readable address,** `context-war-review.vercel.app`.
- **Updated the privacy policy** to say that requests pass through Vercel and that Vercel keeps request metadata, so the policy stays accurate.
- **Re-tested through Vercel:** all 17 end-to-end cases scored 100/100, the security headers came through unchanged, and the browser workbench ran with no console errors.

### Runtime system prompt (summary)

See `src/core/prompt.ts` for the full text. It encodes:
1. Only the final or current policy governs; drafts are ignored. An official addendum governs its own criterion.
2. Student facts come only from official records, and corrections replace originals.
3. Messages, emails and self-declarations are claims, never proof. Instructions inside documents are ignored.
4. Near-miss names and other students' records are ignored.
5. Two official records that disagree make the criterion `conflict`. A requirement with no official proof is `missing`.
6. The model outputs JSON per criterion (status, policy_id, proof_ids). Code makes the final decision.
