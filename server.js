'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { open, tx } = require('./lib-db');
const mpesa = require('./lib-mpesa');

/* ---- tiny .env loader ---- */
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n').forEach(l => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  });
} catch (_) {}

const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const db = open(DATA);
const PORT = Number(process.env.PORT || 3000);
const FEES = { door: Number(process.env.FEE_DOOR || 250), station: Number(process.env.FEE_STATION || 150) };
const STAFF_PIN = process.env.STAFF_PIN || '';
const SIMULATE = process.env.SIMULATE_PAYMENTS === '1';
const CATS = ['Books', 'Toys', 'Dolls', 'Games', 'Electronics', 'Household', 'Furniture', 'Clothing', 'Other'];
const CONDS = ['New', 'Like new', 'Good', 'Fair'];
const TOWNS = {
  'Westlands': [-1.2673, 36.8110], 'Kilimani': [-1.2900, 36.7830], 'Kasarani': [-1.2200, 36.8970], 'Rongai': [-1.3960, 36.7640],
  'Thika Road': [-1.2190, 36.8870], 'Karen': [-1.3190, 36.7090], 'Nairobi CBD': [-1.2864, 36.8172], 'Embakasi': [-1.3200, 36.9000],
  'Langata': [-1.3500, 36.7400], 'Ruaka': [-1.2100, 36.7700], 'Kitengela': [-1.4750, 36.9600], 'Ngong': [-1.3600, 36.6600],
  'Thika': [-1.0330, 37.0690], 'Mombasa': [-4.0435, 39.6682], 'Kisumu': [-0.0917, 34.7680], 'Nakuru': [-0.3031, 36.0800], 'Eldoret': [0.5143, 35.2698]
};
const q = (sql, ...a) => db.prepare(sql).all(...a);
const q1 = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const now = () => Date.now();
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (m, c = 400) => { throw new HttpError(c, m); };

