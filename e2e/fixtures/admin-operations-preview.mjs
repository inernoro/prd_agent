// 只给隔离验收的静态产物提供同源 SSE，不连接开发代理或真实控制面。
// route.fulfill 会立刻结束响应，导致 WebKit 在导航离开时仍尝试重连。
export default {
  plugins: [{
    name: "admin-operations-event-stream",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" || req.url.split("?")[0] !== "/api/cds-events") return next();
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
        });
        const heartbeat = () => {
          const data = { ts: new Date().toISOString(), data: {} };
          res.write(`event: heartbeat\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const timer = setInterval(heartbeat, 10_000);
        res.once("close", () => clearInterval(timer));
        heartbeat();
      });
    },
  }],
};
