/**
 * 硕策导航 · 导航数据 API（加固版）
 * ------------------------------------------------------------------
 * 路由
 *   GET  /api/navigation          公开读，60s 边缘缓存
 *   PUT  /api/admin/navigation    需 Authorization: Bearer <ADMIN_TOKEN>
 *   OPTIONS *                     CORS 预检
 *
 * 环境变量（Cloudflare Dashboard → Settings → Variables）
 *   ADMIN_TOKEN   必填，管理员口令，建议 32 位以上随机串
 *   KV_KEY        可选，KV 中的键名，默认 navigation
 *
 * KV 绑定
 *   任意名字都行（代码会自动识别），绑定到存导航数据的 KV 命名空间
 *
 * 加固点
 *   1. 鉴权用定长比较，避免计时侧信道
 *   2. 失败次数限流：同 IP 10 分钟内 10 次失败后直接 429，且逐次延迟
 *   3. 全局写入速率上限，防单点爆破拖垮 KV
 *   4. 写入前做结构校验与字段裁剪（URL 只允许 http/https，长度截断）
 *   5. 请求体大小上限 256KB
 *   6. CORS 只允许自有站点来源，其余不下发 ACAO
 *   7. 统一安全响应头（nosniff / no-referrer / DENY frame / noindex）
 */

const ALLOWED_ORIGINS = [
    "https://shuoce.github.io",
    "https://shuoce.eu.cc",
    "https://www.shuoce.eu.cc",
    "http://localhost:8765",
    "http://127.0.0.1:8765"
];

const MAX_BODY_BYTES = 256 * 1024;
const FAIL_WINDOW_MS = 10 * 60 * 1000;   // 失败计数窗口
const FAIL_LIMIT = 10;                    // 窗口内允许的失败次数
const GLOBAL_WINDOW_MS = 60 * 1000;       // 全局写入窗口
const GLOBAL_LIMIT = 30;                  // 窗口内允许的写入尝试

// 单 isolate 内存态，够用且不烧 KV 配额
const failBuckets = new Map();
const globalBucket = { start: 0, count: 0 };

function securityHeaders(extra = {}) {
    return {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow",
        ...extra
    };
}

function corsHeaders(request) {
    const origin = request.headers.get("Origin") || "";
    const allow = ALLOWED_ORIGINS.includes(origin) ? origin : "";
    const headers = {
        "Vary": "Origin",
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400"
    };
    if (allow) headers["Access-Control-Allow-Origin"] = allow;
    return headers;
}

function json(body, status, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: securityHeaders({
            "Content-Type": "application/json; charset=UTF-8",
            ...extraHeaders
        })
    });
}

/** 从 env 里找 KV 绑定，不依赖绑定名 */
function findKV(env) {
    for (const key of Object.keys(env)) {
        const value = env[key];
        if (value && typeof value.get === "function" && typeof value.put === "function") {
            return value;
        }
    }
    return null;
}

/** 定长比较，防计时侧信道 */
function timingSafeEqual(a, b) {
    const enc = new TextEncoder();
    const left = enc.encode(a);
    const right = enc.encode(b);
    let diff = left.length ^ right.length;
    const len = Math.max(left.length, right.length);
    for (let i = 0; i < len; i++) {
        diff |= (left[i] || 0) ^ (right[i] || 0);
    }
    return diff === 0;
}

function clientIp(request) {
    return request.headers.get("CF-Connecting-IP")
        || request.headers.get("X-Real-IP")
        || "unknown";
}

/** 失败限流：返回剩余等待毫秒，0 表示放行 */
function registerFailure(ip) {
    const now = Date.now();
    let bucket = failBuckets.get(ip);
    if (!bucket || now - bucket.start > FAIL_WINDOW_MS) {
        bucket = { start: now, count: 0 };
        failBuckets.set(ip, bucket);
    }
    bucket.count += 1;

    // 顺手清理过期桶，避免 Map 无限增长
    if (failBuckets.size > 5000) {
        for (const [key, value] of failBuckets) {
            if (now - value.start > FAIL_WINDOW_MS) failBuckets.delete(key);
        }
    }

    if (bucket.count >= FAIL_LIMIT) {
        return FAIL_WINDOW_MS - (now - bucket.start);
    }
    // 第 3 次开始逐级加延迟（100ms × 次数），拉高爆破成本
    return bucket.count >= 3 ? Math.min(bucket.count * 100, 1500) : 0;
}

function failuresBlocked(ip) {
    const bucket = failBuckets.get(ip);
    if (!bucket) return 0;
    if (Date.now() - bucket.start > FAIL_WINDOW_MS) return 0;
    return bucket.count >= FAIL_LIMIT ? FAIL_WINDOW_MS - (Date.now() - bucket.start) : 0;
}

function globalWriteAllowed() {
    const now = Date.now();
    if (now - globalBucket.start > GLOBAL_WINDOW_MS) {
        globalBucket.start = now;
        globalBucket.count = 0;
    }
    globalBucket.count += 1;
    return globalBucket.count <= GLOBAL_LIMIT;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeUrl(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    try {
        const url = new URL(raw);
        if (url.protocol === "http:" || url.protocol === "https:") return raw.slice(0, 500);
    } catch (error) {
        /* 非法 URL 直接丢弃 */
    }
    return "";
}

const clampText = (value, max) => String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);

