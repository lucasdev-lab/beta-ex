'use strict';
/* Safaricom Daraja STK push. Needs real credentials from developer.safaricom.co.ke.
   Without MPESA_CONSUMER_KEY the app runs in test mode (see SIMULATE_PAYMENTS). */
const cfg = () => ({
  key: process.env.MPESA_CONSUMER_KEY || '', secret: process.env.MPESA_CONSUMER_SECRET || '',
  shortcode: process.env.MPESA_SHORTCODE || '174379', passkey: process.env.MPESA_PASSKEY || '',
  host: process.env.MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke',
  base: (process.env.BASE_URL || '').replace(/\/$/, ''), secretPath: process.env.MPESA_CALLBACK_SECRET || ''
});
const live = () => !!cfg().key;
let tok = { v: '', exp: 0 };
async function token() {
  const c = cfg();
  if (tok.v && Date.now() < tok.exp) return tok.v;
  const r = await fetch(c.host + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + Buffer.from(c.key + ':' + c.secret).toString('base64') } });
  if (!r.ok) throw new Error('M-Pesa auth failed (' + r.status + ')');
  const j = await r.json();
  tok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in || 3000) - 60) * 1000 };
  return tok.v;
}
function ts() { const d = new Date(), p = n => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); }
async function stkPush({ phone, amount, ref, desc }) {
  const c = cfg(), t = ts();
  const body = {
    BusinessShortCode: c.shortcode, Password: Buffer.from(c.shortcode + c.passkey + t).toString('base64'), Timestamp: t,
    TransactionType: 'CustomerPayBillOnline', Amount: amount, PartyA: phone, PartyB: c.shortcode, PhoneNumber: phone,
    CallBackURL: c.base + '/api/mpesa/callback/' + c.secretPath, AccountReference: String(ref).slice(0, 12), TransactionDesc: String(desc).slice(0, 13)
  };
  const r = await fetch(c.host + '/mpesa/stkpush/v1/processrequest', { method: 'POST', headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ResponseCode !== '0') throw new Error(j.errorMessage || j.ResponseDescription || 'M-Pesa request failed');
  return j.CheckoutRequestID;
}
/* Parse the callback body. Returns {checkoutId, ok, amount, receipt} or null */
function parseCallback(b) {
  const cb = b && b.Body && b.Body.stkCallback; if (!cb) return null;
  const items = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || [];
  const get = n => { const i = items.find(x => x.Name === n); return i ? i.Value : undefined; };
  return { checkoutId: cb.CheckoutRequestID, ok: cb.ResultCode === 0, amount: Number(get('Amount')), receipt: String(get('MpesaReceiptNumber') || '') };
}
module.exports = { live, stkPush, parseCallback };
