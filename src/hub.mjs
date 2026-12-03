// 中心办理层：多井口站点接入、作业/补拍/修复/回验工作流、交付判定。
// 每个站点对应一套独立资料（另一组井口、修复单与观测），互不串号。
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
} from './domain.mjs';

const STREAMS = ['sections', 'crawler', 'frames', 'access', 'repairs', 'requests', 'tags', 'contact'];

export class InspectionHub {
  constructor() {
    this.sites = new Map();
    this.receipts = []; // 传输收讫台账，与业务进度分离
    this.jobs = new Map();
    this.reshootOrders = [];
    this.repairOrders = [];
  }

  registerSite(siteId, client) {
    if (this.sites.has(siteId)) throw new Error(`站点 ${siteId} 已登记`);
    this.sites.set(siteId, { siteId, client, contexts: new Map() });
    return { siteId, registered: true };
  }

  ingestSnapshot(siteId, snapshot) {
    const site = this.#site(siteId);
    for (const stream of STREAMS) {
      if (snapshot[stream] !== undefined && !Array.isArray(snapshot[stream])) {
        throw new Error(`资料流 ${stream} 必须是数组`);
      }
    }
    const data = Object.fromEntries(STREAMS.map((s) => [s, snapshot[s] ?? []]));
    const contexts = new Map();
    for (const section of data.sections) {
      const model = buildSection(section);
      const motion = buildMotionLedger(model, data.crawler, data.tags);
      const ledger = buildEvidenceLedger(model, data.frames, motion, data.tags);
      const occupancy = buildOccupancy(data.crawler, data.access);
      const contacts = evaluateContacts(data.contact, ledger, motion);
      const repairs = buildRepairLedger(data.repairs, data.tags);
      contexts.set(section.id, {
        sectionId: section.id,
        model,
        motion,
        ledger,
        occupancy,
        contacts,
        repairs,
        requests: data.requests,
      });
    }
    site.contexts = contexts;
    site.snapshot = data;
    return [...contexts.keys()].map((sectionId) => this.status(siteId, sectionId));
  }

  async ingestFromClient(siteId) {
    const site = this.#site(siteId);
    if (!site.client) throw new Error(`站点 ${siteId} 没有可接入的终端客户端`);
    const snapshot = await site.client.pullSnapshot();
    return this.ingestSnapshot(siteId, snapshot);
  }

  // 检测员发起新作业。
  startJob(siteId, sectionId, { inspector, note } = {}) {
    this.#context(siteId, sectionId);
    const jobId = `job-${siteId}-${sectionId}-${this.jobs.size + 1}`;
    const job = { jobId, siteId, sectionId, inspector: inspector ?? null, note: note ?? null, stage: 'open', openedAt: null };
    this.jobs.set(jobId, job);
    return job;
  }

  // 补拍：先查现场占用（实物 out 才释放），再通过本地协议下发，收讫不等于执行。
  async requestReshoot(siteId, sectionId, { end, at, joint = null, surfaces = [], reason }) {
    const ctx = this.#context(siteId, sectionId);
    const gate = ctx.occupancy.canEnter(end, at);
    if (!gate.allowed) {
      return { accepted: false, ...gate, orderId: null };
    }
    const orderId = `rs-${siteId}-${this.reshootOrders.length + 1}`;
    const order = { orderId, siteId, sectionId, end, at, joint, surfaces: [...surfaces], reason: reason ?? null };
    this.reshootOrders.push(order);
    const receipt = await this.#ack(siteId, orderId, { type: 'reshoot', ...order });
    return { accepted: true, orderId, ...gate, receipt };
  }

  // 给养护员发修复点：必须有该接缝的定位证据；已开工的历史事件原样保留。
  async issueRepair(siteId, sectionId, { joint, sourceFrame, surfaces = [], note }) {
    const ctx = this.#context(siteId, sectionId);
    const evidence = ctx.ledger.frameInfo.get(sourceFrame);
    if (!evidence) throw new Error(`图块 ${sourceFrame} 不存在`);
    const frameJoint = this.#frameJoint(ctx, sourceFrame);
    if (frameJoint !== joint) throw new Error(`图块 ${sourceFrame} 当前归属为 ${frameJoint ?? '未定位'}，不能指到 ${joint}`);
    const covered = surfaces.some((s) => isCovered(ctx.ledger, joint, s));
    if (!covered) throw new Error(`接缝 ${joint} 没有可复核的已定位表面证据，不能发修复单`);
    const orderId = `ro-${siteId}-${this.repairOrders.length + 1}`;
    const order = {
      orderId,
      siteId,
      sectionId,
      joint,
      sourceFrame,
      surfaces: [...surfaces],
      note: note ?? null,
      status: 'issued',
      frozenJoint: joint,
    };
    this.repairOrders.push(order);
    const receipt = await this.#ack(siteId, orderId, { type: 'repair-order', ...order });
    return { ...order, receipt };
  }

