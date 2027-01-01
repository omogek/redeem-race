"use strict";

/**
 * Credits a configured game reward using the caller's transaction client.
 * The caller must keep the game winner update and this function in the same
 * database transaction so a failed wallet/ledger write cannot leave a winner
 * without the corresponding reward.
 */
async function awardGameReward(client, gameKey, roundId, userId) {
  const configured = await client.query(
    "select amount,enabled from public.omogek_game_reward_config where game_key=$1",
    [gameKey]
  );
  const config = configured.rows[0] || (
    await client.query(
      "select amount,enabled from public.omogek_game_reward_config where game_key='default'"
    )
  ).rows[0] || { amount: 50, enabled: true };

  const amount = Number(config.amount);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1000000000) {
    throw new Error("Konfigurasi hadiah COIN tidak valid.");
  }
  if (!config.enabled || amount === 0) return 0;
  const roundKey = String(roundId);
  const referenceKey = "game_reward:" + gameKey + ":" + roundKey;
  const reward = await client.query(
    "insert into public.omogek_game_rewards(game_key,round_id,user_id,amount) values($1,$2,$3,$4) on conflict(game_key,round_id) do nothing returning id",
    [gameKey, roundKey, userId, amount]
  );
  if (!reward.rowCount) return 0;

  const wallet = await client.query(
    "update public.omogek_wallets set balance=balance+$2,updated_at=now() where user_id=$1 and balance <= 9223372036854775807::bigint-$2::bigint returning user_id",
    [userId, amount]
  );
  if (!wallet.rowCount) throw new Error("Dompet pemenang tidak ditemukan atau saldo melewati batas BIGINT.");

  await client.query(
    "insert into public.omogek_coin_transactions(user_id,transaction_type,amount,description,reference_key) values($1,'game_reward',$2,$3,$4)",
    [userId, amount, "Hadiah juara pertama " + gameKey + " ronde " + roundKey, referenceKey]
  );
  return amount;
}

module.exports = { awardGameReward };
