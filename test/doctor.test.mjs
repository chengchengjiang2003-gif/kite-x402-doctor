import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { diagnose, inspectChallenge, formatReport, NETWORKS } from '../dist/doctor.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const exec = promisify(execFile);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
function challenge(network = 'testnet') {
  return { x402Version: 2, resource: { url: 'https://example.com/v1/echo' }, accepts: [{
    scheme: 'exact', network: NETWORKS[network].caip2, asset: NETWORKS[network].asset,
    payTo: '0x1111111111111111111111111111111111111111', amount: '1000', maxTimeoutSeconds: 60,
  }] };
}
const passed = checks => checks.every(check => check.status === 'pass');

test('offline CLI inspects stdin and does not call fetch', () => {
  const guard = "data:text/javascript,globalThis.fetch=()=>{throw new Error('Unexpected request')}";
  for (const [input, network, code] of [
    [encode(challenge()) + '\r\n', 'testnet', 0],
    [encode(challenge()), 'mainnet', 1],
    ['', 'testnet', 1],
    ['bad header', 'testnet', 1],
    ['x'.repeat(17_000), 'testnet', 1],
    ['', 'invalid', 2],
  ]) {
    const result = spawnSync(process.execPath, ['--import', guard, cli, 'inspect-challenge',
      '--network', network, '--json'], { input, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, code, result.stderr);
    const report = JSON.parse(result.stdout);
    if (code === 2) assert.equal(report.error, 'invalid_arguments');
    else {
      assert.equal(report.mode, 'offline');
      assert.equal(report.ok, code === 0);
      assert.ok(report.checks.every(check => check.id.startsWith('challenge.')));
    }
  }
});

for (const network of ['testnet', 'mainnet']) {
  test(`valid ${network} challenge`, () => {
    assert.equal(passed(inspectChallenge(encode(challenge(network)), network)), true);
  });
}

for (const [name, mutate, id] of [
  ['wrong version', p => { p.x402Version = 1; }, 'challenge.version'],
  ['missing version', p => { delete p.x402Version; }, 'challenge.version'],
  ['missing resource', p => { delete p.resource; }, 'challenge.resource'],
  ['wrong network', p => { p.accepts[0].network = 'eip155:1'; }, 'challenge.network'],
  ['wrong asset', p => { p.accepts[0].asset = '0x2222222222222222222222222222222222222222'; }, 'challenge.asset'],
  ['bad recipient', p => { p.accepts[0].payTo = '0x123'; }, 'challenge.recipient'],
  ['zero recipient', p => { p.accepts[0].payTo = '0x' + '0'.repeat(40); }, 'challenge.recipient'],
  ['wrong scheme', p => { p.accepts[0].scheme = 'other'; }, 'challenge.scheme'],
  ['empty options', p => { p.accepts = []; }, 'challenge.accepts'],
  ['null options', p => { p.accepts = [null]; }, 'challenge.accepts'],
  ['zero timeout', p => { p.accepts[0].maxTimeoutSeconds = 0; }, 'challenge.timeout'],
  ['fractional timeout', p => { p.accepts[0].maxTimeoutSeconds = 1.5; }, 'challenge.timeout'],
]) {
  test(name, () => {
    const p = challenge(); mutate(p);
    assert.equal(inspectChallenge(encode(p), 'testnet').find(c => c.id === id)?.status, 'fail');
  });
}
for (const amount of ['0', '-1', '1.2', '01', '1e6', '', 1000, (1n << 256n).toString()]) {
  test(`reject invalid amount ${amount}`, () => {
    const p = challenge(); p.accepts[0].amount = amount;
    assert.equal(inspectChallenge(encode(p), 'testnet').find(c => c.id === 'challenge.amount').status, 'fail');
  });
}
test('uint256 maximum and mixed-case asset are accepted', () => {
  const p = challenge(); p.accepts[0].amount = ((1n << 256n) - 1n).toString();
  p.accepts[0].asset = '0x' + p.accepts[0].asset.slice(2).toUpperCase();
  assert.equal(passed(inspectChallenge(encode(p), 'testnet')), true);
});
for (const header of [null, '', '!not-base64', encode([]), encode(null), 'e30', 'a'.repeat(16388),
  Buffer.from([0xff]).toString('base64'), Buffer.from('{').toString('base64')]) {
  test(`reject missing or malformed header ${String(header).slice(0, 20)}`, () => {
    assert.equal(passed(inspectChallenge(header, 'testnet')), false);
  });
}
test('selects one complete matching option instead of mixing fields across options', () => {
  const p = challenge(); p.accepts.unshift(challenge('mainnet').accepts[0]);
  assert.equal(passed(inspectChallenge(encode(p), 'testnet')), true);
  p.accepts[1].amount = '0';
  assert.equal(passed(inspectChallenge(encode(p), 'testnet')), false);
});

async function fixture(run, settings = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body });
    if (settings.disconnect === req.url) {
      req.socket.destroy();
      return;
    }
    if (settings.hang === req.url) return;
    if (req.url === '/rpc') {
      res.writeHead(settings.rpcStatus ?? 200, { 'Content-Type': 'application/json' });
      res.end(settings.rpcRaw ?? JSON.stringify(settings.rpc ?? { jsonrpc: '2.0', id: 1, result: '0x940' }));
    } else {
      const headers = settings.noHeader ? {} : { 'PAYMENT-REQUIRED': settings.header ?? encode(challenge()) };
      res.writeHead(settings.status ?? 402, { ...headers, Location: '/redirected' });
      res.end('fixture');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run({ url: base + '/paid', rpc: base + '/rpc', network: 'testnet' }, requests); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('end-to-end diagnostics make only eth_chainId and one unpaid GET', async () => {
  await fixture(async (options, requests) => {
    const report = await diagnose(options);
    assert.equal(report.ok, true);
    assert.equal(report.readOnly, true);
    assert.equal(report.settlementVerified, false);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].body), { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    assert.equal(requests[1].method, 'GET');
    assert.equal(requests[1].body, '');
    for (const request of requests) {
      for (const header of ['payment-signature', 'x-payment', 'authorization', 'cookie']) assert.equal(request.headers[header], undefined);
    }
    assert.match(formatReport(report), /Payment and settlement were not verified/);
    for (const check of report.checks) assert.ok(formatReport(report).includes(check.id));
  });
});
for (const settings of [
  { status: 200 }, { status: 302 }, { noHeader: true }, { header: 'invalid' },
  { rpc: { jsonrpc: '2.0', id: 1, result: '0x1' } },
  { rpc: { jsonrpc: '2.0', id: 2, result: '0x940' } },
  { rpc: { jsonrpc: '2.0', id: 1, result: '0x940', error: { code: -1 } } },
  { rpcStatus: 500 }, { rpcRaw: 'not-json' }, { rpcRaw: ' '.repeat(65537) },
]) {
  test(`observed failure ${JSON.stringify(settings).slice(0, 85)}`, async () => {
    await fixture(async (options, requests) => {
      assert.equal((await diagnose(options)).ok, false);
      assert.equal(requests.length, 2, 'no retries or redirect follow-ups');
    }, settings);
  });
}
for (const [condition, setting] of [['timeout', 'hang'], ['connection closed', 'disconnect']]) {
  for (const path of ['/rpc', '/paid']) {
    test(`${condition} at ${path} does not hide the other check's result`, async () => {
      await fixture(async (options, requests) => {
        const report = await diagnose({ ...options, timeoutMs: 300 });
        assert.equal(report.ok, false);
        assert.deepEqual(requests.map(request => request.path), ['/rpc', '/paid']);
        const failures = report.checks.filter(check => check.status === 'fail');
        assert.deepEqual(failures.map(check => check.id), [path === '/rpc' ? 'rpc.chain' : 'http.status']);
        const challengeChecks = report.checks.filter(check => check.id.startsWith('challenge.'));
        if (path === '/rpc') {
          assert.ok(challengeChecks.length > 0, 'the valid endpoint challenge was still observed');
        } else {
          assert.deepEqual(challengeChecks, [], 'a failed HTTP request produced no challenge evidence');
        }
      }, { [setting]: path });
    });
  }
}

