/**
 * 硕策导航 · 数据 API（加固版 / 可直接粘贴到 Cloudflare 编辑器中）
 * ------------------------------------------------------------------
 * 路由
 *   GET  /api/navigation          公开读
 *   PUT  /api/admin/navigation    需 Authorization: Bearer <ADMIN_TOKEN>
 *   OPTIONS *                     CORS 预检
 *
 * Variables（Settings → Variables and Secrets）
 *   ADMIN_TOKEN   管理员口令，建议 32 位以上随机串
 *   KV_KEY        可选，KV 中的键名；不填会自动探测
 * KV 绑定：任意名字都行，代码自动识别
 */

const ALLOWED_ORIGINS = [
    "https://shuoce.github.io",
    "https://shuoce.eu.cc",
    "https://www.shuoce.eu.cc",
    "https://shuoce.bbroot.com",
    "http://localhost:8765",
    "http://127.0.0.1:8765"
];

const MAX_BODY_BYTES = 256 * 1024;
const FAIL_WINDOW_MS = 10 * 60 * 1000; // 失败计数窗口
const FAIL_LIMIT = 10;                  // 窗口内允许的失败次数
const GLOBAL_WINDOW_MS = 60 * 1000;     // 全局写入窗口
const GLOBAL_LIMIT = 30;                // 窗口内允许的写入尝试

const failBuckets = new Map();
const globalBucket = { start: 0, count: 0 };
let resolvedKey = null;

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
    const headers = {
        "Vary": "Origin",
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400"
    };
    if (ALLOWED_ORIGINS.includes(origin)) {
        headers["Access-Control-Allow-Origin"] = origin;
    }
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

/**
 * KV 持久失败计数（跨 isolate 生效）
 * 返回 true 表示本次失败已把该 IP 推过阈值
 */
async function bumpKvFailure(kv, ip) {
    if (!kv) return false;
    const windowKey = "rl:" + ip + ":" + Math.floor(Date.now() / FAIL_WINDOW_MS);
    try {
        const current = Number(await kv.get(windowKey) || 0) + 1;
        await kv.put(windowKey, String(current), { expirationTtl: Math.ceil(FAIL_WINDOW_MS / 1000) });
        return current >= FAIL_LIMIT;
    } catch (error) {
        return false;
    }
}

async function kvBlocked(kv, ip) {
    if (!kv) return false;
    const windowKey = "rl:" + ip + ":" + Math.floor(Date.now() / FAIL_WINDOW_MS);
    try {
        return Number(await kv.get(windowKey) || 0) >= FAIL_LIMIT;
    } catch (error) {
        return false;
    }
}

/** 记录失败：返回需要延迟的毫秒数；达到上限时报 429 */
function registerFailure(ip) {
    const now = Date.now();
    let bucket = failBuckets.get(ip);
    if (!bucket || now - bucket.start > FAIL_WINDOW_MS) {
        bucket = { start: now, count: 0 };
        failBuckets.set(ip, bucket);
    }
    bucket.count += 1;

    if (failBuckets.size > 5000) {
        for (const [key, value] of failBuckets) {
            if (now - value.start > FAIL_WINDOW_MS) failBuckets.delete(key);
        }
    }

    if (bucket.count >= FAIL_LIMIT) {
        return FAIL_WINDOW_MS - (now - bucket.start);
    }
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
        /* 非法 URL 丢弃 */
    }
    return "";
}

const clampText = (value, max) => String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);

const iconRe = /^bi-[a-z0-9-]{1,40}$/;

/** 结构校验 + 字段裁剪 */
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
        const cards = Array.isArray(rawCat.cards)
            ? rawCat.cards
            : (Array.isArray(rawCat.sites) ? rawCat.sites : []);
        if (cards.length > 200) throw new Error("单分类卡片过多");

        let catId = clampText(rawCat.id, 80);
        if (!catId || seenCatIds.has(catId)) catId = "cat-" + (seenCatIds.size + 1);
        seenCatIds.add(catId);

        const cleanCards = [];
        for (const rawCard of cards) {
            if (!rawCard || typeof rawCard !== "object") continue;
            const url = safeUrl(rawCard.url || rawCard.href);
            if (!url) continue;

            let cardId = clampText(rawCard.id, 80);
            if (!cardId || seenCardIds.has(cardId)) cardId = "card-" + (seenCardIds.size + 1);
            seenCardIds.add(cardId);

            const cleanCard = {
                id: cardId,
                title: clampText(rawCard.title, 80),
                description: clampText(rawCard.description, 160),
                url
            };
            if (iconRe.test(String(rawCard.icon || ""))) cleanCard.icon = rawCard.icon;
            const cls = clampText(rawCard.className, 80).replace(/[^a-zA-Z0-9 _-]/g, "");
            if (cls) cleanCard.className = cls;
            if (rawCard.description) cleanCard.description = clampText(rawCard.description, 160);
            cleanCards.push(cleanCard);
        }

        const cleanCat = {
            id: catId,
            title: clampText(rawCat.title || rawCat.name, 60),
            cards: cleanCards
        };
        if (iconRe.test(String(rawCat.icon || ""))) cleanCat.icon = rawCat.icon;
        categories.push(cleanCat);
    }

    return { categories };
}

