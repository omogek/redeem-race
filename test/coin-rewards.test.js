"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { awardGameReward } = require("../coin-rewards");

function fakeClient({ gameConfig, defaultConfig, rewardInserted = true, walletFound = true } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("where game_key=$1")) return { rows: gameConfig ? [gameConfig] : [], rowCount: gameConfig ? 1 : 0 };
      if (sql.includes("where game_key='default'")) return { rows: defaultConfig ? [defaultConfig] : [], rowCount: defaultConfig ? 1 : 0 };
      if (sql.startsWith("insert into public.omogek_game_rewards")) return { rows: rewardInserted ? [{ id: 9 }] : [], rowCount: rewardInserted ? 1 : 0 };
      if (sql.startsWith("update public.omogek_wallets")) return { rows: walletFound ? [{ user_id: 7 }] : [], rowCount: walletFound ? 1 : 0 };
      if (sql.startsWith("insert into public.omogek_coin_transactions")) return { rows: [], rowCount: 1 };
      throw new Error("Unexpected SQL in test: " + sql);
    }
  };
}

test("credits the configured game reward and writes one ledger entry", async () => {
  const client = fakeClient({ gameConfig: { amount: "100", enabled: true } });
  assert.equal(await awardGameReward(client, "redeem_race", 12, 7), 100);
  const walletUpdate = client.calls.find(x => x.sql.startsWith("update public.omogek_wallets"));
  assert.ok(walletUpdate.sql.includes("9223372036854775807::bigint"));
  assert.equal(client.calls.filter(x => x.sql.startsWith("update public.omogek_wallets")).length, 1);
  const ledger = client.calls.find(x => x.sql.startsWith("insert into public.omogek_coin_transactions"));
  assert.deepEqual(ledger.params, [7, 100, "Hadiah juara pertama redeem_race ronde 12", "game_reward:redeem_race:12"]);
});

test("uses the default reward when a game has no override", async () => {
  const client = fakeClient({ defaultConfig: { amount: "50", enabled: true } });
  assert.equal(await awardGameReward(client, "future_game", 3, 7), 50);
  assert.equal(client.calls.some(x => x.sql.startsWith("insert into public.omogek_game_rewards")), true);
});

test("rejects invalid configured reward amounts before writing reward records", async () => {
  for (const amount of ["not-a-number", "-1", "1.5", "1000000001", "9007199254740992"]) {
    const client = fakeClient({ gameConfig: { amount, enabled: true } });
    await assert.rejects(awardGameReward(client, "tts", 4, 7), /Konfigurasi hadiah COIN tidak valid/);
    assert.equal(client.calls.some(x => x.sql.startsWith("insert into public.omogek_game_rewards")), false);
    assert.equal(client.calls.some(x => x.sql.startsWith("update public.omogek_wallets")), false);
  }
});

test("does not create a reward when the game reward is disabled", async () => {
  const client = fakeClient({ gameConfig: { amount: "75", enabled: false } });
  assert.equal(await awardGameReward(client, "cari_kata", 3, 7), 0);
  assert.equal(client.calls.length, 1);
});

test("does not credit the wallet twice for an already-awarded game round", async () => {
  const client = fakeClient({ gameConfig: { amount: "100", enabled: true }, rewardInserted: false });
  assert.equal(await awardGameReward(client, "tts", 4, 7), 0);
  assert.equal(client.calls.some(x => x.sql.startsWith("update public.omogek_wallets")), false);
  assert.equal(client.calls.some(x => x.sql.startsWith("insert into public.omogek_coin_transactions")), false);
});

test("throws if the winner wallet is missing so the surrounding transaction can roll back", async () => {
  const client = fakeClient({ gameConfig: { amount: "50", enabled: true }, walletFound: false });
  await assert.rejects(awardGameReward(client, "tebak_gambar", "8:2", 7), /Dompet pemenang tidak ditemukan/);
  assert.equal(client.calls.some(x => x.sql.startsWith("insert into public.omogek_coin_transactions")), false);
});
