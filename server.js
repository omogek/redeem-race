const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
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
  max: 2,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000,
  keepAlive: true
});
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Public game routes. The existing Redeem Race app remains unchanged.
app.get("/redeem", (_req, res) => res.sendFile(path.join(__dirname, "public", "redeem.html")));
app.get("/admin", (_req, res) => res.redirect(302, "/redeem#admin"));
app.get("/tts", (_req, res) => res.sendFile(path.join(__dirname, "public", "tts.html")));
app.get(["/tebak-gambar", "/tebak-gambar/admin"], (_req, res) => res.sendFile(path.join(__dirname, "public", "tebak-gambar.html")));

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



// OMOGEK Tebak Gambar: persistent image rounds and first-correct-answer winner.
let tgSchemaReady;
async function ensureTgSchema() {
  if (!tgSchemaReady) {
    tgSchemaReady = (async () => {
      await pool.query(`create table if not exists public.tebak_gambar_rounds (
        id bigserial primary key,
        image_data bytea not null,
        image_type text not null check (image_type in ('image/png','image/jpeg','image/webp')),
        answer text not null,
        accepted_answers text[] not null default '{}',
        status text not null default 'open' check (status in ('open','won','closed')),
        zoom_level integer not null default 4 check (zoom_level between 1 and 4),
        winner_username varchar(40),
        winner_at timestamptz,
        created_at timestamptz not null default now()
      )`);
      await pool.query(`create table if not exists public.tebak_gambar_presence (
        participant_id varchar(80) primary key,
        username varchar(40) not null,
        last_seen timestamptz not null default now()
      )`);
      await pool.query("create index if not exists tebak_gambar_presence_seen_idx on public.tebak_gambar_presence (last_seen)");
    })().catch(error => { tgSchemaReady = null; throw error; });
  }
  return tgSchemaReady;
}
function normalizeTgAnswer(value) {
  return typeof value === "string" ? value.normalize("NFKD").toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}
