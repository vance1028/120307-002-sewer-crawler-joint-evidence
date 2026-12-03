# 老旧雨污管道的双向爬检与缺陷复核

## 现场口径

sections 给井口相对方向及管节 ID。crawler 的 odometer 是设备累计，landmark 与 direction 为已认现场读头。frames 的 sector 是被遮或确实拍到的表面。access 的 out 是实物出入口释放，repairs 的 started 是实际开工。

pipe 补拍可按接缝和表面范围单独办理。contact 的 usable 只对独立复核车同一出入口与一段可见范围有效，tags 来件能纠正一次缺陷归属，但不宣称改变原施工事件。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。

## 中心侧（本地检测接入与修复交接）

中心不处理实际视频，只消费合成片号（frames[].id）与设备运动观测（crawler/tags），并把每个现场终端视为独立站点：另一组井口、修复单与观测在各自站点内闭环，站点间不串号。

    src/domain.mjs   纯领域规则：坐标、运动定位、证据台账、占用、复核联系、修复归位
    src/protocol.mjs 本地协议客户端：分页拉取 /observations、202 收讫 /receipt
    src/hub.mjs      办理工作流：新作业、补拍、修复单、回验、交付判定
    tools/hub-cli.mjs 命令行入口（可接 HTTP 终端，也可直接读资料文件）

### 规则如何落到代码

- **轮次里程不可信、标签才可定向**：`buildMotionLedger` 对旧车（含打滑）只产出 `uncertain` 定位与同轮 boot 标识；新车认到 landmark 或 found-joint 标签后，按实际朝向（以管段两端解析，不写死 A/B）固定 chainage。旧车坐标永不被新车反向距离换算。
- **遮住不等于看过**：frame 的 `blocked` 表面不计入覆盖，只有 `visible` 且已定位、非重复的图块进入 `coverage` 台账。抵达口记录本身不产生任何覆盖。
- **同轮重复与迟到图块**：同 boot 旧车图块若可见表面集合相同，记 `duplicateOf`；迟到但表面不同的帧保留为独立证据，未定位时挂 `unplaced`，不能借新车里程落位。
- **同一表面还是相邻接缝**：`matchViews` 仅在双方都定位到同一接缝且共享表面时判 `same-surface`；定位到不同单元判 `adjacent-joints`；任一方未定位且无标签/物证关联时判 `indeterminate`。
- **现场占用**：`buildOccupancy` 只认 `kind=out` 为释放；return-command 之后、实物 out 之前的补拍请求一律拒绝。
- **接力**：旧车抽出后新车从另一端进入，其标签定位证据与旧车证据并入同一覆盖台账；未覆盖缺口由 `coverageGaps` 持续跟踪。
- **接缝级可先修、整段交付等覆盖**：`evaluate` 对 joint 请求在该接缝全表面有据时放行独立维修；whole-section 请求只要存在缺口即挂起。
- **施工位置不被匹配移动**：repairs 的 started 事件 append-only 且 `immutable`；relocated 标签只更新后续补拍、重派、验收所依据的当前接缝，历史开工原样保留。
- **独立复核联系**：`usable` 且 unit 为 new、同出入口、且关联到确有可见范围的图块才算有效联系，回验时必须存在。

## CLI 示例

    # 接本地终端（先 node tools/local-site.mjs test/fixtures/north.json 8121）
    node tools/hub-cli.mjs evaluate --site north --base http://127.0.0.1:8121
    node tools/hub-cli.mjs reshoot  --site north --base http://127.0.0.1:8121 --end A --at 23 --joint J1 --surfaces lower
    node tools/hub-cli.mjs repair   --site north --base http://127.0.0.1:8121 --joint J2 --frame f2 --surfaces upper,lower
    node tools/hub-cli.mjs accept   --site north --base http://127.0.0.1:8121 --order ro-north-1

    # 不用终端时直接读资料文件
    node tools/hub-cli.mjs status   --site south --file test/fixtures/south.json
    node tools/hub-cli.mjs match    --site south --file test/fixtures/south.json --a g7 --b g5

## 测试

    npm test

- `test/domain.test.mjs`：打滑定位、遮挡覆盖、同轮判重、标签定向、视图匹配、占用、归位与交付。
- `test/hub.test.mjs`：多站点隔离、补拍占用拦截、修复单证据门槛、回验闭环、请求交付判定。
- `test/protocol.test.mjs`：真实启动两个不同端口的本地终端，验证分页重读、202 收讫与业务进度分离、两站点各自闭环。
