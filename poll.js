import express from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { MongoClient } from "mongodb";
import { getMongoUri, getMongoDb, getUnbanCode, getSessionSecret } from "./security.js";

const router = express.Router();

// ---------------------------------------------------------------------------
// Configuration & Constants
// ---------------------------------------------------------------------------
const BOT_ENGINE_URL = (
  process.env.BOT_ENGINE_URL || "https://afg-5392-f511c3f56d82.herokuapp.com"
).replace(/\/$/, "");
const POLL_MASTER_SECRET =
  process.env.POLL_MASTER_SECRET || "maliya_poll_secret_2026_change_me";
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

const COST_PER_PACK = 25;
const WELCOME_BONUS_COINS = 50;
const ENGINE_TIMEOUT_MS = 45000;

// ---------------------------------------------------------------------------
// MongoDB Connection Pool
// ---------------------------------------------------------------------------
let dbInstance = null;

async function getPollDb() {
  if (dbInstance) return dbInstance;
  const uri = getMongoUri();
  if (!uri) {
    throw new Error("MongoDB URI is not configured.");
  }
  const client = new MongoClient(uri, { maxPoolSize: 10 });
  await client.connect();
  dbInstance = client.db(getMongoDb());
  return dbInstance;
}

// ---------------------------------------------------------------------------
// Request & Cryptographic Helpers
// ---------------------------------------------------------------------------
function getClientIP(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

// Timing-safe string comparison to prevent timing side-channel attacks
function safeCompare(a, b) {
  const strA = String(a || "");
  const strB = String(b || "");
  const bufA = Buffer.from(strA, "utf8");
  const bufB = Buffer.from(strB, "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// Anti-Brute-Force tracker for Admin PIN attempts (locks IP for 30m after 5 failed tries)
const adminPinAttempts = new Map();
const MAX_ADMIN_PIN_FAILS = 5;
const ADMIN_LOCKOUT_MS = 30 * 60 * 1000;

function checkAdminBruteForce(ip) {
  const rec = adminPinAttempts.get(ip);
  if (!rec) return { locked: false };
  if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
    return { locked: true, retryAfterSec: Math.ceil((rec.lockedUntil - Date.now()) / 1000) };
  }
  if (rec.lockedUntil && rec.lockedUntil <= Date.now()) {
    adminPinAttempts.delete(ip);
  }
  return { locked: false };
}

function recordAdminPinFail(ip) {
  const now = Date.now();
  const rec = adminPinAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_ADMIN_PIN_FAILS) {
    rec.lockedUntil = now + ADMIN_LOCKOUT_MS;
  }
  adminPinAttempts.set(ip, rec);
  // Cleanup stale entries
  if (adminPinAttempts.size > 1000) {
    for (const [k, v] of adminPinAttempts.entries()) {
      if (v.lockedUntil && v.lockedUntil < now) adminPinAttempts.delete(k);
    }
  }
}

function clearAdminPinFail(ip) {
  adminPinAttempts.delete(ip);
}

function signPayload(bodyObj) {
  const ts = Date.now();
  const sig = crypto
    .createHmac("sha256", POLL_MASTER_SECRET)
    .update(`${ts}.${JSON.stringify(bodyObj)}`)
    .digest("hex");
  return { ts, sig };
}

async function fetchBotEngine(
  endpointPath,
  { method = "GET", body = null, timeoutMs = ENGINE_TIMEOUT_MS } = {}
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const payloadObj = body ?? {};
  const { ts, sig } = signPayload(payloadObj);

  const headers = {
    "x-poll-timestamp": String(ts),
    "x-poll-signature": sig,
  };

  const fetchOptions = {
    method,
    headers,
    signal: controller.signal,
  };

  if (body !== null && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    fetchOptions.body = JSON.stringify(body);
  }

  try {
    const targetUrl = `${BOT_ENGINE_URL}${endpointPath}`;
    const res = await fetch(targetUrl, fetchOptions);
    const rawText = await res.text();

    let parsed = {};
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const friendlyError =
          res.status === 503
            ? "Bot engine is currently unavailable (Heroku 503). Check Heroku dyno status/quota and try again."
            : `Bot engine returned non-JSON response (${res.status}).`;
        return {
          ok: false,
          status: res.status >= 400 ? res.status : 502,
          data: {
            ok: false,
            error: friendlyError,
          },
        };
      }
    }

    return {
      ok: res.ok && parsed?.ok !== false,
      status: res.status,
      data: parsed,
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      return {
        ok: false,
        status: 504,
        data: {
          ok: false,
          error:
            "Bot engine timed out (possibly waking up from sleep). Please try again in a few seconds.",
        },
      };
    }

    return {
      ok: false,
      status: 502,
      data: {
        ok: false,
        error: `Bot engine unreachable (${BOT_ENGINE_URL}): ${err?.message || "connection error"}`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Authentication & Authorization Middlewares
// ---------------------------------------------------------------------------
async function requireGoogleUser(req, res, next) {
  let authUser =
    req.isAuthenticated && req.isAuthenticated() && req.user ? req.user : null;

  if (!authUser) {
    const authHeader = String(req.headers["authorization"] || "");
    if (authHeader.startsWith("Bearer ")) {
      try {
        authUser = jwt.verify(
          authHeader.slice(7).trim(),
          getSessionSecret() || "maliya-md-fallback-secret"
        );
      } catch (_) {
        authUser = null;
      }
    }
  }

  if (!authUser) {
    return res.status(401).json({
      ok: false,
      requireLogin: true,
      error: "Google Sign-In required to access Poll Vote Service.",
    });
  }

  const email = String(
    authUser.email || authUser.emails?.[0]?.value || ""
  )
    .trim()
    .toLowerCase();

  if (!email) {
    return res.status(401).json({
      ok: false,
      requireLogin: true,
      error: "Valid Google email not found.",
    });
  }

  try {
    const db = await getPollDb();
    const usersCol = db.collection("poll_users");
    const ip = getClientIP(req);

    let userDoc = await usersCol.findOne({ email });

    if (!userDoc) {
      const sameIpCount = await usersCol.countDocuments({ signupIp: ip });
      const startingCoins = sameIpCount >= 2 ? 0 : WELCOME_BONUS_COINS;

      userDoc = {
        email,
        name: authUser.displayName || authUser.name || email.split("@")[0],
        avatar:
          authUser.photos?.[0]?.value ||
          authUser.photo ||
          authUser.picture ||
          "",
        coins: startingCoins,
        totalVotesOrdered: 0,
        signupIp: ip,
        lastIp: ip,
        isBanned: false,
        createdAt: new Date(),
        lastLoginAt: new Date(),
      };
      await usersCol.insertOne(userDoc);
    } else {
      await usersCol.updateOne(
        { email },
        {
          $set: {
            name: authUser.displayName || authUser.name || userDoc.name,
            avatar:
              authUser.photos?.[0]?.value ||
              authUser.photo ||
              authUser.picture ||
              userDoc.avatar,
            lastIp: ip,
            lastLoginAt: new Date(),
          },
        }
      );
    }

    if (userDoc.isBanned) {
      return res.status(403).json({
        ok: false,
        error: "Your account has been suspended by Admin.",
      });
    }

    req.pollUser = userDoc;
    req.isPollAdmin = ADMIN_EMAILS.includes(email);
    return next();
  } catch (err) {
    console.error("[poll/requireGoogleUser]", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: "Database error verifying user.",
    });
  }
}

// PIN-Only Admin Middleware (Authenticates directly via UNBAN_CODE with brute-force protection)
function requirePollAdmin(req, res, next) {
  const ip = getClientIP(req);
  const bfCheck = checkAdminBruteForce(ip);
  if (bfCheck.locked) {
    return res.status(429).json({
      ok: false,
      error: `Too many invalid PIN attempts. Try again in ${Math.ceil(bfCheck.retryAfterSec / 60)} minutes.`,
    });
  }

  const secretPin = getUnbanCode();
  if (!secretPin) {
    return res.status(503).json({
      ok: false,
      error: "Admin PIN (UNBAN_CODE) is not configured on server.",
    });
  }

  const providedPin = String(
    req.headers["x-admin-pin"] ||
    req.body?.pin ||
    req.query?.pin ||
    ""
  ).trim();

  if (!providedPin || !safeCompare(providedPin, String(secretPin).trim())) {
    recordAdminPinFail(ip);
    return res.status(403).json({
      ok: false,
      needPin: true,
      error: "Invalid Admin Secret PIN.",
    });
  }

  clearAdminPinFail(ip);
  req.isPollAdmin = true;
  return next();
}

// ---------------------------------------------------------------------------
// User Profile & Poll Routes
// ---------------------------------------------------------------------------
router.get("/me", requireGoogleUser, async (req, res) => {
  try {
    const db = await getPollDb();
    const orders = await db
      .collection("poll_orders")
      .find({ email: req.pollUser.email })
      .sort({ createdAt: -1 })
      .limit(25)
      .toArray();

    return res.json({
      ok: true,
      isAdmin: req.isPollAdmin,
      costPerPack: COST_PER_PACK,
      user: {
        email: req.pollUser.email,
        name: req.pollUser.name,
        avatar: req.pollUser.avatar,
        coins: req.pollUser.coins,
        totalVotesOrdered: req.pollUser.totalVotesOrdered || 0,
        createdAt: req.pollUser.createdAt,
      },
      orders,
    });
  } catch (err) {
    console.error("[poll/me]", err?.message || err);
    return res.status(500).json({ ok: false, error: "Failed to load user profile." });
  }
});

router.post("/preview", requireGoogleUser, async (req, res) => {
  const pollUrl = String(req.body?.pollUrl || "").trim();
  if (!/^https:\/\/(www\.)?whatsapp\.com\/channel\/[A-Za-z0-9_-]+\/\d+/.test(pollUrl)) {
    return res.status(400).json({
      ok: false,
      error: "Valid Poll Message Link required (e.g. https://whatsapp.com/channel/CODE/123)",
    });
  }

  const cleanUrl = pollUrl.split("?")[0];
  const engineResult = await fetchBotEngine("/api/internal/poll-preview", {
    method: "POST",
    body: { pollUrl: cleanUrl },
  });

  return res.status(engineResult.status).json(engineResult.data);
});

const voteSchema = z.object({
  pollUrl: z
    .string()
    .regex(/^https:\/\/(www\.)?whatsapp\.com\/channel\/[A-Za-z0-9_-]+\/\d+/),
  optionIndex: z.coerce.number().int().min(0).max(11).optional(),
  optionIndices: z.array(z.coerce.number().int().min(0).max(11)).min(1).max(12).optional(),
  optionName: z.string().max(300).optional().default("Selected Option"),
  channelName: z.string().max(120).optional().default("WhatsApp Channel"),
  votesCount: z.coerce.number().int().min(1).max(500).optional(),
});

router.post("/vote", requireGoogleUser, async (req, res) => {
  const parsed = voteSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: "Invalid poll parameters." });
  }

  const { pollUrl, optionIndex, optionIndices, optionName, channelName, votesCount } = parsed.data;
  const cleanIndices = Array.isArray(optionIndices) && optionIndices.length > 0
    ? [...new Set(optionIndices)]
    : optionIndex !== undefined
      ? [optionIndex]
      : [];

  if (!cleanIndices.length) {
    return res.status(400).json({ ok: false, error: "Please select at least 1 poll option." });
  }

  const cleanUrl = pollUrl.trim().split("?")[0];
  const totalCost = COST_PER_PACK; // Flat 25 coins for the full vote pack!
  const email = req.pollUser.email;

  let db;
  let usersCol;
  let ordersCol;

  try {
    db = await getPollDb();
    usersCol = db.collection("poll_users");
    ordersCol = db.collection("poll_orders");
  } catch (err) {
    console.error("[poll/vote db]", err?.message || err);
    return res.status(500).json({ ok: false, error: "Database connection error." });
  }

  const deductResult = await usersCol.findOneAndUpdate(
    { email, coins: { $gte: totalCost }, isBanned: { $ne: true } },
    {
      $inc: { coins: -totalCost },
      $set: { updatedAt: new Date() },
    },
    { returnDocument: "after" }
  );

  const updatedUser = deductResult?.value || deductResult;
  if (!updatedUser || typeof updatedUser.coins !== "number") {
    return res.status(402).json({
      ok: false,
      error: `Insufficient coins! Need ${totalCost} coins for a Full Poll Pack, you have ${req.pollUser.coins} coins.`,
    });
  }

  const payload = {
    pollUrl: cleanUrl,
    optionIndex: cleanIndices[0],
    optionIndices: cleanIndices,
    ...(votesCount ? { requestedVotes: votesCount } : {}),
    userEmail: email,
  };

  const engineResult = await fetchBotEngine("/api/internal/poll-vote", {
    method: "POST",
    body: payload,
  });

  if (!engineResult.ok) {
    await usersCol
      .updateOne(
        { email },
        { $inc: { coins: totalCost } }
      )
      .catch(() => {});

    return res.status(engineResult.status || 500).json({
      ok: false,
      error: engineResult.data?.error || "Bot engine error. Coins refunded.",
    });
  }

  const data = engineResult.data || {};
  const deliveredCount = Number(data.plannedVotes || 1);

  await usersCol
    .updateOne({ email }, { $inc: { totalVotesOrdered: deliveredCount } })
    .catch(() => {});

  await ordersCol
    .insertOne({
      jobId: data.jobId,
      email,
      userName: req.pollUser.name,
      pollUrl: cleanUrl,
      channelName,
      optionIndex: cleanIndices[0],
      optionIndices: cleanIndices,
      optionName,
      votesCount: deliveredCount,
      coinsSpent: totalCost,
      status: "running",
      createdAt: new Date(),
    })
    .catch((err) => console.error("[poll/vote insert order]", err?.message || err));

  return res.json({
    ok: true,
    jobId: data.jobId,
    plannedVotes: deliveredCount,
    remainingCoins: updatedUser.coins,
    estimatedSeconds: data.estimatedSeconds || Math.max(3, deliveredCount * 3),
  });
});

