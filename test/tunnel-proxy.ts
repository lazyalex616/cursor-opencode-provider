import net from "node:net"
import tls from "node:tls"

/** Loopback-only CONNECT fixture. Restore the caller's TLS binding on close. */
export async function startTunnelProxy(cursorPort: number) {
  const realTlsConnect = tls.connect
  const requests: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on("error", () => {})
    client.once("data", (head) => {
      requests.push(head.toString("utf8"))
      const upstream = net.connect(cursorPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        client.pipe(upstream).pipe(client)
      })
      sockets.add(upstream)
      upstream.on("error", () => {})
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  ;(tls as { connect: unknown }).connect = ({ socket }: { socket: net.Socket }) => {
    setImmediate(() => socket.emit("secureConnect"))
    return socket
  }
  return {
    port: (server.address() as net.AddressInfo).port,
    requests,
    async close() {
      ;(tls as { connect: unknown }).connect = realTlsConnect
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