/** 结构校验 + 字段裁剪，拒绝任何可执行载荷 */
function sanitizeNavigation(input) {
    if (!input || typeof input !== "object" || !Array.isArray(input.categories)) {
        throw new Error("数据结构不正确");
    }
    if (input.categories.length > 40) throw new Error("分类过多");

    const seenCatIds = new Set();
    const seenCardIds = new Set();
    const categories = [];

    for (const rawCat of input.categories) {
        if (!rawCat || typeof rawCat !== "object") throw new Error("分类项不合法");
        const cards = Array.isArray(rawCat.cards) ? rawCat.cards : (Array.isArray(rawCat.sites) ? rawCat.sites : []);
        if (cards.length > 200) throw new Error("单分类卡片过多");

        let catId = clampText(rawCat.id, 80);
        if (!catId || seenCatIds.has(catId)) catId = `cat-${seenCatIds.size + 1}`;
        seenCatIds.add(catId);

        const cleanCards = [];
        for (const rawCard of cards) {
            if (!rawCard || typeof rawCard !== "object") continue;
            const url = safeUrl(rawCard.url || rawCard.href);
            if (!url) continue;

            let cardId = clampText(rawCard.id, 80);
            if (!cardId || seenCardIds.has(cardId)) cardId = `card-${seenCardIds.size + 1}`;
            seenCardIds.add(cardId);

            cleanCards.push({
                id: cardId,
                title: clampText(rawCard.title, 60),
                description: clampText(rawCard.description, 80),
                url,
                icon: /^bi-[a-z0-9-]{1,40}$/.test(String(rawCard.icon || "")) ? rawCard.icon : "bi-link-45deg",
                className: clampText(rawCard.className, 60).replace(/[^a-zA-Z0-9 _-]/g, "")
            });
        }

        categories.push({
            id: catId,
            title: clampText(rawCat.title || rawCat.name, 40),
            icon: /^bi-[a-z0-9-]{1,40}$/.test(String(rawCat.icon || "")) ? rawCat.icon : "bi-folder2-open",
            cards: cleanCards
        });
    }

    return { categories };
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const cors = corsHeaders(request);
        const kv = findKV(env);
        const kvKey = env.KV_KEY || "navigation";

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: securityHeaders(cors) });
        }

        // ---------------- 读取 ----------------
        if (request.method === "GET" && url.pathname === "/api/navigation") {
            if (!kv) return json({ message: "KV 绑定缺失" }, 500, cors);
            try {
                const stored = await kv.get(kvKey);
                if (!stored) return json({ categories: [] }, 200, { ...cors, "Cache-Control": "no-store" });
                return new Response(stored, {
                    status: 200,
                    headers: securityHeaders({
                        ...cors,
                        "Content-Type": "application/json; charset=UTF-8",
                        "Cache-Control": "public, max-age=60",
                        "ETag": `"${stored.length.toString(16)}"`
                    })
                });
            } catch (error) {
                return json({ message: "读取失败" }, 502, cors);
            }
        }

        // ---------------- 写入 ----------------
        if (url.pathname === "/api/admin/navigation") {
            if (request.method !== "PUT") return json({ message: "Method Not Allowed" }, 405, cors);

            const ip = clientIp(request);

            const blockedFor = failuresBlocked(ip);
            if (blockedFor > 0) {
                return json(
                    { message: "请求过于频繁，请稍后再试" },
                    429,
                    { ...cors, "Retry-After": String(Math.ceil(blockedFor / 1000)) }
                );
            }

            if (!globalWriteAllowed()) {
                return json({ message: "请求过于频繁，请稍后再试" }, 429, { ...cors, "Retry-After": "60" });
            }

            const expected = env.ADMIN_TOKEN || "";
            const header = request.headers.get("Authorization") || "";
            const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

            if (!expected || !provided || !timingSafeEqual(provided, expected)) {
                const delay = registerFailure(ip);
                if (delay > 0) await sleep(delay);
                return json({ message: "Unauthorized" }, 401, cors);
            }

            failBuckets.delete(ip);

            const declaredLength = Number(request.headers.get("Content-Length") || 0);
            if (declaredLength > MAX_BODY_BYTES) {
                return json({ message: "请求体过大" }, 413, cors);
            }

            let payload;
            try {
                const text = await request.text();
                if (text.length > MAX_BODY_BYTES) return json({ message: "请求体过大" }, 413, cors);
                payload = JSON.parse(text);
            } catch (error) {
                return json({ message: "JSON 解析失败" }, 400, cors);
            }

            let clean;
            try {
                clean = sanitizeNavigation(payload);
            } catch (error) {
                return json({ message: `数据校验失败：${error.message}` }, 422, cors);
            }

            if (!kv) return json({ message: "KV 绑定缺失" }, 500, cors);

            try {
                await kv.put(kvKey, JSON.stringify(clean));
                return json({ ok: true, categories: clean.categories.length }, 200, cors);
            } catch (error) {
                return json({ message: "写入失败" }, 502, cors);
            }
        }

        return json({ message: "Not Found" }, 404, cors);
    }
};
