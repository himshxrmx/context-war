// Local dev server: npm run dev  ->  http://localhost:8787
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}
import { createServer } from "node:http";

const { route } = await import("./app.js");
const PORT = Number(process.env.PORT ?? 8787);

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
  const r = await route(
    req.method ?? "GET",
    url.pathname,
    url.searchParams,
    chunks.length ? Buffer.concat(chunks).toString("utf8") : null,
    headers,
  );
  res.writeHead(r.status, { ...r.headers, "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
  res.end(r.isBase64 ? Buffer.from(r.body, "base64") : r.body);
}).listen(PORT, () => console.log(`Context War agent on http://localhost:${PORT}`));
