// ⚠️  security.js MUST be the first import — it blocks child_process
//     and deletes sensitive env vars before any other module can read them.
import { getUnbanCode, redactSensitive, getSessionSecret, getFrontendUrl } from "./security.js";

import express    from "express";
import helmet     from "helmet";
import cors       from "cors";
import crypto     from "crypto";
import jwt        from "jsonwebtoken";
import { fileURLToPath } from "url";
import path       from "path";
import fs         from "fs";
import http       from "http";
import rateLimit  from "express-rate-limit";
import { createRequire } from "module";

const require        = createRequire(import.meta.url);
const hpp            = require("hpp");
const cookieParser   = require("cookie-parser");
const session        = require("express-session");

import "./logger.js";
import { addLogClient }         from "./logger.js";
import { warmupDb, keepAlivePing } from "./mongodb.js";
import securityLogger           from "./lib/securityLogger.js";

process.on("unhandledRejection", (reason) => {
  console.error("⚠️ Unhandled rejection (non-fatal):", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("⚠️ Uncaught exception (non-fatal):", err?.message || err);
});

import pairRouter      from "./pair.js";
import qrRouter        from "./qr.js";
import adminPanelRouter from "./admin-panel.js";
import chatRouter       from "./chat.js";
import ytRouter         from "./yt.js";
import authRouter, { passport } from "./auth.js";
import apiKeysRouter    from "./api-keys.js";
import reactRouter, { startWeeklyReactWorker } from "./react.js";
import pollRouter       from "./poll.js";
import { getSessionId, setSessionId } from "./session-store.js";

const app        = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const PORT       = process.env.PORT || 3000;

import("events").then((m) => { m.EventEmitter.defaultMaxListeners = 500; });

app.set("trust proxy", 1);
app.disable("x-powered-by");

// Timing-safe secret comparison helper
function safeSecretMatch(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// ─────────────────────────────────────────────────────────────────
//  LAYER 01 — HELMET: HTTP security headers
// ─────────────────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy:     false,
  crossOriginEmbedderPolicy: false,
  referrerPolicy:            { policy: "strict-origin-when-cross-origin" },
  hsts:                      { maxAge: 31536000, includeSubDomains: true },
}));

// ─────────────────────────────────────────────────────────────────
//  LAYER 02 — CORS
// ─────────────────────────────────────────────────────────────────
const _FRONTEND_URL = process.env.FRONTEND_URL || "https://maliya-md.vercel.app";
delete process.env.FRONTEND_URL;

app.use(cors({
  origin: (origin, cb) => {
    if (
      !origin ||
      /\.replit\.app$/.test(origin) ||
      /\.repl\.co$/.test(origin)   ||
      /\.replit\.dev$/.test(origin) ||
      /\.repl\.run$/.test(origin)  ||
      /\.vercel\.app$/.test(origin) ||
      /\.vercel\.dev$/.test(origin) ||
      /^http:\/\/localhost(:\d+)?$/.test(origin) ||
      (_FRONTEND_URL && origin === _FRONTEND_URL)
    ) {
      cb(null, true);
    } else {
      securityLogger.warn(`CORS_BLOCKED origin="${origin}"`);
      cb(new Error("CORS: origin not allowed"));
    }
  },
  methods:        ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-api-key", "x-settings-token", "x-admin-pin", "x-pin-only"],
  credentials:    true,
}));

// ─────────────────────────────────────────────────────────────────
//  LAYER 03 — PAYLOAD SIZE LIMIT & MALFORMED JSON SHIELD
// ─────────────────────────────────────────────────────────────────
app.use(express.json({ limit: "10kb" }));
app.use(express.urlencoded({ extended: true, limit: "10kb" }));

// ─────────────────────────────────────────────────────────────────
//  LAYER 04 — HPP (HTTP Parameter Pollution Protection)
// ─────────────────────────────────────────────────────────────────
app.use(hpp());