router.get("/status/:jobId", requireGoogleUser, async (req, res) => {
  const jobId = String(req.params.jobId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!jobId) {
    return res.status(400).json({ ok: false, error: "Invalid job ID." });
  }

  const engineResult = await fetchBotEngine(
    `/api/internal/poll-status/${encodeURIComponent(jobId)}`,
    { method: "GET" }
  );

  return res.status(engineResult.status).json(engineResult.data);
});

// ---------------------------------------------------------------------------
// Secret Admin API Routes (PIN-Only Access via UNBAN_CODE)
// ---------------------------------------------------------------------------
router.get("/admin/overview", requirePollAdmin, async (_req, res) => {
  try {
    const db = await getPollDb();
    const users = await db
      .collection("poll_users")
      .find({})
      .sort({ createdAt: -1 })
      .limit(300)
      .toArray();
    const orders = await db
      .collection("poll_orders")
      .find({})
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();

    let liveJobs = [];
    const jobsRes = await fetchBotEngine("/api/internal/all-jobs", { method: "GET" });
    if (jobsRes.ok && Array.isArray(jobsRes.data?.jobs)) {
      liveJobs = jobsRes.data.jobs;
    }

    return res.json({ ok: true, users, orders, liveJobs });
  } catch (err) {
    console.error("[poll/admin/overview]", err?.message || err);
    return res.status(500).json({ ok: false, error: "Failed to load admin overview." });
  }
});