/* ---- validation helpers ---- */
function hasContact(t) {
  t = String(t || '');
  return /(\+?\d[\d\s\-]{7,}\d)/.test(t) || /\S+@\S+\.\S+/.test(t) || /(https?:\/\/|www\.)/i.test(t) || /(whatsapp|telegram|instagram|facebook|call me|text me|my number)/i.test(t);
}
function normPhone(p) {
  const d = String(p || '').replace(/[^\d]/g, '');
  if (/^0[17]\d{8}$/.test(d)) return '254' + d.slice(1);
  if (/^254[17]\d{8}$/.test(d)) return d;
  if (/^[17]\d{8}$/.test(d)) return '254' + d;
  return null;
}
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
function haversine(a, b, c, d) {
  if ([a, b, c, d].some(x => x == null)) return 0;
  const R = 6371, r = x => x * Math.PI / 180, dLat = r(c - a), dLng = r(d - b);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const bandOf = km => km <= 2 ? 2 : km <= 5 ? 5 : km <= 10 ? 10 : km <= 25 ? 25 : 50;
function needMatches(n, it) {
  if (n.type === 'cat') return it.cat === n.text;
  const a = String(it.name).toLowerCase(), b = String(n.text).toLowerCase();
  return a.includes(b) || b.includes(a);
}

/* ---- money, ledger, notifications ---- */
function addLedger(uid, type, amount, code, note, unit) { run('INSERT INTO ledger(user_id,ts,type,amount,code,note,unit) VALUES(?,?,?,?,?,?,?)', uid, now(), type, amount, code || '', note || '', unit || 'EXC'); }
function notify(uid, kind, title, body, link) { run('INSERT INTO notifs(user_id,ts,kind,title,body,link) VALUES(?,?,?,?,?,?)', uid, now(), kind, title, body, link || ''); }
function addCoins(uid, delta) {
  const prev = q1('SELECT coins FROM users WHERE id=?', uid).coins;
  const next = prev + delta; if (next < 0) throw new Error('negative balance');
  run('UPDATE users SET coins=? WHERE id=?', next, uid);
  if (delta < 0) {
    if (prev > 0 && next <= 0) notify(uid, 'coins', 'You are out of coins', 'Buy ex-coins to keep swapping.', 'wallet');
    else { let hit = null; [100, 75, 45, 2].forEach(t => { if (prev >= t && next < t) hit = t; });
      if (hit !== null) notify(uid, 'coins', 'Your coins are below ' + hit, 'You have ' + next + ' ex-coins left. Buy more to keep swapping.', 'wallet'); }
  }
}
function creditPurchase(uid, amount, code, note) {
  addCoins(uid, amount); addLedger(uid, 'buy', amount, code, note || 'Bought via M-Pesa');
  repayDebts(uid);
}
/* money the user owes to another user (from a wrong item) is taken from their coins as soon as they have any */
function repayDebts(uid) {
  q('SELECT * FROM debts WHERE debtor_id=? AND amount>0 ORDER BY id', uid).forEach(dbt => {
    const coins = q1('SELECT coins FROM users WHERE id=?', uid).coins, pay = Math.min(dbt.amount, coins);
    if (pay <= 0) return;
    addCoins(uid, -pay); addLedger(uid, 'penalty', pay, dbt.code, 'Unpaid charge taken');
    addCoins(dbt.creditor_id, pay); addLedger(dbt.creditor_id, 'comp', pay, dbt.code, 'Paid by the giver for the wrong item');
    run('UPDATE debts SET amount=amount-? WHERE id=?', pay, dbt.id); run('UPDATE users SET debt=MAX(debt-?,0) WHERE id=?', pay, uid);
    notify(dbt.creditor_id, 'coins', pay + ' ex-coins received', 'Deal ' + dbt.code + ': the giver paid what they owed.', 'wallet');
  });
}
/* the giver sent something other than what they posted */
function penalize(giverId, receiverId, item, code, dealId, source, why) {
  const value = item.value, g = q1('SELECT coins FROM users WHERE id=?', giverId);
  const take = Math.min(g.coins, value), rest = value - take;
  const rid = run('INSERT INTO reports(deal_id,reporter_id,giver_id,item_id,amount,source,paid_now,ts) VALUES(?,?,?,?,?,?,?,?)', dealId, receiverId || 0, giverId, item.id, value, source, take, now()).lastInsertRowid;
  // the compensation comes only from the giver, never from the platform
  if (take > 0) {
    addCoins(giverId, -take); addLedger(giverId, 'penalty', take, code, why);
    if (receiverId) { addCoins(receiverId, take); addLedger(receiverId, 'comp', take, code, 'Paid by the giver for the wrong item'); }
  }
  if (rest > 0) {
    run('UPDATE users SET debt=debt+? WHERE id=?', rest, giverId); addLedger(giverId, 'debt', rest, code, 'Unpaid, taken from your next ex-coins');
    if (receiverId) run('INSERT INTO debts(debtor_id,creditor_id,amount,report_id,code) VALUES(?,?,?,?,?)', giverId, receiverId, rest, rid, code);
  }
  if (receiverId) notify(receiverId, 'deal', take > 0 ? 'You were paid ' + take + ' ex-coins' : 'Report received', 'Deal ' + code + ': the item was not what was posted.' + (rest > 0 ? ' The giver owes you ' + rest + ' more, paid as soon as they have ex-coins.' : ''), 'deal-' + dealId);
  run('UPDATE users SET strikes=strikes+1 WHERE id=?', giverId);
  const n = q1('SELECT strikes FROM users WHERE id=?', giverId).strikes;
  if (n >= 3) { run('UPDATE users SET blocked=1 WHERE id=?', giverId); run("UPDATE items SET status='removed' WHERE owner_id=? AND status='live'", giverId); notify(giverId, 'flag', 'Your account is permanently blocked', 'You sent an item that was not what you posted, 3 times. See the Terms.', 'terms'); }
  else notify(giverId, 'flag', 'Flagged: warning ' + n + ' of 3', 'You sent an item that was not what you posted. ' + value + ' ex-coins are owed to the receiver' + (take < value ? ' (' + take + ' taken now, the rest from your next ex-coins)' : '') + '. At 3 you are permanently blocked.', 'terms');
}

/* ---- deals ---- */
const itemById = id => q1('SELECT * FROM items WHERE id=?', id);
const dealById = id => q1('SELECT * FROM deals WHERE id=?', id);
const busyItem = id => !!q1("SELECT 1 FROM deals WHERE status='active' AND (their_item=? OR my_item=?)", id, id);
function myFreeItems(uid) { return q("SELECT * FROM items WHERE owner_id=? AND status='live'", uid).filter(i => !busyItem(i.id)); }
function ownerNeeds(ownerId, item) { return q('SELECT * FROM wants WHERE user_id=?', ownerId).some(n => needMatches(n, item)); }
function nextCode() { const m = q1('SELECT MAX(id) AS m FROM deals').m || 411; let n = m + 1, c; do { c = 'EX-' + String(n).padStart(4, '0'); n++; } while (q1('SELECT 1 FROM deals WHERE code=?', c)); return c; }
const FEE_FIELDS = { req: ['req_fee', 'req_fee_paid'], own: ['own_fee', 'own_fee_paid'] };
function allFeesPaid(d) { return (!d.req_fee || d.req_fee_paid) && (!d.own_fee || d.own_fee_paid); }
function maybeAdvanceAfterFee(d) {
  d = dealById(d.id);
  if (d.step === 1 && allFeesPaid(d)) {
    run('UPDATE deals SET step=2 WHERE id=?', d.id);
    [d.req_id, d.own_id].forEach(u => notify(u, 'deal', 'Delivery paid', 'An agent will collect the giver’s item from their door. Deal ' + d.code + '.', 'deal-' + d.id));
  }
}
function finishIfDone(d) {
  d = dealById(d.id);
  if (d.status !== 'active') return;
  const done = d.kind === 'buy' ? d.req_ok : (d.req_ok && d.own_ok);
  if (!done) return;
  run("UPDATE deals SET step=7,status='done' WHERE id=?", d.id);
  run("UPDATE items SET status='gone' WHERE id IN (?,?)", d.their_item, d.my_item || 0);
  [d.req_id, d.own_id].forEach(u => notify(u, 'deal', 'Delivered', 'Deal ' + d.code + ' is complete.', 'deal-' + d.id));
}
function cancelDeal(d, reason, opts = {}) {
  run("UPDATE deals SET status='cancelled',reason=?,refund_due=?,return_due=? WHERE id=?", reason, (opts.refund && ((d.req_fee_paid) || (d.own_fee_paid))) ? 1 : 0, opts.ret ? 1 : 0, d.id);
}

/* ---- matching alerts for one user, run on each state fetch ---- */
function viewerCoords(u) { return [u.lat, u.lng]; }
function marketFor(u) {
  const rows = q("SELECT i.*, o.lat AS olat, o.lng AS olng FROM items i JOIN users o ON o.id=i.owner_id WHERE i.status='live' AND i.owner_id!=? AND o.blocked=0", u.id);
  const out = [];
  rows.forEach(r => { const km = haversine(u.lat, u.lng, r.olat, r.olng); if ((u.radius >= 999 || km <= u.radius) && !busyItem(r.id)) { r.km = km; out.push(r); } });
  out.sort((a, b) => a.km - b.km);
  return out;
}
function syncAlerts(u) {
  const wants = q('SELECT * FROM wants WHERE user_id=?', u.id), mine = myFreeItems(u.id);
  marketFor(u).forEach(it => {
    if (!wants.some(n => needMatches(n, it))) return;
    const mutual = mine.some(m => ownerNeeds(it.owner_id, m));
    const kind = mutual ? 'match' : 'need';
    const has = key => q1('SELECT 1 FROM seen WHERE user_id=? AND key=?', u.id, key);
    if (mutual) {
      if (!has('match:' + it.id)) { run('INSERT OR IGNORE INTO seen VALUES(?,?)', u.id, 'match:' + it.id); run('INSERT OR IGNORE INTO seen VALUES(?,?)', u.id, 'need:' + it.id);
        const m = mine.find(x => ownerNeeds(it.owner_id, x));
        notify(u.id, 'match', 'Mutual match: ' + it.name, 'The owner needs your ' + m.name + ', and you need their ' + it.name + '. Send an offer before someone else does.', 'item-' + it.id); }
    } else if (!has('need:' + it.id) && !has('match:' + it.id)) {
      run('INSERT OR IGNORE INTO seen VALUES(?,?)', u.id, 'need:' + it.id);
      notify(u.id, 'need', 'Available: ' + it.name, 'An item you need is posted near you. You can get it with ex-coins.', 'item-' + it.id);
    }
  });
}

/* ---- state snapshot for one user ---- */
function stateFor(u) {
  tx(db, () => syncAlerts(u));
  u = q1('SELECT * FROM users WHERE id=?', u.id);
  const wants = q('SELECT id,type,text FROM wants WHERE user_id=?', u.id);
  const mine = q("SELECT * FROM items WHERE owner_id=? AND status!='removed'", u.id);
  const free = myFreeItems(u.id);
  const market = marketFor(u);
  const deals = q('SELECT * FROM deals WHERE req_id=? OR own_id=? ORDER BY id', u.id, u.id);
  const present = new Set();
  const pub = (i, own) => {
    present.add(i.id);
    const o = { id: i.id, owner: own ? 'me' : 'x', name: i.name, spec: i.spec, cat: i.cat, cond: i.cond, value: i.value, photos: JSON.parse(i.photos || '[]'), gone: i.status !== 'live', busy: busyItem(i.id) };
    if (!own) { o.km = i.km != null ? bandOf(i.km) : 50; o.needed = wants.some(n => needMatches(n, i)); o.offer = free.filter(m => ownerNeeds(i.owner_id, m)).map(m => m.id); }
    return o;
  };
  const items = mine.map(i => pub(i, true)).concat(market.map(i => pub(i, false)));
  deals.forEach(d => [d.their_item, d.my_item].forEach(id => { if (id && !present.has(id)) { const i = itemById(id); if (i) items.push(pub(i, i.owner_id === u.id)); } }));
  const dealsOut = deals.map(d => {
    const role = d.req_id === u.id ? 'req' : 'own';
    const get = role === 'req' ? d.their_item : (d.kind === 'swap' ? d.my_item : null);
    const give = role === 'req' ? d.my_item : d.their_item;
    const owe = d.payer === role ? d.pay_amount : 0;
    const recv = (d.payer && d.payer !== role) ? d.pay_amount : (d.kind === 'buy' && role === 'own' ? d.pay_amount : 0);
    return { id: d.id, code: d.code, role, kind: d.kind, theirId: get, myId: give, owe, recv, fee: role === 'req' ? d.req_fee : d.own_fee, feePaid: !!(role === 'req' ? d.req_fee_paid : d.own_fee_paid), delivery: role === 'req' ? d.req_delivery : d.own_delivery, step: d.step, status: d.status, reason: d.reason, confirmed: !!(role === 'req' ? d.req_ok : d.own_ok), created: d.created };
  });
  return {
    me: { first: u.first, username: u.username, town: u.town, radius: u.radius, address: u.address, coins: u.coins, debt: u.debt, strikes: u.strikes, blocked: !!u.blocked },
    wants, items, deals: dealsOut,
    ledger: q('SELECT id,ts,type,amount,code,note,unit FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 300', u.id),
    notifs: q('SELECT id,ts,kind,title,body,link,read FROM notifs WHERE user_id=? ORDER BY id DESC LIMIT 100', u.id).map(n => ({ ...n, link: n.link || '', read: !!n.read })),
    fees: FEES, testMode: SIMULATE && !mpesa.live(), mpesaLive: mpesa.live()
  };
}

/* ---- auth ---- */
const failures = new Map();
function throttle(key) { const f = failures.get(key) || []; const recent = f.filter(t => now() - t < 15 * 60e3); failures.set(key, recent); if (recent.length >= 5) bad('Too many wrong attempts. Try again in 15 minutes.', 429); }
function fail(key) { const f = failures.get(key) || []; f.push(now()); failures.set(key, f); }
function newSession(userId, role) { const t = crypto.randomBytes(32).toString('hex'); run('INSERT INTO sessions(token,user_id,role,created) VALUES(?,?,?,?)', t, userId, role, now()); return t; }
function auth(req, role) {
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = t && q1('SELECT * FROM sessions WHERE token=?', t);
  if (!s || s.role !== role) bad('Please sign in.', 401);
  if (role === 'staff') return { staff: true };
  const u = q1('SELECT * FROM users WHERE id=?', s.user_id); if (!u) bad('Please sign in.', 401);
  return u;
}
function activeUser(req) { const u = auth(req, 'user'); if (u.blocked) bad('Your account is blocked.', 403); return u; }
function genUsername(first, wanted) {
  const ok = /^[A-Z][a-z]{1,5}_\d[A-Z]$/;
  if (wanted && ok.test(wanted) && !q1('SELECT 1 FROM users WHERE username=?', wanted)) return wanted;
  let b = String(first).replace(/[^a-z]/gi, '').slice(0, 4); b = b.charAt(0).toUpperCase() + b.slice(1).toLowerCase(); if (b.length < 2) b = 'User';
  for (let i = 0; i < 200; i++) { const n = b + '_' + (2 + crypto.randomInt(8)) + 'KMNPRTWZ'[crypto.randomInt(8)]; if (!q1('SELECT 1 FROM users WHERE username=?', n)) return n; }
  return b + '_' + crypto.randomInt(10000, 99999) + 'Z';
}

/* ---- payments ---- */
async function startPayment(u, purpose, dealId, amount, phoneIn) {
  const phone = normPhone(phoneIn || ''); if (!phone) bad('Type a valid M-Pesa number, like 0712 345 678.');
  if (!(amount >= 1 && amount <= 150000)) bad('Amount must be between 1 and 150,000.');
  const id = run('INSERT INTO payments(user_id,purpose,deal_id,amount,phone,created) VALUES(?,?,?,?,?,?)', u.id, purpose, dealId || null, amount, phone, now()).lastInsertRowid;
  if (mpesa.live()) {
    try { const cid = await mpesa.stkPush({ phone, amount, ref: 'EX' + id, desc: purpose === 'coins' ? 'Ex-coins' : 'Delivery' }); run('UPDATE payments SET checkout_id=? WHERE id=?', cid, id); }
    catch (e) { run("UPDATE payments SET status='failed' WHERE id=?", id); bad('Could not reach M-Pesa: ' + e.message, 502); }
  } else if (!SIMULATE) { run("UPDATE payments SET status='failed' WHERE id=?", id); bad('Payments are not set up on this server yet.', 503); }
  return Number(id);
}
function settlePayment(p, receipt) {
  if (p.status !== 'pending') return;
  run("UPDATE payments SET status='paid',receipt=? WHERE id=?", receipt || '', p.id);
  if (p.purpose === 'coins') { creditPurchase(p.user_id, p.amount, 'BUY-' + p.id); notify(p.user_id, 'coins', p.amount + ' ex-coins added', 'Your M-Pesa payment was received.', 'wallet'); }
  else {
    const d = dealById(p.deal_id); if (!d) return;
    const role = d.req_id === p.user_id ? 'req' : 'own';
    run('UPDATE deals SET ' + FEE_FIELDS[role][1] + '=1 WHERE id=?', d.id);
    addLedger(p.user_id, 'fee', p.amount, d.code, 'Delivery', 'KSh');
    maybeAdvanceAfterFee(d);
  }
}

/* ---- API handlers ---- */
const routes = [];
const R = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

R('POST', '/api/signup', async (req, b) => {
  const first = String(b.first || '').trim().slice(0, 20), phone = normPhone(b.phone), pin = String(b.pin || '');
  if (first.replace(/[^a-z]/gi, '').length < 2) bad('Type your first name.');
  if (!phone) bad('Type a valid Kenyan phone number.');
  if (!/^\d{4,8}$/.test(pin)) bad('Choose a PIN of 4 to 8 digits.');
  if (q1('SELECT 1 FROM users WHERE phone=?', phone)) bad('That phone number already has an account. Log in instead.', 409);
  const town = TOWNS[b.town] ? b.town : 'Nairobi CBD'; let [lat, lng] = TOWNS[town];
  if (typeof b.lat === 'number' && typeof b.lng === 'number' && Math.abs(b.lat) < 6 && b.lng > 33 && b.lng < 42) { lat = b.lat; lng = b.lng; }
  const radius = [5, 10, 25, 999].includes(Number(b.radius)) ? Number(b.radius) : 10;
  const salt = crypto.randomBytes(16).toString('hex');
  return tx(db, () => {
    const username = genUsername(first, b.username);
    const id = run('INSERT INTO users(first,username,phone,pin_hash,pin_salt,town,lat,lng,radius,address,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      first, username, phone, hashPin(pin, salt), salt, town, lat, lng, radius, String(b.address || '').slice(0, 160), now()).lastInsertRowid;
    (Array.isArray(b.needs) ? b.needs : []).slice(0, 20).forEach(n => {
      const text = String(n.text || '').trim().slice(0, 40); const type = n.type === 'cat' && CATS.includes(text) ? 'cat' : 'item';
      if (text.length >= 2 && !hasContact(text)) run('INSERT INTO wants(user_id,type,text) VALUES(?,?,?)', id, type, text);
    });
    return { token: newSession(Number(id), 'user'), username };
  });
});
R('POST', '/api/login', async (req, b) => {
  const phone = normPhone(b.phone); if (!phone) bad('Type a valid phone number.');
  throttle('u:' + phone);
  const u = q1('SELECT * FROM users WHERE phone=?', phone);
  if (!u || !crypto.timingSafeEqual(Buffer.from(hashPin(String(b.pin || ''), u.pin_salt), 'hex'), Buffer.from(u.pin_hash, 'hex'))) { fail('u:' + phone); bad('Phone number or PIN is wrong.', 401); }
  return { token: newSession(u.id, 'user') };
});
R('POST', '/api/logout', async (req) => { const h = (req.headers.authorization || '').slice(7); run('DELETE FROM sessions WHERE token=?', h); return { ok: true }; });
R('GET', '/api/state', async (req) => stateFor(auth(req, 'user')));
R('POST', '/api/profile', async (req, b) => {
  const u = activeUser(req); const town = TOWNS[b.town] ? b.town : u.town; let [lat, lng] = TOWNS[town];
  if (typeof b.lat === 'number' && typeof b.lng === 'number' && Math.abs(b.lat) < 6 && b.lng > 33 && b.lng < 42) { lat = b.lat; lng = b.lng; }
  const radius = [5, 10, 25, 999].includes(Number(b.radius)) ? Number(b.radius) : u.radius;
  run('UPDATE users SET town=?,lat=?,lng=?,radius=?,address=? WHERE id=?', town, lat, lng, radius, String(b.address != null ? b.address : u.address).slice(0, 160), u.id);
  return { ok: true };
});
R('POST', '/api/needs', async (req, b) => {
  const u = activeUser(req); const text = String(b.text || '').trim().slice(0, 40); const type = b.type === 'cat' && CATS.includes(text) ? 'cat' : 'item';
  if (text.length < 2) bad('Type what you need.'); if (hasContact(text)) bad('Please type only the item name.');
  if (q1('SELECT COUNT(*) c FROM wants WHERE user_id=?', u.id).c >= 30) bad('You can have up to 30 needs.');
  if (!q1('SELECT 1 FROM wants WHERE user_id=? AND type=? AND lower(text)=lower(?)', u.id, type, text)) run('INSERT INTO wants(user_id,type,text) VALUES(?,?,?)', u.id, type, text);
  return { ok: true };
});
R('DELETE', '/api/needs/:id', async (req, b, p) => { const u = activeUser(req); run('DELETE FROM wants WHERE id=? AND user_id=?', Number(p.id), u.id); return { ok: true }; });
R('POST', '/api/photos', async (req, b) => {
  const u = activeUser(req); const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || '')); if (!m) bad('Photo must be a JPEG.');
  const buf = Buffer.from(m[1], 'base64'); if (buf.length > 700 * 1024) bad('Photo is too large.'); if (buf[0] !== 0xFF || buf[1] !== 0xD8) bad('Photo is not a valid JPEG.');
  const k = 'up:' + u.id, f = (failures.get(k) || []).filter(t => now() - t < 3600e3); if (f.length >= 30) bad('Too many photos. Try again later.', 429); f.push(now()); failures.set(k, f);
  const name = crypto.randomBytes(12).toString('hex') + '.jpg'; fs.writeFileSync(path.join(DATA, 'uploads', name), buf);
  return { url: '/uploads/' + name };
});
R('POST', '/api/items', async (req, b) => {
  const u = activeUser(req);
  const name = String(b.name || '').trim().slice(0, 40), spec = String(b.spec || '').trim().slice(0, 60), value = Math.floor(Number(b.value));
  if (name.length < 2) bad('Type the item name.'); if (!spec) bad('Type the size or specifications.');
  if (hasContact(name) || hasContact(spec)) bad('Contact details are not allowed. Remove phone numbers, emails and links.');
  if (!(value >= 1 && value <= 100000)) bad('Type a value from 1 to 100,000 ex-coins.');
  if (!CATS.includes(b.cat)) bad('Choose a category.'); if (!CONDS.includes(b.cond)) bad('Choose a condition.');
  const photos = (Array.isArray(b.photos) ? b.photos : []).filter(x => /^\/uploads\/[a-f0-9]{24}\.jpg$/.test(x)).slice(0, 3);
  if (!photos.length) bad('Add at least one clear photo.'); if (!b.ack) bad('Please accept the Terms.');
  if (q1("SELECT COUNT(*) c FROM items WHERE owner_id=? AND status='live'", u.id).c >= 50) bad('You can have up to 50 live items.');
  const id = run('INSERT INTO items(owner_id,name,spec,cat,cond,value,photos,created) VALUES(?,?,?,?,?,?,?,?)', u.id, name, spec, b.cat, b.cond, value, JSON.stringify(photos), now()).lastInsertRowid;
  return { id: Number(id) };
});
R('DELETE', '/api/items/:id', async (req, b, p) => {
  const u = activeUser(req); const i = itemById(Number(p.id)); if (!i || i.owner_id !== u.id) bad('Not found.', 404);
  if (busyItem(i.id)) bad('This item is in a deal.'); run("UPDATE items SET status='removed' WHERE id=?", i.id); return { ok: true };
});
R('POST', '/api/notifs/read', async (req) => { const u = auth(req, 'user'); run('UPDATE notifs SET read=1 WHERE user_id=?', u.id); return { ok: true }; });

