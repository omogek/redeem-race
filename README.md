# OMOGEK Quiz Hub & Redeem Race

A multi-game live quiz platform with OMOGEK COIN accounts, wallets, game rewards, and manual Robux redemption.

## Games
- Redeem Race: the first valid code submission wins an open round.
- TTS: the first participant to complete the shared board wins.
- Tebak Gambar: the first correct answer wins the active image round.
- Cari Kata: the first participant to find every word wins the active round.

## OMOGEK COIN
- Participants register an OMOGEK account and log in to participate and receive rewards.
- Each account has its own wallet. Public game pages can still be viewed without logging in.
- Only the first-place winner of a completed round receives the configured COIN reward.
- Default rewards: Redeem Race 100 COIN, TTS 100 COIN, Tebak Gambar 50 COIN, Cari Kata 75 COIN. New game keys fall back to the configurable default reward (50 COIN).
- Admins can change each game's reward amount or disable its reward in the admin dashboard.
- Reward credits are created server-side in the same database transaction as the winning state. A unique game-and-round key prevents a round from crediting twice.
- Wallet history records each game reward.
- Exchange rate: 1,000 COIN = 10 Robux (100 COIN per Robux).
- Robux delivery is handled manually by the admin. Redemption requests reserve COIN until they are rejected or marked paid; rejected requests release the reservation.

## Security and winner selection
- Game answers and winner decisions are validated on the server.
- Winner selection is serialized using PostgreSQL row locks or conditional state updates, depending on the game.
- Reward amounts are read from server-side database configuration, not trusted from browser input.
- The database transaction rolls back the winner state and reward together if reward processing fails.
- Do not put database credentials or the admin password in frontend files. Never share the admin password with participants.

## Setup
1. Create a PostgreSQL database (for example, a Supabase project).
2. Set `DATABASE_URL` to the PostgreSQL connection string.
3. Set `ADMIN_PASSWORD` to a long private password for the host dashboard.
4. Install dependencies with `npm install`.
5. Run locally with `npm start` or deploy the Node app on a supported host.

## Important
Redeem Race validates the code configured by the host; it does not verify whether a participant redeemed the code inside Roblox. The first valid submission accepted by the server wins. The admin still delivers Robux manually after approving and processing a redemption request.
