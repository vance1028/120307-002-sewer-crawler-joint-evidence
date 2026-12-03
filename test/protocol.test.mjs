import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LocalSiteClient } from '../src/protocol.mjs';
import { InspectionHub } from '../src/hub.mjs';

const program = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const northFile = fileURLToPath(new URL('fixtures/north.json', import.meta.url));
const southFile = fileURLToPath(new URL('fixtures/south.json', import.meta.url));

async function startTerminal(file, port) {
  const child = spawn(process.execPath, [program, file, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  const line = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端提前退出'); })]);
  const actualPort = JSON.parse(line[0]).port;
  return { child, exit, base: `http://127.0.0.1:${actualPort}` };
}

test('两个独立终端经本地协议接入：分页重读、收讫与业务分离、各自闭环', { timeout: 15000 }, async (t) => {
  const northTerminal = await startTerminal(northFile, 0);
  const southTerminal = await startTerminal(southFile, 0);
  t.after(async () => {
    northTerminal.child.kill();
    southTerminal.child.kill();
    await northTerminal.exit;
    await southTerminal.exit;
  });

  const northClient = new LocalSiteClient({ base: northTerminal.base, pageSize: 2 });
  const southClient = new LocalSiteClient({ base: southTerminal.base, pageSize: 2 });

  // 游标仅反映传输位置：同一游标重读得到相同记录。
  const first = await northClient.readPage('crawler', 0, 1);
  const again = await northClient.readPage('crawler', 0, 1);
  assert.deepEqual(first, again);
  assert.equal(first.complete, false);
  const snapshotNorth = await northClient.pullSnapshot();
  const rawNorth = JSON.parse(await readFile(northFile, 'utf8'));
  assert.deepEqual(snapshotNorth.crawler, rawNorth.crawler);

  const hub = new InspectionHub();
  hub.registerSite('north', northClient);
  hub.registerSite('south', southClient);
  await hub.ingestFromClient('north');
  await hub.ingestFromClient('south');

  // 收讫只证明字节到达：补拍被占用拦截时根本不下发；放行时回执 businessApplied=false。
  const blocked = await hub.requestReshoot('north', 'S', { end: 'A', at: 20 });
  assert.equal(blocked.accepted, false);
  const issued = await hub.issueRepair('north', 'S', { joint: 'J2', sourceFrame: 'f2', surfaces: ['upper', 'lower'] });
  assert.equal(issued.receipt.kind, 'received');
  assert.equal(issued.receipt.businessApplied, false);
  assert.equal(hub.receipts.length, 1);
  assert.equal(hub.receipts[0].payload.type, 'repair-order');

  // 另一组井口/修复单/观测独立完成同一套办理。
  const repair = await hub.issueRepair('south', 'T', { joint: 'K2', sourceFrame: 'g5', surfaces: ['upper', 'lower'] });
  await hub.requestReshoot('south', 'T', { end: 'D', at: 31, joint: 'K2', surfaces: ['upper', 'lower'] });
  const accepted = hub.acceptRepair('south', 'T', repair.orderId);
  assert.equal(accepted.accepted, true);
  assert.deepEqual(hub.evaluate('south', 'T').results.find((r) => r.needs === 'whole-section').deliverable, true);
  assert.deepEqual(hub.evaluate('north', 'S').results.find((r) => r.needs === 'whole-section').deliverable, false);

  // 站点标识不串号。
  assert.throws(() => hub.evaluate('south', 'S'), /尚未接入/);
});

test('终端协议错误原样抛出，非法游标不推进任何动作', { timeout: 10000 }, async (t) => {
  const terminal = await startTerminal(northFile, 0);
  t.after(async () => {
    terminal.child.kill();
    await terminal.exit;
  });
  const client = new LocalSiteClient({ base: terminal.base });
  await assert.rejects(() => client.readPage('crawler', -1, 1), /400/);
  await assert.rejects(() => client.readAll('unknown-stream'), /未知来件流/);
  const ok = await client.readPage('crawler', 0, 1);
  assert.equal(ok.records.length, 1);
});