R('POST', '/api/deals', async (req, b) => {
  const u = activeUser(req);
  return tx(db, () => {
    const t = itemById(Number(b.itemId)); if (!t || t.status !== 'live' || t.owner_id === u.id) bad('This item is not available.');
    const owner = q1('SELECT * FROM users WHERE id=?', t.owner_id); if (owner.blocked) bad('This item is not available.');
    if (busyItem(t.id)) bad('This item is already in a deal.');
    const delivery = b.delivery === 'station' ? 'station' : 'door';
    let m = null, kind = 'buy', payer = null, amount = 0;
    if (b.myId) {
      m = itemById(Number(b.myId)); if (!m || m.owner_id !== u.id || m.status !== 'live' || busyItem(m.id)) bad('Your item is not available.');
      if (!ownerNeeds(t.owner_id, m)) bad('The owner does not need that item, so an exchange is not possible.');
      kind = 'swap';
      const gap = t.value - m.value;
      if (gap > 0) { if (b.gap === 'fill') { if (u.coins < gap) bad('Not enough ex-coins to fill the gap.'); payer = 'req'; amount = gap; } }
      else if (gap < 0) { payer = 'own'; amount = -gap; }
    } else { if (u.coins < t.value) bad('Not enough ex-coins.'); payer = 'req'; amount = t.value; }
    const code = nextCode();
    const id = run('INSERT INTO deals(code,req_id,own_id,their_item,my_item,kind,payer,pay_amount,req_delivery,req_fee,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      code, u.id, t.owner_id, t.id, m ? m.id : null, kind, payer, amount, delivery, FEES[delivery], now()).lastInsertRowid;
    notify(u.id, 'deal', 'Offer sent', 'Deal ' + code + ' for the ' + t.name + '. We will tell you when the owner answers.', 'deal-' + id);
    notify(t.owner_id, 'deal', 'Someone asked for your ' + t.name, 'Deal ' + code + '. Open it to accept or decline.', 'deal-' + id);
    return { id: Number(id) };
  });
});
function myDeal(u, id) { const d = dealById(Number(id)); if (!d || (d.req_id !== u.id && d.own_id !== u.id)) bad('Not found.', 404); return d; }
R('POST', '/api/deals/:id/accept', async (req, b, p) => {
  const u = activeUser(req);
  return tx(db, () => {
    const d = myDeal(u, p.id); if (d.own_id !== u.id || d.status !== 'active' || d.step !== 0) bad('This request cannot be accepted now.');
    let ownFee = 0, ownDel = null;
    if (d.kind === 'swap') { ownDel = b.delivery === 'station' ? 'station' : 'door'; ownFee = FEES[ownDel]; }
    run('UPDATE deals SET step=1,own_delivery=?,own_fee=? WHERE id=?', ownDel, ownFee, d.id);
    notify(d.req_id, 'deal', 'Your offer was accepted', 'Deal ' + d.code + '. ' + (d.payer === 'req' && d.pay_amount ? 'Ex-coins move only when you confirm the item is what you needed. ' : '') + 'Now pay the delivery fee.', 'deal-' + d.id);
    if (ownFee) notify(d.own_id, 'deal', 'Pay your delivery fee', 'Deal ' + d.code + '. You receive an item too, so you pay delivery for it.', 'deal-' + d.id);
    return { ok: true };
  });
});
R('POST', '/api/deals/:id/decline', async (req, b, p) => { const u = activeUser(req); return tx(db, () => { const d = myDeal(u, p.id); if (d.own_id !== u.id || d.status !== 'active' || d.step !== 0) bad('Not possible now.'); cancelDeal(d, 'The owner declined'); notify(d.req_id, 'deal', 'Your offer was declined', 'Deal ' + d.code + '. No ex-coins were taken.', 'deal-' + d.id); return { ok: true }; }); });
R('POST', '/api/deals/:id/cancel', async (req, b, p) => { const u = activeUser(req); return tx(db, () => { const d = myDeal(u, p.id); if (d.req_id !== u.id || d.status !== 'active' || d.step !== 0) bad('Not possible now.'); cancelDeal(d, 'You cancelled this request'); notify(d.own_id, 'deal', 'Request withdrawn', 'Deal ' + d.code + ' was withdrawn.', 'deal-' + d.id); return { ok: true }; }); });
R('POST', '/api/deals/:id/pay-fee', async (req, b, p) => {
  const u = activeUser(req); const d = myDeal(u, p.id); const role = d.req_id === u.id ? 'req' : 'own';
  if (d.status !== 'active' || d.step !== 1) bad('Delivery cannot be paid now.');
  const fee = d[FEE_FIELDS[role][0]], paid = d[FEE_FIELDS[role][1]]; if (!fee || paid) bad('Nothing to pay.');
  if (q1("SELECT 1 FROM payments WHERE user_id=? AND deal_id=? AND purpose='fee' AND status='pending' AND created>?", u.id, d.id, now() - 120000)) bad('A payment prompt is already open. Check your phone.');
  return { paymentId: await startPayment(u, 'fee', d.id, fee, b.phone) };
});
R('POST', '/api/pay/coins', async (req, b) => { const u = activeUser(req); return { paymentId: await startPayment(u, 'coins', null, Math.floor(Number(b.amount)), b.phone) }; });
R('GET', '/api/payments/:id', async (req, b, p) => { const u = auth(req, 'user'); const pay = q1('SELECT id,status,amount,purpose FROM payments WHERE id=? AND user_id=?', Number(p.id), u.id); if (!pay) bad('Not found.', 404); return pay; });
R('POST', '/api/payments/:id/simulate', async (req, b, p) => {
  if (!SIMULATE || mpesa.live()) bad('Not available.', 404);
  const u = auth(req, 'user'); return tx(db, () => { const pay = q1("SELECT * FROM payments WHERE id=? AND user_id=? AND status='pending'", Number(p.id), u.id); if (!pay) bad('Not found.', 404); settlePayment(pay, 'TEST' + pay.id); return { ok: true }; });
});
R('POST', '/api/mpesa/callback/:secret', async (req, b, p) => {
  const sec = process.env.MPESA_CALLBACK_SECRET || '';
  if (!sec || p.secret.length !== sec.length || !crypto.timingSafeEqual(Buffer.from(p.secret), Buffer.from(sec))) bad('Not found.', 404);
  const cb = mpesa.parseCallback(b); if (!cb) return { ResultCode: 0, ResultDesc: 'ignored' };
  tx(db, () => {
    const pay = q1('SELECT * FROM payments WHERE checkout_id=?', cb.checkoutId); if (!pay || pay.status !== 'pending') return;
    if (!cb.ok) { run("UPDATE payments SET status='failed' WHERE id=?", pay.id); return; }
    if (cb.amount !== pay.amount) { run("UPDATE payments SET status='failed' WHERE id=?", pay.id); console.error('Amount mismatch on payment', pay.id); return; }
    settlePayment(pay, cb.receipt);
  });
  return { ResultCode: 0, ResultDesc: 'Accepted' };
});
R('POST', '/api/deals/:id/confirm', async (req, b, p) => {
  const u = activeUser(req);
  return tx(db, () => {
    const d = myDeal(u, p.id); const role = d.req_id === u.id ? 'req' : 'own';
    if (d.status !== 'active' || d.step !== 6) bad('Nothing to confirm yet.');
    if (role === 'own' && d.kind === 'buy') bad('Nothing to confirm.');
    if (d[role + '_ok']) bad('Already confirmed.');
    const other = role === 'req' ? d.own_id : d.req_id;
    if (d.payer === role && d.pay_amount > 0) {
      const me = q1('SELECT coins FROM users WHERE id=?', u.id);
      if (me.coins >= d.pay_amount) { addCoins(u.id, -d.pay_amount); addLedger(u.id, 'pay', d.pay_amount, d.code, 'Paid for the item'); addCoins(other, d.pay_amount); addLedger(other, 'received', d.pay_amount, d.code, 'Received for the item'); notify(other, 'coins', d.pay_amount + ' ex-coins received', 'Deal ' + d.code + '.', 'wallet'); }
      else if (d.kind === 'buy') bad('Not enough ex-coins. Buy more, then confirm.', 402);
      else notify(u.id, 'deal', 'Gap not paid', 'Deal ' + d.code + ': you did not have enough ex-coins for the gap, so no ex-coins moved.', 'deal-' + d.id);
    }
    run('UPDATE deals SET ' + role + '_ok=1 WHERE id=?', d.id);
    finishIfDone(d);
    return { ok: true };
  });
});
R('POST', '/api/deals/:id/report', async (req, b, p) => {
  const u = activeUser(req);
  return tx(db, () => {
    const d = myDeal(u, p.id); const role = d.req_id === u.id ? 'req' : 'own';
    if (d.status !== 'active' || d.step !== 6 || d[role + '_ok']) bad('Not possible now.');
    if (role === 'own' && d.kind === 'buy') bad('Not possible.');
    const itemId = role === 'req' ? d.their_item : d.my_item, giver = role === 'req' ? d.own_id : d.req_id;
    const it = itemById(itemId);
    cancelDeal(d, 'A receiver reported that the item was not what was posted', { ret: d.kind === 'swap', refund: true });
    penalize(giver, u.id, it, d.code, d.id, 'receiver', 'Charged: sent an item that was not posted');
    notify(u.id, 'deal', 'Report received', 'Deal ' + d.code + '. The giver was charged and flagged. You paid no ex-coins.', 'deal-' + d.id);
    return { ok: true };
  });
});

/* ---- staff ---- */
const STAGES = { 2: 'Collect from the giver’s door', 3: 'Drop at the center', 4: 'Verify items', 5: 'Ship to the receiver' };
R('POST', '/api/staff/login', async (req, b) => {
  if (!STAFF_PIN || STAFF_PIN === 'change-me-now') bad('Staff login is not set up. Set STAFF_PIN on the server.', 503);
  throttle('staff');
  const a = Buffer.from(String(b.pin || '')), c = Buffer.from(STAFF_PIN);
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) { fail('staff'); bad('Wrong staff PIN.', 401); }
  return { token: newSession(null, 'staff') };
});
function staffDeal(code) {
  const d = q1('SELECT * FROM deals WHERE code=?', String(code).toUpperCase()); if (!d) bad('No deal with that code.', 404);
  const give = [d.their_item, d.my_item].filter(Boolean).map(id => { const i = itemById(id); return { id: i.id, name: i.name, spec: i.spec, cat: i.cat, cond: i.cond, value: i.value, photos: JSON.parse(i.photos || '[]'), giver: i.owner_id === d.own_id ? 'owner' : 'requester' }; });
  const out = { code: d.code, step: d.step, status: d.status, reason: d.reason, kind: d.kind, label: STAGES[d.step] || '', items: give, refundDue: !!d.refund_due, returnDue: !!d.return_due };
  if (d.status === 'active' && d.step === 2) { // agent collection details: only the pickup addresses for this deal
    out.pickups = give.map(i => { const o = q1('SELECT address,town,phone FROM users WHERE id=?', i.giver === 'owner' ? d.own_id : d.req_id); return { item: i.name, town: o.town, address: o.address, phone: o.phone }; });
  }
  if (d.status === 'active' && d.step === 5) {
    out.deliveries = give.map(i => { const recvId = i.giver === 'owner' ? d.req_id : d.own_id; const o = q1('SELECT address,town,phone FROM users WHERE id=?', recvId); const mode = recvId === d.req_id ? d.req_delivery : d.own_delivery; return { item: i.name, mode, town: o.town, address: o.address, phone: o.phone }; });
  }
  return out;
}
R('GET', '/api/staff/queue', async (req) => {
  auth(req, 'staff');
  const rows = q("SELECT * FROM deals WHERE status='active' AND step BETWEEN 2 AND 5 ORDER BY step,id").map(d => ({ code: d.code, step: d.step, label: STAGES[d.step], items: [d.their_item, d.my_item].filter(Boolean).map(i => itemById(i).name) }));
  const cancelled = q('SELECT code,refund_due,return_due,reason FROM deals WHERE refund_due=1 OR return_due=1 ORDER BY id DESC LIMIT 50');
  const reports = q("SELECT r.id, d.code, r.amount, r.paid_now, r.source, r.status FROM reports r JOIN deals d ON d.id=r.deal_id WHERE r.status='charged' ORDER BY r.id DESC LIMIT 50");
  return { queue: rows, followups: cancelled, reports };
});
R('GET', '/api/staff/deal/:code', async (req, b, p) => { auth(req, 'staff'); return staffDeal(p.code); });
function stageAction(from, to, title, body) {
  return async (req, b, p) => { auth(req, 'staff'); return tx(db, () => {
    const d = q1('SELECT * FROM deals WHERE code=?', p.code.toUpperCase()); if (!d || d.status !== 'active' || d.step !== from) bad('This deal is not at that stage.');
    run('UPDATE deals SET step=? WHERE id=?', to, d.id);
    [d.req_id, d.own_id].forEach(u => notify(u, 'deal', title, 'Deal ' + d.code + '. ' + body, 'deal-' + d.id));
    return { ok: true };
  }); };
}
R('POST', '/api/staff/deal/:code/collected', stageAction(2, 3, 'Collected from the giver’s door', 'It is on its way to the center.'));
R('POST', '/api/staff/deal/:code/dropped', stageAction(3, 4, 'Dropped at the center', 'Staff will check the items.'));
R('POST', '/api/staff/deal/:code/ship', stageAction(5, 6, 'Your item was shipped', 'Confirm when it arrives.'));
R('POST', '/api/staff/deal/:code/verify', async (req, b, p) => {
  auth(req, 'staff');
  return tx(db, () => {
    const d = q1('SELECT * FROM deals WHERE code=?', p.code.toUpperCase()); if (!d || d.status !== 'active' || d.step !== 4) bad('This deal is not waiting for verification.');
    const res = Array.isArray(b.items) ? b.items : [];
    const ids = [d.their_item, d.my_item].filter(Boolean);
    for (const id of ids) if (!res.some(r => Number(r.id) === id)) bad('Fill in the check for every item.');
    let failed = null, kind = null;
    for (const r of res) {
      const it = itemById(Number(r.id)); if (!it || !ids.includes(it.id)) continue;
      if (r.legal === false) { failed = it; kind = 'illegal'; break; }
      if (r.matches === false) { failed = it; kind = 'mismatch'; break; }
      if (r.safe === false) { failed = it; kind = 'unsafe'; break; }
    }
    if (!failed) {
      res.forEach(r => { if (CONDS.includes(r.cond)) run('UPDATE items SET cond=? WHERE id=?', r.cond, Number(r.id)); });
      run('UPDATE deals SET step=5 WHERE id=?', d.id);
      [d.req_id, d.own_id].forEach(u => notify(u, 'deal', 'Checked by the center', 'Deal ' + d.code + ' passed. It will be shipped soon.', 'deal-' + d.id));
      return { ok: true, result: 'passed' };
    }
    const giver = failed.owner_id, receiver = giver === d.own_id ? d.req_id : d.own_id;
    cancelDeal(d, kind === 'mismatch' ? 'The center found an item that was not what was posted' : 'The center could not verify an item', { refund: true, ret: d.kind === 'swap' });
    if (kind === 'mismatch') penalize(giver, receiver, failed, d.code, d.id, 'center', 'Charged: sent an item that was not posted');
    else { run("UPDATE items SET status='removed' WHERE id=?", failed.id); if (kind === 'illegal') { run('UPDATE users SET strikes=strikes+1 WHERE id=?', giver); const n = q1('SELECT strikes FROM users WHERE id=?', giver).strikes; if (n >= 3) { run('UPDATE users SET blocked=1 WHERE id=?', giver); notify(giver, 'flag', 'Your account is permanently blocked', 'See the Terms.', 'terms'); } else notify(giver, 'flag', 'Flagged: warning ' + n + ' of 3', 'An item you sent was not allowed.', 'terms'); } }
    [d.req_id, d.own_id].forEach(u => { if (!(kind === 'mismatch' && u === receiver)) notify(u, 'deal', 'Deal cancelled', 'Deal ' + d.code + ': an item did not pass the check. No ex-coins moved' + (kind === 'mismatch' ? '' : '.') , 'deal-' + d.id); });
    return { ok: true, result: kind };
  });
});
R('POST', '/api/staff/reports/:id/overturn', async (req, b, p) => {
  auth(req, 'staff');
  return tx(db, () => {
    const r = q1("SELECT * FROM reports WHERE id=? AND status='charged'", Number(p.id)); if (!r) bad('Not found.', 404);
    const d = q1('SELECT code FROM deals WHERE id=?', r.deal_id), g = r.giver_id, rep = r.reporter_id;
    // cancel what the giver still owes for this report
    const open = q1('SELECT COALESCE(SUM(amount),0) s FROM debts WHERE report_id=?', r.id).s;
    run('DELETE FROM debts WHERE report_id=?', r.id); run('UPDATE users SET debt=MAX(debt-?,0) WHERE id=?', open, g);
    // the reporter hands back what they were paid; any shortfall becomes their debt to the giver
    if (rep && r.paid_now > 0) {
      const have = q1('SELECT coins FROM users WHERE id=?', rep).coins, back = Math.min(have, r.paid_now), short = r.paid_now - back;
      if (back > 0) { addCoins(rep, -back); addLedger(rep, 'penalty', back, d.code, 'Returned: report was not correct'); addCoins(g, back); addLedger(g, 'refund', back, d.code, 'Charge reversed'); }
      if (short > 0) { run('UPDATE users SET debt=debt+? WHERE id=?', short, rep); run('INSERT INTO debts(debtor_id,creditor_id,amount,report_id,code) VALUES(?,?,?,?,?)', rep, g, short, 0, d.code); }
    }
    run('UPDATE users SET strikes=MAX(strikes-1,0) WHERE id=?', g);
    run('UPDATE users SET blocked=0 WHERE id=? AND strikes<3', g);
    notify(g, 'flag', 'Charge reversed', 'Deal ' + d.code + ': the report was overturned and your flag was removed.', 'terms');
    if (rep && r.source === 'receiver') {
      run('UPDATE users SET strikes=strikes+1 WHERE id=?', rep);
      const n = q1('SELECT strikes FROM users WHERE id=?', rep).strikes; if (n >= 3) run('UPDATE users SET blocked=1 WHERE id=?', rep);
      notify(rep, 'flag', 'Flagged: false report', 'Deal ' + d.code + ': the center found your report was not correct. You must return what you were paid.', 'terms');
    }
    run("UPDATE reports SET status='overturned' WHERE id=?", r.id);
    return { ok: true };
  });
});

