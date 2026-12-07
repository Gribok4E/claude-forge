import http from 'node:http';
import fs from 'node:fs';

const items = [{ id: 1, name: 'seed-alpha' }];

const server = http.createServer((req, res) => {
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url === '/health/live') return send(200, { status: 'live' });
  if (req.url === '/health/ready') return send(200, { status: 'ready' });
  if (req.url === '/items' && req.method === 'GET') return send(200, items);
  if (req.url === '/reset' && req.method === 'POST') {
    items.length = 1;
    return send(200, {});
  }
  if (req.url === '/items' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const name = JSON.parse(body).name;
      if (items.some((item) => item.name === name)) return send(409, {});
      items.push({ id: items.length + 1, name });
      return send(201, {});
    });
    return undefined;
  }
  return send(404, {});
});

server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => {
  fs.writeFileSync(process.env.APP_PORT_FILE, String(server.address().port));
});
