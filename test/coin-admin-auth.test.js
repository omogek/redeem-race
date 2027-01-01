"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { recordAdminAttempt, adminPasswordMatches } = require("../coin-admin-auth");

test("admin password comparison rejects missing and unequal values", () => {
  assert.equal(adminPasswordMatches("", ""), false);
  assert.equal(adminPasswordMatches("wrong", "secret"), false);
  assert.equal(adminPasswordMatches("secret", "secret"), true);
});

test("admin failed attempts are stored in the shared database limiter", async () => {
  let call;
  const pool = { query: async (sql, values) => {
    call = { sql, values };
    return { rows: [{ blocked_until: new Date(Date.now() + 15 * 60 * 1000) }] };
  } };
  const result = await recordAdminAttempt(pool, "203.0.113.8", false);
  assert.equal(call.values.length, 1);
  assert.match(call.sql, /insert into public\.omogek_login_attempts/);
  assert.match(call.sql, /interval '15 minutes'/);
  assert.equal(result.allowed, false);
});

test("successful admin authentication clears the shared limiter entry", async () => {
  let call;
  const pool = { query: async (sql, values) => { call = { sql, values }; return { rows: [] }; } };
  const result = await recordAdminAttempt(pool, "203.0.113.8", true);
  assert.match(call.sql, /delete from public\.omogek_login_attempts/);
  assert.equal(call.values.length, 1);
  assert.equal(result.allowed, true);
});
