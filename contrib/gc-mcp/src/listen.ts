// Start an HTTP server and report a failed bind (a busy port, a bad address)
// as a rejection instead of resolving as if it were listening.
import http from "node:http";
import type { RequestListener } from "node:http";

/** Listen on host:port. Resolves once listening; rejects on a bind error. */
export function listen(
  handler: RequestListener,
  port: number,
  host = "127.0.0.1",
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = 200;
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
