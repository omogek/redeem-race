"use strict";

function coinBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\\d+$/.test(value)) return BigInt(value);
  throw new TypeError("Invalid COIN integer.");
}

function coinJsonInteger(value) {
  const amount = coinBigInt(value);
  return amount >= BigInt(Number.MIN_SAFE_INTEGER) && amount <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(amount) : amount.toString();
}

module.exports = { coinBigInt, coinJsonInteger };
