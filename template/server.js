"use strict";

/**
 * 摄影选片工作台 · 服务端
 * 只负责：托管静态页面 + 保存「已发布的模特链接」快照（照片与选片记录）。
 *
 * 照片只落盘，不在内存里保存 Buffer：上传边收边写，读图用流式返回。
 * 单场发布上限默认 1GiB（MAX_SHARE_BYTES），所有快照合计默认 4GiB（MAX_TOTAL_BYTES），
 * 都可用环境变量调整。快照存在 ${TMPDIR:-/tmp}，实例重启/重新部署会丢失，重新发布即可。
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");

const PORT = Number(process.env.PORT || 8000);
const HOST = "0.0.0.0";
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const STORE_ROOT = path.join(process.env.TMPDIR || "/tmp", "photoshoot-picker-store");
const STORE_SUBDIR = path.join(STORE_ROOT, "shares");

const SHARE_TTL_MS = 30 * 86400000;
const MAX_IMAGE_BYTES = readBytesEnv("MAX_IMAGE_BYTES", 2 * 1024 * 1024);
const MAX_JSON_BYTES = readBytesEnv("MAX_JSON_BYTES", 512 * 1024);
const MAX_SHARE_BYTES = readBytesEnv("MAX_SHARE_BYTES", 1024 * 1024 * 1024);
const MAX_TOTAL_BYTES = readBytesEnv("MAX_TOTAL_BYTES", 4 * 1024 * 1024 * 1024);

const INSTANCE_ID = process.env.HOSTNAME || os.hostname() || "node";

function readBytesEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

/** token -> { token, session, title, expiresAt, createdAt, photos: Map<name,{file,mime,size}>, selection } */
const shares = new Map();
let reservedBytes = 0;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg"
};

function nowIso() {
  return new Date().toISOString();
}

function fmtBytes(n) {
  const value = Number(n) || 0;
  if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + " MB";
  if (value >= 1024) return (value / 1024).toFixed(1) + " KB";
  return value + " B";
}

function json(res, status, data) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function text(res, status, body) {
  if (res.headersSent) return;
  const buf = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(buf);
}

function sendFile(res, filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    text(res, 404, "Not found");
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const isWorker = path.basename(filePath) === "sw.js";
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": st.size,
    "Cache-Control": ext === ".html" || isWorker ? "no-store" : "public, max-age=300",
    ...(isWorker ? { "Service-Worker-Allowed": "/" } : {}),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin"
  });
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw Object.assign(new Error("请求格式错误"), { code: 400 });
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return origin === `${proto}://${host}` || origin === `https://${host}` || origin === `http://${host}`;
}

function cleanSession(value) {
  return String(value || "").replace(/[/\\]/g, "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120);
}

function cleanName(value) {
  const name = String(value || "").replace(/[/\\]/g, "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 180);
  if (!name || name === "." || name === "..") return "";
  return name;
}

function shareDir(token) {
  return path.join(STORE_SUBDIR, token);
}

function photoFile(name) {
  const ext = /\.png$/i.test(name) ? ".png" : ".jpg";
  return crypto.createHash("sha1").update(name).digest("hex") + ext;
}

function photoMime(name) {
  return /\.png$/i.test(name) ? "image/png" : "image/jpeg";
}

function shareBytes(share) {
  let total = 0;
  for (const photo of share.photos.values()) total += Number(photo.size || 0);
  return total;
}

function totalStoredBytes() {
  let total = 0;
  for (const share of shares.values()) total += shareBytes(share);
  return total;
}

function persistMeta(share) {
  try {
    const dir = shareDir(share.token);
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      token: share.token,
      session: share.session,
      title: share.title,
      expiresAt: share.expiresAt,
      createdAt: share.createdAt,
      photos: [...share.photos.entries()].map(([name, record]) => ({
        name,
        file: record.file,
        mime: record.mime,
        size: Number(record.size || 0)
      })),
      selection: share.selection
    };
    const target = path.join(dir, "meta.json");
    const tmp = target + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(meta));
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    console.error("[pick] persist meta failed:", err && err.message);
    return false;
  }
}

function persistPhoto(share, name, record, sourcePath) {
  try {
    const dir = shareDir(share.token);
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(sourcePath, path.join(dir, record.file));
    return true;
  } catch (err) {
    console.error("[pick] persist photo failed:", err && err.message);
    return false;
  }
}

function removeShareFiles(token) {
  try {
    fs.rmSync(shareDir(token), { recursive: true, force: true });
  } catch (err) {
    console.error("[pick] remove share files failed:", err && err.message);
  }
}

