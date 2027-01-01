"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);

async function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  if (typeof password !== "string" || password.length > 128 || !/^[a-f0-9]{32}$/i.test(salt)) {
    throw new TypeError("Invalid password or salt.");
  }
  const key = await scrypt(password, salt, 64);
  return "scrypt$" + salt + "$" + key.toString("hex");
}

async function verifyPassword(password, stored) {
  if (typeof password !== "string" || password.length > 128) return false;
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt" ||
      !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) {
    return false;
  }
  const actual = Buffer.from(await hashPassword(password, parts[1]).then(value => value.split("$")[2]), "hex");
  const expected = Buffer.from(parts[2], "hex");
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = { hashPassword, verifyPassword };