async function runCli(args) {
  try { return { ...(await exec(process.execPath, [cli, ...args])), code: 0 }; }
  catch (error) { return { stdout: error.stdout, stderr: error.stderr, code: error.code }; }
}
test('CLI JSON success and human output use the same checks', async () => {
  await fixture(async options => {
    const args = ['check', '--url', options.url, '--rpc', options.rpc, '--network', 'testnet'];
    const json = await runCli([...args, '--json']);
    assert.equal(json.code, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.ok, true);
    const human = await runCli(args);
    assert.equal(human.code, 0);
    assert.equal(human.stdout.trimEnd(), formatReport(report));
  });
});
test('CLI diagnostic failure exits 1', async () => {
  await fixture(async options => {
    const result = await runCli(['check', '--url', options.url, '--rpc', options.rpc, '--network', 'testnet', '--json']);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).ok, false);
  }, { status: 200 });
});
for (const args of [[], ['check'], ['check', '--network', 'other', '--url', 'https://example.com'],
  ['check', '--network', 'testnet', '--url', 'file:///tmp/test'],
  ['check', '--network', 'testnet', '--url', 'https://user:secret@example.com'],
  ['check', '--network', 'testnet', '--url', 'https://example.com', '--unknown'],
  ['check', '--network', 'testnet', '--url', 'https://example.com', '--rpc', '']]) {
  test(`CLI argument rejection ${JSON.stringify(args)}`, async () => {
    const result = await runCli([...args, '--json']);
    assert.equal(result.code, 2);
    assert.equal(JSON.parse(result.stdout).error, 'invalid_arguments');
    assert.doesNotMatch(result.stdout + result.stderr, /user:secret/);
  });
}
test('CLI help needs no endpoint', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage:/);
});

