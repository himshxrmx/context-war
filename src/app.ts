// Runtime-agnostic router shared by the Lambda handler and the local server.
import { randomUUID } from "node:crypto";
import { solve } from "./core/solve.js";
import { modelInfo } from "./core/llm.js";
import { ASSETS } from "./generated/assets.js";
import { CASES } from "../tests/cases.js";

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  isBase64?: boolean;
}

const MAX_BODY_BYTES = 1_000_000; // ~1 MB of JSON is far beyond any 30-record packet
const MAX_DOCS = 200;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000",
};
const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// Clean URLs for pages.
const PAGES: Record<string, string> = {
  "/": "/index.html",
  "/docs": "/docs.html",
  "/privacy": "/privacy.html",
  "/terms": "/terms.html",
};

function json(status: number, obj: unknown, extra: Record<string, string> = {}): HttpResult {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS, ...extra },
    body: JSON.stringify(obj),
  };
}

function log(entry: Record<string, unknown>) {
  // Metadata only. Document text and questions are never logged.
  console.log(JSON.stringify({ t: new Date().toISOString(), ...entry }));
}

export async function route(
  method: string,
  path: string,
  query: URLSearchParams,
  rawBody: string | null,
  reqHeaders: Record<string, string | undefined> = {},
): Promise<HttpResult> {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const requestId = randomUUID();

  if (method === "OPTIONS") return { status: 204, headers: {}, body: "" };

  if (p === "/api/context-war") {
    if (method === "GET") {
      return json(200, {
        endpoint: "POST /api/context-war",
        request: { case_id: "string", question: "string", documents: [{ id: "D1", text: "..." }] },
        response: { case_id: "string", decision: "eligible | ineligible | insufficient_info", evidence: ["D1"], explanation: "string" },
        debug: "append ?debug=1 to include the per-criterion analysis",
        docs: "/docs",
      });
    }
    if (method !== "POST") return json(405, { error: "Use POST." }, { allow: "GET, POST, OPTIONS" });
    if (rawBody && Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
      return json(413, { error: `Request body is larger than ${MAX_BODY_BYTES} bytes.` });
    }
    let body: unknown = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      // Answer with a well-formed decision object rather than a parse error.
      return json(200, { case_id: null, decision: "insufficient_info", evidence: [], explanation: "The request body is not valid JSON." });
    }
    const debug = query.get("debug") === "1" || query.get("debug") === "true";
    const t0 = Date.now();
    const res = await solve(body, { debug, maxDocs: MAX_DOCS });
    log({
      requestId,
      route: "context-war",
      case_id: res.case_id,
      decision: res.decision,
      evidence: res.evidence,
      ms: Date.now() - t0,
      fallback: res.fallback ?? false,
      origin: reqHeaders["origin"] ?? null,
    });
    const { fallback: _fallback, ...publicRes } = res;
    return json(200, publicRes, { "x-request-id": requestId });
  }

  if (p === "/api/health") return json(200, { ok: true, ...modelInfo() });

  if (p === "/api/samples") {
    return json(
      200,
      CASES.map((c) => ({ case_id: c.case_id, note: c.note, question: c.question, documents: c.documents, expected: c.expected })),
      { "cache-control": "no-cache" },
    );
  }

  if (method !== "GET" && method !== "HEAD") return json(405, { error: "Method not allowed." });

  const assetPath = PAGES[p] ?? (p === "/favicon.ico" ? "/favicon.png" : p);
  const asset = ASSETS[assetPath];
  if (asset) {
    const isPage = asset.type.startsWith("text/html");
    const headers: Record<string, string> = {
      "content-type": asset.type,
      etag: asset.etag,
      // pages revalidate; versioned static files (?v=hash) never change
      "cache-control": isPage ? "no-cache" : query.has("v") ? "public, max-age=31536000, immutable" : "public, max-age=300",
      ...SECURITY_HEADERS,
    };
    if (isPage) headers["content-security-policy"] = PAGE_CSP;
    if (reqHeaders["if-none-match"] === asset.etag) return { status: 304, headers, body: "" };
    return { status: 200, headers, body: method === "HEAD" ? "" : asset.body, isBase64: asset.base64 && method !== "HEAD" };
  }

  if (p.startsWith("/api/")) return json(404, { error: "Not found.", routes: ["POST /api/context-war", "GET /api/health", "GET /api/samples"] });
  const notFound = ASSETS["/404.html"];
  return notFound
    ? { status: 404, headers: { "content-type": notFound.type, "content-security-policy": PAGE_CSP, ...SECURITY_HEADERS }, body: notFound.body }
    : json(404, { error: "Not found." });
}
