'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const httpfile = require('../scripts/lib/httpfile');

function startServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/slow') return;
      if (req.url === '/missing') { res.writeHead(404); res.end('no'); return; }
      if (req.url === '/moved') { res.writeHead(302, { Location: 'http://example.invalid/' }); res.end(); return; }
      if (req.method === 'POST') { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"id":1}'); return; }
      res.writeHead(200); res.end('ok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        seen,
        port,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
      });
    });
  });
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge http ')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const SAMPLE = [
  '### M1 step 1: list orders',
  '# expect: 200',
  'GET {{baseUrl}}/orders?page=1',
  'Authorization: Bearer {{token}}',
  'Accept: application/json',
  '',
  '### M1 step 2: add order',
  '// expect: 201',
  'POST {{baseUrl}}/orders HTTP/1.1',
  'Content-Type: application/json',
  '',
  '{',
  '  "name": "{{name}}"',
  '}',
  '',
  '> {% client.test("x", function() {}); %}',
  '',
  '### M1 step 3: look at the page',
  '# manual: open it in a browser',
  'GET {{baseUrl}}/page',
  '',
].join('\n');

test('httpfile: parse reads name, method, url, headers, body, expect and manual', () => {
  const list = httpfile.parse(SAMPLE);
  assert.equal(list.length, 3);
  assert.deepEqual(
    { name: list[0].name, method: list[0].method, url: list[0].url, expect: list[0].expect, manual: list[0].manual },
    { name: 'M1 step 1: list orders', method: 'GET', url: '{{baseUrl}}/orders?page=1', expect: { status: 200 }, manual: false },
  );
  assert.deepEqual(list[0].headers, { Authorization: 'Bearer {{token}}', Accept: 'application/json' });
  assert.equal(list[0].body, '');
  assert.equal(list[1].method, 'POST');
  assert.equal(list[1].url, '{{baseUrl}}/orders');
  assert.equal(list[1].body, '{\n  "name": "{{name}}"\n}');
  assert.deepEqual(list[1].expect, { status: 201 });
  assert.equal(list[2].manual, true);
  assert.deepEqual(list[2].expect, { status: null });
});

test('httpfile: parse is CRLF safe and gives the same result', () => {
  const crlf = httpfile.parse(SAMPLE.replace(/\n/g, '\r\n'));
  assert.deepEqual(crlf, httpfile.parse(SAMPLE));
});

test('httpfile: parse takes a request with no ### line, a bare URL and a class pattern', () => {
  const list = httpfile.parse('# expect: 2xx\nhttp://localhost:1/a\n');
  assert.equal(list.length, 1);
  assert.equal(list[0].method, 'GET');
  assert.equal(list[0].url, 'http://localhost:1/a');
  assert.deepEqual(list[0].expect, { status: '2xx' });
  assert.equal(list[0].name, 'GET http://localhost:1/a');
  assert.deepEqual(httpfile.parse(''), []);
  assert.deepEqual(httpfile.parse('### only a title\n\n'), []);
});

test('httpfile: fileVars reads @name = value lines', () => {
  const text = '@baseUrl = http://localhost:5000\n@id=7\n### a\n# expect: 200\nGET {{baseUrl}}/x/{{id}}\n';
  assert.deepEqual(httpfile.fileVars(text), { baseUrl: 'http://localhost:5000', id: '7' });
  assert.equal(httpfile.parse(text).length, 1);
});

test('httpfile: lint names a missing expect, a non-local host and a token typed in the file', () => {
  const text = [
    '### no expect',
    'GET {{baseUrl}}/a',
    '',
    '### far',
    '# expect: 200',
    'GET https://api.example.com/a',
    '',
    '### token',
    '# expect: 200',
    'GET http://localhost:5000/a',
    'Authorization: Bearer abc.def.ghi',
    '',
    '### fine',
    '# expect: 200',
    'GET http://[::1]:5000/a',
    'Authorization: Bearer {{token}}',
    '',
    '### by hand',
    '# manual',
    'GET {{baseUrl}}/b',
  ].join('\n');
  const result = httpfile.lint(text);
  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 3);
  assert.match(result.problems[0], /no expect.*# expect: <status>/);
  assert.match(result.problems[1], /far.*api\.example\.com.*not local/);
  assert.match(result.problems[2], /token.*Authorization.*variable/);
  assert.deepEqual(httpfile.lint(SAMPLE), { ok: true, problems: [] });
  assert.equal(httpfile.lint('').ok, false);
});