function tgPublicRound(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    zoom_level: row.zoom_level,
    winner_username: row.winner_username,
    winner_at: row.winner_at,
    created_at: row.created_at,
    image_url: "/api/tebak-gambar/image/" + row.id
  };
}
app.get("/api/tebak-gambar/state", async (_req, res) => {
  try {
    await ensureTgSchema();
    const { rows } = await pool.query(
      "select id,status,zoom_level,winner_username,winner_at,created_at from public.tebak_gambar_rounds order by id desc limit 1"
    );
    res.json({ round: tgPublicRound(rows[0]) });
  } catch (error) {
    console.error("TEBAK_GAMBAR_STATE_ERROR", error);
    res.status(500).json({ error: "Gagal memuat ronde Tebak Gambar." });
  }
});
app.get("/api/tebak-gambar/image/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  try {
    await ensureTgSchema();
    const { rows } = await pool.query("select image_data,image_type from public.tebak_gambar_rounds where id=$1", [id]);
    if (!rows.length) return res.sendStatus(404);
    res.set("Content-Type", rows[0].image_type);
    res.set("Cache-Control", "public, max-age=300");
    res.send(rows[0].image_data);
  } catch (error) {
    console.error("TEBAK_GAMBAR_IMAGE_ERROR", error);
    res.sendStatus(500);
  }
});
app.post("/api/tebak-gambar/heartbeat", async (req, res) => {
  const participantId = cleanText(req.body.participantId, 80);
  const username = cleanText(req.body.username, 40) || "Peserta";
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(participantId))
    return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTgSchema();
    const result = await pool.query(
      "insert into public.tebak_gambar_presence (participant_id,username,last_seen) values ($1,$2,now()) on conflict (participant_id) do update set username=excluded.username,last_seen=now()",
      [participantId, username]
    );
    const count = await pool.query("select count(*)::int as count from public.tebak_gambar_presence where last_seen >= now() - interval '45 seconds'");
    res.json({ ok: true, count: count.rows[0].count });
  } catch (error) {
    console.error("TEBAK_GAMBAR_HEARTBEAT_ERROR", error);
    res.status(500).json({ error: "Gagal memperbarui status online." });
  }
});
app.post("/api/admin/tebak-gambar/rounds", adminOnly, async (req, res) => {
  const imageData = typeof req.body.imageData === "string" ? req.body.imageData : "";
  const imageType = cleanText(req.body.imageType, 30);
  const answer = cleanText(req.body.answer, 100);
  const accepted = Array.isArray(req.body.acceptedAnswers)
    ? req.body.acceptedAnswers.map(value => cleanText(value, 100)).filter(Boolean).slice(0, 12)
    : [];
  const match = imageData.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || match[1] !== imageType || !answer)
    return res.status(400).json({ error: "Gambar atau jawaban tidak valid." });
  const imageBuffer = Buffer.from(match[2], "base64");
  if (!imageBuffer.length || imageBuffer.length > 3500000)
    return res.status(413).json({ error: "Ukuran gambar maksimal 3,5 MB." });
  try {
    await ensureTgSchema();
    const acceptedAnswers = [...new Set([answer, ...accepted].map(normalizeTgAnswer).filter(Boolean))];
    const { rows } = await pool.query(
      `insert into public.tebak_gambar_rounds (image_data,image_type,answer,accepted_answers,status,zoom_level)
       values ($1,$2,$3,$4,'open',4)
       returning id,status,zoom_level,created_at`,
      [imageBuffer, imageType, normalizeTgAnswer(answer), acceptedAnswers]
    );
    res.json({ round: tgPublicRound(rows[0]) });
  } catch (error) {
    console.error("TEBAK_GAMBAR_CREATE_ERROR", error);
    res.status(500).json({ error: "Gagal membuat ronde baru." });
  }
});
app.post("/api/admin/tebak-gambar/reveal", adminOnly, async (req, res) => {
  const id = Number(req.body.roundId);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Ronde tidak valid." });
  try {
    await ensureTgSchema();
    const { rows } = await pool.query(
      "update public.tebak_gambar_rounds set zoom_level=greatest(1,zoom_level-1) where id=$1 and status='open' returning id,status,zoom_level,winner_username,winner_at,created_at",
      [id]
    );
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak aktif atau gambar sudah diperjelas sepenuhnya." });
    res.json({ round: tgPublicRound(rows[0]) });
  } catch (error) {
    console.error("TEBAK_GAMBAR_REVEAL_ERROR", error);
    res.status(500).json({ error: "Gagal memperjelas gambar." });
  }
});
app.post("/api/admin/tebak-gambar/close", adminOnly, async (req, res) => {
  const id = Number(req.body.roundId);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Ronde tidak valid." });
  try {
    await ensureTgSchema();
    const { rows } = await pool.query(
      "update public.tebak_gambar_rounds set status='closed' where id=$1 and status='open' returning id,status,zoom_level,winner_username,winner_at,created_at",
      [id]
    );
    if (!rows.length) return res.status(409).json({ error: "Ronde tidak ditemukan atau sudah selesai." });
    res.json({ round: tgPublicRound(rows[0]) });
  } catch (error) {
    console.error("TEBAK_GAMBAR_CLOSE_ERROR", error);
    res.status(500).json({ error: "Gagal menutup ronde." });
  }
});
app.post("/api/tebak-gambar/answer", async (req, res) => {
  const id = Number(req.body.roundId);
  const username = cleanText(req.body.username, 40);
  const answer = normalizeTgAnswer(req.body.answer);
  if (!Number.isSafeInteger(id) || id < 1 || !username || !answer)
    return res.status(400).json({ error: "Username dan jawaban wajib diisi." });
  let client;
  try {
    await ensureTgSchema();
    client = await pool.connect();
    await client.query("begin");
    const found = await client.query(
      "select id,status,zoom_level,answer,accepted_answers,winner_username,winner_at,created_at from public.tebak_gambar_rounds where id=$1 for update",
      [id]
    );
    if (!found.rows.length) {
      await client.query("rollback");
      return res.status(404).json({ error: "Ronde tidak ditemukan." });
    }
    const round = found.rows[0];
    if (round.status !== "open") {
      await client.query("commit");
      return res.status(409).json({ error: round.status === "won" ? "Ronde sudah dimenangkan oleh " + round.winner_username + "." : "Ronde sudah ditutup.", status: round.status, winner: round.winner_username });
    }
    const accepted = Array.isArray(round.accepted_answers) ? round.accepted_answers : [round.answer];
    if (!accepted.includes(answer)) {
      await client.query("commit");
      return res.status(400).json({ error: "Jawaban belum tepat." });
    }
    const updated = await client.query(
      "update public.tebak_gambar_rounds set status='won',winner_username=$2,winner_at=now() where id=$1 and status='open' returning id,status,zoom_level,winner_username,winner_at,created_at",
      [id, username]
    );
    await client.query("commit");
    res.json({ status: "SUCCESS", round: tgPublicRound(updated.rows[0]), winner: username });
  } catch (error) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error("TEBAK_GAMBAR_ANSWER_ERROR", error);
    res.status(500).json({ error: "Gagal memeriksa jawaban." });
  } finally {
    if (client) client.release();
  }
});