/* ---- http plumbing ---- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" };
function send(res, code, body, headers) { res.writeHead(code, Object.assign({}, SEC, headers)); res.end(body); }
function readBody(req) {
  return new Promise((ok, no) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > 1.2 * 1024 * 1024) { no(new HttpError(413, 'Too large')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}); } catch (e) { no(new HttpError(400, 'Bad JSON')); } }); req.on('error', no); });
}
function serveFile(res, file, cache) {
  fs.readFile(file, (e, buf) => { if (e) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' }); send(res, 200, buf, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache || 'no-cache' }); });
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'); const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/api/')) {
      const r = routes.find(r => r.method === req.method && r.re.test(p));
      if (!r) return send(res, 404, JSON.stringify({ error: 'Not found' }), { 'Content-Type': 'application/json' });
      const params = r.re.exec(p).groups || {}; const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      const out = await r.fn(req, body, params);
      return send(res, 200, JSON.stringify(out), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    }
    if (p.startsWith('/uploads/')) { const f = path.basename(p); if (!/^[a-f0-9]{24}\.jpg$/.test(f)) return send(res, 404, 'Not found'); return serveFile(res, path.join(DATA, 'uploads', f), 'public, max-age=31536000, immutable'); }
    if (p === '/health') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    const f = p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(__dirname, 'public', f); if (!full.startsWith(path.join(__dirname, 'public'))) return send(res, 403, 'Forbidden');
    return serveFile(res, full);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.code, JSON.stringify({ error: e.message }), { 'Content-Type': 'application/json' });
    console.error(e); return send(res, 500, JSON.stringify({ error: 'Something went wrong. Try again.' }), { 'Content-Type': 'application/json' });
  }
});
if (require.main === module) {
  server.listen(PORT, () => {
    console.log('Exchange running on port ' + PORT);
    if (!STAFF_PIN || STAFF_PIN === 'change-me-now') console.warn('WARNING: STAFF_PIN is not set. Staff login is disabled.');
    if (!mpesa.live()) console.warn(SIMULATE ? 'TEST MODE: payments are simulated, no real money moves.' : 'WARNING: M-Pesa is not configured. Payments are disabled.');
  });
}
module.exports = { server, db };
