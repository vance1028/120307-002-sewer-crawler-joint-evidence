import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { InspectionHub } from '../src/hub.mjs';

const load = async (name) => JSON.parse(await readFile(fileURLToPath(new URL(`fixtures/${name}.json`, import.meta.url)), 'utf8'));
const north = await load('north');
const south = await load('south');

function newHub() {
  const hub = new InspectionHub();
  hub.registerSite('north', null);
  hub.registerSite('south', null);
  hub.ingestSnapshot('north', north);
  hub.ingestSnapshot('south', south);
  return hub;
}

test('检测员可发起新作业，站点与管段互相隔离', () => {
  const hub = newHub();
  const job = hub.startJob('north', 'S', { inspector: '甲', note: '雨污管双向爬检' });
  assert.match(job.jobId, /^job-north-S-/);
  assert.equal(job.stage, 'open');
  assert.throws(() => hub.startJob('east', 'S'), /未登记/);
  const statusNorth = hub.status('north', 'S');
  const statusSouth = hub.status('south', 'T');
  assert.ok(statusNorth.gaps.length > 0);
  assert.deepEqual(statusSouth.gaps, []);
  assert.notDeepEqual(statusNorth.repairEvents, statusSouth.repairEvents);
});

test('补拍遵守现场占用：返回命令后仍拒，实物 out 后受理', async () => {
  const hub = newHub();
  const blocked = await hub.requestReshoot('north', 'S', { end: 'A', at: 20, joint: 'J1', surfaces: ['lower'] });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, '返回命令不等于实物退出，井口仍被占用');
  assert.equal(blocked.orderId, null);
  const allowed = await hub.requestReshoot('north', 'S', { end: 'A', at: 23, joint: 'J1', surfaces: ['lower'], reason: '水线遮挡补查' });
  assert.equal(allowed.accepted, true);
  assert.equal(allowed.releaseAt, 22);
  assert.equal(allowed.receipt.businessApplied, false, '202 收讫不代表现场已执行');
});

test('修复点交接要求可复核证据；已开工接缝不因归位移动', async () => {
  const hub = newHub();
  // f3 来自迟到的打滑旧车 v3，无标签无现场锚定：不能凭它直接发修复单。
  await assert.rejects(() => hub.issueRepair('north', 'S', { joint: 'J1', sourceFrame: 'f3', surfaces: ['lower'] }), /未定位/);
  // f1 虽为旧车帧，但现场物证已把它归位到 J2：按 J1 发单被拒。
  await assert.rejects(() => hub.issueRepair('north', 'S', { joint: 'J1', sourceFrame: 'f1', surfaces: ['upper'] }), /不能指到 J1/);
  // f2 是新车标签定位到 J2 的全表面证据，可发单。
  const order = await hub.issueRepair('north', 'S', { joint: 'J2', sourceFrame: 'f2', surfaces: ['upper', 'lower'], note: '衬板更换' });
  assert.equal(order.frozenJoint, 'J2');
  assert.equal(order.status, 'issued');
  // 历史开工事件保持在 J1，即使后来 tn 类物证把图块归到别处。
  const status = hub.status('north', 'S');
  assert.deepEqual(status.repairEvents, [{ ...north.repairs[0], status: 'started', immutable: true }]);
  assert.deepEqual(status.relocationHistory, [{ tag: 'on2', source: 'f1', from: 'J1', to: 'J2', at: 24 }]);
});

test('归位后的证据以实际接缝为准，补拍与验收依据指向可复核接缝', async () => {
  const hub = newHub();
  // south 的 g3 已由 tn3 从 K1 纠正到 K2：按 K2 发单合法，按 K1 发单被拒。
  await assert.rejects(() => hub.issueRepair('south', 'T', { joint: 'K1', sourceFrame: 'g3', surfaces: ['upper'] }), /不能指到 K1/);
  const order = await hub.issueRepair('south', 'T', { joint: 'K2', sourceFrame: 'g3', surfaces: ['upper', 'lower'] });
  assert.equal(order.joint, 'K2');
  // 回验前没有补拍单，先拒。
  const before = hub.acceptRepair('south', 'T', order.orderId);
  assert.equal(before.accepted, false);
  assert.ok(before.reasons.some((r) => r.includes('补拍')));
  // 实物退出后从 D 口回验补拍，再验收通过，依据挂在 K2 与独立复核联系 cc1 上。
  const reshoot = await hub.requestReshoot('south', 'T', { end: 'D', at: 31, joint: 'K2', surfaces: ['upper', 'lower'] });
  assert.equal(reshoot.accepted, true);
  const accepted = hub.acceptRepair('south', 'T', order.orderId);
  assert.deepEqual(accepted, { accepted: true, repairOrderId: order.orderId, joint: 'K2', contact: 'cc1' });
});

test('交付判定：joint 请求可独立先修，whole-section 未全覆盖时保持挂起', () => {
  const hub = newHub();
  const northEval = hub.evaluate('north', 'S');
  const j1 = northEval.results.find((r) => r.request === 'q1');
  assert.equal(j1.deliverable, true);
  assert.equal(j1.independentRepairAllowed, true);
  assert.equal(j1.corroboration.contact, 'c1');
  const whole = northEval.results.find((r) => r.request === 'q2');
  assert.equal(whole.deliverable, false);
  assert.ok(whole.gaps.length > 0);
  assert.match(whole.note, /等确有覆盖/);

  const southEval = hub.evaluate('south', 'T');
  assert.equal(southEval.results.find((r) => r.request === 'q4').deliverable, true);
});

test('迟到旧车图块不被新车反向距离覆盖；同轮重复帧挂重复账', () => {
  const hub = newHub();
  const southStatus = hub.status('south', 'T');
  assert.deepEqual(southStatus.duplicates, [{ frame: 'g2', duplicateOf: 'g1' }]);
  assert.ok(southStatus.unplacedFrames.includes('g4'));
  // north 的 v3 未产生新图块，台账里没有它的覆盖贡献。
  const northStatus = hub.status('north', 'S');
  assert.ok(northStatus.duplicates.length === 0);
});

test('上游/下游视图匹配只在双方均定位时给结论', () => {
  const hub = newHub();
  // f3 是迟到打滑旧车的未定位帧，不得与新车 f2 合并。
  assert.equal(hub.match('north', 'S', 'f3', 'f2').verdict, 'indeterminate');
  // f1 经现场物证锚到 J2，与新车 f2 同接缝同表面，判同一表面。
  assert.deepEqual(hub.match('north', 'S', 'f1', 'f2'), { verdict: 'same-surface', unit: 'J2', surfaces: ['upper'] });
  assert.deepEqual(hub.match('south', 'T', 'g3', 'g5'), {
    verdict: 'same-surface',
    unit: 'K2',
    surfaces: ['upper', 'lower'],
  });
  assert.equal(hub.match('south', 'T', 'g7', 'g5').verdict, 'adjacent-joints');
});
