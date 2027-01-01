const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const { awardGameReward } = require("./coin-rewards");
const { coinBigInt, coinJsonInteger } = require("./coin-money");
const { recordAdminAttempt, adminPasswordMatches } = require("./coin-admin-auth");
const path = require("path");

const app = express();
app.use(express.json({ limit: "6mb" }));
app.use(express.static(path.join(__dirname, "public")));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false } : false,
  // Keep each serverless instance's database footprint small and fail fast
  // rather than allowing requests to hang while waiting for a connection.
  // Each Vercel serverless instance should use only one database connection.
  // Release idle sessions quickly so parallel function instances cannot exhaust
  // the PostgreSQL session pool (15-client limit).
  max: 1,
  idleTimeoutMillis: 1000,
  connectionTimeoutMillis: 5000,
  allowExitOnIdle: true,
  keepAlive: true
});
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Public game routes. The existing Redeem Race app remains unchanged.
app.get("/account", (_req, res) => res.sendFile(path.join(__dirname, "public", "account.html")));
app.get("/redeem", (_req, res) => res.sendFile(path.join(__dirname, "public", "redeem.html")));
app.get("/admin", (_req, res) => res.redirect(302, "/redeem#admin"));
app.get("/tts", (_req, res) => res.sendFile(path.join(__dirname, "public", "tts.html")));
app.get("/cari-kata", (_req, res) => res.sendFile(path.join(__dirname, "public", "cari-kata.html")));
app.get(["/tebak-gambar", "/tebak-gambar/admin"], (_req, res) => res.sendFile(path.join(__dirname, "public", "tebak-gambar.html")));

async function adminOnly(req, res, next) {
  try {
    await ensureCoinAccountSchema();
    const ip = cleanText(req.ip || req.socket?.remoteAddress || "unknown", 100);
    const accepted = adminPasswordMatches(req.get("x-admin-password") || "", ADMIN_PASSWORD || "");
    const attempt = await recordAdminAttempt(pool, ip, accepted);
    if (!attempt.allowed) {
      return res.status(429).json({ error: "Terlalu banyak percobaan password admin. Coba lagi dalam 15 menit." });
    }
    if (!accepted) return res.status(401).json({ error: "Admin password salah." });
    next();
  } catch (error) {
    console.error("ADMIN_AUTH_ERROR", error);
    return res.status(500).json({ error: "Gagal memeriksa autentikasi admin." });
  }
}
function cleanText(value, max = 80) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