  // 回验：需有补拍单、接缝全表面新证据、且独立复核车同口联系有效。
  acceptRepair(siteId, sectionId, repairOrderId) {
    const ctx = this.#context(siteId, sectionId);
    const order = this.repairOrders.find((o) => o.orderId === repairOrderId && o.siteId === siteId);
    if (!order) throw new Error(`修复单 ${repairOrderId} 不存在`);
    const reshot = this.reshootOrders.some(
      (r) => r.siteId === siteId && r.sectionId === sectionId && r.joint === order.joint,
    );
    const gaps = jointGaps(ctx.model, ctx.ledger, order.joint);
    // 独立复核联系：独立复核车在本管段任一出入口、且关联图块确有可见范围。
    const contact = ctx.contacts.find((c) => c.valid);
    const reasons = [];
    if (!reshot) reasons.push('没有针对该接缝的补拍/回验派遣');
    if (gaps.length) reasons.push(`接缝仍有未覆盖表面：${gaps.map((g) => g.surface).join(',')}`);
    if (!contact) reasons.push('缺少独立复核车同一出入口的有效联系');
    if (reasons.length) return { accepted: false, repairOrderId, reasons };
    order.status = 'accepted';
    return { accepted: true, repairOrderId, joint: order.joint, contact: contact.id };
  }

  // 交付判定：joint 可独立先修；whole-section 必须确有全覆盖。
  evaluate(siteId, sectionId) {
    const ctx = this.#context(siteId, sectionId);
    const results = ctx.requests.map((req) => {
      if (req.needs === 'joint') {
        const gaps = jointGaps(ctx.model, ctx.ledger, req.joint);
        const contact = ctx.contacts.find((c) => c.valid);
        return {
          request: req.id,
          needs: 'joint',
          joint: req.joint,
          deliverable: gaps.length === 0,
          independentRepairAllowed: gaps.length === 0,
          gaps,
          corroboration: contact ? { contact: contact.id, frames: contact.frames } : null,
        };
      }
      const gaps = coverageGaps(ctx.model, ctx.ledger);
      return {
        request: req.id,
        needs: 'whole-section',
        section: sectionId,
        deliverable: gaps.length === 0,
        gaps,
        note: gaps.length ? '整段均已查的交付必须等确有覆盖，可先就已确认接缝独立维修' : null,
      };
    });
    return { siteId, sectionId, results };
  }

  match(siteId, sectionId, frameIdA, frameIdB) {
    const ctx = this.#context(siteId, sectionId);
    return matchViews(frameIdA, frameIdB, ctx.model, ctx.ledger);
  }

  status(siteId, sectionId) {
    const ctx = this.#context(siteId, sectionId);
    return {
      siteId,
      sectionId,
      unplacedFrames: ctx.ledger.unplaced,
      duplicates: [...ctx.ledger.frameInfo.values()].filter((f) => f.duplicateOf).map((f) => ({ frame: f.id, duplicateOf: f.duplicateOf })),
      gaps: coverageGaps(ctx.model, ctx.ledger),
      contacts: ctx.contacts,
      repairEvents: ctx.repairs.events,
      relocationHistory: ctx.repairs.relocationHistory,
      reshootOrders: this.reshootOrders.filter((r) => r.siteId === siteId),
      repairOrders: this.repairOrders.filter((r) => r.siteId === siteId),
      occupancyFreeAt: ctx.occupancy.freeAt,
    };
  }

  #frameJoint(ctx, frameId) {
    const info = ctx.ledger.frameInfo.get(frameId);
    if (info.relocation) return info.relocation.to;
    const p = info.placement;
    if (p.kind === 'fixed') return ctx.model.unitAt(p.chainage);
    if (p.kind === 'anchored') return p.jointId;
    return null;
  }

  async #ack(siteId, localId, payload) {
    const site = this.#site(siteId);
    if (!site.client) return { id: localId, kind: 'received', acknowledged: true, businessApplied: false, transport: 'in-memory' };
    const receipt = await site.client.postReceipt(localId, payload);
    this.receipts.push({ siteId, localId, payload, receipt });
    return receipt;
  }

  #site(siteId) {
    const site = this.sites.get(siteId);
    if (!site) throw new Error(`站点 ${siteId} 未登记`);
    return site;
  }

  #context(siteId, sectionId) {
    const site = this.#site(siteId);
    const ctx = site.contexts.get(sectionId);
    if (!ctx) throw new Error(`站点 ${siteId} 管段 ${sectionId} 尚未接入`);
    return ctx;
  }
}