for (const [path, id] of [['/rpc', 'rpc.chain'], ['/paid', 'http.status']]) {
  test(`report exposes a stable timeout code for ${id}`, async () => {
    await fixture(async options => {
      const report = await diagnose({ ...options, timeoutMs: 300 });
      assert.deepEqual(report.checks.filter(check => check.code).map(check => [check.id, check.status, check.code]),
        [[id, 'fail', 'request_timeout']]);
      assert.match(formatReport(report), /request timed out\./);
    }, { hang: path });
  });
}

test('a non-402 endpoint response has no timeout code', async () => {
  await fixture(async options => {
    const report = await diagnose(options);
    assert.equal(report.checks.find(check => check.id === 'http.status')?.status, 'fail');
    assert.ok(report.checks.every(check => !Object.hasOwn(check, 'code')));
  }, { status: 200 });
});

for (const [name, settings, code] of [
  ['correct chain', {}, undefined],
  ['wrong chain', { rpc: { jsonrpc: '2.0', id: 1, result: '0x1' } }, 'rpc_chain_mismatch'],
  ['zero chain', { rpc: { jsonrpc: '2.0', id: 1, result: '0x0' } }, 'rpc_chain_mismatch'],
  ['padded zero', { rpc: { jsonrpc: '2.0', id: 1, result: '0x00' } }, 'rpc_invalid_response'],
  ['padded testnet', { rpc: { jsonrpc: '2.0', id: 1, result: '0x0940' } }, 'rpc_invalid_response'],
  ['wrong ID', { rpc: { jsonrpc: '2.0', id: 2, result: '0x940' } }, 'rpc_invalid_response'],
  ['wrong version', { rpc: { jsonrpc: '1.0', id: 1, result: '0x940' } }, 'rpc_invalid_response'],
  ['JSON-RPC error', { rpc: { jsonrpc: '2.0', id: 1, error: { code: -32601 } } }, 'rpc_invalid_response'],
  ['invalid JSON', { rpcRaw: '<html>' }, 'rpc_invalid_response'],
  ['oversized JSON', { rpcRaw: ' '.repeat(65537) }, 'rpc_invalid_response'],
  ['HTTP error', { rpcStatus: 500 }, undefined],
  ['disconnected', { disconnect: '/rpc' }, undefined],
]) {
  test(`RPC classification: ${name}`, async () => {
    await fixture(async (options, requests) => {
      const report = await diagnose(options);
      const rpc = report.checks.find(check => check.id === 'rpc.chain');
      assert.equal(rpc?.status, name === 'correct chain' ? 'pass' : 'fail');
      assert.equal(rpc?.code, code);
      if (name === 'HTTP error') assert.match(rpc.detail, /HTTP 500/);
      if (name === 'disconnected') assert.match(rpc.detail, /unavailable/);
      assert.equal(report.checks.find(check => check.id === 'http.status')?.status, 'pass');
      assert.deepEqual(requests.map(request => request.path), ['/rpc', '/paid']);
    }, settings);
  });
}

