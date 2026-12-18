import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { Handler } from "./handler.js";

function toRequest(incoming: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = incoming.method ?? "GET";
  const url = `http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`;
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(incoming) as ReadableStream<Uint8Array>) : undefined,
    duplex: "half", // streaming request bodies require it
  };
  return new Request(url, init);
}

function send(res: ServerResponse, out: Response): void {
  res.writeHead(out.status, Object.fromEntries(out.headers));
  if (!out.body) {
    res.end();
    return;
  }
  Readable.fromWeb(out.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
}

/** Host a handler on `node:http`. TLS is terminated in front of this; the default bind is loopback. */
export function serve(handler: Handler, options: { port: number; host?: string }): Promise<Server> {
  const server = createServer((incoming, res) => {
    void (async () => {
      let request: Request;
      try {
        request = toRequest(incoming);
      } catch {
        send(res, new Response("bad request\n", { status: 400 }));
        return;
      }
      let out: Response;
      try {
        out = await handler(request);
      } catch {
        // createHandler already maps every error; this only guards a handler that was swapped for another.
        out = new Response("internal error\n", { status: 500 });
      }
      send(res, out);
    })();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server));
  });
}
