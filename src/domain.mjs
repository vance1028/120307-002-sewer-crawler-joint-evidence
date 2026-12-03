// 纯领域逻辑：管段坐标、设备运动定位、证据覆盖、出入口占用、修复与归位。
// 不涉及 HTTP，全部以合成资料为输入，便于单元测试。

// ---------- 管段与坐标 ----------
// 坐标沿 A 口（chainage 0）向另一口递增；接缝为坐标点，衬板单元为两口/接缝之间的区间。
export function buildSection(section) {
  const joints = [...section.joints].sort((a, b) => a.at - b.at);
  const jointAt = new Map(joints.map((j) => [j.id, j.at]));
  const units = [];
  let cursor = 0;
  let panelIndex = 0;
  for (const joint of joints) {
    if (joint.at > cursor) units.push({ id: `P${panelIndex}`, kind: 'panel', from: cursor, to: joint.at });
    panelIndex += 1;
    units.push({ id: joint.id, kind: 'joint', at: joint.at });
    cursor = joint.at;
  }
  if (section.length > cursor) units.push({ id: `P${panelIndex}`, kind: 'panel', from: cursor, to: section.length });

  function unitAt(chainage) {
    const hit = joints.find((j) => j.at === chainage);
    if (hit) return hit.id;
    const panel = units.find((u) => u.kind === 'panel' && chainage >= u.from && chainage < u.to);
    return panel ? panel.id : null;
  }
  return { id: section.id, ends: section.ends, length: section.length, joints, jointAt, units, unitAt };
}

// ---------- 设备运动观测定位 ----------
// 旧车：轮转为累计里程，打滑时只能给不确定窗口，永远不得借新车反向距离换算坐标。
// 新车：认到管节标签（landmark 或 found-joint）后，按实际朝向给固定坐标。
export function buildMotionLedger(section, crawlerRows, tags = []) {
  const tagFix = new Map();
  for (const tag of tags) {
    if (tag.kind === 'found-joint') tagFix.set(tag.obs, tag.joint);
  }
  const boots = new Map();
  for (const row of crawlerRows) {
    if (!boots.has(row.boot)) boots.set(row.boot, []);
    boots.get(row.boot).push(row);
  }
  const placements = new Map();
  for (const [bootId, rows] of boots) {
    const head = rows[0];
    const landmarkRow = rows.find((r) => r.landmark);
    const taggedRow = rows.find((r) => tagFix.has(r.id));
    const canFix = head.unit === 'new' && (landmarkRow || taggedRow);
    if (canFix) {
      const fixRow = landmarkRow ?? taggedRow;
      const fixJoint = landmarkRow ? landmarkRow.landmark : tagFix.get(taggedRow.id);
      const gradient = directionGradient(fixRow.direction, section.ends);
      for (const row of rows) {
        if (gradient === 0 && row.id !== fixRow.id) {
          placements.set(row.id, uncertain(row));
          continue;
        }
        const chainage = section.jointAt.get(fixJoint) + gradient * (row.odometer - fixRow.odometer);
        placements.set(row.id, {
          kind: 'fixed',
          chainage,
          unit: row.unit,
          boot: row.boot,
          end: row.end,
          direction: fixRow.direction,
          via: landmarkRow ? 'landmark' : 'tag',
        });
      }
    } else {
      // 旧车（或无标签的新车）：只保留轮次与出入口，坐标不确定。
      for (const row of rows) placements.set(row.id, uncertain(row));
    }
  }
  return placements;
}

function directionGradient(direction, ends) {
  if (!direction) return 0;
  const target = direction.replace(/^towards-/, '');
  if (target === ends[0]) return -1; // 朝链距零点
  if (target === ends[1]) return 1;
  return 0;
}

function uncertain(row) {
  return {
    kind: 'uncertain',
    unit: row.unit,
    boot: row.boot,
    end: row.end,
    wheelOdometer: row.odometer,
    reason: row.slip ? 'wheel-slip' : 'no-landmark',
  };
}

// ---------- 图块证据台账 ----------
export function buildEvidenceLedger(section, frames, motion, tags = []) {
  const relocations = tags.filter((t) => t.kind === 'relocated');
  const surfaces = new Set();
  for (const frame of frames) {
    for (const s of [...frame.visible, ...frame.blocked]) surfaces.add(s);
  }
  const frameInfo = new Map();
  const coverage = new Map(); // unit|surface -> frameId[]
  const unplaced = [];
  const seenByBoot = new Map();

  for (const frame of frames) {
    const base = motion.get(frame.obs) ?? { kind: 'unknown', boot: frame.obs, end: null, unit: null };
    const relocation = relocations.find((t) => t.source === frame.id) ?? null;
    let placement = base;
    if (relocation) {
      // 现场追加物证确认归属：允许把旧车图块锚到实际接缝，但不改变历史施工事件。
      placement = {
        kind: 'anchored',
        unit: base.unit,
        boot: base.boot,
        end: base.end,
        viaTag: relocation.id,
        jointId: relocation.joint,
      };
    }

    // 同轮（同 boot）旧车图块去重：打滑使真实窗口互相重叠，同样的可见表面即重复帧。
    let duplicateOf = null;
    if (!relocation && placement.kind === 'uncertain') {
      const prior = seenByBoot.get(placement.boot) ?? [];
      const dup = prior.find((p) => sameSet(p.visible, frame.visible));
      if (dup) duplicateOf = dup.frame.id;
    }
    if (!seenByBoot.has(placement.boot)) seenByBoot.set(placement.boot, []);
    seenByBoot.get(placement.boot).push({ frame, visible: [...frame.visible], placement });

    const info = {
      id: frame.id,
      obs: frame.obs,
      visible: [...frame.visible],
      blocked: [...frame.blocked],
      placement,
      duplicateOf,
      relocation: relocation ? { tag: relocation.id, from: relocation.from, to: relocation.joint, at: relocation.at } : null,
    };
    frameInfo.set(frame.id, info);

    if (!duplicateOf) {
      const unitId = placementUnit(section, placement);
      if (unitId) {
        for (const surface of frame.visible) {
          const key = `${unitId}|${surface}`;
          if (!coverage.has(key)) coverage.set(key, []);
          coverage.get(key).push(frame.id);
        }
      } else {
        unplaced.push(frame.id); // 不确定位置的证据不能计入任何接缝/衬板覆盖
      }
    }
  }

  return { frameInfo, coverage, unplaced, surfaces: [...surfaces] };
}

