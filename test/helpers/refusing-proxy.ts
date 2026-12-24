/**
 * A proxy that refuses, for a test's child processes: with {@link RefusingProxy.env} in its environment a
 * child reaches 127.0.0.1 and nothing else, and what it asked for is in `escaped`.
 */

export interface RefusingProxy {
  /** What a child asked of a host that is not this machine; it was refused. */
  escaped: string[];
  /** The variables that send a child's requests here. */
  env: Record<string, string>;
  stop(): void;
}

export function startRefusingProxy(): RefusingProxy {
  const escaped: string[] = [];
  // A CONNECT is not a request to Bun.serve, so this reads the first line itself.
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, bytes) {
        escaped.push(new TextDecoder().decode(bytes).split("\r\n")[0] as string);
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      },
    },
  });
  const url = `http://127.0.0.1:${proxy.port}`;
  return {
    escaped,
    env: {
      http_proxy: url,
      https_proxy: url,
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      no_proxy: "127.0.0.1",
      NO_PROXY: "127.0.0.1",
    },
    stop: () => proxy.stop(true),
  };
}