// ─────────────────────────────────────────────────────────────────
//  LAYER 05 — COOKIE PARSER & SESSION
// ─────────────────────────────────────────────────────────────────
app.use(cookieParser());
app.use(session({
  secret:            getSessionSecret() || "maliya-md-fallback-secret",
  resave:            false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    maxAge:   7 * 24 * 60 * 60 * 1000,
  },
}));
app.use(passport.initialize());
app.use(passport.session());

// ─────────────────────────────────────────────────────────────────
//  Unban list & Multi-Layer DDoS / Brute-Force Rate Limiters
// ─────────────────────────────────────────────────────────────────
const unbanList = new Map();

function getClientIP(req) {
  const forwarded = req.headers["x-forwarded-for"];
  return forwarded ? forwarded.split(",")[0].trim() : req.socket.remoteAddress;
}

// Global burst flood limiter (blocks DDoS / automated scraping floods)
const globalBurstLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 120,            // max 120 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIP(req),
  skip: (req) => req.path === "/health" || req.path === "/_health" || req.path === "/ping",
  handler: (req, res) => {
    securityLogger.warn(`GLOBAL_FLOOD_BLOCKED ip=${getClientIP(req)} path=${req.path}`);
    res.status(429).json({ ok: false, error: "Too many requests. Slow down and try again shortly." });
  },
});

// Strict Auth / Unban brute-force limiter
const authBruteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,                  // max 20 attempts per 15 mins
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIP(req),
  handler: (req, res) => {
    securityLogger.warn(`AUTH_BRUTE_BLOCKED ip=${getClientIP(req)} path=${req.path}`);
    res.status(429).json({ ok: false, error: "Too many authentication attempts. Try again in 15 minutes." });
  },
});

// API abuse limiter for react, poll, chat, yt
const apiAbuseLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 35,             // max 35 API calls per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIP(req),
  handler: (req, res) => {
    securityLogger.warn(`API_RATE_LIMIT ip=${getClientIP(req)} path=${req.path}`);
    res.status(429).json({ ok: false, error: "Rate limit exceeded. Please wait a minute before trying again." });
  },
});

const generateLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator: (req) => {
    const ip = getClientIP(req);
    const unbanExpiry = unbanList.get(ip);
    if (unbanExpiry && unbanExpiry > Date.now()) return `unbanned_${ip}_${unbanExpiry}`;
    return ip;
  },
  handler: (req, res) => {
    const ip         = getClientIP(req);
    const retryAfter = res.getHeader("Retry-After") || 86400;
    const banExpiry  = Date.now() + Number(retryAfter) * 1000;
    securityLogger.warn(
      `RATE_LIMIT_HIT ip=${ip} path=${req.path} ua="${(req.headers["user-agent"] || "").slice(0, 80)}"`
    );
    res.status(429).json({
      banned: true,
      banExpiry,
      message: "There are abnormal activities with your IP — it has been suspended.",
    });
  },
  skip: (req) =>
    req.path === "/health" || req.path === "/_health" || req.path === "/ping",
});

app.use(globalBurstLimiter);

// ─────────────────────────────────────────────────────────────────
//  Health / ping
// ─────────────────────────────────────────────────────────────────
app.get(["/health", "/_health", "/ping"], (_req, res) => {
  res.status(200).json({ status: "OK", message: "Server is healthy" });
});

// ─────────────────────────────────────────────────────────────────
//  SSE log stream (with per-IP connection cap against socket exhaustion)
// ─────────────────────────────────────────────────────────────────
const sseClientsPerIp = new Map();
const MAX_SSE_PER_IP = 4;

