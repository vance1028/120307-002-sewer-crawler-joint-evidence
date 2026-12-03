#!/usr/bin/env node
// 中心侧命令行：对接现场本地终端，办理新作业、补拍、修复交接与回验。
// 用法：
//   node tools/hub-cli.mjs <命令> --site north --base http://127.0.0.1:8011 --file test/fixtures/north.json [选项]
// 资料文件与终端地址二选一：给 --base 走 HTTP 本地协议；只给 --file 时用文件快照旧建台账。
import { readFile } from 'node:fs/promises';
import { InspectionHub } from '../src/hub.mjs';
import { LocalSiteClient } from '../src/protocol.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
const hub = new InspectionHub();

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i += 1;
      }
    } else {
      out._.push(token);
    }
  }
  return out;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function loadSite(siteId) {
  const client = args.base ? new LocalSiteClient({ base: args.base }) : null;
  hub.registerSite(siteId, client);
  if (client) await hub.ingestFromClient(siteId);
  else {
    if (!args.file) throw new Error('需要 --base 终端地址或 --file 资料文件');
    hub.ingestSnapshot(siteId, JSON.parse(await readFile(args.file, 'utf8')));
  }
  const snapshot = hub.sites.get(siteId).snapshot;
  const sectionId = args.section ?? snapshot.sections[0]?.id;
  if (!sectionId) throw new Error('资料中没有管段');
  return sectionId;
}

const siteId = args.site ?? 'site';
const sectionId = await loadSite(siteId);

switch (command) {
  case 'status':
    print(hub.status(siteId, sectionId));
    break;
  case 'start-job':
    print(hub.startJob(siteId, sectionId, { inspector: args.inspector ?? null, note: args.note ?? null }));
    break;
  case 'reshoot': {
    const result = await hub.requestReshoot(siteId, sectionId, {
      end: args.end,
      at: Number(args.at),
      joint: args.joint ?? null,
      surfaces: splitList(args.surfaces),
      reason: args.reason ?? null,
    });
    print(result);
    break;
  }
  case 'repair': {
    const order = await hub.issueRepair(siteId, sectionId, {
      joint: args.joint,
      sourceFrame: args.frame,
      surfaces: splitList(args.surfaces),
      note: args.note ?? null,
    });
    print(order);
    break;
  }
  case 'accept':
    print(hub.acceptRepair(siteId, sectionId, args.order));
    break;
  case 'evaluate':
    print(hub.evaluate(siteId, sectionId));
    break;
  case 'match':
    print(hub.match(siteId, sectionId, args.a, args.b));
    break;
  default:
    print({
      usage: [
        'status | start-job | reshoot --end E --at t [--joint J] [--surfaces upper,lower]',
        'repair --joint J --frame f --surfaces upper,lower',
        'accept --order ro-... | evaluate | match --a f1 --b f2',
      ],
    });
}

function splitList(value) {
  if (!value || value === true) return [];
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}
