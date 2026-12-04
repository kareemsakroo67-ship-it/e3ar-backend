// Paymob (Accept) integration. Only used when PAYMOB_* variables are set.
const axios = require('axios');
const crypto = require('crypto');

const enabled = () =>
  !!(process.env.PAYMOB_API_KEY && process.env.PAYMOB_CARD_ID && process.env.PAYMOB_IFRAME_ID && process.env.PAYMOB_HMAC);

async function createPayment({ amountEgp, phone, name, method, merchantOrderId }) {
  const base = 'https://accept.paymob.com/api';
  const cents = Math.round(amountEgp * 100);
  const auth = (await axios.post(base + '/auth/tokens', { api_key: process.env.PAYMOB_API_KEY })).data.token;
  const order = (await axios.post(base + '/ecommerce/orders', {
    auth_token: auth, delivery_needed: 'false', amount_cents: cents, currency: 'EGP',
    merchant_order_id: merchantOrderId, items: [],
  })).data;
  const integration = method === 'wallet' && process.env.PAYMOB_WALLET_ID
    ? process.env.PAYMOB_WALLET_ID : process.env.PAYMOB_CARD_ID;
  const key = (await axios.post(base + '/acceptance/payment_keys', {
    auth_token: auth, amount_cents: cents, expiration: 3600, order_id: order.id,
    billing_data: {
      first_name: (name || 'E3AR').split(' ')[0] || 'E3AR', last_name: (name || '').split(' ').slice(1).join(' ') || 'User',
      email: 'noreply@example.com', phone_number: phone, apartment: 'NA', floor: 'NA', street: 'NA',
      building: 'NA', shipping_method: 'NA', postal_code: 'NA', city: 'Cairo', country: 'EG', state: 'Cairo',
    },
    currency: 'EGP', integration_id: Number(integration),
  })).data.token;
  return `https://accept.paymob.com/api/acceptance/iframes/${process.env.PAYMOB_IFRAME_ID}?payment_token=${key}`;
}

const FIELDS = ['amount_cents','created_at','currency','error_occured','has_parent_transaction','id','integration_id',
  'is_3d_secure','is_auth','is_capture','is_refunded','is_standalone_payment','is_voided','order.id','owner','pending',
  'source_data.pan','source_data.sub_type','source_data.type','success'];

function verifyHmac(obj, received) {
  if (!obj || !received || !process.env.PAYMOB_HMAC) return false;
  const get = (p) => p.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
  const str = FIELDS.map((f) => { const v = get(f); return v === undefined || v === null ? '' : String(v); }).join('');
  const mine = crypto.createHmac('sha512', process.env.PAYMOB_HMAC).update(str).digest('hex');
  const a = Buffer.from(mine), b = Buffer.from(String(received));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { enabled, createPayment, verifyHmac };