app.get("/events", (req, res) => {
  const ip = getClientIP(req);
  const current = sseClientsPerIp.get(ip) || 0;
  if (current >= MAX_SSE_PER_IP) {
    return res.status(429).json({ ok: false, error: "Too many active console streams from this IP." });
  }
  sseClientsPerIp.set(ip, current + 1);

  res.set({
    "Content-Type":      "text/event-stream",
    "Cache-Control":     "no-cache",
    Connection:          "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const remove = addLogClient(res);
  const hb     = setInterval(() => { try { res.write(": ping\n\n"); } catch (_) {} }, 25000);
  req.on("close", () => {
    clearInterval(hb);
    remove();
    const left = (sseClientsPerIp.get(ip) || 1) - 1;
    if (left <= 0) sseClientsPerIp.delete(ip);
    else sseClientsPerIp.set(ip, left);
  });
});

// ─────────────────────────────────────────────────────────────────
//  LAYER 07 — Deep NoSQL & Prototype Pollution Protection
// ─────────────────────────────────────────────────────────────────
function sanitizeMongo(obj, ip = "", depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 8) return;
  for (const key of Object.keys(obj)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      delete obj[key];
      securityLogger.warn(`PROTO_POLLUTION_BLOCKED ip=${ip} key="${key}"`);
      continue;
    }
    if (key.startsWith("$") || key.includes(".")) {
      const safeKey = key.replace(/\$/g, "_").replace(/\./g, "_");
      obj[safeKey]  = obj[key];
      delete obj[key];
      securityLogger.warn(`NOSQL_INJECTION_BLOCKED ip=${ip} key="${key}"`);
    } else if (typeof obj[key] === "object" && obj[key] !== null) {
      sanitizeMongo(obj[key], ip, depth + 1);
    }
  }
}

app.use((req, _res, next) => {
  const ip = getClientIP(req);
  sanitizeMongo(req.body,   ip);
  sanitizeMongo(req.query,  ip);
  sanitizeMongo(req.params, ip);
  next();
});

// ─────────────────────────────────────────────────────────────────
//  Static files + Multi-Page Routes (Safe when HTML is on Vercel)
// ─────────────────────────────────────────────────────────────────
app.use(express.static(__dirname, { index: false }));

function sendHtmlPage(res, fileName) {
  const filePath = path.join(__dirname, fileName);
  if (!fs.existsSync(filePath)) {
    const cleanTarget = fileName === "index.html" ? "" : `/${fileName}`;
    return res.redirect(302, `${_FRONTEND_URL.replace(/\/$/, "")}${cleanTarget}`);
  }
  res.set({ "Cache-Control": "no-store, no-cache, must-revalidate", Pragma: "no-cache" });
  return res.sendFile(filePath);
}

app.get(["/", "/index.html"], (_req, res) => sendHtmlPage(res, "index.html"));

// ✅ If ?number= is passed, pass to pairRouter API; otherwise serve/redirect pair.html
app.get(["/pair", "/pair.html"], (req, res, next) => {
  if (req.query.number !== undefined) return next();
  return sendHtmlPage(res, "pair.html");
});

app.get(["/settings", "/settings.html"], (_req, res) => sendHtmlPage(res, "settings.html"));
app.get(["/react", "/react.html"], (_req, res) => sendHtmlPage(res, "react.html"));
app.get(["/profile", "/profile.html"], (_req, res) => sendHtmlPage(res, "profile.html"));
app.get(["/admin-poll", "/admin-poll.html"], (_req, res) => sendHtmlPage(res, "admin-poll.html"));

