export function isSameOrigin(request: Request, required: boolean): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return !required;
  try {
    return new URL(origin).origin === new URL(request.url).origin && new URL(origin).href === `${new URL(origin).origin}/`;
  } catch {
    return false;
  }
}
