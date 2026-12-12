/**
 * Static server for the end-to-end test:
 *   /fixtures/<file>       test/fixtures
 *   /tamper/<file>.html    the same fixture with test/fixtures/tamper.js inlined at the top of <head>
 *   /harness.html          the agent harness page
 *   /models/<path>         the repository's .models folder (Kev weights), streamed
 * Listens on 127.0.0.1 and, when available, ::1 on the same port (so http://localhost works).
 */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export interface TestServer {
  port: number;
  /** http://127.0.0.1:<port> */
  origin: string;
  /** http://localhost:<port> */
  localhost: string;
  requests: { method: string; url: string; status: number; bytes: number }[];
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function inside(root: string, rel: string): string | undefined {
  const full = path.resolve(root, "." + path.posix.normalize("/" + decodeURIComponent(rel)));
  return full.startsWith(path.resolve(root) + path.sep) ? full : undefined;
}

export async function startServer(opts: { fixturesDir: string; modelsDir: string }): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const handler: http.RequestListener = async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const record = (status: number, bytes: number) => requests.push({ method: req.method ?? "GET", url: url.pathname, status, bytes });
    const common = {
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "no-store",
    };
    const send = (status: number, body: string | Buffer, type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { ...common, "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
      res.end(req.method === "HEAD" ? undefined : body);
      record(status, Buffer.byteLength(body));
    };
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...common, "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, HEAD" });
        res.end();
        return;
      }
      if (url.pathname === "/harness.html") {
        return send(200, await readFile(path.join(opts.fixturesDir, "harness.html")), TYPES[".html"]);
      }
      if (url.pathname.startsWith("/fixtures/") || url.pathname.startsWith("/tamper/")) {
        const tamper = url.pathname.startsWith("/tamper/");
        const file = inside(opts.fixturesDir, url.pathname.slice(tamper ? "/tamper/".length : "/fixtures/".length));
        if (!file) return send(403, "forbidden");
        let body = await readFile(file, "utf8").catch(() => undefined);
        if (body === undefined) return send(404, "not found");
        if (tamper) {
          const script = await readFile(path.join(opts.fixturesDir, "tamper.js"), "utf8");
          body = body.replace("<head>", `<head>\n<script>\n${script}\n</script>`);
        }
        return send(200, body, TYPES[path.extname(file)] ?? "application/octet-stream");
      }
      if (url.pathname.startsWith("/models/")) {
        const file = inside(opts.modelsDir, url.pathname.slice("/models/".length));
        if (!file) return send(403, "forbidden");
        const st = await stat(file).catch(() => undefined);
        if (!st?.isFile()) return send(404, "not found");
        res.writeHead(200, { ...common, "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Length": st.size });
        if (req.method === "HEAD") {
          res.end();
          record(200, 0);
          return;
        }
        createReadStream(file).pipe(res);
        record(200, st.size);
        return;
      }
      return send(404, "not found");
    } catch (err) {
      return send(500, String(err));
    }
  };

  const v4 = http.createServer(handler);
  await new Promise<void>((resolve) => v4.listen(0, "127.0.0.1", resolve));
  const port = (v4.address() as AddressInfo).port;
  const v6 = http.createServer(handler);
  const v6ok = await new Promise<boolean>((resolve) => {
    v6.once("error", () => resolve(false));
    v6.listen(port, "::1", () => resolve(true));
  });

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    localhost: `http://localhost:${port}`,
    requests,
    async close() {
      v4.closeAllConnections();
      await new Promise<void>((resolve) => v4.close(() => resolve()));
      if (v6ok) {
        v6.closeAllConnections();
        await new Promise<void>((resolve) => v6.close(() => resolve()));
      }
    },
  };
}
