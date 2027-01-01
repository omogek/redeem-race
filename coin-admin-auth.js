"use strict";

const crypto = require("node:crypto");

function adminAttemptKey(ip) {
  return crypto.createHash("sha256").update("omogek-admin|" + String(ip || "unknown")).digest("hex");
}

async function recordAdminAttempt(pool, ip, accepted) {
  const key = adminAttemptKey(ip);
  if (accepted) {
    await pool.query("delete from public.omogek_login_attempts where attempt_key=$1", [key]);
    return { allowed: true, blockedUntil: null };
  }

  const { rows } = await pool.query(`
    insert into public.omogek_login_attempts(attempt_key,window_started_at,attempts,blocked_until)
    values($1,now(),1,null)
    on conflict(attempt_key) do update set
      window_started_at=case
        when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
          or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now()) then now()
        else public.omogek_login_attempts.window_started_at end,
      attempts=case
        when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
          or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now()) then 1
        when public.omogek_login_attempts.blocked_until > now() then public.omogek_login_attempts.attempts
        else public.omogek_login_attempts.attempts+1 end,
      blocked_until=case
        when public.omogek_login_attempts.window_started_at < now()-interval '15 minutes'
          or (public.omogek_login_attempts.blocked_until is not null and public.omogek_login_attempts.blocked_until <= now()) then null
        when public.omogek_login_attempts.blocked_until > now() then public.omogek_login_attempts.blocked_until
        when public.omogek_login_attempts.attempts >= 4 then now()+interval '15 minutes'
        else null end
    returning blocked_until
  `, [key]);
  const blockedUntil = rows[0] && rows[0].blocked_until ? new Date(rows[0].blocked_until) : null;
  return { allowed: !blockedUntil || blockedUntil.getTime() <= Date.now(), blockedUntil };
}

function adminPasswordMatches(supplied, expected) {
  const suppliedBytes = Buffer.from(typeof supplied === "string" ? supplied : "");
  const expectedBytes = Buffer.from(typeof expected === "string" ? expected : "");
  return Boolean(expected) && suppliedBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(suppliedBytes, expectedBytes);
}

module.exports = { recordAdminAttempt, adminPasswordMatches };