app.post("/api/admin/verify", adminOnly, (_req, res) => res.json({ ok: true }));
let redeemPresenceReady;
async function ensureRedeemPresence() {
  if (!redeemPresenceReady) {
    redeemPresenceReady = pool.query(`create table if not exists public.redeem_presence (
      participant_id varchar(80) primary key,
      username varchar(40) not null,
      last_seen timestamptz not null default now()
    )`).then(()=>pool.query("create index if not exists redeem_presence_last_seen_idx on public.redeem_presence (last_seen)"))
      .catch(error=>{redeemPresenceReady=null;throw error;});
  }
  return redeemPresenceReady;
}
app.post("/api/redeem/heartbeat", coinAuth, async (req,res)=>{
  const participantId=req.body.participantId;
  const username=req.coinUser.roblox_username;
  if(!validParticipantId(participantId))return res.status(400).json({error:"ID peserta tidak valid."});
  try{
    await ensureRedeemPresence();
    await pool.query("insert into public.redeem_presence (participant_id,username,last_seen) values ($1,$2,now()) on conflict (participant_id) do update set username=excluded.username,last_seen=now()",[participantId,username]);
    const {rows}=await pool.query("select count(*)::int as count from public.redeem_presence where last_seen >= now() - interval '45 seconds'");
    res.json({count:rows[0].count});
  }catch(e){console.error(e);res.status(500).json({error:"Gagal memperbarui peserta online."});}
});
app.get("/api/admin/redeem/online",adminOnly,async(_req,res)=>{
  try{
    await ensureRedeemPresence();
    const {rows}=await pool.query("select username from public.redeem_presence where last_seen >= now() - interval '45 seconds' order by lower(username) asc,last_seen desc");
    const participants=rows.map(row=>({username:row.username||"Peserta"}));
    res.json({count:participants.length,participants});
  }catch(e){console.error(e);res.status(500).json({error:"Gagal memuat daftar peserta online."});}
});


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
app.post("/api/check-code-part", coinAuth, async (req, res) => {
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

app.post("/api/submit", coinAuth, async (req, res) => {
  const username = req.coinUser.roblox_username;
  const code = cleanText(req.body.code, 120);
  const roundId = Number(req.body.roundId);
  if (!username) return res.status(400).json({ status: "USERNAME_REQUIRED", message: "USERNAME REQUIRED" });
  if (!code || !Number.isSafeInteger(roundId)) return res.status(400).json({ status: "INVALID", message: "INVALID CODE" });

  let client;
  try {
    client = await pool.connect();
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
    await coinCreditGameReward(client, "redeem_race", roundId, req.coinUser.id);
    await client.query("commit");
    return res.json({ status: "SUCCESS", message: "SUCCESS! YOU WIN", winner: username });
  } catch (e) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error(e);
    res.status(500).json({ status: "ERROR", message: "Terjadi kesalahan server." });
  } finally { if (client) client.release(); }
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



// OMOGEK TTS: ronde baru berdasarkan papan 13 x 13 dari pengguna.
const TTS_ENTRIES = [
  { number: 1, direction: "across", clue: "Ada di Level 9", answer: "KOLAM", row: 0, col: 1 },
  { number: 2, direction: "down", clue: "Level 9", answer: "MERAYAP", row: 0, col: 5 },
  { number: 3, direction: "down", clue: "PETAPETA", answer: "PETAPETA", row: 0, col: 8 },
  { number: 4, direction: "down", clue: "Level 14", answer: "ORIGAMI", row: 1, col: 10 },
  { number: 5, direction: "across", clue: "Level 14", answer: "BERPUTAR", row: 2, col: 3 },
  { number: 6, direction: "across", clue: "Ada di level 12", answer: "LUKISAN", row: 5, col: 0 },
  { number: 6, direction: "down", clue: "Ada di Level 14", answer: "LILIN", row: 5, col: 0 },
  { number: 7, direction: "down", clue: "Level 1", answer: "KOTAK", row: 5, col: 2 },
  { number: 8, direction: "across", clue: "Level 14", answer: "TAMAT", row: 6, col: 8 },
  { number: 9, direction: "down", clue: "Level 13", answer: "BUKU", row: 8, col: 5 },
  { number: 10, direction: "across", clue: "Ada di level 9", answer: "KASUR", row: 9, col: 2 },
  { number: 11, direction: "down", clue: "Level 3", answer: "ASAP", row: 9, col: 3 },
  { number: 12, direction: "across", clue: "Level 14", answer: "JATUH", row: 11, col: 2 }
];
const TTS_GIVEN = (() => {
  const given = {};
  for (const entry of TTS_ENTRIES.filter(item => item.number === 3 && item.direction === "down")) {
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    for (let i = 0; i < entry.answer.length; i++) {
      given[(entry.row + dr * i) + "," + (entry.col + dc * i)] = entry.answer[i];
    }
  }
  return given;
})();
const TTS_ROWS = 13;
const TTS_COLS = 13;
const TTS_CELLS = (() => {
  const cells = {};
  for (const entry of TTS_ENTRIES) {
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    for (let i = 0; i < entry.answer.length; i++) {
      const key = (entry.row + dr * i) + "," + (entry.col + dc * i);
      cells[key] = entry.answer[i];
    }
  }
  return cells;
})();
let ttsTableReady;
async function ensureTtsTable() {
  if (!ttsTableReady) {
    ttsTableReady = (async () => {
      // TTS progress ownership references OMOGEK accounts; initialize the
      // account schema before applying the ownership migration.
      await ensureCoinAccountSchema();
      await pool.query(`create table if not exists public.tts_board (
        id integer primary key default 1 check (id = 1),
        letters jsonb not null default '{}'::jsonb,
        status text not null default 'open' check (status in ('open','claimed')),
        winner_username text,
        winner_at timestamptz,
        updated_at timestamptz not null default now(),
        reward_round_id bigint not null default 1
      )`);
      await pool.query("alter table public.tts_board add column if not exists layout_version integer not null default 1");
      await pool.query("alter table public.tts_board add column if not exists reward_round_id bigint not null default 1");
      await pool.query(`create table if not exists public.tts_entries (
        participant_id varchar(80) primary key,
        username varchar(40) not null,
        letters jsonb not null default '{}'::jsonb,
        updated_at timestamptz not null default now(),
        user_id bigint references public.omogek_users(id) on delete cascade
      )`);
      await pool.query("alter table public.tts_entries add column if not exists user_id bigint references public.omogek_users(id) on delete cascade");
      await pool.query(`update public.tts_entries e set user_id=u.id
        from public.omogek_users u
        where e.user_id is null and lower(e.username)=lower(u.roblox_username)`);
      await pool.query(`create table if not exists public.tts_winners (
        id bigserial primary key,
        username varchar(40) not null,
        winner_at timestamptz not null,
        puzzle_version integer not null
      )`);
      await pool.query("insert into public.tts_board (id) values (1) on conflict (id) do nothing");

      // Lock the singleton board so concurrent serverless instances archive the
      // previous winner exactly once before opening the new puzzle.
      const client = await pool.connect();
      try {
        await client.query("begin");
        const current = await client.query(
          "select layout_version, status, winner_username, winner_at from public.tts_board where id=1 for update"
        );
        const board = current.rows[0];
        if (board && Number(board.layout_version) < 12) {
          if (board.status === "claimed" && board.winner_username) {
            await client.query(
              "insert into public.tts_winners (username, winner_at, puzzle_version) values ($1,$2,$3)",
              [board.winner_username, board.winner_at || new Date(), board.layout_version]
            );
          }
          await client.query("delete from public.tts_entries");
          await client.query(
            "update public.tts_board set letters='{}'::jsonb, status='open', winner_username=null, winner_at=null, layout_version=12, reward_round_id=reward_round_id+1, updated_at=now() where id=1"
          );
        }
        await client.query("commit");
      } catch (error) {
        try { await client.query("rollback"); } catch (_) {}
        throw error;
      } finally {
        client.release();
      }
    })().catch(error => {
      // Allow a later request to retry schema initialization after a transient failure.
      ttsTableReady = null;
      console.error("TTS_SCHEMA_INIT_ERROR", error);
      throw error;
    });
  }
  return ttsTableReady;
}
function validParticipantId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(value);
}
function ttsCompletedWords(letters) {
  const allLetters = { ...TTS_GIVEN, ...letters };
  return TTS_ENTRIES.filter(entry => {
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    return [...entry.answer].every((ch, i) =>
      allLetters[(entry.row + dr * i) + "," + (entry.col + dc * i)] === ch
    );
  }).map(entry => entry.direction + ":" + entry.number);
}
function ttsPublicState(row, letters = {}) {
  const completedWords = ttsCompletedWords(letters);
  const completedCells = new Set();
  for (const entry of TTS_ENTRIES) {
    if (!completedWords.includes(entry.direction + ":" + entry.number)) continue;
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    for (let i = 0; i < entry.answer.length; i++) {
      completedCells.add((entry.row + dr * i) + "," + (entry.col + dc * i));
    }
  }
  return {
    rows: TTS_ROWS, cols: TTS_COLS, layoutVersion: 12, cells: Object.keys(TTS_CELLS),
    letters: { ...TTS_GIVEN, ...letters }, fixedCells: Object.keys(TTS_GIVEN), status: row.status, winner: row.winner_username, winnerAt: row.winner_at,
    total: Object.keys(TTS_CELLS).length - Object.keys(TTS_GIVEN).length, filled: Object.keys(letters).filter(key => !TTS_GIVEN.hasOwnProperty(key)).length,
    completedWords, completedCells: [...completedCells],
    clues: TTS_ENTRIES.map(({number,direction,clue,row,col,answer}) => ({
      number, direction, clue, row, col, length: answer.length
    }))
  };
}
// Lightweight TTS presence. Cache schema setup per warm serverless instance;
// table/index DDL must not run on every heartbeat or online-count request.
let ttsPresenceReady;
async function ensureTtsPresenceTable() {
  if (!ttsPresenceReady) {
    ttsPresenceReady = (async () => {
      await pool.query(`create table if not exists public.tts_presence (
        participant_id varchar(80) primary key,
        username varchar(40) not null default '',
        last_seen timestamptz not null default now()
      )`);
      await pool.query("alter table public.tts_presence add column if not exists username varchar(40) not null default ''");
      await pool.query("create index if not exists tts_presence_last_seen_idx on public.tts_presence (last_seen)");
    })().catch(error => {
      ttsPresenceReady = null;
      console.error("TTS_PRESENCE_INIT_ERROR", error);
      throw error;
    });
  }
  return ttsPresenceReady;
}
app.post("/api/tts/heartbeat", coinAuth, async (req, res) => {
  const participantId = req.body.participantId;
  const username = req.coinUser.roblox_username;
  if (!validParticipantId(participantId)) return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsPresenceTable();
    await pool.query(
      "insert into public.tts_presence (participant_id,username,last_seen) values ($1,$2,now()) on conflict (participant_id) do update set username=case when $2 <> '' then $2 else public.tts_presence.username end,last_seen=now()",
      [participantId, username]
    );
    // Stale presence rows are ignored by the time-windowed count; avoid a DELETE
    // on every heartbeat, which adds write load during a live quiz.
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal memperbarui status online." });
  }
});
app.get("/api/tts/online", async (_req, res) => {
  try {
    await ensureTtsPresenceTable();
    const { rows } = await pool.query("select count(*)::int as count from public.tts_presence where last_seen >= now() - interval '45 seconds'");
    res.json({ count: rows[0].count });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal memuat jumlah peserta online." });
  }
});
app.get("/api/admin/tts/online", adminOnly, async (_req, res) => {
  try {
    await ensureTtsPresenceTable();
    const { rows } = await pool.query(
      "select username from public.tts_presence where last_seen >= now() - interval '45 seconds' order by lower(username) asc, last_seen desc"
    );
    const participants = rows.map(row => ({ username: row.username || "Tanpa nama" }));
    res.json({ count: participants.length, participants });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal memuat daftar peserta online." });
  }
});

app.get("/api/tts/state", coinAuth, async (req, res) => {
  const participantId = req.query.participantId;
  if (!validParticipantId(participantId)) return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsTable();
    const [boardResult, entryResult] = await Promise.all([
      pool.query("select status, winner_username, winner_at, layout_version from public.tts_board where id=1"),
      pool.query("select letters from public.tts_entries where participant_id=$1 and user_id=$2", [participantId, req.coinUser.id])
    ]);
    res.json(ttsPublicState(boardResult.rows[0], entryResult.rows[0]?.letters || {}));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal memuat papan TTS." });
  }
});
app.post("/api/tts/fill", coinAuth, async (req, res) => {
  const username = req.coinUser.roblox_username;
  const participantId = req.body.participantId;
  const row = Number(req.body.row);
  const col = Number(req.body.col);
  const letter = cleanText(req.body.letter, 1).toUpperCase();
  if (!username || !validParticipantId(participantId) || !Number.isInteger(row) || !Number.isInteger(col) || !/^[A-Z]$/.test(letter))
    return res.status(400).json({ error: "Nama peserta, ID peserta, dan satu huruf wajib diisi." });
  const key = row + "," + col;
  if (Object.prototype.hasOwnProperty.call(TTS_GIVEN, key))
    return res.status(400).json({ error: "Kotak ini sudah diberikan sebagai jawaban awal." });
  if (!Object.prototype.hasOwnProperty.call(TTS_CELLS, key))
    return res.status(400).json({ error: "Kotak tidak valid." });
  let client;
  try {
    // Acquire inside try so pool timeouts are returned as a controlled API error.
    client = await pool.connect();
    await ensureTtsTable();
    await client.query("begin");
    const found = await client.query("select status, winner_username, winner_at, layout_version, reward_round_id from public.tts_board where id=1 for update");
    const board = found.rows[0];
    if (board.status === "claimed") {
      await client.query("commit");
      const own = await client.query("select letters from public.tts_entries where participant_id=$1 and user_id=$2", [participantId, req.coinUser.id]);
      return res.status(409).json({ ...ttsPublicState(board, own.rows[0]?.letters || {}), message: "TTS sudah diselesaikan." });
    }
    const own = await client.query("select letters from public.tts_entries where participant_id=$1 and user_id=$2 for update", [participantId, req.coinUser.id]);
    const letters = { ...(own.rows[0]?.letters || {}), [key]: letter };
    const completedWords = ttsCompletedWords(letters);
    const completed = completedWords.length === TTS_ENTRIES.length;
    const saved = await client.query(
      `insert into public.tts_entries (participant_id, username, letters, updated_at, user_id)
       values ($1,$2,$3::jsonb,now(),$4)
       on conflict (participant_id) do update set username=excluded.username, letters=excluded.letters, updated_at=now()
       where public.tts_entries.user_id=excluded.user_id`,
      [participantId, username, JSON.stringify(letters), req.coinUser.id]
    );
    if (!saved.rowCount) {
      await client.query("rollback");
      return res.status(403).json({ error: "ID peserta ini sudah terhubung ke akun OMOGEK lain. Muat ulang halaman untuk membuat ID baru." });
    }
    let finalBoard = board;
    if (completed) {
      const winnerUpdate = await client.query(
        "update public.tts_board set status='claimed', winner_username=$1, winner_at=now(), updated_at=now() where id=1 and status='open' returning status, winner_username, winner_at",
        [username]
      );
      if (winnerUpdate.rowCount) { finalBoard = winnerUpdate.rows[0]; await coinCreditGameReward(client, "tts", board.reward_round_id, req.coinUser.id); }
      else {
        const latest = await client.query("select status, winner_username, winner_at from public.tts_board where id=1");
        finalBoard = latest.rows[0];
      }
    }
    await client.query("commit");
    const state = ttsPublicState(finalBoard, letters);
    return res.json({ ...state, won: completed && finalBoard.winner_username === username, message: completed ? "Selamat! Kamu menyelesaikan seluruh TTS!" : "Jawaban tersimpan." });
  } catch (e) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error(e);
    res.status(500).json({ error: "Gagal menyimpan jawaban." });
  } finally {
    if (client) client.release();
  }
});
app.post("/api/tts/reset-self", coinAuth, async (req, res) => {
  const participantId = req.body.participantId;
  if (!validParticipantId(participantId))
    return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsTable();
    const board = await pool.query("select status from public.tts_board where id=1");
    if (!board.rows[0] || board.rows[0].status === "claimed")
      return res.status(409).json({ error: "TTS sudah selesai dan tidak bisa direset." });
    await pool.query("delete from public.tts_entries where participant_id=$1 and user_id=$2", [participantId, req.coinUser.id]);
    return res.json({ ok: true, message: "Jawaban kamu berhasil direset." });
  } catch (e) {
    console.error("TTS_SELF_RESET_ERROR", e);
    return res.status(500).json({ error: "Gagal mereset jawaban. Coba lagi." });
  }
});
app.post("/api/admin/tts/reset", adminOnly, async (_req, res) => {
  let client;
  try {
    await ensureTtsTable();
    client = await pool.connect();
    await client.query("begin");
    await client.query("select id from public.tts_board where id=1 for update");
    await client.query("delete from public.tts_entries");
    await client.query("update public.tts_board set letters='{}'::jsonb, status='open', winner_username=null, winner_at=null, reward_round_id=reward_round_id+1, updated_at=now() where id=1");
    await client.query("commit");
    res.json({ ok: true, message: "Papan TTS berhasil direset." });
  } catch (e) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error(e);
    res.status(500).json({ error: "Gagal mereset papan TTS." });
  } finally {
    if (client) client.release();
  }
});


