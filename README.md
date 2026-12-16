# Redeem Race

A multi-game live redeem-code race. The server accepts the first correct submission for each open round and locks that round so there can be only one winner.

## Features
- One public participant page; no participant account required.
- Participants submit game username and code in one step.
- Host creates rounds, keeps the answer code secret, and opens/closes rounds.
- Winner history refreshes for all viewers every 3 seconds.
- Winner selection is serialized with a PostgreSQL row lock. The first correct request accepted by the server wins.
- No game API integration: this app compares against the secret code configured by the host. The host still sends the actual game reward manually.

## Setup
1. Create a free Supabase project.
2. In Supabase SQL Editor, run the contents of `schema.sql`.
3. Copy the PostgreSQL connection string from Supabase Database settings.
4. Deploy this repository as a Node web service (for example Render).
5. Set environment variables:
   - `DATABASE_URL`: Supabase PostgreSQL connection string.
   - `ADMIN_PASSWORD`: a long private password for the host dashboard.
6. Build command: `npm install`
7. Start command: `npm start`

Do not put database credentials or the admin password in frontend files. Never share the admin password with participants.

## Important
This site validates the answer configured by the host, not whether a participant redeemed the code inside the game. It chooses the fastest valid submission received by the server; device clocks are not used.