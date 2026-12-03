// 现场终端本地协议客户端：GET /observations 分页拉取；POST /receipt 仅作传输收讫。
// 游标只反映传输位置，重复读取不会推进任何设备动作。

const STREAMS = ['sections', 'crawler', 'frames', 'access', 'repairs', 'requests', 'tags', 'contact'];

export class LocalSiteClient {
  constructor({ base, fetchImpl = fetch, pageSize = 100, timeoutMs = 3000 }) {
    this.base = base.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.pageSize = pageSize;
    this.timeoutMs = timeoutMs;
  }

  async request(path, options = {}) {
    const response = await this.fetchImpl(this.base + path, {
      headers: { connection: 'close', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
      ...options,
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`终端 ${this.base} 返回 ${response.status}: ${body.error ?? '未知错误'}`);
    return body;
  }

  // 重复读取同一 cursor 必须得到相同记录。
  async readPage(stream, cursor = 0, size = this.pageSize) {
    const query = new URLSearchParams({ stream, cursor: String(cursor), size: String(size) });
    return this.request(`/observations?${query}`);
  }

  async readAll(stream) {
    if (!STREAMS.includes(stream)) throw new Error(`未知来件流 ${stream}`);
    const records = [];
    let cursor = 0;
    for (;;) {
      const page = await this.readPage(stream, cursor);
      records.push(...page.records);
      cursor = page.next;
      if (page.complete) break;
    }
    return records;
  }

  async pullSnapshot() {
    const snapshot = {};
    for (const stream of STREAMS) snapshot[stream] = await this.readAll(stream);
    return snapshot;
  }

  // 202 received 只证明字节已收到，不代表现场或业务推进。
  async postReceipt(id, payload) {
    const body = await this.request('/receipt', { method: 'POST', body: JSON.stringify({ id, payload }) });
    if (body.id !== id || body.kind !== 'received') throw new Error('回执标识不匹配');
    return { ...body, acknowledged: true, businessApplied: false };
  }
}