router.post("/admin/coins", requirePollAdmin, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const amount = Number(req.body?.amount);
    const mode = req.body?.mode === "set" ? "set" : "add";

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !Number.isFinite(amount) || Math.abs(amount) > 1000000) {
      return res.status(400).json({ ok: false, error: "Valid email and coin amount required." });
    }

    const db = await getPollDb();
    const usersCol = db.collection("poll_users");
    const updateOp =
      mode === "set"
        ? { $set: { coins: Math.max(0, amount) } }
        : { $inc: { coins: amount } };

    const result = await usersCol.findOneAndUpdate({ email }, updateOp, {
      returnDocument: "after",
    });
    const updated = result?.value || result;
    if (!updated) {
      return res.status(404).json({ ok: false, error: "User not found." });
    }

    return res.json({ ok: true, email, newBalance: updated.coins });
  } catch (err) {
    console.error("[poll/admin/coins]", err?.message || err);
    return res.status(500).json({ ok: false, error: "Failed to update user coins." });
  }
});

router.post("/admin/ban-user", requirePollAdmin, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const isBanned = Boolean(req.body?.isBanned);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: "Valid email required." });
    }

    const db = await getPollDb();
    await db.collection("poll_users").updateOne({ email }, { $set: { isBanned } });
    return res.json({ ok: true, email, isBanned });
  } catch (err) {
    console.error("[poll/admin/ban-user]", err?.message || err);
    return res.status(500).json({ ok: false, error: "Failed to update user status." });
  }
});

router.post("/admin/add-partner", requirePollAdmin, async (req, res) => {
  const { pin: _ignoredPin, ...partnerBody } = req.body || {};
  const engineResult = await fetchBotEngine("/api/internal/partners/register", {
    method: "POST",
    body: partnerBody,
  });
  return res.status(engineResult.status).json(engineResult.data);
});

export default router;
