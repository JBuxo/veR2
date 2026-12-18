export const textResponse = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

/** `json` is already serialized: lock info is stored and replayed exactly as Terraform sent it. */
export const jsonResponse = (status: number, json: string): Response =>
  new Response(json, { status, headers: { "content-type": "application/json" } });

export const ok = (): Response => new Response(null, { status: 200 });
