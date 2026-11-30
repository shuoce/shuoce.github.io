# 导航数据 API（加固版）部署说明

## 为什么要换

现网 Worker 的写接口没有限流，且 `admin.html` 的请求走第三方代理 `proxyd.picpi.top`——**你的 ADMIN_TOKEN 每次保存都会经过这个代理**。这个版本同时解决两件事：限流 + 让管理页可以直连、绕开代理。

## 部署步骤

1. Cloudflare Dashboard → Workers & Pages → 选现有 Worker（`shuoce-navigation`）→ 编辑代码
2. 全选删除，粘贴 `worker/index.js` 全文 → Deploy
3. Settings → Variables and Secrets 确认：
   - `ADMIN_TOKEN`：**在这里重新生成一次**，32 位以上随机串（旧口令已经在代理链路上跑过，视同已泄漏）
   - `KV_KEY`：可选，默认 `navigation`，与原来 KV 中的键名一致
4. Settings → Bindings：KV 命名空间保持绑定即可，**绑定名随意**，代码会自动识别
5. 验证：
   ```sh
   curl -s -o /dev/null -w "%{http_code}\n" https://shuoce-navigation.shuoce.workers.dev/api/navigation   # 200
   curl -s -o /dev/null -w "%{http_code}\n" -X PUT https://shuoce-navigation.shuoce.workers.dev/api/admin/navigation \
     -H 'Content-Type: application/json' -d '{"categories":[]}'                                          # 401
   for i in 1 2 3 4 5 6 7 8 9 10 11; do curl -s -o /dev/null -w "%{http_code} " -X PUT \
     https://shuoce-navigation.shuoce.workers.dev/api/admin/navigation \
     -H 'Authorization: Bearer bad' -H 'Content-Type: application/json' -d '{}'; done; echo                 # 第 10 次起出现 429
   ```

## 部署后改前端（两步，去掉代理）

`admin.html` 第 1077 行附近：

```js
const API_BASE = "https://shuoce-navigation.shuoce.workers.dev";   // 原来带 proxyd.picpi.top 前缀
```

`index.html` 的 `NAVIGATION_API` 同理可改直连（Worker 已下发 CORS，只放行 `shuoce.github.io` 与 `shuoce.eu.cc`）。若国内直连不通，读接口可保留代理，**写接口必须直连**。

## 加固明细

| 项 | 做法 |
|---|---|
| 计时侧信道 | 定长比较 token，不提前 return |
| 爆破 | 同 IP 10 分钟 10 次失败 → 429 + `Retry-After`；第 3 次起逐次延迟（100ms×n，封顶 1.5s） |
| 全局写入 | 60 秒 30 次上限，防单点打穿 KV |
| 载荷校验 | 只允许 `http/https` URL、图标类名白名单正则、文本截断、分类/卡片数量上限 |
| 请求体 | 256KB 上限，先看 `Content-Length` 再限流读取 |
| CORS | 白名单来源才下发 `Access-Control-Allow-Origin` |
| 响应头 | `nosniff` / `no-referrer` / `X-Frame-Options: DENY` / `noindex` |
| 读取缓存 | 60s 边缘缓存，KV 只读一次 |

## 可选加分项

- Cloudflare → Security → WAF → Rate limiting rules：`/api/admin/*` 按 IP 每分钟 10 次
- 给 Worker 绑定自定义域名，减少 `workers.dev` 在国内的解析问题

## 部署记录（2026-11-30 已由 Minis 通过 Cloudflare API 完成）

- 账户：`32a59fa02e5cc69cf06977fdcb43807b`
- Worker：`shuoce-navigation`，路由 `/api/navigation`、`/api/admin/navigation`
- 绑定：`NAVIGATION_KV` → KV `SHUOCE_NAVIGATION`（`c4aae5c0fdac4e62a8bdcb986499c7b0`），键名 `navigation`
- `ADMIN_TOKEN` 已轮换为 40 位随机串，旧口令作废
- 实测：读取 `200`（5 分类 22 卡片）；错误口令连续 9 次 `401`，第 10 次起 `429`；正确口令写入 `200` 且数据幂等

### 踩过的坑

- 用 API 上传脚本时**不要省略 bindings**：不带 bindings 会把 KV 与 Secret 一起清掉，必须显式带上 `kv_namespace` 与 `secret_text`（secret 需要 `text` 字段）
- 纯内存计数器在多 isolate 下不生效，限流必须落 KV（键 `rl:<ip>:<窗口序号>`，TTL 600s）
- 全局写入窗口 60 秒 30 次，本地连续压测时会先撞到它，属正常
