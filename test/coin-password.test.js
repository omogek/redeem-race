"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { hashPassword, verifyPassword } = require("../coin-password");

test("asynchronously hashes and verifies a password", async () => {
  const stored = await hashPassword("correct horse battery staple");
  assert.match(stored, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.equal(await verifyPassword("correct horse battery staple", stored), true);
  assert.equal(await verifyPassword("incorrect password", stored), false);
});

test("rejects malformed password hashes without running scrypt", async () => {
  for (const stored of ["", "scrypt$bad$bad", "other$" + "a".repeat(32) + "$" + "b".repeat(128), "scrypt$" + "a".repeat(32) + "$xyz"]) {
    assert.equal(await verifyPassword("password", stored), false);
  }
});

test("rejects invalid password hash inputs", async () => {
  await assert.rejects(hashPassword(null), /Invalid password or salt/);
  await assert.rejects(hashPassword("password", "bad-salt"), /Invalid password or salt/);
  await assert.rejects(hashPassword("x".repeat(129)), /Invalid password or salt/);
  assert.equal(await verifyPassword("x".repeat(129), "scrypt$" + "a".repeat(32) + "$" + "b".repeat(128)), false);
});
