import http2 from "node:http2"
import type { AddressInfo } from "node:net"

const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
type ProxySnapshot = Record<string, string | undefined>

export function suspendProxy(saved: ProxySnapshot): void {
  for (const key of PROXY_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
}

export function listenLoopback(server: http2.Http2Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
}

export function connectLoopback(server: http2.Http2Server): http2.ClientHttp2Session {
  const address = server.address() as AddressInfo
  return http2.connect(`http://127.0.0.1:${address.port}`)
}

// The fixture owns the client even if its handshake fails.
export function waitForConnect(client: http2.ClientHttp2Session): Promise<void> {
  return new Promise((resolve, reject) => {
    client.once("connect", () => resolve())
    client.once("error", reject)
  })
}

export async function closeLoopback(
  server: http2.Http2Server, client: http2.ClientHttp2Session | undefined,
  closeCache: () => void, saved: ProxySnapshot,
): Promise<void> {
  closeCache()
  client?.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}