// OMOGEK TTS: new crossword round, 11 rows x 13 columns.
const TTS_ENTRIES = [
  { number: 1, direction: "across", clue: "Tower Lomba", answer: "BAKSO", row: 0, col: 4 },
  { number: 5, direction: "across", clue: "Secret Opah", answer: "DAUN", row: 2, col: 4 },
  { number: 6, direction: "across", clue: "Tower Tornado", answer: "TALI", row: 4, col: 2 },
  { number: 9, direction: "across", clue: "Tower Wallhoop", answer: "FLOOPIA", row: 5, col: 6 },
  { number: 10, direction: "across", clue: "Isi Kulkas di Puncak Tower Kulkas", answer: "TELOR", row: 6, col: 0 },
  { number: 11, direction: "across", clue: "Tower Bukan Wallhoop", answer: "SNOBERRY", row: 7, col: 5 },
  { number: 2, direction: "down", clue: "Tower Laser untuk Lomba", answer: "APACI", row: 0, col: 5 },
  { number: 3, direction: "down", clue: "Coin Opah", answer: "SENDAL", row: 0, col: 7 },
  { number: 4, direction: "down", clue: "Item Opah", answer: "PISTOL", row: 1, col: 2 },
  { number: 7, direction: "down", clue: "CLUE", answer: "TOWER", row: 4, col: 9 },
  { number: 8, direction: "down", clue: "Bokem Omogek", answer: "FIKRI", row: 4, col: 11 },
  { number: 12, direction: "down", clue: "CLUE", answer: "OPAH", row: 7, col: 7 }
];
const TTS_GIVEN = (() => {
  const given = {};
  for (const entry of TTS_ENTRIES.filter(item => item.clue === "CLUE")) {
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    for (let i = 0; i < entry.answer.length; i++) {
      given[(entry.row + dr * i) + "," + (entry.col + dc * i)] = entry.answer[i];
    }
  }
  return given;
})();
const TTS_ROWS = 11;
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
      await pool.query(`create table if not exists public.tts_board (
        id integer primary key default 1 check (id = 1),
        letters jsonb not null default '{}'::jsonb,
        status text not null default 'open' check (status in ('open','claimed')),
        winner_username text,
        winner_at timestamptz,
        updated_at timestamptz not null default now()
      )`);
      await pool.query("alter table public.tts_board add column if not exists layout_version integer not null default 1");
      await pool.query(`create table if not exists public.tts_entries (
        participant_id varchar(80) primary key,
        username varchar(40) not null,
        letters jsonb not null default '{}'::jsonb,
        updated_at timestamptz not null default now()
      )`);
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
        if (board && Number(board.layout_version) < 7) {
          if (board.status === "claimed" && board.winner_username) {
            await client.query(
              "insert into public.tts_winners (username, winner_at, puzzle_version) values ($1,$2,$3)",
              [board.winner_username, board.winner_at || new Date(), board.layout_version]
            );
          }
          await client.query("delete from public.tts_entries");
          await client.query(
            "update public.tts_board set letters='{}'::jsonb, status='open', winner_username=null, winner_at=null, layout_version=7, updated_at=now() where id=1"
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
  }).map(entry => entry.number);
}
function ttsPublicState(row, letters = {}) {
  const completedWords = ttsCompletedWords(letters);
  const completedCells = new Set();
  for (const entry of TTS_ENTRIES) {
    if (!completedWords.includes(entry.number)) continue;
    const dr = entry.direction === "down" ? 1 : 0;
    const dc = entry.direction === "across" ? 1 : 0;
    for (let i = 0; i < entry.answer.length; i++) {
      completedCells.add((entry.row + dr * i) + "," + (entry.col + dc * i));
    }
  }
  return {
    rows: TTS_ROWS, cols: TTS_COLS, layoutVersion: 7, cells: Object.keys(TTS_CELLS),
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
        last_seen timestamptz not null default now()
      )`);
      await pool.query("create index if not exists tts_presence_last_seen_idx on public.tts_presence (last_seen)");
    })().catch(error => {
      ttsPresenceReady = null;
      console.error("TTS_PRESENCE_INIT_ERROR", error);
      throw error;
    });
  }
  return ttsPresenceReady;
}
app.post("/api/tts/heartbeat", async (req, res) => {
  const participantId = req.body.participantId;
  if (!validParticipantId(participantId)) return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsPresenceTable();
    await pool.query(
      "insert into public.tts_presence (participant_id,last_seen) values ($1,now()) on conflict (participant_id) do update set last_seen=now()",
      [participantId]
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

app.get("/api/tts/state", async (req, res) => {
  const participantId = req.query.participantId;
  if (!validParticipantId(participantId)) return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsTable();
    const [boardResult, entryResult] = await Promise.all([
      pool.query("select status, winner_username, winner_at, layout_version from public.tts_board where id=1"),
      pool.query("select letters from public.tts_entries where participant_id=$1", [participantId])
    ]);
    res.json(ttsPublicState(boardResult.rows[0], entryResult.rows[0]?.letters || {}));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Gagal memuat papan TTS." });
  }
});
app.post("/api/tts/fill", async (req, res) => {
  const username = cleanText(req.body.username, 40);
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
    const found = await client.query("select status, winner_username, winner_at from public.tts_board where id=1 for update");
    const board = found.rows[0];
    if (board.status === "claimed") {
      await client.query("commit");
      const own = await client.query("select letters from public.tts_entries where participant_id=$1", [participantId]);
      return res.status(409).json({ ...ttsPublicState(board, own.rows[0]?.letters || {}), message: "TTS sudah diselesaikan." });
    }
    const own = await client.query("select letters from public.tts_entries where participant_id=$1 for update", [participantId]);
    const letters = { ...(own.rows[0]?.letters || {}), [key]: letter };
    const completedWords = ttsCompletedWords(letters);
    const completed = completedWords.length === TTS_ENTRIES.length;
    await client.query(
      `insert into public.tts_entries (participant_id, username, letters, updated_at)
       values ($1,$2,$3::jsonb,now())
       on conflict (participant_id) do update set username=excluded.username, letters=excluded.letters, updated_at=now()`,
      [participantId, username, JSON.stringify(letters)]
    );
    let finalBoard = board;
    if (completed) {
      const winnerUpdate = await client.query(
        "update public.tts_board set status='claimed', winner_username=$1, winner_at=now(), updated_at=now() where id=1 and status='open' returning status, winner_username, winner_at",
        [username]
      );
      if (winnerUpdate.rowCount) finalBoard = winnerUpdate.rows[0];
      else {
        const latest = await client.query("select status, winner_username, winner_at from public.tts_board where id=1");
        finalBoard = latest.rows[0];
      }
    }
    await client.query("commit");
    const state = ttsPublicState(finalBoard, letters);
    return res.json({ ...state, won: completed && finalBoard.winner_username === username, message: completed ? "Selamat! Kamu menyelesaikan seluruh TTS!" : "Jawaban tersimpan." });
  } catch (e) {
    await client.query("rollback");
    console.error(e);
    res.status(500).json({ error: "Gagal menyimpan jawaban." });
  } finally {
    if (client) client.release();
  }
});
app.post("/api/tts/reset-self", async (req, res) => {
  const participantId = req.body.participantId;
  if (!validParticipantId(participantId))
    return res.status(400).json({ error: "ID peserta tidak valid." });
  try {
    await ensureTtsTable();
    const board = await pool.query("select status from public.tts_board where id=1");
    if (!board.rows[0] || board.rows[0].status === "claimed")
      return res.status(409).json({ error: "TTS sudah selesai dan tidak bisa direset." });
    await pool.query("delete from public.tts_entries where participant_id=$1", [participantId]);
    return res.json({ ok: true, message: "Jawaban kamu berhasil direset." });
  } catch (e) {
    console.error("TTS_SELF_RESET_ERROR", e);
    return res.status(500).json({ error: "Gagal mereset jawaban. Coba lagi." });
  }
});
app.post("/api/admin/tts/reset", adminOnly, async (_req, res) => {
  try {
    await ensureTtsTable();
    await pool.query("begin");
    await pool.query("delete from public.tts_entries");
    await pool.query("update public.tts_board set letters='{}'::jsonb, status='open', winner_username=null, winner_at=null, updated_at=now() where id=1");
    await pool.query("commit");
    res.json({ ok: true, message: "Papan TTS berhasil direset." });
  } catch (e) {
    console.error(e);
    try { await pool.query("rollback"); } catch (_) {}
    res.status(500).json({ error: "Gagal mereset papan TTS." });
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
        zoom_level integer not null default 4,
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
    const { rows } = await pool.query("select id, image_type, zoom_level, status, winner_username, winner_at, created_at from public.tg_rounds order by id desc limit 1");
    const round = rows[0] || null;
    res.json({ round: round ? { ...round, image_url: "/api/tebak-gambar/image/" + round.id } : null });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memuat permainan." }); }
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
app.post("/api/tebak-gambar/heartbeat", async (req, res) => {
  const participantId = req.body.participantId;
  const username = cleanText(req.body.username, 40);
  if (!validParticipantId(participantId) || !username) return res.status(400).json({ error: "ID dan username peserta wajib diisi." });
  try {
    await ensureTgSchema();
    await pool.query("insert into public.tg_presence (participant_id,username,last_seen) values ($1,$2,now()) on conflict (participant_id) do update set username=excluded.username,last_seen=now()", [participantId,username]);
    const { rows } = await pool.query("select count(*)::int as count from public.tg_presence where last_seen >= now() - interval '45 seconds'");
    res.json({ count: rows[0].count });
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal memperbarui peserta online." }); }
});
app.post("/api/tebak-gambar/answer", async (req, res) => {
  const username = cleanText(req.body.username, 40);
  const answer = tgNormalize(req.body.answer);
  const roundId = Number(req.body.roundId);
  if (!username || !answer || !Number.isSafeInteger(roundId)) return res.status(400).json({ status: "INVALID", error: "Username dan jawaban wajib diisi." });
  let client;
  try {
    await ensureTgSchema();
    client = await pool.connect();
    await client.query("begin");
    const found = await client.query("select id, answer, accepted_answers, status, winner_username from public.tg_rounds where id=$1 for update", [roundId]);
    if (!found.rowCount) { await client.query("rollback"); return res.status(404).json({ status: "NOT_FOUND" }); }
    const round = found.rows[0];
    if (round.status === "won") { await client.query("commit"); return res.status(409).json({ status: "WON", winner: round.winner_username }); }
    if (round.status !== "open") { await client.query("commit"); return res.status(409).json({ status: "CLOSED" }); }
    const accepted = [round.answer, ...(round.accepted_answers || [])].map(tgNormalize);
    if (!accepted.includes(answer)) { await client.query("commit"); return res.status(400).json({ status: "WRONG", error: "Jawaban belum tepat. Coba lagi!" }); }
    await client.query("update public.tg_rounds set status='won', winner_username=$2, winner_at=now() where id=$1", [roundId, username]);
    await client.query("commit");
    res.json({ status: "SUCCESS", winner: username });
  } catch (e) {
    if (client) { try { await client.query("rollback"); } catch (_) {} }
    console.error(e); res.status(500).json({ status: "ERROR", error: "Gagal memeriksa jawaban." });
  } finally { if (client) client.release(); }
});
app.post("/api/admin/tebak-gambar/rounds", adminOnly, async (req, res) => {
  const imageData = typeof req.body.imageData === "string" ? req.body.imageData : "";
  const imageType = cleanText(req.body.imageType, 40).toLowerCase();
  const answer = cleanText(req.body.answer, 100);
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
        "insert into public.tg_rounds (image_data,image_type,answer,accepted_answers,zoom_level,status) values ($1,$2,$3,$4::jsonb,4,'open') returning id,zoom_level,status,created_at",
        [imageData,imageType,answer,JSON.stringify(accepted)]
      );
      await client.query("commit");
      res.json({ round: rows[0] });
    } catch (e) { try { await client.query("rollback"); } catch (_) {} throw e; }
    finally { client.release(); }
  } catch (e) { console.error(e); res.status(500).json({ error: "Gagal membuat ronde baru." }); }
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

app.get("/api/health", (_req, res) => res.json({ ok: true }));
module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => console.log(`Redeem Race running on port ${PORT}`));
}