test('httpfile: runs local requests with variables, headers and body', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const results = await httpfile.runAll(httpfile.parse(SAMPLE), {
    vars: { baseUrl: server.base, token: 'T-1', name: 'Ann' },
    timeoutMs: 5000,
  });
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((r) => [r.name, r.status, r.expected, r.ok, r.error]),
    [
      ['M1 step 1: list orders', 200, 200, true, null],
      ['M1 step 2: add order', 201, 201, true, null],
      ['M1 step 3: look at the page', null, null, true, null],
    ],
  );
  assert.equal(results[2].manual, true);
  assert.equal(server.seen.length, 2);
  assert.equal(server.seen[0].url, '/orders?page=1');
  assert.equal(server.seen[0].headers.authorization, 'Bearer T-1');
  assert.equal(server.seen[1].method, 'POST');
  assert.equal(server.seen[1].body, '{\n  "name": "Ann"\n}');
  assert.equal(server.seen[1].headers['content-length'], String(Buffer.byteLength(server.seen[1].body)));
});

test('httpfile: refuses a non-local host and sends nothing', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const text = [
    '### far',
    '# expect: 200',
    'GET http://example.invalid/a',
    '',
    '### user part trick',
    '# expect: 200',
    `GET http://127.0.0.1:${server.port}@example.invalid/a`,
    '',
    '### name trick',
    '# expect: 200',
    `GET http://localhost.example.invalid:${server.port}/a`,
    '',
    '### variable host',
    '# expect: 200',
    'GET {{far}}/a',
    '',
    '### tls',
    '# expect: 200',
    `GET https://127.0.0.1:${server.port}/a`,
  ].join('\n');
  const results = await httpfile.runAll(httpfile.parse(text), { vars: { far: 'http://10.0.0.1' }, timeoutMs: 2000 });
  assert.deepEqual(results.map((r) => r.error), ['not-local', 'not-local', 'not-local', 'not-local', 'not-http']);
  assert.ok(results.every((r) => r.ok === false && r.status === null));
  assert.equal(server.seen.length, 0);
});

test('httpfile: expect mismatch is red', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const text = [
    '### wrong',
    '# expect: 200',
    'GET {{baseUrl}}/missing',
    '',
    '### right negative case',
    '# expect: 404',
    'GET {{baseUrl}}/missing',
    '',
    '### class',
    '# expect: 4xx',
    'GET {{baseUrl}}/missing',
    '',
    '### redirect is not followed',
    '# expect: 302',
    'GET {{baseUrl}}/moved',
  ].join('\n');
  const results = await httpfile.runAll(httpfile.parse(text), { vars: { baseUrl: server.base } });
  assert.deepEqual(results.map((r) => [r.status, r.expected, r.ok]), [
    [404, 200, false],
    [404, 404, true],
    [404, '4xx', true],
    [302, 302, true],
  ]);
  assert.equal(results[0].error, null);
});

test('httpfile: no expect, an unknown variable, a timeout and a closed port are red', async (t) => {
  const server = await startServer();
  const closed = await startServer();
  await closed.close();
  t.after(server.close);
  const text = [
    '### no expect',
    'GET {{baseUrl}}/a',
    '',
    '### unknown',
    '# expect: 200',
    'GET {{baseUrl}}/a/{{nope}}',
    '',
    '### slow',
    '# expect: 200',
    'GET {{baseUrl}}/slow',
    '',
    '### down',
    '# expect: 200',
    `GET ${closed.base}/a`,
  ].join('\n');
  const results = await httpfile.runAll(httpfile.parse(text), { vars: { baseUrl: server.base }, timeoutMs: 300 });
  assert.deepEqual(results.map((r) => r.error), ['no-expect', 'unresolved-variable: nope', 'timeout', 'ECONNREFUSED']);
  assert.ok(results.every((r) => r.ok === false));
  assert.deepEqual(server.seen.map((r) => r.url), ['/slow']);
});

