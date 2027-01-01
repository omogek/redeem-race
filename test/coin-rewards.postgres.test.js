"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { awardGameReward } = require("../coin-rewards");

test("PostgreSQL: concurrent claims credit a game round exactly once", {
  skip: !process.env.TEST_DATABASE_URL
}, async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  try {
    await pool.query("drop table if exists public.omogek_coin_transactions");
    await pool.query("drop table if exists public.omogek_wallets");
    await pool.query("drop table if exists public.omogek_game_rewards");
    await pool.query("drop table if exists public.omogek_game_reward_config");
    await pool.query("create table public.omogek_game_reward_config (game_key varchar(40) primary key, amount bigint not null, enabled boolean not null default true)");
    await pool.query("create table public.omogek_game_rewards (id bigserial primary key, game_key varchar(40) not null, round_id varchar(80) not null, user_id bigint not null, amount bigint not null, unique(game_key,round_id))");
    await pool.query("create table public.omogek_wallets (user_id bigint primary key, balance bigint not null default 0, updated_at timestamptz not null default now())");
    await pool.query("create table public.omogek_coin_transactions (id bigserial primary key, user_id bigint not null, transaction_type text not null, amount bigint not null, description varchar(240) not null, reference_key varchar(120) unique)");
    await pool.query("insert into public.omogek_game_reward_config(game_key,amount,enabled) values ('redeem_race',100,true)");
    await pool.query("insert into public.omogek_wallets(user_id,balance) values (7,0)");

    async function attempt() {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const amount = await awardGameReward(client, "redeem_race", "concurrent-round-1", 7);
        await client.query("commit");
        return amount;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    const results = await Promise.all([attempt(), attempt()]);
    assert.deepEqual(results.sort((a,b) => a-b), [0,100]);
    const wallet = await pool.query("select balance from public.omogek_wallets where user_id=7");
    const rewards = await pool.query("select count(*)::int as count from public.omogek_game_rewards");
    const ledger = await pool.query("select count(*)::int as count from public.omogek_coin_transactions");
    assert.equal(Number(wallet.rows[0].balance), 100);
    assert.equal(rewards.rows[0].count, 1);
    assert.equal(ledger.rows[0].count, 1);
  } finally {
    await pool.query("drop table if exists public.omogek_coin_transactions");
    await pool.query("drop table if exists public.omogek_wallets");
    await pool.query("drop table if exists public.omogek_game_rewards");
    await pool.query("drop table if exists public.omogek_game_reward_config");
    await pool.end();
  }
});
