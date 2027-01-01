"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { coinBigInt, coinJsonInteger } = require("../coin-money");

test("parses PostgreSQL bigint strings without precision loss", () => {
  assert.equal(coinBigInt("9007199254740993"), 9007199254740993n);
});
test("serializes safe integers as numbers and larger values as strings", () => {
  assert.equal(coinJsonInteger(1234n), 1234);
  assert.equal(coinJsonInteger(9007199254740993n), "9007199254740993");
});
test("rejects unsafe number inputs and malformed values", () => {
  assert.throws(() => coinBigInt(9007199254740992));
  assert.throws(() => coinBigInt("12coins"));
});