test('httpfile: loadVars joins the env file, the private env file and run.json', (t) => {
  const dir = tempDir(t);
  const docs = path.join(dir, 'docs', 'my feature');
  fs.mkdirSync(path.join(docs, 'http'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dev'));
  fs.writeFileSync(path.join(docs, 'http', 'http-client.env.json'),
    JSON.stringify({ local: { baseUrl: 'http://localhost:5000', tenant: 'a', page: 2 }, prod: { baseUrl: 'https://x.example.com' } }));
  fs.writeFileSync(path.join(docs, 'http', 'http-client.private.env.json'), JSON.stringify({ local: { token: 'T-9' } }));
  fs.writeFileSync(path.join(dir, '.dev', 'run.json'),
    JSON.stringify({ schema: 1, baseUrl: 'http://127.0.0.1:64720', database: 'shop_dev', services: { app: { url: 'http://127.0.0.1:64720' } } }));
  const loaded = httpfile.loadVars({ docsDir: docs, top: dir });
  assert.deepEqual(loaded.problems, []);
  assert.deepEqual(loaded.vars, { baseUrl: 'http://127.0.0.1:64720', tenant: 'a', page: '2', token: 'T-9', database: 'shop_dev' });

  fs.writeFileSync(path.join(docs, 'http', 'http-client.env.json'), '{ broken');
  const bad = httpfile.loadVars({ docsDir: docs, top: dir });
  assert.equal(bad.problems.length, 1);
  assert.match(bad.problems[0], /http-client\.env\.json/);
  assert.deepEqual(httpfile.loadVars({ docsDir: path.join(dir, 'none'), top: path.join(dir, 'none') }), { vars: {}, problems: [] });
});

test('httpfile: runDir runs every request file in order and gives one verdict', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const dir = tempDir(t);
  const docs = path.join(dir, 'docs', 'f');
  assert.equal((await httpfile.runDir({ docsDir: docs, top: dir })).status, 'skipped');

  fs.mkdirSync(path.join(docs, 'http'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dev'));
  fs.writeFileSync(path.join(dir, '.dev', 'run.json'), JSON.stringify({ schema: 1, baseUrl: server.base }));
  fs.writeFileSync(path.join(docs, 'http', 'm10.http'), '### ten\r\n# expect: 200\r\nGET {{baseUrl}}/ten\r\n');
  fs.writeFileSync(path.join(docs, 'http', 'm2.http'), '@id = 5\n### two\n# expect: 200\nGET {{baseUrl}}/two/{{id}}\n\n### by hand\n# manual\nGET {{baseUrl}}/hand\n');
  fs.writeFileSync(path.join(docs, 'http', 'notes.txt'), 'not a request file');

  const green = await httpfile.runDir({ docsDir: docs, top: dir, timeoutMs: 5000 });
  assert.equal(green.status, 'ok');
  assert.equal(green.ok, true);
  assert.deepEqual(green.files, ['m2.http', 'm10.http']);
  assert.deepEqual(server.seen.map((r) => r.url), ['/two/5', '/ten']);
  assert.deepEqual(green.results.map((r) => [r.file, r.name, r.ok]), [
    ['m2.http', 'two', true], ['m2.http', 'by hand', true], ['m10.http', 'ten', true],
  ]);
  assert.deepEqual(green.manual, ['m2.http: by hand']);
  assert.match(green.lines[0], /2 of 2 requests as expected, 1 manual/);

  fs.writeFileSync(path.join(docs, 'http', 'm3.http'), '### gone\n# expect: 200\nGET {{baseUrl}}/missing\n');
  const red = await httpfile.runDir({ docsDir: docs, top: dir, timeoutMs: 5000 });
  assert.equal(red.status, 'red');
  assert.equal(red.ok, false);
  assert.ok(red.lines.some((line) => /m3\.http: gone: status 404, expected 200/.test(line)));

  const only = await httpfile.runDir({ docsDir: docs, top: dir, only: ['m2.http'] });
  assert.deepEqual(only.files, ['m2.http']);
  assert.equal(only.status, 'ok');

  fs.writeFileSync(path.join(docs, 'http', 'm4.http'), '### empty file with no request\n');
  const empty = await httpfile.runDir({ docsDir: docs, top: dir, only: ['m4.http'] });
  assert.equal(empty.status, 'red');
  assert.match(empty.lines.join('\n'), /m4\.http: no request/);
});

test('httpfile: a results line never shows a variable value', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const text = '### secret in url\n# expect: 404\nGET {{baseUrl}}/a?key={{token}}\n';
  const results = await httpfile.runAll(httpfile.parse(text), { vars: { baseUrl: server.base, token: 'TOPSECRET' } });
  assert.equal(results[0].ok, false);
  assert.equal(JSON.stringify(results).includes('TOPSECRET'), false);
  assert.equal(JSON.stringify(httpfile.formatLines(results)).includes('TOPSECRET'), false);
});
