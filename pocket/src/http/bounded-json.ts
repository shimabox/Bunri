import { PASSWORD_PROOF_BODY_LIMIT, readBoundedJson } from "../auth/password-proof";
import { errorResponse } from "./errors";

export function validateJsonRequest(request: Request): Response | undefined {
  if (request.headers.get("Content-Type") !== "application/json") return errorResponse("UNSUPPORTED_MEDIA_TYPE");
  const declared = request.headers.get("Content-Length");
  if (declared === null) return errorResponse("LENGTH_REQUIRED");
  if (!/^\d+$/.test(declared) || Number(declared) <= 0 || !Number.isSafeInteger(Number(declared))) return errorResponse("BAD_REQUEST");
  if (Number(declared) > PASSWORD_PROOF_BODY_LIMIT) return errorResponse("PAYLOAD_TOO_LARGE");
  return undefined;
}

export async function exactJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const bytes = await readBoundedJson(request.body, PASSWORD_PROOF_BODY_LIMIT);
    if (bytes === null) return errorResponse("PAYLOAD_TOO_LARGE");
    if (bytes.byteLength !== Number(request.headers.get("Content-Length"))) return errorResponse("BAD_REQUEST");
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return record(body) ? body : errorResponse("BAD_REQUEST");
  } catch {
    return errorResponse("BAD_REQUEST");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
