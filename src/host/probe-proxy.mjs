import { createServer } from 'node:http';
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { publicUrl, publicLookup } from './network.mjs';

// The browser retains TLS, cookies, CORS, request methods, bodies and redirects.
// Only the isolated DSH bootstrap bypasses this authenticated loopback proxy.
export async function createProbeProxy(bootstrap) {
  const origin = new URL(bootstrap);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port)
    throw new Error('The theme probe requires its isolated loopback host');
  const username = 'probe', password = randomBytes(24).toString('hex');
  const credentials = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const sockets = new Set(), denied = new Set();
  const owned = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const server = createServer((_req, res) => { res.writeHead(403); res.end(); });
  server.on('connection', owned);
  server.on('connect', (req, client, head) => {
    if (req.headers['proxy-authorization'] !== credentials) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="theme-probe"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    let hostname;
    try {
      if (!/^(?:\[[\da-f:.]+\]|[\w.%-]+):443$/iu.test(req.url)) throw Error('Invalid CONNECT authority');
      hostname = publicUrl('https://' + req.url).hostname.replace(/^\[|\]$/g, '');
    } catch { denied.add(req.url); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = owned(connect({ host: hostname, port: 443, lookup: publicLookup }));
    client.once('close', () => upstream.destroy());
    upstream.once('error', error => {
      if (error.code === 'source-url') denied.add(hostname);
      client.destroy();
    });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream); upstream.pipe(client);
    });
    upstream.once('close', () => client.destroy());
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    config: { server: 'http://127.0.0.1:' + server.address().port, username, password, bypass: '<-loopback>,' + origin.host },
    denied,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
