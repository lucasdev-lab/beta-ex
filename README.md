# Exchange: the real app

Anonymous item swaps for Kenya, paid in ex-coins (1 EXC = KSh 1). One Node server, one SQLite file, no npm packages to install.

## What is in here
- `server.js`: the whole backend (accounts, matching, deals, ex-coins, strikes, staff, M-Pesa).
- `public/index.html`: the phone app (same screens you approved, now talking to the server).
- `lib-db.js`, `lib-mpesa.js`: database tables and Daraja STK push.
- `test/api.test.js` (50 checks) and `test/ui.test.js` (full browser run, two users + staff).

## Run it
Needs Node 22.13 or newer.

    cp .env.example .env      # then edit it
    node server.js            # http://localhost:3000

Try it without M-Pesa first: set `SIMULATE_PAYMENTS=1` and `STAFF_PIN=1234abcd` in `.env`. The pay screens then show an "I paid (test mode)" button. It only works while M-Pesa keys are empty, so it cannot be left on by mistake in production.

Staff sign in at `/#staff` (menu, "Staff sign-in") with `STAFF_PIN`.

## Going live
1. Host it on any machine with Node 22 and a public HTTPS address (a small VPS, Render, Railway, Fly). Keep the `data/` folder on a persistent disk and back it up daily (`data/exchange.db` and `data/uploads/`).
2. Put it behind HTTPS (Caddy or nginx). Phones will not share location, and M-Pesa will not call you back, without it.
3. Get Daraja credentials at developer.safaricom.co.ke and fill in `MPESA_*`, `BASE_URL`, `MPESA_CALLBACK_SECRET`. Set `MPESA_ENV=production` for live money. The callback address is `BASE_URL/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`.
4. Set a long `STAFF_PIN`, and set delivery prices (`FEE_DOOR`, `FEE_STATION`).

**M-Pesa has not been tested against Safaricom.** The request and callback code follow the Daraja STK Push documents and the callback is checked (secret in the URL, known checkout id, amount must match, only counted once), but run the sandbox end to end before taking real money.

## Rules the server enforces (not the screen)
- Ex-coins move only when the receiver confirms the item is what they needed. Nothing is held or taken at offer, accept or delivery payment.
- Swap gap: the person who receives the higher-value item pays the gap when they confirm. If their balance is short at that moment, a swap goes ahead with no coins moving. A buy cannot be confirmed until they top up.
- Wrong item (reported by the receiver or found by staff): the giver is charged the item's posted value and flagged, and that amount is paid to the receiver. It comes only from the giver, never from the platform. If the giver has too few ex-coins, what they have is paid now and the rest is a debt to the receiver, paid automatically from the giver's next ex-coins (a purchase).
- 3 flags = permanently blocked. Blocked users see only the Terms and their items leave the market.
- Staff can reverse a receiver's report. The giver's charge and flag are undone: the reporter must hand back what they were paid (any shortfall becomes their debt to the giver) and is flagged.
- Anonymity: other users get only name, spec, condition, value, photos and a distance band. No owner id, no username, no coordinates. Staff see addresses and phones only for the deal they open by code, and only at the collect and ship steps. No search by username anywhere.
- Contact details are rejected in names, specs and needs. PINs are stored as salted scrypt hashes. Logins and staff PIN are rate limited.
- Low-coin alerts at 100, 75, 45, 2 and zero.

## Decisions I made that you can change
- Illegal item found at verification: item removed, deal cancelled, giver gets one flag, no charge.
- Unsafe item (toys, dolls, games): item removed, deal cancelled, no flag.
- A deal cancelled at the center marks "delivery refund due" and "return the other item" for staff. M-Pesa refunds and returns are done by hand for now (shown under Follow-ups on the staff screen).
- Swap deals: each side pays delivery for the item they receive.

## Not built yet (be aware before launch)
- No SMS code to prove a phone number, and no "forgot PIN" flow. Anyone can sign up with any number. Add an SMS provider (Africa's Talking, for example) before real use.
- No push notifications. Alerts appear in the bell when the app is open and refresh every 20 seconds.
- No automatic M-Pesa refunds.
- No photo moderation, and no multi-center or multi-agent accounts (one shared staff PIN).
- Terms are plain-language drafts. Have a Kenyan lawyer review them, and register as a data controller with the Office of the Data Protection Commissioner, because you hold phone numbers and addresses.