function removeShare(token) {
  shares.delete(token);
  removeShareFiles(token);
}

function loadStore() {
  let tokens = [];
  try {
    tokens = fs.readdirSync(STORE_SUBDIR);
  } catch {
    return;
  }
  for (const token of tokens) {
    try {
      const dir = path.join(STORE_SUBDIR, token);
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
      if (!meta || !meta.token) continue;
      const photos = new Map();
      for (const entry of Array.isArray(meta.photos) ? meta.photos : []) {
        const rawName = typeof entry === "string" ? entry : entry && entry.name;
        const name = cleanName(rawName);
        if (!name) continue;
        const file = String((entry && entry.file) || photoFile(name));
        const mime = entry && entry.mime ? String(entry.mime) : photoMime(name);
        const filePath = path.join(dir, file);
        let st;
        try {
          st = fs.statSync(filePath);
        } catch {
          continue;
        }
        photos.set(name, { file, mime, size: st.size });
      }
      shares.set(meta.token, {
        token: meta.token,
        session: cleanSession(meta.session),
        title: String(meta.title || "").slice(0, 100),
        expiresAt: meta.expiresAt || null,
        createdAt: meta.createdAt || nowIso(),
        photos,
        selection: meta.selection || null
      });
    } catch {}
  }
  if (shares.size) console.log(`[pick] restored ${shares.size} share(s) from disk`);
}

function cleanupExpired() {
  const now = Date.now();
  let removed = 0;
  for (const share of [...shares.values()]) {
    if (share.expiresAt && new Date(share.expiresAt).getTime() < now) {
      removeShare(share.token);
      removed++;
    }
  }
  if (removed) console.log(`[pick] removed ${removed} expired share(s)`);
}

function activeShare(token) {
  const share = shares.get(token);
  if (!share) return null;
  if (share.expiresAt && new Date(share.expiresAt) < new Date()) return null;
  return share;
}

function shareInfo(share) {
  return {
    ok: true,
    token: share.token,
    session: share.session,
    title: share.title,
    url: "/m/" + share.token,
    expires_at: share.expiresAt,
    permanent: !share.expiresAt,
    created_at: share.createdAt,
    photoCount: share.photos.size,
    bytes: shareBytes(share),
    photos: [...share.photos.keys()]
  };
}

function storageFull(res, code, message) {
  json(res, 507, { error: message, code });
}

function handleUpload(req, res, share, name) {
  if (!/\.(jpe?g|png)$/i.test(name)) {
    req.resume();
    json(res, 400, { error: "只支持 JPG/PNG" });
    return;
  }

  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    req.resume();
    json(res, 413, { error: "单张超过 " + fmtBytes(MAX_IMAGE_BYTES) + "，请压缩后再上传" });
    return;
  }

  const existing = share.photos.get(name);
  const baseShare = shareBytes(share) - (existing ? existing.size : 0);
  if (baseShare + Math.max(declared, 0) > MAX_SHARE_BYTES) {
    req.resume();
    storageFull(res, "SHARE_FULL", "本场快照已达上限 " + fmtBytes(MAX_SHARE_BYTES) + "，请分批发布");
    return;
  }
  const baseTotal = totalStoredBytes() + reservedBytes;
  if (baseTotal + Math.max(declared, 0) > MAX_TOTAL_BYTES) {
    req.resume();
    storageFull(res, "STORAGE_FULL", "服务端快照空间已满，请删除旧链接后重试");
    return;
  }

  const dir = shareDir(share.token);
  const record = { file: photoFile(name), mime: photoMime(name), size: 0 };
  const target = path.join(dir, record.file);
  const tmp = target + ".part-" + crypto.randomBytes(6).toString("hex");

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    json(res, 500, { error: "无法创建快照目录，请稍后重试" });
    return;
  }

  let received = 0;
  let finished = false;
  let ws = null;

  const cleanup = () => {
    if (ws) {
      try {
        ws.destroy();
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
    reservedBytes = Math.max(0, reservedBytes - received);
  };

  const fail = (status, message, code) => {
    if (finished) return;
    finished = true;
    cleanup();
    if (!res.headersSent) {
      json(res, status, { error: message, code });
      res.once("finish", () => {
        try {
          req.destroy();
        } catch {}
      });
    }
  };

  const abort = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };

  req.on("aborted", abort);
  req.on("error", abort);
  res.on("close", () => {
    if (!finished) abort();
  });

  ws = fs.createWriteStream(tmp, { flags: "wx" });
  ws.on("error", (err) => {
    if (err && err.code === "ENOSPC") {
      fail(507, "实例磁盘空间不足，无法保存本场快照", "STORAGE_FULL");
    } else {
      console.error("[pick] write photo failed:", err && err.message);
      fail(500, "写入快照失败，请稍后重试");
    }
  });

  req.on("data", (chunk) => {
    if (finished) return;
    received += chunk.length;
    reservedBytes += chunk.length;
    if (received > MAX_IMAGE_BYTES) {
      fail(413, "单张超过 " + fmtBytes(MAX_IMAGE_BYTES) + "，请压缩后再上传");
      return;
    }
    if (baseShare + received > MAX_SHARE_BYTES) {
      fail(507, "本场快照已达上限 " + fmtBytes(MAX_SHARE_BYTES) + "，请分批发布", "SHARE_FULL");
      return;
    }
    if (baseTotal + received > MAX_TOTAL_BYTES) {
      fail(507, "服务端快照空间已满，请删除旧链接后重试", "STORAGE_FULL");
      return;
    }
    if (!ws.write(chunk)) {
      req.pause();
      ws.once("drain", () => {
        if (!finished) req.resume();
      });
    }
  });

  req.on("end", () => {
    if (finished) return;
    if (!received) {
      fail(400, "空文件");
      return;
    }
    try {
      ws.end(() => {
        if (finished) return;
        finished = true;
        try {
          fs.renameSync(tmp, target);
        } catch (err) {
          cleanup();
          console.error("[pick] rename photo failed:", err && err.message);
          json(res, 500, { error: "保存快照失败，请稍后重试" });
          return;
        }
        record.size = received;
        share.photos.set(name, record);
        reservedBytes = Math.max(0, reservedBytes - received);
        persistMeta(share);
        json(res, 200, { ok: true, name, size: received });
      });
    } catch (err) {
      fail(500, "保存快照失败，请稍后重试");
    }
  });
}

