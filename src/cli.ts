#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { diagnose, formatReport, inspectChallenge, validateHttpUrl, type Network } from './doctor.js';

const help = `Usage: kite-x402-doctor check --url <endpoint> --network testnet|mainnet [--rpc <url>] [--timeout-ms <ms>] [--json]
       kite-x402-doctor inspect-challenge --network testnet|mainnet [--json] < challenge.txt
Read-only diagnostics: one eth_chainId RPC and one unpaid GET. No signing or payments.
Exit codes: 0 checks passed; 1 diagnostic failure; 2 invalid arguments.
Set --timeout-ms to 1–60000 milliseconds per request (default: 8000).
Use a GET endpoint that returns an x402 v2 PAYMENT-REQUIRED challenge.
`;

async function inspectStdin(network: Network, json: boolean): Promise<void> {
  let header = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    if (header.length + chunk.length > 16_386) {
      header = 'invalid oversized input';
      break;
    }
    header += chunk;
  }
  const checks = inspectChallenge(header.trim(), network);
  const ok = checks.every(check => check.status === 'pass');
  const report = { mode: 'offline', network, ok, checks };
  const lines = ['Offline challenge inspection',
    ...checks.map(check => `[${check.status.toUpperCase()}] ${check.id}: ${check.detail}`)];
  process.stdout.write((json ? JSON.stringify(report, null, 2) : lines.join('\n')) + '\n');
  process.exitCode = ok ? 0 : 1;
}

async function main(): Promise<void> {
  let options: Parameters<typeof diagnose>[0] | undefined;
  let offlineNetwork: Network | undefined;
  let json = false;
  try {
    const { values, positionals, tokens } = parseArgs({
      options: { url: { type: 'string' }, network: { type: 'string' },
        rpc: { type: 'string' }, 'timeout-ms': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true, strict: true, tokens: true,
    });
    json = values.json === true;
    if (values.help) { process.stdout.write(help); return; }
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option' || token.value === undefined) continue;
      if (seen.has(token.name)) throw new Error();
      seen.add(token.name);
    }
    if (positionals.length !== 1 ||
      (values.network !== 'testnet' && values.network !== 'mainnet')) throw new Error();
    const rawTimeout = values['timeout-ms'];
    if (positionals[0] === 'inspect-challenge') {
      if (values.url !== undefined || values.rpc !== undefined || rawTimeout !== undefined || process.stdin.isTTY) throw new Error();
      offlineNetwork = values.network;
    } else {
      if (positionals[0] !== 'check' || !values.url) throw new Error();
      const timeoutMs = rawTimeout === undefined ? undefined : Number(rawTimeout);
      if (rawTimeout !== undefined && (!/^[0-9]+$/.test(rawTimeout) ||
        timeoutMs === undefined || timeoutMs < 1 || timeoutMs > 60000)) throw new Error();
      options = { url: validateHttpUrl(values.url), network: values.network,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(values.rpc !== undefined ? { rpc: validateHttpUrl(values.rpc) } : {}) };
    }
  } catch {
    const error = { error: 'invalid_arguments', message: 'See --help for check and inspect-challenge usage.' };
    if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(error) + '\n');
    else process.stderr.write(error.message + '\n');
    process.exitCode = 2;
    return;
  }
  if (offlineNetwork) return inspectStdin(offlineNetwork, json);
  if (!options) return;
  const report = await diagnose(options);
  process.stdout.write((json ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n');
  process.exitCode = report.ok ? 0 : 1;
}

main().catch(() => {
  process.stderr.write('Diagnostic could not complete.\n');
  process.exitCode = 1;
});
