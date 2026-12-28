import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type ConditionalCreateResult = "created" | "exists";

export async function createRemoteObjectIfAbsent(bucket: string, key: string, body: string): Promise<ConditionalCreateResult> {
  const directory = await mkdtemp(join(tmpdir(), "bunri-pocket-r2-create-"));
  await chmod(directory, 0o700);
  const nonce = `${randomUUID()}${randomUUID()}`;
  const workerPath = join(directory, "worker.mjs");
  const configPath = join(directory, "wrangler.json");
  const config = {
    name: `bunri-pocket-r2-create-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    main: workerPath,
    compatibility_date: "2026-08-29",
    vars: { REQUEST_NONCE: nonce },
    r2_buckets: [{ binding: "BUCKET", bucket_name: bucket, remote: true }],
  };
  await writeFile(workerPath, conditionalCreateWorker, { mode: 0o600 });
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  const port = await availablePort();
  const inspectorPort = await availablePort();
  const executable = process.platform === "win32" ? "node_modules/.bin/wrangler.cmd" : "node_modules/.bin/wrangler";
  const child = spawn(executable, [
    "dev", "--remote", "--config", configPath, "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", String(inspectorPort), "--log-level", "error", "--show-interactive-dev-session=false",
  ], { stdio: ["ignore", "pipe", "pipe"], shell: false });
  let diagnostics = "";
  child.stdout.on("data", (chunk) => { diagnostics = bounded(diagnostics, chunk); });
  child.stderr.on("data", (chunk) => { diagnostics = bounded(diagnostics, chunk); });
  try {
    const response = await requestWhenReady(port, nonce, key, body, child);
    if (response.status === 201) return "created";
    if (response.status === 412) return "exists";
    throw new Error(`remote conditional create returned ${response.status}`);
  } catch (error) {
    const detail = diagnostics.trim().slice(-1000);
    throw new Error(`R2 の条件付き作成を完了できませんでした${detail === "" ? "" : `: ${detail}`}`, { cause: error });
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("close", resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
    await rm(directory, { recursive: true, force: true });
  }
}

async function requestWhenReady(
  port: number,
  nonce: string,
  key: string,
  body: string,
  child: ReturnType<typeof spawn>,
): Promise<Response> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`, {
        headers: { Authorization: `Bearer ${nonce}` },
      });
      if (response.status === 204) break;
    } catch {
      // The local remote-preview worker may still be starting.
    }
    if (Date.now() >= deadline) throw new Error("wrangler dev startup timed out");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return fetch(`http://127.0.0.1:${port}/create`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${nonce}`,
      "Content-Type": "application/json",
      "X-Bunri-Object-Key": Buffer.from(key).toString("base64url"),
    },
    body,
  });
}

async function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("available port could not be allocated"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function bounded(current: string, chunk: unknown): string {
  return `${current}${String(chunk)}`.slice(-4000);
}

const conditionalCreateWorker = `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/ready") {
      if (request.headers.get("Authorization") !== \`Bearer \${env.REQUEST_NONCE}\`) return new Response(null, { status: 401 });
      return new Response(null, { status: 204 });
    }
    if (request.method !== "PUT" || path !== "/create") return new Response(null, { status: 404 });
    if (request.headers.get("Authorization") !== \`Bearer \${env.REQUEST_NONCE}\`) return new Response(null, { status: 401 });
    const encodedKey = request.headers.get("X-Bunri-Object-Key") ?? "";
    if (!/^[A-Za-z0-9_-]+$/.test(encodedKey)) return new Response(null, { status: 400 });
    const key = new TextDecoder().decode(Uint8Array.from(atob(encodedKey.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encodedKey.length + 3) % 4)), c => c.charCodeAt(0)));
    const result = await env.BUCKET.put(key, request.body, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    return new Response(null, { status: result === null ? 412 : 201 });
  },
};
`;