/** 键名探测：环境变量优先，其次常见名，最后取 KV 里第一个 JSON 键 */
async function resolveKey(kv, env) {
    if (resolvedKey) return resolvedKey;
    const candidates = [env.KV_KEY, "navigation", "nav", "data", "sites"].filter(Boolean);
    for (const name of candidates) {
        const value = await kv.get(name);
        if (value) {
            resolvedKey = name;
            return name;
        }
    }
    try {
        const list = await kv.list({ limit: 10 });
        const hit = list.keys.find(item => /nav|site|data/i.test(item.name)) || list.keys[0];
        if (hit) {
            resolvedKey = hit.name;
            return hit.name;
        }
    } catch (error) {
        /* 列表不可用时忽略 */
    }
    resolvedKey = env.KV_KEY || "navigation";
    return resolvedKey;
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const cors = corsHeaders(request);
        const kv = findKV(env);

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: securityHeaders(cors) });
        }

        /* ---------------- 读取 ---------------- */
        if (request.method === "GET" && url.pathname === "/api/navigation") {
            if (!kv) return json({ message: "KV 绑定缺失" }, 500, cors);
            try {
                const key = await resolveKey(kv, env);
                const stored = await kv.get(key);
                if (!stored) return json({ categories: [] }, 200, { ...cors, "Cache-Control": "no-store" });
                return new Response(stored, {
                    status: 200,
                    headers: securityHeaders({
                        ...cors,
                        "Content-Type": "application/json; charset=UTF-8",
                        "Cache-Control": "public, max-age=60"
                    })
                });
            } catch (error) {
                return json({ message: "读取失败" }, 502, cors);
            }
        }

        /* ---------------- 写入 ---------------- */
        if (url.pathname === "/api/admin/navigation") {
            if (request.method !== "PUT") {
                return json({ message: "Method Not Allowed" }, 405, cors);
            }

            const ip = clientIp(request);

            if (await kvBlocked(kv, ip)) {
                return json({ message: "请求过于频繁，请稍后再试" }, 429, { ...cors, "Retry-After": "600" });
            }

            if (!globalWriteAllowed()) {
                return json({ message: "请求过于频繁，请稍后再试" }, 429, { ...cors, "Retry-After": "60" });
            }

            const expected = env.ADMIN_TOKEN || "";
            const header = request.headers.get("Authorization") || "";
            const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

            if (!expected || !provided || !timingSafeEqual(provided, expected)) {
                const delay = registerFailure(ip);
                const overLimit = await bumpKvFailure(kv, ip);
                if (delay > 0) await sleep(Math.min(delay, 800));
                return json(
                    { message: "Unauthorized" },
                    overLimit || delay >= FAIL_WINDOW_MS ? 429 : 401,
                    overLimit ? { ...cors, "Retry-After": "600" } : cors
                );
            }

            failBuckets.delete(ip);

            const declaredLength = Number(request.headers.get("Content-Length") || 0);
            if (declaredLength > MAX_BODY_BYTES) {
                return json({ message: "请求体过大" }, 413, cors);
            }

            let payload;
            try {
                const text = await request.text();
                if (text.length > MAX_BODY_BYTES) {
                    return json({ message: "请求体过大" }, 413, cors);
                }
                payload = JSON.parse(text);
            } catch (error) {
                return json({ message: "JSON 解析失败" }, 400, cors);
            }

            let clean;
            try {
                clean = sanitizeNavigation(payload);
            } catch (error) {
                return json({ message: "数据校验失败：" + error.message }, 422, cors);
            }

            if (!kv) return json({ message: "KV 绑定缺失" }, 500, cors);

            try {
                const key = await resolveKey(kv, env);
                await kv.put(key, JSON.stringify(clean));
                return json({ ok: true, key, categories: clean.categories.length }, 200, cors);
            } catch (error) {
                return json({ message: "写入失败" }, 502, cors);
            }
        }

        return json({ message: "Not Found" }, 404, cors);
    }
};
