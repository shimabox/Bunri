import type { Env } from "./env";
import { R2ObjectStore } from "./storage/r2-object-store";
import { authParams, login, logout } from "./routes/auth";
import { capabilities, uploadJson, uploadMedia } from "./routes/upload";
import { readDocument } from "./routes/read";
import { readMedia } from "./routes/media";
import { errorResponse, methodNotAllowed } from "./http/errors";
import { logoutAllSessions, rotateUploadToken } from "./routes/security";
import { deleteTrack } from "./routes/track-deletion";
import { authorizeSetup, completeSetup, setupStatus } from "./routes/setup";
import { resetPassword } from "./routes/password-reset";
import { changePassword } from "./routes/password-change";
import { appVersion } from "./routes/version";

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/favicon.ico") {
      return new Response(null, { status: 302, headers: { Location: "/favicon.svg" } });
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const store = new R2ObjectStore(env.POCKET_BUCKET);
    try {
      return await route(request, env, store, url.pathname);
    } catch {
      return errorResponse("STORAGE_UNAVAILABLE");
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, store: R2ObjectStore, path: string): Promise<Response> {
  if (path === "/api/v1/setup/status") return request.method === "GET" ? setupStatus(store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/setup/authorize") return request.method === "POST" ? authorizeSetup(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/setup/complete") return request.method === "POST" ? completeSetup(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/auth/params") return request.method === "GET" ? authParams(store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/version") return request.method === "GET" ? appVersion(request, env, store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/session") {
    if (request.method === "POST") return login(request, env, store);
    if (request.method === "DELETE") return logout(request, env, store);
    return methodNotAllowed(["POST", "DELETE"]);
  }
  if (path === "/api/v1/sessions") return request.method === "DELETE" ? logoutAllSessions(request, env, store) : methodNotAllowed(["DELETE"]);
  if (path === "/api/v1/upload-token/rotate") return request.method === "POST" ? rotateUploadToken(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/password/reset") return request.method === "POST" ? resetPassword(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/password/change") return request.method === "POST" ? changePassword(request, env, store) : methodNotAllowed(["POST"]);
  if (path === "/api/v1/library") return request.method === "GET" ? readDocument(request, env, store, "library") : methodNotAllowed(["GET"]);
  if (path === "/api/v1/upload/capabilities") return request.method === "GET" ? capabilities(request, env, store) : methodNotAllowed(["GET"]);
  if (path === "/api/v1/upload/library") {
    return ["GET", "HEAD", "PUT"].includes(request.method) ? uploadJson(request, env, store, "library") : methodNotAllowed(["GET", "HEAD", "PUT"]);
  }
  const readManifest = /^\/api\/v1\/tracks\/([^/]+)\/manifest$/.exec(path);
  if (readManifest !== null) return request.method === "GET" ? readDocument(request, env, store, "manifest", readManifest[1]) : methodNotAllowed(["GET"]);
  const deleteTrackMatch = /^\/api\/v1\/tracks\/([^/]+)$/.exec(path);
  if (deleteTrackMatch !== null) return request.method === "DELETE" ? deleteTrack(request, env, store, deleteTrackMatch[1]!) : methodNotAllowed(["DELETE"]);
  const uploadManifest = /^\/api\/v1\/upload\/manifest\/([^/]+)$/.exec(path);
  if (uploadManifest !== null) {
    return ["GET", "HEAD", "PUT"].includes(request.method) ? uploadJson(request, env, store, "manifest", uploadManifest[1]) : methodNotAllowed(["GET", "HEAD", "PUT"]);
  }
  const uploadMediaMatch = /^\/api\/v1\/upload\/media\/([^/]+)\/([^/]+)$/.exec(path);
  if (uploadMediaMatch !== null) {
    return ["HEAD", "PUT"].includes(request.method) ? uploadMedia(request, env, store, uploadMediaMatch[1]!, uploadMediaMatch[2]!) : methodNotAllowed(["HEAD", "PUT"]);
  }
  const mediaMatch = /^\/api\/v1\/media\/([^/]+)\/([^/]+)$/.exec(path);
  if (mediaMatch !== null) {
    return ["GET", "HEAD"].includes(request.method) ? readMedia(request, env, store, mediaMatch[1]!, mediaMatch[2]!) : methodNotAllowed(["GET", "HEAD"]);
  }
  return errorResponse("NOT_FOUND");
}
