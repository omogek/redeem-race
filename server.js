const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false } : false
});
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Public game routes. The existing Redeem Race app remains unchanged.
app.get("/redeem", (_req, res) => res.sendFile(path.join(__dirname, "public", "redeem.html")));
app.get("/admin", (_req, res) => res.redirect(302, "/redeem#admin"));
app.get("/tts", (_req, res) => res.sendFile(path.join(__dirname, "public", "tts.html")));

function adminOnly(req, res, next) {
  const supplied = req.get("x-admin-password") || "";
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(ADMIN_PASSWORD || "");
  if (!ADMIN_PASSWORD || suppliedBytes.length !== expectedBytes.length ||
      !crypto.timingSafeEqual(suppliedBytes, expectedBytes)) {
    return res.status(401).json({ error: "Admin password salah." });
  }
  next();
}
function cleanText(value, max = 80) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

app.post("/api/admin/verify", adminOnly, (_req, res) => res.json({ ok: true }));

// Secret answer keys are available only to authenticated admins.
app.get("/api/admin/rounds", adminOnly, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      "select id, game_name, round_name, status, code, winner_username from rounds order by id desc limit 100"
    );
    res.json({ rounds: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat daftar ronde admin." }); }
});

app.get("/api/state", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      "select id, game_name, round_name, status, winner_username, winner_at, created_at, case when status = 'claimed' then code else null end as redeemed_code from rounds order by id desc limit 100"
    );
    res.json({ rounds: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat data." }); }
});

const partCheckAttempts = new Map();
app.post("/api/check-code-part", async (req, res) => {
  const roundId = Number(req.body.roundId);
  const index = Number(req.body.index);
  const value = cleanText(req.body.value, 4).toUpperCase();
  if (!Number.isSafeInteger(roundId) || ![0,1,2].includes(index) || !/^[A-Z0-9]{4}$/.test(value))
    return res.status(400).json({ correct: false });
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const key = ip + ":" + roundId;
  const now = Date.now();
  const entry = partCheckAttempts.get(key) || { count: 0, start: now };
  if (now - entry.start > 60000) { entry.count = 0; entry.start = now; }
  entry.count++;
  partCheckAttempts.set(key, entry);
  if (entry.count > 30) return res.status(429).json({ correct: false, limited: true });
  try {
    const { rows } = await pool.query("select code, status from rounds where id=$1", [roundId]);
    if (!rows.length || rows[0].status !== "open") return res.status(409).json({ correct: false });
    const parts = String(rows[0].code || "").toUpperCase().split("-");
    return res.json({ correct: parts.length === 3 && parts[index] === value });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ correct: false });
  }
});

app.post("/api/submit", async (req, res) => {
  const username = cleanText(req.body.username, 40);
  const code = cleanText(req.body.code, 120);
  const roundId = Number(req.body.roundId);
  if (!username) return res.status(400).json({ status: "USERNAME_REQUIRED", message: "USERNAME REQUIRED" });
  if (!code || !Number.isSafeInteger(roundId)) return res.status(400).json({ status: "INVALID", message: "INVALID CODE" });

  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await client.query("select id, code, status, winner_username from rounds where id=$1 for update", [roundId]);
    if (!found.rowCount) {
      await client.query("rollback");
      return res.status(404).json({ status: "INVALID", message: "INVALID CODE" });
    }
    const round = found.rows[0];
    if (round.status === "claimed" || round.winner_username) {
      await client.query("commit");
      return res.status(409).json({ status: "CLAIMED", message: "CODE ALREADY CLAIMED", winner: round.winner_username });
    }
    if (round.status !== "open") {
      await client.query("commit");
      return res.status(409).json({ status: "CLOSED", message: "ROUND CLOSED" });
    }
    if (code.toUpperCase() !== String(round.code).toUpperCase()) {
      await client.query("commit");
      return res.status(400).json({ status: "INVALID", message: "INVALID CODE" });
    }
    await client.query(
      "update rounds set status='claimed', winner_username=$2, winner_at=now() where id=$1",
      [roundId, username]
    );
    await client.query("commit");
    return res.json({ status: "SUCCESS", message: "SUCCESS! YOU WIN", winner: username });
  } catch (e) {
    await client.query("rollback");
    console.error(e);
    res.status(500).json({ status: "ERROR", message: "Terjadi kesalahan server." });
  } finally { client.release(); }
});

app.post("/api/admin/rounds", adminOnly, async (req, res) => {
  const gameName = cleanText(req.body.gameName, 60);
  const roundName = cleanText(req.body.roundName, 60);
  const code = cleanText(req.body.code, 120);
  if (!gameName || !roundName || !code) return res.status(400).json({ error: "Semua kolom wajib diisi." });
  try {
    const { rows } = await pool.query(
      "insert into rounds (game_name, round_name, code) values ($1,$2,$3) returning id, game_name, round_name, status, created_at",
      [gameName, roundName, code]
    );
    res.json({ round: rows[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal membuat ronde." }); }
});

app.delete("/api/admin/rounds/:id", adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(400).json({ error: "ID ronde tidak valid." });
  try {
    const { rowCount } = await pool.query("delete from rounds where id=$1", [id]);
    if (!rowCount) return res.status(404).json({ error: "Ronde tidak ditemukan." });
    res.json({ ok: true, message: "Ronde berhasil dihapus." });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal menghapus ronde." });
  }
});

app.post("/api/admin/rounds/:id/:action", adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const action = req.params.action;
  if (!Number.isSafeInteger(id) || !["open", "close"].includes(action))
    return res.status(400).json({ error: "Perintah tidak valid." });
  try {
    const status = action === "open" ? "open" : "closed";
    const { rows } = await pool.query(
      "update rounds set status=$2 where id=$1 and status <> 'claimed' returning id, status",
      [id, status]
    );
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak ditemukan atau sudah dimenangkan." });
    res.json({ round: rows[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal mengubah ronde." }); }
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));
module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => console.log(`Redeem Race running on port ${PORT}`));
}