// OMOGEK Tebak Gambar — host-controlled zoom reveal.
let tgSchemaReady;
async function ensureTgSchema() {
  if (!tgSchemaReady) {
    tgSchemaReady = (async () => {
      await pool.query(`create table if not exists public.tg_rounds (
        id bigserial primary key,
        image_data text not null,
        image_type varchar(40) not null,
        answer varchar(100) not null,
        accepted_answers jsonb not null default '[]'::jsonb,
        zoom_level integer not null default 8,
        status text not null default 'open' check (status in ('open','won','closed')),
        winner_username varchar(40),
        winner_at timestamptz,
        created_at timestamptz not null default now()
      )`);
      await pool.query(`create table if not exists public.tg_presence (
        participant_id varchar(80) primary key,
        username varchar(40) not null,
        last_seen timestamptz not null default now()
      )`);
      await pool.query("create index if not exists tg_presence_last_seen_idx on public.tg_presence (last_seen)");
      // Remove only round #1, explicitly identified by the owner as a test round.
      await pool.query("alter table public.tg_rounds add column if not exists clue varchar(250) not null default ''");
      await pool.query("alter table public.tg_rounds add column if not exists focus_x integer not null default 50");
      await pool.query("alter table public.tg_rounds add column if not exists focus_y integer not null default 50");
      await pool.query("alter table public.tg_rounds add column if not exists reward_round_id bigint not null default 1");
      await pool.query(`create table if not exists public.tg_answer_attempts (
        id bigserial primary key,
        round_id bigint not null references public.tg_rounds(id) on delete cascade,
        username_key varchar(40) not null,
        device_id varchar(80) not null,
        attempted_at timestamptz not null default now()
      )`);
      await pool.query("create index if not exists tg_answer_attempts_round_username_idx on public.tg_answer_attempts (round_id, username_key)");
      await pool.query("create index if not exists tg_answer_attempts_round_device_idx on public.tg_answer_attempts (round_id, device_id, attempted_at desc)");
      await pool.query("delete from public.tg_rounds where id = 1");
    })().catch(error => { tgSchemaReady = null; throw error; });
  }
  return tgSchemaReady;
}
function tgNormalize(value) {
  return cleanText(value, 100).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
app.get("/api/tebak-gambar/state", async (_req, res) => {
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("select r.id, (select count(*)::int from public.tg_rounds x where x.id <= r.id) as round_number, r.image_type, r.zoom_level, r.status, r.clue, r.focus_x, r.focus_y, r.answer, r.winner_username, r.winner_at, r.created_at from public.tg_rounds r order by (r.status='open') desc, r.id desc limit 1");
    const round = rows[0] || null;
    res.json({ round: round ? { ...round, answer: round.status === "won" ? round.answer : null, image_url: "/api/tebak-gambar/image/" + round.id } : null });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat permainan." }); }
});
app.get("/api/tebak-gambar/leaderboard", async (_req, res) => {
  try {
    await ensureTgSchema();
    const { rows } = await pool.query(
      "with numbered as (select id, row_number() over (order by id asc)::int as round_number, status, winner_username, answer, winner_at from public.tg_rounds) select id, round_number, winner_username, answer, winner_at from numbered where status='won' and winner_username is not null order by round_number asc limit 100"
    );
    res.json({ winners: rows });
  } catch (e) {
    console.error("TEBAK_GAMBAR_LEADERBOARD_ERROR", e);
    res.status(500).json({ error: "Gagal memuat leaderboard pemenang." });
  }
});
app.get("/api/tebak-gambar/image/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("select image_data, image_type from public.tg_rounds where id=$1", [id]);
    if (!rows.length) return res.sendStatus(404);
    const raw = String(rows[0].image_data).split(",").pop();
    const buffer = Buffer.from(raw, "base64");
    res.set("Content-Type", rows[0].image_type);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.send(buffer);
  } catch (e) { console.error(e); res.sendStatus(500); }
});
app.post("/api/tebak-gambar/heartbeat", coinAuth, async (req, res) => {
  const participantId = req.body.participantId;
  const username = req.coinUser.roblox_username;
  if (!validParticipantId(participantId)) return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTgSchema();
    await pool.query("insert into public.tg_presence (participant_id,username,last_seen) values ($1,$2,now()) on conflict (participant_id) do update set username=excluded.username,last_seen=now()", [participantId,username]);
    const { rows } = await pool.query("select count(*)::int as count from public.tg_presence where last_seen >= now() - interval '45 seconds'");
    res.json({ count: rows[0].count });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memperbarui peserta online." }); }
});
app.get("/api/admin/tebak-gambar/online", adminOnly, async (_req, res) => {
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("select username from public.tg_presence where last_seen >= now() - interval '45 seconds' order by lower(username) asc, last_seen desc");
    const participants = rows.map(row => ({ username: row.username || "Peserta" }));
    res.json({ count: participants.length, participants });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat daftar peserta online." }); }
});
app.post("/api/tebak-gambar/answer", coinAuth, async (req, res) => {
  const username = req.coinUser.roblox_username;
  const usernameKey = username.toLocaleLowerCase("id-ID");
  const answer = tgNormalize(req.body.answer);
  const roundId = Number(req.body.roundId);
  const deviceId = req.body.deviceId;
  if (!username || !answer || !Number.isSafeInteger(roundId) || !validParticipantId(deviceId))
    return res.status(400).json({ status: "INVALID", error: "Username, jawaban, dan ID perangkat wajib diisi." });
  let client;
  try {
    await ensureTgSchema();
    client = await pool.connect();
    await client.query("begin");
    const found = await client.query("select id, answer, accepted_answers, status, winner_username, reward_round_id from public.tg_rounds where id=$1 for update", [roundId]);
    if (!found.rowCount) { await client.query("rollback"); return res.status(404).json({ status: "NOT_FOUND" }); }
    const round = found.rows[0];
    if (round.status === "won") { await client.query("commit"); return res.status(409).json({ status: "WON", winner: round.winner_username }); }
    if (round.status !== "open") { await client.query("commit"); return res.status(409).json({ status: "CLOSED" }); }

    const recent = await client.query(
      "select extract(epoch from (now()-max(attempted_at)))*1000 as elapsed_ms from public.tg_answer_attempts where round_id=$1 and device_id=$2",
      [roundId, deviceId]
    );
    const elapsedMs = recent.rows[0]?.elapsed_ms == null ? null : Number(recent.rows[0].elapsed_ms);
    if (elapsedMs !== null && elapsedMs < 2000) {
      await client.query("commit");
      return res.json({ status: "TOO_FAST", remainingMs: Math.ceil(2000-elapsedMs), error: "Tunggu 2 detik sebelum mengirim jawaban berikutnya." });
    }

    const counts = await client.query(
      `select
        (select count(*)::int from public.tg_answer_attempts where round_id=$1 and username_key=$2) as username_count,
        (select count(*)::int from public.tg_answer_attempts where round_id=$1 and device_id=$3) as device_count`,
      [roundId, usernameKey, deviceId]
    );
    const usernameCount = counts.rows[0].username_count;
    const deviceCount = counts.rows[0].device_count;
    if (usernameCount >= 5 || deviceCount >= 5) {
      await client.query("commit");
      return res.json({
        status: "LIMIT",
        remaining: 0,
        error: usernameCount >= 5
          ? "Batas 5 percobaan untuk username ini sudah habis pada ronde ini."
          : "Batas 5 percobaan dari perangkat ini sudah habis pada ronde ini."
      });
    }

    await client.query(
      "insert into public.tg_answer_attempts (round_id,username_key,device_id) values ($1,$2,$3)",
      [roundId, usernameKey, deviceId]
    );
    const accepted = [round.answer, ...(round.accepted_answers || [])].map(tgNormalize);
    const correct = accepted.includes(answer);
    const remaining = Math.max(0, Math.min(5-(usernameCount+1), 5-(deviceCount+1)));
    if (!correct) {
      await client.query("commit");
      return res.json({ status: "WRONG", remaining, error: "Jawaban belum tepat. Sisa percobaan: " + remaining + "." });
    }
    await client.query("update public.tg_rounds set status='won', winner_username=$2, winner_at=now() where id=$1", [roundId, username]);
    await coinCreditGameReward(client, "tebak_gambar", String(round.id) + ":" + String(round.reward_round_id), req.coinUser.id);
    await client.query("commit");
    res.json({ status: "SUCCESS", winner: username, remaining });
  } catch (e) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error(e); res.status(500).json({ status: "ERROR", error: "Gagal memeriksa jawaban." });
  } finally { if (client) client.release(); }
});
app.post("/api/admin/tebak-gambar/rounds", adminOnly, async (req, res) => {
  const imageData = typeof req.body.imageData === "string" ? req.body.imageData : "";
  const imageType = cleanText(req.body.imageType, 40).toLowerCase();
  const answer = cleanText(req.body.answer, 100);
  const clue = cleanText(req.body.clue, 250);
  const focusX = Math.max(0, Math.min(100, Math.round(Number(req.body.focusX ?? 50))));
  const focusY = Math.max(0, Math.min(100, Math.round(Number(req.body.focusY ?? 50))));
  const accepted = Array.isArray(req.body.acceptedAnswers) ? req.body.acceptedAnswers.map(x => cleanText(x,100)).filter(Boolean).slice(0,10) : [];
  const match = imageData.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[1] !== imageType || imageData.length > 4700000 || !answer) return res.status(400).json({ error: "Gambar (PNG/JPG/WEBP maksimal sekitar 3,5 MB) dan jawaban wajib diisi." });
  try {
    await ensureTgSchema();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("update public.tg_rounds set status='closed' where status='open'");
      const { rows } = await client.query(
        "insert into public.tg_rounds (image_data,image_type,answer,accepted_answers,clue,focus_x,focus_y,zoom_level,status) values ($1,$2,$3,$4::jsonb,$5,$6,$7,8,'open') returning id,zoom_level,status,created_at",
        [imageData,imageType,answer,JSON.stringify(accepted),clue,focusX,focusY]
      );
      const numbered = await client.query("select count(*)::int as round_number from public.tg_rounds where id <= $1", [rows[0].id]);
      rows[0].round_number = numbered.rows[0].round_number;
      await client.query("commit");
      res.json({ round: rows[0] });
    } catch (e) { try { await client.query("rollback"); } catch (_) {} throw e; }
    finally { client.release(); }
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal membuat ronde baru." }); }
});
app.delete("/api/admin/tebak-gambar/rounds/:id", adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Ronde tidak valid." });
  try {
    await ensureTgSchema();
    const { rows } = await pool.query(
      "delete from public.tg_rounds where id=$1 and status <> 'won' returning id",
      [id]
    );
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak ditemukan atau sudah memiliki pemenang. Riwayat pemenang tidak dapat dihapus dari tombol ini." });
    res.json({ ok: true, deletedId: rows[0].id });
  } catch (error) {
    console.error("TEBAK_GAMBAR_DELETE_ERROR", error);
    res.status(500).json({ error: "Gagal menghapus ronde." });
  }
});
app.post("/api/admin/tebak-gambar/new-session", adminOnly, async (_req, res) => {
  let client;
  try {
    await ensureTgSchema();
    client = await pool.connect();
    await client.query("begin");
    await client.query("select id from public.tg_rounds where status='won' for update");
    await client.query("delete from public.tg_answer_attempts where round_id in (select id from public.tg_rounds where status='won')");
    const { rowCount } = await client.query(
      "update public.tg_rounds set status='open', winner_username=null, winner_at=null, zoom_level=8, reward_round_id=reward_round_id+1 where status='won'"
    );
    await client.query("commit");
    res.json({ ok: true, clearedWinners: rowCount });
  } catch (error) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error("TEBAK_GAMBAR_NEW_SESSION_ERROR", error);
    res.status(500).json({ error: "Gagal menghapus leaderboard." });
  } finally {
    if (client) client.release();
  }
});
app.post("/api/admin/tebak-gambar/replay-winner", adminOnly, async (req, res) => {
  const id = Number(req.body.roundId);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Ronde tidak valid." });
  let client;
  try {
    await ensureTgSchema();
    client = await pool.connect();
    await client.query("begin");
    await client.query("select id from public.tg_rounds where id=$1 and status='won' for update", [id]);
    await client.query("delete from public.tg_answer_attempts where round_id=$1", [id]);
    const { rows } = await client.query(
      "update public.tg_rounds set status='open', winner_username=null, winner_at=null, zoom_level=8, reward_round_id=reward_round_id+1 where id=$1 and status='won' returning id, status, zoom_level",
      [id]
    );
    if (!rows.length) {
      await client.query("rollback");
      return res.status(409).json({ error: "Pemenang tidak ditemukan atau ronde sudah dibuka kembali." });
    }
    await client.query("commit");
    res.json({ ok: true, round: rows[0] });
  } catch (error) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error("TEBAK_GAMBAR_REPLAY_WINNER_ERROR", error);
    res.status(500).json({ error: "Gagal membuka ulang ronde pemenang." });
  } finally {
    if (client) client.release();
  }
});
app.post("/api/admin/tebak-gambar/reveal", adminOnly, async (req, res) => {
  const id = Number(req.body.roundId);
  if (!Number.isSafeInteger(id)) return res.status(400).json({ error: "Ronde tidak valid." });
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("update public.tg_rounds set zoom_level=greatest(1,zoom_level-1) where id=$1 and status='open' returning zoom_level,status", [id]);
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak aktif atau sudah selesai." });
    res.json({ round: rows[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memperjelas gambar." }); }
});
app.post("/api/admin/tebak-gambar/close", adminOnly, async (req, res) => {
  const id = Number(req.body.roundId);
  if (!Number.isSafeInteger(id)) return res.status(400).json({ error: "Ronde tidak valid." });
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("update public.tg_rounds set status='closed' where id=$1 and status='open' returning id,status", [id]);
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak aktif." });
    res.json({ round: rows[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal menutup ronde." }); }
});


/* OMOGEK Cari Kata - shared word-search rounds with per-player progress. */
let wordSearchSchemaReady;
async function ensureWordSearchSchema(){
  if(!wordSearchSchemaReady){
    wordSearchSchemaReady=(async()=>{
      await pool.query(`create table if not exists public.word_search_rounds(
        id bigserial primary key,title varchar(60) not null,words jsonb not null,grid jsonb not null,
        status text not null default 'open' check(status in ('open','won','closed')),
        winner_username varchar(40),winner_at timestamptz,created_at timestamptz not null default now()
      )`);
      await pool.query(`create table if not exists public.word_search_progress(
        round_id bigint not null references public.word_search_rounds(id) on delete cascade,
        username_key varchar(40) not null,username varchar(40) not null,found_words jsonb not null default '[]'::jsonb,
        updated_at timestamptz not null default now(),primary key(round_id,username_key)
      )`);
    })().catch(e=>{wordSearchSchemaReady=null;throw e;});
  }
  return wordSearchSchemaReady;
}
function findWordCells(grid,foundWords){
  const cells=new Set(),size=grid.length,dirs=[[0,1],[1,0],[0,-1],[-1,0],[1,1],[1,-1],[-1,1],[-1,-1]];
  for(const raw of foundWords){const word=String(raw).toUpperCase();for(let r=0;r<size;r++)for(let c=0;c<size;c++)for(const [dr,dc] of dirs){const er=r+dr*(word.length-1),ec=c+dc*(word.length-1);if(er<0||er>=size||ec<0||ec>=size)continue;let ok=true;for(let i=0;i<word.length;i++)if(grid[r+dr*i][c+dc*i]!==word[i]){ok=false;break}if(ok)for(let i=0;i<word.length;i++)cells.add((r+dr*i)+","+(c+dc*i));}}
  return [...cells];
}
function makeWordGrid(words){
  const size=12,grid=Array.from({length:size},()=>Array(size).fill(''));
  const dirs=[[0,1],[1,0],[0,-1],[-1,0],[1,1],[1,-1],[-1,1],[-1,-1]];
  for(const word of [...words].sort((a,b)=>b.length-a.length)){
    let placed=false;
    for(let attempt=0;attempt<500&&!placed;attempt++){
      const [dr,dc]=dirs[Math.floor(Math.random()*dirs.length)];
      const r=Math.floor(Math.random()*size),c=Math.floor(Math.random()*size);
      const er=r+dr*(word.length-1),ec=c+dc*(word.length-1);
      if(er<0||er>=size||ec<0||ec>=size)continue;
      let ok=true;for(let i=0;i<word.length;i++){const ch=grid[r+dr*i][c+dc*i];if(ch&&ch!==word[i]){ok=false;break}}
      if(!ok)continue;for(let i=0;i<word.length;i++)grid[r+dr*i][c+dc*i]=word[i];placed=true;
    }
    if(!placed)throw new Error("Kata terlalu panjang atau papan tidak cukup. Kurangi jumlah kata.");
  }
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for(let r=0;r<size;r++)for(let c=0;c<size;c++)if(!grid[r][c])grid[r][c]=alphabet[Math.floor(Math.random()*alphabet.length)];
  return grid;
}
let wordSearchPresenceReady;
async function ensureWordSearchPresence(){
 if(!wordSearchPresenceReady){wordSearchPresenceReady=(async()=>{
  await pool.query(`create table if not exists public.word_search_presence(round_id bigint not null references public.word_search_rounds(id) on delete cascade,participant_id varchar(80) not null,last_seen timestamptz not null default now(),primary key(round_id,participant_id))`);
  await pool.query("create index if not exists word_search_presence_last_seen_idx on public.word_search_presence(round_id,last_seen)");
 })().catch(e=>{wordSearchPresenceReady=null;throw e;});}
 return wordSearchPresenceReady;
}
app.post("/api/cari-kata/heartbeat",coinAuth,async(req,res)=>{
 const roundId=Number(req.body.roundId),participantId=req.body.participantId;
 if(!Number.isSafeInteger(roundId)||!validParticipantId(participantId))return res.status(400).json({error:"Data peserta tidak valid."});
 try{await ensureWordSearchSchema();await ensureWordSearchPresence();
  const active=await pool.query("select id from public.word_search_rounds where id=$1 and status in ('open','won')",[roundId]);
  if(!active.rowCount)return res.json({count:0});
  await pool.query("insert into public.word_search_presence(round_id,participant_id,last_seen) values($1,$2,now()) on conflict(round_id,participant_id) do update set last_seen=now()",[roundId,participantId]);
  const q=await pool.query("select count(*)::int as count from public.word_search_presence where round_id=$1 and last_seen>=now()-interval '45 seconds'",[roundId]);res.json({count:q.rows[0].count});
 }catch(e){console.error(e);res.status(500).json({error:"Gagal memperbarui peserta online."});}
});
app.get("/api/admin/cari-kata/words",adminOnly,async(req,res)=>{
 const roundId=Number(req.query.roundId);if(!Number.isSafeInteger(roundId))return res.status(400).json({error:"ID ronde tidak valid."});
 try{await ensureWordSearchSchema();const q=await pool.query("select words from public.word_search_rounds where id=$1",[roundId]);if(!q.rows.length)return res.status(404).json({error:"Ronde tidak ditemukan."});res.json({words:q.rows[0].words||[]});}
 catch(e){console.error(e);res.status(500).json({error:"Gagal memuat daftar kata admin."});}
});
app.get("/api/cari-kata/state",async(_req,res)=>{
  try{await ensureWordSearchSchema();const {rows}=await pool.query("select id,title,jsonb_array_length(words)::int as word_count,grid,status,winner_username,winner_at from public.word_search_rounds where status in ('open','won') order by id desc limit 1");res.json({round:rows[0]||null});}
  catch(e){console.error(e);res.status(500).json({error:"Gagal memuat ronde cari kata."});}
});
app.get("/api/cari-kata/progress",coinAuth,async(req,res)=>{
  const roundId=Number(req.query.roundId),username=req.coinUser.roblox_username.toLocaleLowerCase("id-ID");
  if(!Number.isSafeInteger(roundId)||!username)return res.status(400).json({error:"Data peserta tidak valid."});
  try{await ensureWordSearchSchema();const {rows}=await pool.query("select found_words from public.word_search_progress where round_id=$1 and username_key=$2",[roundId,username]);const foundWords=rows[0]?.found_words||[];const round=await pool.query("select grid from public.word_search_rounds where id=$1",[roundId]);res.json({foundCount:foundWords.length,foundCells:round.rows[0]?findWordCells(round.rows[0].grid,foundWords):[]});}
  catch(e){console.error(e);res.status(500).json({error:"Gagal memuat progress."});}
});
app.post("/api/cari-kata/claim",coinAuth,async(req,res)=>{
  const roundId=Number(req.body.roundId),username=req.coinUser.roblox_username,usernameKey=username.toLocaleLowerCase("id-ID"),word=cleanText(req.body.word,20).toUpperCase().replace(/[^A-Z]/g,"");
  if(!Number.isSafeInteger(roundId)||!username||word.length<2)return res.status(400).json({error:"Username atau pilihan kata tidak valid."});
  let client;
  try{
    await ensureWordSearchSchema();client=await pool.connect();await client.query("begin");
    const found=await client.query("select id,words,grid,status,winner_username from public.word_search_rounds where id=$1 for update",[roundId]);
    if(!found.rowCount){await client.query("rollback");return res.status(404).json({error:"Ronde tidak ditemukan."});}
    const round=found.rows[0];if(round.status!=="open"){await client.query("commit");return res.status(409).json({status:"CLOSED",error:"Ronde sudah ditutup."});}
    const words=(round.words||[]).map(x=>String(x).toUpperCase());
    const canonicalWord=words.find(w=>w===word||w.split("").reverse().join("")===word);
    if(!canonicalWord){await client.query("commit");return res.json({status:"WRONG"});}
    const prior=await client.query("select found_words from public.word_search_progress where round_id=$1 and username_key=$2 for update",[roundId,usernameKey]);
    const current=prior.rows[0]?.found_words||[];
    if(current.includes(canonicalWord)){await client.query("commit");return res.json({status:"ALREADY_FOUND",foundCount:current.length,foundCells:findWordCells(round.grid,current)});}
    const updated=[...current,canonicalWord];
    await client.query("insert into public.word_search_progress(round_id,username_key,username,found_words) values($1,$2,$3,$4::jsonb) on conflict(round_id,username_key) do update set username=excluded.username,found_words=excluded.found_words,updated_at=now()",[roundId,usernameKey,username,JSON.stringify(updated)]);
    const complete=words.every(w=>updated.includes(w));
    if(complete){
      const winnerUpdate=await client.query("update public.word_search_rounds set status='won',winner_username=$2,winner_at=now() where id=$1 and status='open' returning id",[roundId,username]);
      if(winnerUpdate.rowCount)await coinCreditGameReward(client, "cari_kata", roundId, req.coinUser.id);
      await client.query("commit");return res.json({status:"COMPLETE",foundCount:updated.length,foundCells:findWordCells(round.grid,updated),winner:username});
    }
    await client.query("commit");return res.json({status:"CORRECT",foundCount:updated.length,foundCells:findWordCells(round.grid,updated)});
  }catch(e){if(client){try{await client.query("rollback")}catch(_){}}console.error(e);res.status(500).json({error:"Gagal memvalidasi kata."});}
  finally{if(client)client.release();}
});
app.post("/api/admin/cari-kata/rounds",adminOnly,async(req,res)=>{
  const title=cleanText(req.body.title,60)||"Cari Kata";
  const words=Array.isArray(req.body.words)?[...new Set(req.body.words.map(x=>cleanText(x,16).toUpperCase().replace(/[^A-Z]/g,"")).filter(x=>x.length>=2))].slice(0,12):[];
  if(words.length<3)return res.status(400).json({error:"Masukkan minimal 3 kata yang berbeda."});
  if(words.some(w=>w.length>12))return res.status(400).json({error:"Maksimal panjang setiap kata adalah 12 huruf."});
  try{
    await ensureWordSearchSchema();const grid=makeWordGrid(words);const client=await pool.connect();
    try{await client.query("begin");await client.query("update public.word_search_rounds set status='closed' where status='open'");const {rows}=await client.query("insert into public.word_search_rounds(title,words,grid) values($1,$2::jsonb,$3::jsonb) returning id,title,words,grid,status,winner_username,winner_at",[title,JSON.stringify(words),JSON.stringify(grid)]);await client.query("commit");res.json({round:rows[0]});}
    catch(e){try{await client.query("rollback")}catch(_){}throw e;}finally{client.release();}
  }catch(e){console.error(e);res.status(500).json({error:e.message||"Gagal membuat ronde."});}
});
app.post("/api/admin/cari-kata/close",adminOnly,async(req,res)=>{
  const id=Number(req.body.roundId);if(!Number.isSafeInteger(id))return res.status(400).json({error:"ID ronde tidak valid."});
  try{await ensureWordSearchSchema();const {rows}=await pool.query("update public.word_search_rounds set status='closed' where id=$1 and status='open' returning id",[id]);if(!rows.length)return res.status(409).json({error:"Ronde tidak aktif."});res.json({ok:true});}
  catch(e){console.error(e);res.status(500).json({error:"Gagal menutup ronde."});}
});


// OMOGEK COIN accounts, sessions, wallets, and server-validated game rewards.
let coinAccountSchemaReady;
async function ensureCoinAccountSchema() {
  if (!coinAccountSchemaReady) {
    coinAccountSchemaReady = (async () => {
      await pool.query(`create table if not exists public.omogek_users (
        id bigserial primary key,
        username varchar(24) not null,
        username_key varchar(24) not null unique,
        password_hash text not null,
        roblox_username varchar(40) not null,
        email varchar(254),
        account_status text not null default 'active' check (account_status in ('active','disabled')),
        created_at timestamptz not null default now()
      )`);
      await pool.query(`create table if not exists public.omogek_wallets (
        user_id bigint primary key references public.omogek_users(id) on delete restrict,
        balance bigint not null default 0 check (balance >= 0),
        reserved_balance bigint not null default 0 check (reserved_balance >= 0 and reserved_balance <= balance),
        updated_at timestamptz not null default now()
      )`);
      await pool.query(`create table if not exists public.omogek_sessions (
        token_hash char(64) primary key,
        user_id bigint not null references public.omogek_users(id) on delete cascade,
        expires_at timestamptz not null,
        created_at timestamptz not null default now()
      )`);
      await pool.query("create index if not exists omogek_sessions_user_idx on public.omogek_sessions(user_id)");
      await pool.query("create table if not exists public.omogek_login_attempts (attempt_key char(64) primary key, window_started_at timestamptz not null default now(), attempts integer not null default 0, blocked_until timestamptz)");
      await pool.query("create unique index if not exists omogek_roblox_username_unique on public.omogek_users(lower(roblox_username))");
      await pool.query(`create table if not exists public.omogek_coin_transactions (
        id bigserial primary key,
        user_id bigint not null references public.omogek_users(id) on delete restrict,
        transaction_type text not null,
        amount bigint not null check (amount <> 0),
        description varchar(240) not null,
        reference_key varchar(120),
        created_at timestamptz not null default now()
      )`);
      await pool.query("create unique index if not exists omogek_coin_reference_unique on public.omogek_coin_transactions(reference_key) where reference_key is not null");
      await pool.query("alter table public.omogek_coin_transactions drop constraint if exists omogek_coin_transactions_amount_check");
      await pool.query("alter table public.omogek_coin_transactions add constraint omogek_coin_transactions_amount_check check (amount <> 0 or transaction_type in ('redemption_hold','redemption_refund'))");
      await pool.query("update public.omogek_coin_transactions set amount=0 where transaction_type in ('redemption_hold','redemption_refund') and amount <> 0");

      await pool.query("create index if not exists omogek_coin_history_idx on public.omogek_coin_transactions(user_id,created_at desc)");
      await pool.query(`create table if not exists public.omogek_game_reward_config (game_key varchar(40) primary key, amount bigint not null check (amount >= 0), enabled boolean not null default true, updated_at timestamptz not null default now())`);
      await pool.query(`create table if not exists public.omogek_game_rewards (id bigserial primary key, game_key varchar(40) not null, round_id varchar(80) not null, user_id bigint not null references public.omogek_users(id) on delete restrict, amount bigint not null check (amount >= 0), awarded_at timestamptz not null default now(), unique(game_key,round_id))`);
      await pool.query("insert into public.omogek_game_reward_config(game_key,amount) values ('redeem_race',100),('tts',100),('tebak_gambar',50),('cari_kata',75),('default',50) on conflict (game_key) do nothing");
      await pool.query(`create table if not exists public.omogek_coin_redemptions (
        id bigserial primary key, user_id bigint not null references public.omogek_users(id) on delete restrict,
        coin_amount bigint not null check (coin_amount >= 1000 and coin_amount % 1000 = 0),
        robux_amount bigint not null check (robux_amount = coin_amount / 100),
        status text not null default 'pending' check (status in ('pending','approved','rejected','paid')),
        request_key varchar(64),
        admin_note varchar(240), created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(), processed_at timestamptz
      )`);
      await pool.query("alter table public.omogek_coin_redemptions add column if not exists request_key varchar(64)");
      await pool.query("create unique index if not exists omogek_redemptions_request_key_idx on public.omogek_coin_redemptions(user_id,request_key) where request_key is not null");
      await pool.query("create index if not exists omogek_redemptions_user_idx on public.omogek_coin_redemptions(user_id,created_at desc)");
      await pool.query("create index if not exists omogek_redemptions_status_idx on public.omogek_coin_redemptions(status,created_at)");
      await pool.query(`create table if not exists public.omogek_coin_redemption_events (
        id bigserial primary key,
        redemption_id bigint not null references public.omogek_coin_redemptions(id) on delete restrict,
        event_type text not null check (event_type in ('requested','approved','rejected','paid')),
        actor_type text not null check (actor_type in ('user','admin','system')),
        actor_user_id bigint references public.omogek_users(id) on delete restrict,
        admin_actor varchar(80),
        note varchar(240),
        created_at timestamptz not null default now(),
        unique(redemption_id,event_type)
      )`);
      await pool.query("create index if not exists omogek_redemption_events_history_idx on public.omogek_coin_redemption_events(redemption_id,created_at)");
      await pool.query(`insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key)
        select r.user_id,'redemption_paid',-r.coin_amount,'Penukaran Robux telah dibayar (nominal '||r.robux_amount||' Robux)','redemption_paid:'||r.id
        from public.omogek_coin_redemptions r
        where r.status='paid' and not exists (select 1 from public.omogek_coin_transactions t where t.reference_key='redemption_paid:'||r.id)
        on conflict (reference_key) where reference_key is not null do nothing`);
      await pool.query(`create table if not exists public.omogek_coin_admin_audit (
        id bigserial primary key,
        user_id bigint not null references public.omogek_users(id) on delete restrict,
        admin_actor varchar(80) not null default 'admin',
        amount bigint not null check (amount <> 0),
        reason varchar(240) not null,
        created_at timestamptz not null default now()
      )`);
      await pool.query("create index if not exists omogek_coin_admin_audit_user_idx on public.omogek_coin_admin_audit(user_id,created_at desc)");
      await pool.query("alter table public.omogek_coin_admin_audit add column if not exists reference_key varchar(120)");
      await pool.query("create unique index if not exists omogek_coin_admin_audit_reference_unique on public.omogek_coin_admin_audit(reference_key) where reference_key is not null");
    })().catch(error => { coinAccountSchemaReady = null; console.error("OMOGEK_COIN_SCHEMA_ERROR", error); throw error; });
  }
  return coinAccountSchemaReady;
}
function coinCookie(req, name) {
  const raw = req.headers.cookie || "";
  const part = raw.split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  if (!part) return "";
  try { return decodeURIComponent(part.slice(name.length + 1)); }
  catch (_) { return ""; }
}
function coinTokenHash(token) { return crypto.createHash("sha256").update(token).digest("hex"); }
function coinSetSessionCookie(res, token, maxAge) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", "omogek_session=" + encodeURIComponent(token) + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + maxAge + secure);
}
async function coinAuth(req, res, next) {
  try {
    await ensureCoinAccountSchema();
    const token = coinCookie(req, "omogek_session");
    if (!token || token.length > 200) return res.status(401).json({ error: "Silakan login terlebih dahulu." });
    const { rows } = await pool.query(
      `select u.id,u.username,u.roblox_username,u.email,w.balance,w.reserved_balance
       from public.omogek_sessions s join public.omogek_users u on u.id=s.user_id
       join public.omogek_wallets w on w.user_id=u.id
       where s.token_hash=$1 and s.expires_at>now() and u.account_status='active'`,
      [coinTokenHash(token)]
    );
    if (!rows.length) return res.status(401).json({ error: "Sesi login berakhir. Silakan login kembali." });
    req.coinUser = rows[0]; next();
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memeriksa sesi akun." }); }
}
async function coinCreditGameReward(client, gameKey, roundId, userId) {
  return awardGameReward(client, gameKey, roundId, userId);
}
const { hashPassword: coinPasswordHash, verifyPassword: coinPasswordVerify } = require("./coin-password");
app.post("/api/coin/register", async (req, res) => {
  const username = cleanText(req.body.username, 24);
  const robloxUsername = cleanText(req.body.robloxUsername, 40);
  const email = cleanText(req.body.email, 254).toLowerCase() || null;
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return res.status(400).json({ error: "Username OMOGEK harus 3–24 karakter (huruf, angka, underscore)." });
  if (!/^[A-Za-z0-9_]{3,40}$/.test(robloxUsername)) return res.status(400).json({ error: "Roblox username tidak valid." });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: "Password harus 8–128 karakter." });
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return res.status(400).json({ error: "Format email tidak valid." });
  try {
    await ensureCoinAccountSchema();
    const ip = cleanText(req.ip || req.socket?.remoteAddress || "unknown", 100);
    const attemptKey = coinTokenHash("omogek-register|" + ip);
    const limit = await pool.query(`
      insert into public.omogek_login_attempts(attempt_key,window_started_at,attempts,blocked_until)
      values($1,now(),1,null)
      on conflict(attempt_key) do update set
        window_started_at=case
          when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
            or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now())
            or (public.omogek_login_attempts.blocked_until is null and public.omogek_login_attempts.attempts >= 4) then now()
          else public.omogek_login_attempts.window_started_at end,
        attempts=case
          when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
            or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now()) then 1
          else public.omogek_login_attempts.attempts+1 end,
        blocked_until=case
          when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
            or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now()) then null
          when public.omogek_login_attempts.blocked_until > now() then public.omogek_login_attempts.blocked_until
          when public.omogek_login_attempts.attempts >= 4 then now()+interval '15 minutes'
          else public.omogek_login_attempts.blocked_until
        end
      returning attempts,blocked_until
    `, [attemptKey]);
    if (limit.rows[0].blocked_until && new Date(limit.rows[0].blocked_until).getTime() > Date.now()) {
      return res.status(429).json({ error: "Terlalu banyak percobaan registrasi. Coba lagi dalam 15 menit." });
    }
    const passwordHash = await coinPasswordHash(password);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const inserted = await client.query(
        "insert into public.omogek_users(username,username_key,password_hash,roblox_username,email) values($1,$2,$3,$4,$5) returning id,username,roblox_username,email",
        [username, username.toLowerCase(), passwordHash, robloxUsername, email]
      );
      await client.query("insert into public.omogek_wallets(user_id,balance) values($1,0)", [inserted.rows[0].id]);
      const token = crypto.randomBytes(32).toString("hex");
      await client.query("insert into public.omogek_sessions(token_hash,user_id,expires_at) values($1,$2,now()+interval '30 days')", [coinTokenHash(token), inserted.rows[0].id]);
      await client.query("commit");
      coinSetSessionCookie(res, token, 60 * 60 * 24 * 30);
      return res.status(201).json({ ok: true, user: inserted.rows[0], balance: 0 });
    } catch (e) { try { await client.query("rollback"); } catch (_) {} if (e.code === "23505") return res.status(409).json({ error: "Username OMOGEK atau Roblox username sudah terdaftar." }); throw e; }
    finally { client.release(); }
  } catch (e) { console.error("OMOGEK_REGISTER_ERROR", e); return res.status(500).json({ error: "Registrasi gagal. Silakan coba lagi." }); }
});
app.post("/api/coin/login", async (req, res) => {
  const username = cleanText(req.body.username, 24).toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (!username || !password) return res.status(400).json({ error: "Username dan password wajib diisi." });
  try {
    await ensureCoinAccountSchema();
    const ip = cleanText(req.ip || req.socket?.remoteAddress || "unknown", 100);
    const attemptKey = coinTokenHash("omogek-login|" + ip + "|" + username);
    const limit = await pool.query("insert into public.omogek_login_attempts(attempt_key,window_started_at,attempts,blocked_until) values($1,now(),0,null) on conflict(attempt_key) do update set window_started_at=case when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes' then now() else public.omogek_login_attempts.window_started_at end, attempts=case when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes' then 0 else public.omogek_login_attempts.attempts end, blocked_until=case when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes' then null else public.omogek_login_attempts.blocked_until end returning attempts,blocked_until",[attemptKey]);
    if(limit.rows[0].blocked_until && new Date(limit.rows[0].blocked_until).getTime()>Date.now()) return res.status(429).json({error:"Terlalu banyak percobaan login. Coba lagi dalam 15 menit."});
    const { rows } = await pool.query("select id,username,password_hash,account_status from public.omogek_users where username_key=$1", [username]);
    const user = rows[0];
    if (!user || user.account_status !== "active" || !(await coinPasswordVerify(password, user.password_hash))) {
      const failed=await pool.query("update public.omogek_login_attempts set attempts=attempts+1, blocked_until=case when attempts+1 >= 5 then now()+interval '15 minutes' else blocked_until end where attempt_key=$1 returning attempts,blocked_until",[attemptKey]);
      if(failed.rows[0].attempts>=5) return res.status(429).json({error:"Terlalu banyak percobaan login. Coba lagi dalam 15 menit."});
      return res.status(401).json({ error: "Username atau password salah." });
    }
    await pool.query("delete from public.omogek_login_attempts where attempt_key=$1",[attemptKey]);
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query("insert into public.omogek_sessions(token_hash,user_id,expires_at) values($1,$2,now()+interval '30 days')", [coinTokenHash(token), user.id]);
    coinSetSessionCookie(res, token, 60 * 60 * 24 * 30);
    return res.json({ ok: true });
  } catch (e) { console.error("OMOGEK_LOGIN_ERROR", e); return res.status(500).json({ error: "Login gagal. Silakan coba lagi." }); }
});
app.get("/api/coin/me", coinAuth, async (req, res) => {
  try {
    const { rows } = await pool.query("select id,transaction_type,amount,description,created_at from public.omogek_coin_transactions where user_id=$1 order by created_at desc limit 30", [req.coinUser.id]);
    const totalBalance=coinBigInt(req.coinUser.balance),reservedBalance=coinBigInt(req.coinUser.reserved_balance);
    res.json({ user: { username: req.coinUser.username, robloxUsername: req.coinUser.roblox_username, email: req.coinUser.email }, wallet: { balance: coinJsonInteger(totalBalance-reservedBalance), totalBalance: coinJsonInteger(totalBalance), reservedBalance: coinJsonInteger(reservedBalance) }, transactions: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat dompet." }); }
});
app.post("/api/coin/logout", async (req, res) => {
  try {
    await ensureCoinAccountSchema();
    const token = coinCookie(req, "omogek_session");
    if (token) await pool.query("delete from public.omogek_sessions where token_hash=$1", [coinTokenHash(token)]);
    coinSetSessionCookie(res, "", 0);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: "Logout gagal." }); }
});
app.get("/api/admin/coin/rewards", adminOnly, async (_req,res) => {
  try { await ensureCoinAccountSchema(); const {rows}=await pool.query("select game_key,amount,enabled,updated_at from public.omogek_game_reward_config order by game_key"); res.json({rewards:rows}); }
  catch(e) { console.error(e); res.status(500).json({error:"Gagal memuat pengaturan hadiah."}); }
});
app.put("/api/admin/coin/rewards/:gameKey", adminOnly, async (req,res) => {
  const gameKey=cleanText(req.params.gameKey,40).toLowerCase();
  const rawAmount=req.body.amount, amount=Number(rawAmount), enabled=req.body.enabled;
  if(!/^[a-z0-9_]{2,40}$/.test(gameKey)||rawAmount===null||rawAmount===undefined||String(rawAmount).trim()===""||!Number.isSafeInteger(amount)||amount<0||amount>1000000000||typeof enabled!=="boolean") return res.status(400).json({error:"Pengaturan hadiah tidak valid."});
  try { await ensureCoinAccountSchema(); const {rows}=await pool.query("insert into public.omogek_game_reward_config(game_key,amount,enabled,updated_at) values($1,$2,$3,now()) on conflict(game_key) do update set amount=excluded.amount,enabled=excluded.enabled,updated_at=now() returning game_key,amount,enabled,updated_at",[gameKey,amount,enabled]); res.json({reward:rows[0]}); }
  catch(e) { console.error(e); res.status(500).json({error:"Gagal menyimpan pengaturan hadiah."}); }
});


app.get("/api/admin/coin/users", adminOnly, async (req,res) => {
  const search=cleanText(req.query.q,80).toLowerCase();
  try{
    await ensureCoinAccountSchema();
    const {rows}=await pool.query(`select u.id,u.username,u.roblox_username,u.email,u.account_status,u.created_at,
      coalesce(w.balance,0)::bigint as balance,coalesce(w.reserved_balance,0)::bigint as reserved_balance,
      (coalesce(w.balance,0)-coalesce(w.reserved_balance,0))::bigint as available_balance
      from public.omogek_users u left join public.omogek_wallets w on w.user_id=u.id
      where ($1='' or lower(u.username) like '%'||$1||'%' or lower(u.roblox_username) like '%'||$1||'%')
      order by u.created_at desc limit 200`,[search]);
    res.json({users:rows});
  }catch(e){console.error(e);res.status(500).json({error:"Gagal memuat akun peserta."});}
});
app.get("/api/admin/coin/transactions", adminOnly, async (req,res) => {
  const userId=req.query.userId?Number(req.query.userId):null;
  if(userId!==null&&(!Number.isSafeInteger(userId)||userId<1))return res.status(400).json({error:"ID akun tidak valid."});
  try{
    await ensureCoinAccountSchema();
    const {rows}=await pool.query(`select t.id,t.user_id,u.username,u.roblox_username,t.transaction_type,t.amount,t.description,t.reference_key,t.created_at
      from public.omogek_coin_transactions t join public.omogek_users u on u.id=t.user_id
      where ($1::bigint is null or t.user_id=$1) order by t.created_at desc limit 200`,[userId]);
    res.json({transactions:rows});
  }catch(e){console.error(e);res.status(500).json({error:"Gagal memuat riwayat transaksi."});}
});
app.post("/api/admin/coin/adjust", adminOnly, async (req,res) => {
  const userId=Number(req.body.userId),amount=Number(req.body.amount),reason=cleanText(req.body.reason,240);
  if(!Number.isSafeInteger(userId)||userId<1||!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>1000000000||reason.length<8)
    return res.status(400).json({error:"ID, jumlah COIN, dan alasan minimal 8 karakter wajib diisi."});
  let client;
  try{
    await ensureCoinAccountSchema();client=await pool.connect();await client.query("begin");
    const wallet=await client.query("select balance,reserved_balance from public.omogek_wallets where user_id=$1 for update",[userId]);
    if(!wallet.rowCount){await client.query("rollback");return res.status(404).json({error:"Dompet peserta tidak ditemukan."});}
    const nextBalance=coinBigInt(wallet.rows[0].balance)+BigInt(amount);
    const reservedBalance=coinBigInt(wallet.rows[0].reserved_balance);
    if(nextBalance<reservedBalance){await client.query("rollback");return res.status(400).json({error:"Saldo tidak boleh lebih kecil dari saldo COIN tertahan."});}
    if(nextBalance<0n||nextBalance>9223372036854775807n){await client.query("rollback");return res.status(400).json({error:"Saldo peserta berada di luar batas yang didukung."});}
    await client.query("update public.omogek_wallets set balance=$2,updated_at=now() where user_id=$1",[userId,nextBalance.toString()]);
    const referenceKey="admin_adjustment:"+crypto.randomUUID();
    await client.query("insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key) values($1,'admin_adjustment',$2,$3,$4)",[userId,amount,"Penyesuaian admin: "+reason,referenceKey]);
    await client.query("insert into public.omogek_coin_admin_audit(user_id,admin_actor,amount,reason,reference_key) values($1,'admin',$2,$3,$4)",[userId,amount,reason,referenceKey]);
    await client.query("commit");
    res.json({ok:true,balance:coinJsonInteger(nextBalance),reservedBalance:coinJsonInteger(reservedBalance)});
  }catch(e){if(client){try{await client.query("rollback")}catch(_){}}console.error(e);res.status(500).json({error:"Penyesuaian saldo gagal."});}
  finally{if(client)client.release();}
});

app.post("/api/coin/redeem", coinAuth, async (req,res) => {
  const coinAmount=Number(req.body.coinAmount);
  const requestKey=typeof req.body.requestKey==="string"?req.body.requestKey.trim():"";
  if(!/^[a-f0-9-]{32,64}$/i.test(requestKey)) return res.status(400).json({error:"Kunci permintaan tidak valid. Silakan muat ulang halaman."});
  if(!Number.isSafeInteger(coinAmount)||coinAmount<1000||coinAmount>1000000000||coinAmount%1000!==0)
    return res.status(400).json({error:"Jumlah penukaran minimal 1.000 COIN dan harus kelipatan 1.000."});
  let client;
  try{
    await ensureCoinAccountSchema();client=await pool.connect();await client.query("begin");
    const wallet=await client.query("select balance,reserved_balance from public.omogek_wallets where user_id=$1 for update",[req.coinUser.id]);
    if(!wallet.rowCount){await client.query("rollback");return res.status(404).json({error:"Dompet tidak ditemukan."});}
    const available=coinBigInt(wallet.rows[0].balance)-coinBigInt(wallet.rows[0].reserved_balance);
    const existing=await client.query("select id,coin_amount,robux_amount,status,created_at from public.omogek_coin_redemptions where user_id=$1 and request_key=$2",[req.coinUser.id,requestKey]);
    if(existing.rowCount){
      if(coinBigInt(existing.rows[0].coin_amount)!==BigInt(coinAmount)){await client.query("rollback");return res.status(409).json({error:"Kunci permintaan sudah digunakan untuk nominal berbeda. Silakan mulai permintaan baru."});}
      await client.query("commit");
      return res.status(200).json({redemption:existing.rows[0],availableBalance:coinJsonInteger(available),reused:true});
    }
    if(BigInt(coinAmount)>available){await client.query("rollback");return res.status(400).json({error:"Saldo COIN tersedia tidak mencukupi."});}
    const robuxAmount=coinAmount/100;
    const created=await client.query("insert into public.omogek_coin_redemptions(user_id,coin_amount,robux_amount,request_key) values($1,$2,$3,$4) returning id,coin_amount,robux_amount,status,created_at",[req.coinUser.id,coinAmount,robuxAmount,requestKey]);
    await client.query("update public.omogek_wallets set reserved_balance=reserved_balance+$2,updated_at=now() where user_id=$1",[req.coinUser.id,coinAmount]);
    await client.query("insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key) values($1,'redemption_hold',$2,$3,$4)",[req.coinUser.id,0,"Penahanan "+coinAmount+" COIN untuk penukaran "+robuxAmount+" Robux","redemption_hold:"+created.rows[0].id]);
    await client.query("insert into public.omogek_coin_redemption_events(redemption_id,event_type,actor_type,actor_user_id) values($1,'requested','user',$2)",[created.rows[0].id,req.coinUser.id]);
    await client.query("commit");
    res.status(201).json({redemption:created.rows[0],availableBalance:coinJsonInteger(available-BigInt(coinAmount)),reused:false});
  }catch(e){
    if(client){try{await client.query("rollback")}catch(_){}}
    if(e&&e.code==="23505"){
      try{
        const retry=await pool.query("select id,coin_amount,robux_amount,status,created_at from public.omogek_coin_redemptions where user_id=$1 and request_key=$2",[req.coinUser.id,requestKey]);
        if(retry.rowCount){
          if(coinBigInt(retry.rows[0].coin_amount)!==BigInt(coinAmount))return res.status(409).json({error:"Kunci permintaan sudah digunakan untuk nominal berbeda. Silakan mulai permintaan baru."});
          const wallet=await pool.query("select balance,reserved_balance from public.omogek_wallets where user_id=$1",[req.coinUser.id]);
          const available=wallet.rowCount?coinBigInt(wallet.rows[0].balance)-coinBigInt(wallet.rows[0].reserved_balance):0n;
          return res.status(200).json({redemption:retry.rows[0],availableBalance:coinJsonInteger(available),reused:true});
        }
      }catch(retryError){console.error(retryError);}
    }
    console.error(e);res.status(500).json({error:"Permintaan penukaran gagal. Silakan coba lagi."});
  }finally{if(client)client.release();}
});
app.get("/api/coin/redemptions", coinAuth, async (req,res) => {
  try{await ensureCoinAccountSchema();const {rows}=await pool.query(`select r.id,r.coin_amount,r.robux_amount,r.status,r.admin_note,r.created_at,r.updated_at,r.processed_at,
      coalesce((select json_agg(json_build_object('eventType',e.event_type,'actorType',e.actor_type,'note',e.note,'createdAt',e.created_at) order by e.created_at asc,e.id asc)
        from public.omogek_coin_redemption_events e where e.redemption_id=r.id),'[]'::json) as events
      from public.omogek_coin_redemptions r where r.user_id=$1 order by r.created_at desc limit 50`,[req.coinUser.id]);res.json({redemptions:rows});}
  catch(e){console.error(e);res.status(500).json({error:"Gagal memuat riwayat penukaran."});}
});
app.get("/api/admin/coin/redemptions", adminOnly, async (_req,res) => {
  try{await ensureCoinAccountSchema();const {rows}=await pool.query(`select r.id,r.coin_amount,r.robux_amount,r.status,r.admin_note,r.created_at,r.updated_at,r.processed_at,u.username,u.roblox_username,
      coalesce((select json_agg(json_build_object(
        'eventType',e.event_type,
        'actorType',e.actor_type,
        'actor',coalesce(e.admin_actor,actor.username,case when e.actor_type='system' then 'Sistem' else 'Peserta' end),
        'note',e.note,
        'createdAt',e.created_at
      ) order by e.created_at asc,e.id asc)
      from public.omogek_coin_redemption_events e
      left join public.omogek_users actor on actor.id=e.actor_user_id
      where e.redemption_id=r.id),'[]'::json) as events
      from public.omogek_coin_redemptions r join public.omogek_users u on u.id=r.user_id
      order by case r.status when 'pending' then 0 when 'approved' then 1 else 2 end,r.created_at asc limit 200`);res.json({redemptions:rows});}
  catch(e){console.error(e);res.status(500).json({error:"Gagal memuat permintaan penukaran."});}
});
app.post("/api/admin/coin/redemptions/:id/:action", adminOnly, async (req,res) => {
  const id=Number(req.params.id),action=req.params.action,note=cleanText(req.body.note,240);
  if(!Number.isSafeInteger(id)||id<1||!["approve","reject","paid"].includes(action))return res.status(400).json({error:"Perintah penukaran tidak valid."});
  let client;
  try{
    await ensureCoinAccountSchema();client=await pool.connect();await client.query("begin");
    const found=await client.query("select id,user_id,coin_amount,robux_amount,status from public.omogek_coin_redemptions where id=$1 for update",[id]);
    if(!found.rowCount){await client.query("rollback");return res.status(404).json({error:"Permintaan tidak ditemukan."});}
    const item=found.rows[0];
    if(action==="approve"){
      if(item.status!=="pending"){await client.query("rollback");return res.status(409).json({error:"Hanya permintaan pending yang dapat disetujui."});}
      await client.query("update public.omogek_coin_redemptions set status='approved',admin_note=$2,updated_at=now(),processed_at=now() where id=$1",[id,note||null]);
      await client.query("insert into public.omogek_coin_redemption_events(redemption_id,event_type,actor_type,admin_actor,note) values($1,'approved','admin','admin',$2)",[id,note||null]);
    }else if(action==="reject"){
      if(!["pending","approved"].includes(item.status)){await client.query("rollback");return res.status(409).json({error:"Permintaan ini tidak dapat ditolak lagi."});}
      const release=await client.query("update public.omogek_wallets set reserved_balance=reserved_balance-$2,updated_at=now() where user_id=$1 and reserved_balance >= $2 returning user_id",[item.user_id,item.coin_amount]);
      if(!release.rowCount)throw new Error("Saldo tertahan tidak ditemukan.");
      await client.query("insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key) values($1,'redemption_refund',$2,$3,$4)",[item.user_id,0,"Pelepasan penahanan "+item.coin_amount+" COIN dari penukaran yang ditolak","redemption_refund:"+id]);
      await client.query("update public.omogek_coin_redemptions set status='rejected',admin_note=$2,updated_at=now(),processed_at=now() where id=$1",[id,note||null]);
      await client.query("insert into public.omogek_coin_redemption_events(redemption_id,event_type,actor_type,admin_actor,note) values($1,'rejected','admin','admin',$2)",[id,note||null]);
    }else{
      if(item.status!=="approved"){await client.query("rollback");return res.status(409).json({error:"Permintaan harus disetujui sebelum ditandai sudah dibayar."});}
      const wallet=await client.query("update public.omogek_wallets set balance=balance-$2,reserved_balance=reserved_balance-$2,updated_at=now() where user_id=$1 and balance >= $2 and reserved_balance >= $2 returning user_id",[item.user_id,item.coin_amount]);
      if(!wallet.rowCount)throw new Error("Saldo tertahan tidak ditemukan.");
      await client.query("insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key) values($1,'redemption_paid',$2,$3,$4)",[item.user_id,-Number(item.coin_amount),"Penukaran Robux telah dibayar (nominal "+item.robux_amount+" Robux)","redemption_paid:"+id]);
      await client.query("update public.omogek_coin_redemptions set status='paid',admin_note=coalesce($2,admin_note),updated_at=now(),processed_at=now() where id=$1",[id,note||null]);
      await client.query("insert into public.omogek_coin_redemption_events(redemption_id,event_type,actor_type,admin_actor,note) values($1,'paid','admin','admin',$2)",[id,note||null]);
    }
    await client.query("commit");
    res.json({ok:true,status:action==="approve"?"approved":action==="reject"?"rejected":"paid"});
  }catch(e){if(client){try{await client.query("rollback")}catch(_){}}console.error(e);res.status(500).json({error:"Gagal memperbarui permintaan penukaran."});}
  finally{if(client)client.release();}
});

app.get("/api/coin/health", async (_req, res) => {
  try { await ensureCoinAccountSchema(); res.json({ ok: true, accountSystem: "ready" }); }
  catch (_) { res.status(503).json({ ok: false, error: "Database OMOGEK COIN belum siap." }); }
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));
module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => console.log(`Redeem Race running on port ${PORT}`));
}