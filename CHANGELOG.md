# Changelog

## Unreleased

- Reject malformed HTTP targets and challenge resource URLs before URL parsing can silently repair them.

- Classify zero-padded RPC chain IDs as invalid responses before comparing networks.

- Reject duplicate value options before contacting an endpoint or RPC server.

- Passing challenge checks now describe what matched in both CLI and JSON reports.

## 0.1.0 — 2026-11-19

- Added Kite mainnet and testnet chain-ID diagnostics.
- Added unpaid GET and x402 v2 challenge metadata inspection.
- Added human/JSON reports and exit codes 0, 1 and 2.
- Added local fixtures, regression tests, package build and Node.js 22 CI.

Initial local release. GitHub and npm publication, Open Dev Data registration, and live settlement verification are not claimed.