async function handleApi(req, res, segments, url) {
  const method = req.method || "GET";
  const write = method === "POST" || method === "PUT" || method === "DELETE";

  if (write && !sameOrigin(req)) {
    json(res, 403, { error: "请求来源无效" });
    return true;
  }

  // POST /api/shares —— 创建分享
  if (segments.length === 2 && segments[1] === "shares" && method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      json(res, err.code || 400, { error: err.message });
      return true;
    }
    const session = cleanSession(body.session);
    if (!session) {
      json(res, 400, { error: "缺少场次" });
      return true;
    }
    const token = crypto.randomBytes(16).toString("hex");
    const expiresAt = body.permanent === true ? null : new Date(Date.now() + SHARE_TTL_MS).toISOString();
    const share = {
      token,
      session,
      title: String(body.title || "").slice(0, 100),
      expiresAt,
      createdAt: nowIso(),
      photos: new Map(),
      selection: null
    };
    shares.set(token, share);
    persistMeta(share);
    json(res, 200, {
      ok: true,
      token,
      url: "/m/" + token,
      session,
      expires_at: expiresAt,
      permanent: expiresAt === null
    });
    return true;
  }

  if (segments.length < 3 || segments[1] !== "shares") return false;

  const token = String(segments[2] || "");
  const share = shares.get(token);
  if (!share) {
    json(res, 404, { error: "链接不存在或已失效" });
    return true;
  }

  // GET /api/shares/:token —— 元信息（管理端探测链接是否还在）
  if (segments.length === 3 && method === "GET") {
    json(res, 200, shareInfo(share));
    return true;
  }

  if (segments.length === 3 && activeShare(token) === null) {
    json(res, 410, { error: "链接已过期" });
    return true;
  }

  // GET /api/shares/:token/photos —— 模特端照片 key 列表
  if (segments.length === 4 && segments[3] === "photos" && method === "GET") {
    if (!activeShare(token)) {
      json(res, 404, { error: "链接无效或已过期" });
      return true;
    }
    json(res, 200, [...share.photos.keys()].sort().map((name) => share.session + "/" + name));
    return true;
  }

  // PUT /api/shares/:token/photos?name=xxx —— 上传一张快照（流式落盘）
  if (segments.length === 4 && segments[3] === "photos" && method === "PUT") {
    if (!activeShare(token)) {
      req.resume();
      json(res, 404, { error: "链接无效或已过期" });
      return true;
    }
    const name = cleanName(url.searchParams.get("name"));
    if (!name) {
      req.resume();
      json(res, 400, { error: "缺少文件名" });
      return true;
    }
    handleUpload(req, res, share, name);
    return true;
  }

  // GET /api/shares/:token/img/:name —— 图片内容（流式读盘）
  if (segments.length === 5 && segments[3] === "img" && method === "GET") {
    if (!activeShare(token)) {
      text(res, 404, "链接无效或已过期");
      return true;
    }
    const name = cleanName(segments[4]);
    const photo = name ? share.photos.get(name) : null;
    if (!photo) {
      text(res, 404, "Not found");
      return true;
    }
    const filePath = path.join(shareDir(token), photo.file);
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      text(res, 404, "Not found");
      return true;
    }
    res.writeHead(200, {
      "Content-Type": photo.mime,
      "Content-Length": st.size,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff"
    });
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return true;
  }

  // GET/POST /api/shares/:token/selection —— 模特选片记录
  if (segments.length === 4 && segments[3] === "selection") {
    if (!activeShare(token)) {
      json(res, 404, { error: "链接无效或已过期" });
      return true;
    }
    if (method === "GET") {
      const record = share.selection;
      json(res, 200, {
        filenames: record ? record.filenames : [],
        status: record ? record.status : "draft"
      });
      return true;
    }
    if (method === "POST") {
      let body;
      try {
        body = await readJson(req);
      } catch (err) {
        json(res, err.code || 400, { error: err.message });
        return true;
      }
      const status = body.status === "confirmed" ? "confirmed" : "draft";
      const filenames = Array.isArray(body.filenames)
        ? body.filenames.map((f) => String(f).slice(0, 200)).slice(0, 5000)
        : [];
      if (status === "confirmed" && !filenames.length) {
        json(res, 400, { error: "一张都没选，无法确认" });
        return true;
      }
      share.selection = { filenames, status, updatedAt: nowIso() };
      persistMeta(share);
      json(res, 200, { ok: true, count: filenames.length, session: share.session, status });
      return true;
    }
  }

  // GET /api/shares/:token/results —— 管理端查看该链接的提交
  if (segments.length === 4 && segments[3] === "results" && method === "GET") {
    const record = share.selection;
    json(res, 200, record ? [{
      token,
      tokenShort: "链接 " + token.slice(0, 8),
      session: share.session,
      status: record.status,
      count: record.filenames.length,
      filenames: record.filenames,
      updated_at: record.updatedAt,
      share_created: share.createdAt
    }] : []);
    return true;
  }

  // POST /api/shares/:token/permanent
  if (segments.length === 4 && segments[3] === "permanent" && method === "POST") {
    share.expiresAt = null;
    persistMeta(share);
    json(res, 200, { ok: true, permanent: true });
    return true;
  }

  // POST /api/shares/:token/delete
  if (segments.length === 4 && segments[3] === "delete" && method === "POST") {
    removeShare(token);
    json(res, 200, { ok: true });
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;
    const segments = pathname.split("/").filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

    if (pathname === "/api/health") {
      json(res, 200, {
        ok: true,
        instance: INSTANCE_ID,
        shares: shares.size,
        bytes: totalStoredBytes(),
        reserved: reservedBytes,
        shareLimit: MAX_SHARE_BYTES,
        totalLimit: MAX_TOTAL_BYTES,
        uptime: Math.round(process.uptime())
      });
      return;
    }

    if (segments[0] === "api") {
      const handled = await handleApi(req, res, segments, url);
      if (!handled) json(res, 404, { error: "Not found" });
      return;
    }

    // 模特链接
    if (segments[0] === "m" && segments.length >= 2) {
      if (!activeShare(segments[1])) {
        text(res, 404, "链接无效或已过期，请联系摄影师重新获取。");
        return;
      }
      sendFile(res, path.join(PUBLIC_DIR, "model.html"));
      return;
    }

    if (pathname === "/") {
      sendFile(res, path.join(PUBLIC_DIR, "index.html"));
      return;
    }

    const allow = new Set(["/index.html", "/model.html", "/auth.js", "/local-api.js", "/model-api.js", "/sw.js"]);
    if (allow.has(pathname)) {
      sendFile(res, path.join(PUBLIC_DIR, pathname.slice(1)));
      return;
    }

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    text(res, 404, "Not found");
  } catch (err) {
    console.error("[pick] request failed:", err && err.message);
    if (!res.headersSent) json(res, 500, { error: "服务内部错误" });
    else res.end();
  }
});

server.requestTimeout = 10 * 60 * 1000;
server.headersTimeout = 65 * 1000;

server.on("error", (err) => {
  console.error("[pick] server error:", err && err.message);
  process.exit(1);
});

loadStore();
cleanupExpired();
setInterval(cleanupExpired, 10 * 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[pick] listening on http://${HOST}:${PORT} (share ${fmtBytes(MAX_SHARE_BYTES)} / total ${fmtBytes(MAX_TOTAL_BYTES)})`);
});
