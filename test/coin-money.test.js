"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { coinBigInt, coinJsonInteger } = require("../coin-money");

test("parses PostgreSQL BIGINT strings without precision loss", () => {
  assert.equal(coinBigInt("9007199254740993"), 9007199254740993n);
  assert.equal(coinBigInt("9223372036854775807"), 9223372036854775807n);
  assert.equal(coinBigInt("-9223372036854775808"), -9223372036854775808n);
});

test("serializes safe integers as numbers and larger values as strings", () => {
  assert.equal(coinJsonInteger(1234n), 1234);
  assert.equal(coinJsonInteger(9007199254740993n), "9007199254740993");
  assert.equal(coinJsonInteger(9223372036854775807n), "9223372036854775807");
});

test("rejects unsafe number inputs and malformed values", () => {
  for (const value of [9007199254740992, 1.5, "12coins", "1.5", "", " 12", null]) {
    assert.throws(() => coinBigInt(value), TypeError);
  }
});
