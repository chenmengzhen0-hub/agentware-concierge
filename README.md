# Agentware Shopping Concierge · Step 1
要求 Node.js 22+；默认只访问 `mock.shop`。
`npm install` 安装依赖。
`npm run demo` 跑完整 mock.shop 主链。
`npm test` 跑完全离线测试。
`npm run test:live` 跑真实 mock.shop 整单。
`npm run demo -- --slow 1500` 以慢速演示急停。
另一个终端运行 `npm run stop`；仅人可运行 `npm run unlock`。
`npm run status` 查看最近步骤、工具、决策和累计花费。