test('CLI honors the requested timeout while still checking the endpoint', async () => {
  await fixture(async (options, requests) => {
    const result = await runCli(['check', '--url', options.url, '--rpc', options.rpc,
      '--network', 'testnet', '--timeout-ms', '300', '--json']);
    assert.equal(result.code, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.checks.find(check => check.id === 'rpc.chain')?.code, 'request_timeout');
    assert.equal(report.checks.find(check => check.id === 'http.status')?.status, 'pass');
    assert.deepEqual(requests.map(request => request.path), ['/rpc', '/paid']);
  }, { hang: '/rpc' });
});
for (const invalid of ['', '0', '60001', '1.5', '2e3']) {
  test(`CLI rejects invalid timeout ${JSON.stringify(invalid)}`, async () => {
    await fixture(async (options, requests) => {
      const result = await runCli(['check', '--url', options.url, '--rpc', options.rpc,
        '--network', 'testnet', '--timeout-ms', invalid, '--json']);
      assert.equal(result.code, 2);
      assert.equal(JSON.parse(result.stdout).error, 'invalid_arguments');
      assert.deepEqual(requests, []);
    });
  });
}

test('passing challenge details confirm matches without echoing sensitive fields', () => {
  const input = challenge('testnet');
  input.resource.url = 'https://example.org/?token=private-value';
  const checks = inspectChallenge(encode(input), 'testnet');
  assert.ok(passed(checks));
  assert.equal(checks.find(c => c.id === 'challenge.network').detail, 'Network matches eip155:2368.');
  assert.doesNotMatch(JSON.stringify(checks), /Expected |private-value/);
});

test('duplicate value options fail before any request without exposing values', () => {
  const guard = "data:text/javascript,globalThis.fetch=()=>process.exit(99)";
  for (const duplicate of ['--url=https://example.org/?token=secret', '--network=mainnet',
    '--rpc=https://example.org/rpc', '--timeout-ms=20']) {
    const result = spawnSync(process.execPath, ['--import', guard, cli, 'check',
      '--url', 'https://example.org', '--network', 'testnet', '--rpc', 'https://example.org',
      '--timeout-ms', '10', duplicate, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 2, duplicate);
    assert.equal(JSON.parse(result.stdout).error, 'invalid_arguments');
    assert.doesNotMatch(result.stdout + result.stderr, /secret/);
  }
});

for (const url of ['https:example.org', 'https:///example.org', 'https://exa\nmple.org',
  'https://example.org\\path', 'https://example.org/path#', 'https://example.org/path ']) {
  test('reject malformed resource ' + JSON.stringify(url), () => {
    const input = challenge();
    input.resource.url = url;
    const checks = inspectChallenge(encode(input), 'testnet');
    assert.equal(checks.find(c => c.id === 'challenge.resource').status, 'fail');
  });
}

test('encoded delimiters and mixed-case HTTP schemes remain valid', () => {
  const input = challenge();
  input.resource.url = 'HTTPS://example.org/a%20b?tag=%23item';
  assert.ok(passed(inspectChallenge(encode(input), 'testnet')));
});

test('malformed CLI targets fail before either request', () => {
  const guard = "data:text/javascript,globalThis.fetch=()=>process.exit(99)";
  const bad = 'https:example.org/?token=private-value';
  const good = 'https://example.org/';
  for (const [url, rpc] of [[bad, good], [good, bad]]) {
    const result = spawnSync(process.execPath, ['--import', guard, cli, 'check',
      '--url', url, '--rpc', rpc, '--network', 'testnet', '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).error, 'invalid_arguments');
    assert.doesNotMatch(result.stdout + result.stderr, /private-value/);
  }
});
