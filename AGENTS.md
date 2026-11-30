# AGENTS.md · 硕策导航

静态个人导航站，GitHub Pages 托管，单文件前端。

- 线上：https://shuoce.github.io/
- 本地工作副本：`/var/minis/workspace/nav`

## 结构

```
index.html                 首页，内联 CSS/JS，含 KV 失败时的兜底卡片
admin.html                 后台编辑页：localStorage 编辑 → 导出 JSON → 上传 KV
Personalization/icons/     全部站点图标，64×64 PNG
Personalization/gif.webp   装饰动图压缩版（gif.gif 为回退）
background.webp            背景压缩版（background.jpg 为回退）
```

## 数据流

1. 卡片数据主源是 Cloudflare KV，接口地址见 `index.html` 里的 `NAVIGATION_API`，请求经代理转发
2. 拉取成功后写入 `localStorage["shuoce_nav_cache_v1"]`，二次访问先渲染缓存再静默校验
3. 改数据走 `admin.html` 导出 JSON 后上传 KV；不要手改 `index.html` 里的兜底卡片（只在 KV 失败时显示）

## 图标规范

- 放 `Personalization/icons/`，命名 = 域名去 `www.` 后把 `.` 换成 `_` + `.png`，如 `bilibili.com` → `bilibili_com.png`
- 64×64 PNG、透明底；ICO 需转换：`magick "x.ico[0]" -background none -resize 64x64 -gravity center -extent 64x64 x.png`
- 补完图标在 `index.html` 的 `LOCAL_ICONS` 映射表加一行。**不要**恢复任何远程图标源

## 性能红线（别回退）

- 图标零外链；首屏只 preload 一张本地小头像，不加 mp3 / 远程图 / 动图预加载
- 动图与背景用 WebP，GIF/JPG 仅作回退
- KV 请求在 DOM 就绪即发，超时 5s，不包进 requestIdleCallback 长延迟
- 基线：首屏 ≤ 300KB、外链 ≤ 6 个、本地 load ≈ 0.5s

## 改前自检

```sh
python3 - <<'EOF'
import re
s=open('index.html',encoding='utf-8').read()
b=max(re.findall(r'<script(?![^>]*src)[^>]*>(.*?)</script>',s,re.S),key=len)
open('/tmp/app.js','w').write(b)
EOF
node --check /tmp/app.js
```

本地预览：`python3 -m http.server 8765`，确认无误再发布。

## 发布

发布通道与凭证不在本仓库，见维护者私有备忘。推送前务必先在本地预览并确认。

## 安全基线

- 首页与 admin 均带 CSP（meta）、`referrer=strict-origin-when-cross-origin`、JS 防 iframe 嵌套
- 第三方 CSS 必须带 `integrity`（SRI），目前是 bootstrap-icons；改版本号时要同步换 hash：
  `curl -s <url> | openssl dgst -sha384 -binary | base64`
- 所有进 `innerHTML` 的数据必须过 `esc()`；首页卡片走 `textContent` + `safeUrl()`，禁止改成模板字符串拼接
- 邮箱用 `data-u` / `data-d` 运行时拼装，不要把明文写回页面
- 写接口加固版见 `worker/index.js`，部署与验证步骤见 `worker/README.md`
- `ADMIN_TOKEN` 视同可能已泄漏（历史上经第三方代理传输），轮换后再用
- 接口路由：首页与管理页均为「直连优先、代理兜底」，运行时探测直连是否可用（结果缓存 1 天 / 1 小时）；部署加固 Worker 后无需改代码即自动切直连
- 管理页右上角有「通道」提示，显示「经代理」为红字，说明 ADMIN_TOKEN 会经过第三方，应尽快部署 Worker