function placementUnit(section, placement) {
  if (placement.kind === 'fixed') return section.unitAt(placement.chainage);
  if (placement.kind === 'anchored') return placement.jointId;
  return null;
}

function sameSet(a, b) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

export function isCovered(ledger, unitId, surface) {
  return coverageFrames(ledger, unitId, surface).length > 0;
}

export function coverageFrames(ledger, unitId, surface) {
  return ledger.coverage.get(`${unitId}|${surface}`) ?? [];
}

// 区分上游/下游两帧：同一表面、相邻接缝、还是无法判定。
// 只有双方都定位（标签/现场锚定）到同一接缝且共享表面，才能判同一表面；
// 单靠里程接近不得合并。
export function matchViews(frameIdA, frameIdB, section, ledger) {
  const a = ledger.frameInfo.get(frameIdA);
  const b = ledger.frameInfo.get(frameIdB);
  if (!a || !b) return { verdict: 'indeterminate', reason: '图块不存在' };
  const unitA = placementUnit(section, a.placement);
  const unitB = placementUnit(section, b.placement);
  const shared = a.visible.filter((s) => b.visible.includes(s));
  if (unitA && unitB) {
    if (unitA === unitB) return { verdict: shared.length ? 'same-surface' : 'no-shared-surface', unit: unitA, surfaces: shared };
    return { verdict: 'adjacent-joints', units: [unitA, unitB] };
  }
  return { verdict: 'indeterminate', reason: '存在未定位图块，且无标签或现场物证关联' };
}

// 整段均已查：每个接缝/衬板单元 × 每个表面都有非重复、已定位证据。
export function coverageGaps(section, ledger) {
  const gaps = [];
  for (const unit of section.units) {
    for (const surface of ledger.surfaces) {
      if (!isCovered(ledger, unit.id, surface)) gaps.push({ unit: unit.id, kind: unit.kind, surface });
    }
  }
  return gaps;
}

export function jointGaps(section, ledger, jointId) {
  return [...ledger.surfaces]
    .filter((surface) => !isCovered(ledger, jointId, surface))
    .map((surface) => ({ unit: jointId, kind: 'joint', surface }));
}

// ---------- 出入口占用 ----------
// return-command 只是中心命令，不释放井口；kind=out 才是实物退出。
export function buildOccupancy(crawlerRows, accessRows) {
  const ends = new Set([...crawlerRows.map((r) => r.end), ...accessRows.map((a) => a.end)]);
  const freeAt = new Map();
  for (const end of ends) {
    const outs = accessRows.filter((a) => a.end === end && a.kind === 'out');
    if (outs.length) freeAt.set(end, Math.max(...outs.map((a) => a.at)));
  }
  return {
    ends: [...ends],
    freeAt: Object.fromEntries(freeAt),
    canEnter(end, at) {
      if (!ends.has(end)) return { allowed: true, reason: '该井口无占用记录' };
      const release = freeAt.get(end);
      if (release === undefined) return { allowed: false, reason: '设备仍在井内，尚无实物退出记录', releaseAt: null };
      if (at < release) return { allowed: false, reason: '返回命令不等于实物退出，井口仍被占用', releaseAt: release };
      return { allowed: true, releaseAt: release };
    },
  };
}

// ---------- 独立复核联系 ----------
// usable 只对独立复核车（new）、同一出入口、且图块确有可见范围时有效。
export function evaluateContacts(contactRows, ledger, motion) {
  return contactRows
    .filter((c) => c.usable && c.unit === 'new')
    .map((c) => {
      const frames = [...ledger.frameInfo.values()].filter((f) => {
        if (f.duplicateOf || f.visible.length === 0) return false;
        const m = motion.get(f.obs);
        return m && m.end === c.end;
      });
      return { id: c.id, end: c.end, at: c.at, valid: frames.length > 0, frames: frames.map((f) => f.id) };
    });
}

// ---------- 修复事件与缺陷归位 ----------
// started 是实际开工事实， append-only，接缝归属永不被后来的匹配改写。
export function buildRepairLedger(repairRows, tags) {
  const events = repairRows.map((r) => ({ ...r, status: 'started', immutable: true }));
  const relocationHistory = tags
    .filter((t) => t.kind === 'relocated')
    .sort((a, b) => a.at - b.at)
    .map((t) => ({ tag: t.id, source: t.source, from: t.from, to: t.joint, at: t.at }));
  const findingJoint = new Map();
  for (const history of relocationHistory) findingJoint.set(history.source, history.to);
  return {
    events,
    relocationHistory,
    currentJointOf(frameId, fallback = null) {
      return findingJoint.get(frameId) ?? fallback;
    },
  };
}
