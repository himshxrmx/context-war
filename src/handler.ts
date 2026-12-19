// AWS Lambda entry point (Function URL, payload v2). CORS is configured on the Function URL.
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { route } from "./app.js";

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";
  const query = new URLSearchParams(event.rawQueryString ?? "");
  let body: string | null = event.body ?? null;
  if (body && event.isBase64Encoded) body = Buffer.from(body, "base64").toString("utf8");
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;
  try {
    const r = await route(method, path, query, body, headers);
    return { statusCode: r.status, headers: r.headers, body: r.body, isBase64Encoded: !!r.isBase64 };
  } catch (e) {
    console.error(JSON.stringify({ error: e instanceof Error ? e.message : String(e), path }));
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ case_id: null, decision: "insufficient_info", evidence: [], explanation: "Internal error." }),
    };
  }
};