// ─────────────────────────────────────────────────────────────────
//  Unban verification endpoint (Brute-force & timing-attack hardened)
// ─────────────────────────────────────────────────────────────────
app.post("/unban-verify", authBruteLimiter, (req, res) => {
  const { code }    = req.body || {};
  const correctCode = getUnbanCode();
  const ip          = getClientIP(req);

  if (!correctCode) {
    return res.status(503).json({ ok: false, error: "Unban service not configured." });
  }
  if (!code || !safeSecretMatch(String(code).trim(), String(correctCode).trim())) {
    securityLogger.warn(`UNBAN_WRONG_CODE ip=${ip}`);
    return res.status(403).json({ ok: false, error: "Invalid code. Try again." });
  }

  unbanList.set(ip, Date.now() + 24 * 60 * 60 * 1000);
  for (const [key, expiry] of unbanList.entries()) {
    if (expiry < Date.now()) unbanList.delete(key);
  }

  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────
//  JWT AUTH
// ─────────────────────────────────────────────────────────────────
function requireJWT(req, res, next) {
  const secret = getUnbanCode();
  if (!secret) return res.status(503).json({ ok: false, error: "Auth not configured." });

  const fromCookie = req.cookies?.adminToken;
  const authHeader = req.headers["authorization"] || "";
  const fromHeader = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const token      = fromCookie || fromHeader;

  if (!token) {
    securityLogger.warn(`AUTH_MISSING ip=${getClientIP(req)} path=${req.path}`);
    return res.status(401).json({ ok: false, error: "Missing token." });
  }
  try {
    req.jwtPayload = jwt.verify(token, secret);
    next();
  } catch {
    securityLogger.warn(`AUTH_INVALID ip=${getClientIP(req)} path=${req.path}`);
    return res.status(403).json({ ok: false, error: "Invalid or expired token." });
  }
}

app.post("/admin/token", authBruteLimiter, (req, res) => {
  const secret = getUnbanCode();
  if (!secret) return res.status(503).json({ ok: false, error: "Auth not configured." });

  const { code } = req.body || {};
  const ip       = getClientIP(req);

  if (!code || !safeSecretMatch(String(code).trim(), String(secret).trim())) {
    securityLogger.warn(`ADMIN_TOKEN_WRONG_CODE ip=${ip}`);
    return res.status(403).json({ ok: false, error: "Invalid code." });
  }

  const token = jwt.sign({ role: "admin" }, secret, { expiresIn: "1h" });

  res.cookie("adminToken", token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge:   60 * 60 * 1000,
  });

  res.json({ ok: true, token });
});

app.post("/admin/logout", (_req, res) => {
  res.clearCookie("adminToken");
  res.json({ ok: true });
});

app.get("/session-id", requireJWT, (_req, res) => res.json({ sessionId: getSessionId() }));

app.post("/session-id/clear", requireJWT, (_req, res) => {
  setSessionId("");
  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────
//  API Routes
// ─────────────────────────────────────────────────────────────────
app.use("/auth",      authBruteLimiter, authRouter);
app.use("/api-keys",  apiAbuseLimiter,  apiKeysRouter);
app.use("/api/react", apiAbuseLimiter,  reactRouter);
app.use("/api/poll",  apiAbuseLimiter,  pollRouter);
app.use("/pair",      generateLimiter,  pairRouter);
app.use("/qr",        generateLimiter,  qrRouter);
app.use("/api/chat",  apiAbuseLimiter,  chatRouter);
app.use("/yt",        apiAbuseLimiter,  ytRouter);
app.use("/x-admin",   authBruteLimiter, adminPanelRouter);

// ─────────────────────────────────────────────────────────────────
//  SECURE GLOBAL ERROR HANDLER
// ─────────────────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const safeMsg = redactSensitive(err?.message || "An unexpected error occurred.");
  console.error(`❌ [${req.method} ${req.path}] ${safeMsg}`);
  securityLogger.warn(`SERVER_ERROR method=${req.method} path=${req.path} msg="${safeMsg.slice(0, 120)}"`);
  const status = typeof err?.status === "number" ? err.status : 500;
  res.status(status).json({ error: safeMsg });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on port ${PORT}`);
  warmupDb().then(() => {
    setInterval(keepAlivePing, 30 * 1000);
    startWeeklyReactWorker();
  });
  setInterval(() => {
    http.get(`http://localhost:${PORT}/health`, (r) => r.resume()).on("error", () => {});
  }, 4 * 60 * 1000);
});

// Slowloris & HTTP socket timeout hardening
server.headersTimeout   = 20 * 1000;
server.requestTimeout   = 60 * 1000;
server.keepAliveTimeout = 15 * 1000;
