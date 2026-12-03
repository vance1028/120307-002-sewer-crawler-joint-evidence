import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildSection,
  buildMotionLedger,
  buildEvidenceLedger,
  buildOccupancy,
  buildRepairLedger,
  evaluateContacts,
  coverageGaps,
  jointGaps,
  isCovered,
  matchViews,
} from '../src/domain.mjs';

const load = async (name) => JSON.parse(await readFile(fileURLToPath(new URL(`fixtures/${name}.json`, import.meta.url)), 'utf8'));
const north = await load('north');
const south = await load('south');

function build(snapshot) {
  const model = buildSection(snapshot.sections[0]);
  const motion = buildMotionLedger(model, snapshot.crawler, snapshot.tags);
  const ledger = buildEvidenceLedger(model, snapshot.frames, motion, snapshot.tags);
  return { model, motion, ledger };
}

test('旧车打滑：轮次里程只能得到不确定定位，不得借新车反向距离换算', () => {
  const { model, motion } = build(north);
  assert.equal(motion.get('v1').kind, 'uncertain');
  assert.equal(motion.get('v1').reason, 'wheel-slip');
  assert.equal(motion.get('v3').kind, 'uncertain');
  const v2 = motion.get('v2');
  assert.equal(v2.kind, 'fixed');
  assert.equal(v2.chainage, model.jointAt.get('J2'));
  assert.equal(v2.via, 'landmark');
});

test('被水线遮住的表面不算看过；接缝级可独立维修，整段交付必须等确有覆盖', () => {
  const { model, ledger } = build(north);
  assert.equal(isCovered(ledger, 'J2', 'upper'), true);
  assert.equal(isCovered(ledger, 'J2', 'lower'), true);
  assert.deepEqual(jointGaps(model, ledger, 'J2'), []);
  assert.equal(isCovered(ledger, 'J1', 'upper'), false);
  const gaps = coverageGaps(model, ledger);
  assert.ok(gaps.some((g) => g.unit === 'J1' && g.surface === 'lower'));
  assert.ok(gaps.length > 0, 'north 整段不满足均已查');
});

test('同轮旧车图块按可见表面判重，迟到但只重复的帧不增加覆盖', () => {
  const { ledger } = build(south);
  const g2 = ledger.frameInfo.get('g2');
  assert.equal(g2.duplicateOf, 'g1');
  const g1 = ledger.frameInfo.get('g1');
  assert.equal(g1.duplicateOf, null);
  const g4 = ledger.frameInfo.get('g4');
  assert.equal(g4.duplicateOf, null, '迟到但表面不同，不算重复');
  assert.ok(ledger.unplaced.includes('g4'), '未定位的迟到图块只能挂账，不能计入接缝覆盖');
});

test('新车按标签实际朝向固定坐标；来自两端的同接缝同表面判同一表面', () => {
  const { model, motion, ledger } = build(south);
  const w7 = motion.get('w7');
  assert.equal(w7.kind, 'fixed');
  assert.equal(w7.chainage, 35); // 25 + (-1)*(2-12)
  assert.equal(model.unitAt(w7.chainage), 'P2');
  assert.ok(isCovered(ledger, 'P0', 'upper') && isCovered(ledger, 'P0', 'lower'));
  // g3 经现场物证从 K1 锚到 K2，与新车 g5 指向同一接缝同一表面。
  assert.deepEqual(matchViews('g3', 'g5', model, ledger), {
    verdict: 'same-surface',
    unit: 'K2',
    surfaces: ['upper', 'lower'],
  });
  // g7 在 P2、g5 在 K2：相邻单元而不是同一表面。
  assert.equal(matchViews('g7', 'g5', model, ledger).verdict, 'adjacent-joints');
  // 未定位图块不得凭里程近似合并。
  assert.equal(matchViews('g4', 'g5', model, ledger).verdict, 'indeterminate');
});

test('追加物证可纠正一次缺陷归属，但不改变已发生的施工事件', () => {
  const { model, ledger } = build(south);
  const g3 = ledger.frameInfo.get('g3');
  assert.equal(g3.relocation.from, 'K1');
  assert.equal(g3.relocation.to, 'K2');
  const repairs = buildRepairLedger(south.repairs, south.tags);
  assert.deepEqual(repairs.events, [{ ...south.repairs[0], status: 'started', immutable: true }]);
  assert.equal(repairs.currentJointOf('g3'), 'K2');
  assert.equal(repairs.currentJointOf('g3', south.repairs[0].joint), 'K2');
  assert.deepEqual(repairs.relocationHistory[0], { tag: 'tn3', source: 'g3', from: 'K1', to: 'K2', at: 26 });
});

test('实物出入口占用：返回命令不释放井口，out 之后才可再派', () => {
  const occ = buildOccupancy(north.crawler, north.access);
  assert.deepEqual(occ.canEnter('A', 20), {
    allowed: false,
    reason: '返回命令不等于实物退出，井口仍被占用',
    releaseAt: 22,
  });
  assert.equal(occ.canEnter('A', 22).allowed, true);
  // 无任何 out 记录的井口始终视为占用。
  const never = buildOccupancy([{ end: 'X' }], [{ end: 'X', kind: 'return-command', at: 1 }]);
  assert.equal(never.canEnter('X', 9).allowed, false);
});

test('独立复核联系仅对同口、独立复核车且确有可见范围有效', () => {
  const { ledger, motion } = build(north);
  const contacts = evaluateContacts(north.contact, ledger, motion);
  assert.deepEqual(contacts, [{ id: 'c1', end: 'B', at: 18, valid: true, frames: ['f2'] }]);
  const unusable = evaluateContacts([{ id: 'x', end: 'B', unit: 'old', usable: true, at: 1 }], ledger, motion);
  assert.deepEqual(unusable, []);
});

test('south 接力覆盖后整段可交付；north 整段仍缺覆盖', () => {
  const northBuilt = build(north);
  assert.ok(coverageGaps(northBuilt.model, northBuilt.ledger).length > 0);
  const southBuilt = build(south);
  assert.deepEqual(coverageGaps(southBuilt.model, southBuilt.ledger), []);
  assert.deepEqual(jointGaps(southBuilt.model, southBuilt.ledger, 'K2'), []);
});
