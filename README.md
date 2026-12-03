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
