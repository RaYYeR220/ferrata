#!/usr/bin/env node
// Downloads the relate CLI v1.5.0 for this platform from the GitHub release into .tools/ and checks it
// against the release's SHA256SUMS. Re-running is a no-op when the binary is already there and verified.
//
//   node scripts/fetch-relate.mjs
//   RELATE_TELEMETRY=0 .tools/relate pull --from scripts/neo4j.env --query scripts/pull.cypher --database stores/offshoreleaks
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'v1.5.0';
const BASE = `https://github.com/relatedb/relate/releases/download/${VERSION}/`;
const ASSETS = {
  'win32-x64': 'relate-windows-amd64.exe',
  'linux-x64': 'relate-linux-amd64',
  'linux-arm64': 'relate-linux-arm64',
  'darwin-x64': 'relate-darwin-amd64',
  'darwin-arm64': 'relate-darwin-arm64',
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tools = join(root, '.tools');
const platform = `${process.platform}-${process.arch}`;
const asset = ASSETS[platform];
if (!asset) {
  console.error(`fetch-relate: no relate ${VERSION} build for ${platform}; available: ${Object.keys(ASSETS).join(', ')}`);
  process.exit(1);
}
const target = join(tools, process.platform === 'win32' ? 'relate.exe' : 'relate');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

try {
  const sums = (await download(BASE + 'SHA256SUMS')).toString('utf8');
  if (!sums.includes(`relate-release-version: ${VERSION}`)) throw new Error(`SHA256SUMS is not for ${VERSION}`);
  const line = sums.split(/\r?\n/).find((l) => l.trim().split(/\s+/)[1]?.replace(/^\*/, '') === asset);
  const want = line?.trim().split(/\s+/)[0]?.toLowerCase();
  if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error(`SHA256SUMS has no entry for ${asset}`);

  if (existsSync(target) && sha256(readFileSync(target)) === want) {
    console.log(`fetch-relate: ${relative(root, target)} is relate ${VERSION} (${asset}), sha256 ok`);
    process.exit(0);
  }

  console.log(`fetch-relate: downloading ${asset} (${VERSION})...`);
  const bin = await download(BASE + asset);
  const got = sha256(bin);
  if (got !== want) throw new Error(`sha256 mismatch for ${asset}: expected ${want}, got ${got}`);
  mkdirSync(tools, { recursive: true });
  const tmp = `${target}.download`;
  writeFileSync(tmp, bin);
  if (process.platform !== 'win32') chmodSync(tmp, 0o755);
  rmSync(target, { force: true });
  renameSync(tmp, target);
  console.log(`fetch-relate: ${relative(root, target)} ready (${(bin.length / 1e6).toFixed(1)} MB, sha256 ${got})`);
} catch (e) {
  console.error(`fetch-relate: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
