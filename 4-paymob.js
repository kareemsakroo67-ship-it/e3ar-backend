const axios = require('axios');
async function getToken(){
  const r = await axios.post('https://accept.paymob.com/api/auth/tokens', {api_key: process.env.PAYMOB_API_KEY});
  return r.data.token;
}
async function payForBooking(amount, phone, method='card'){
  const token = await getToken();
  const order = await axios.post('https://accept.paymob.com/api/ecommerce/orders', {auth_token:token, delivery_needed:"false", amount_cents: amount*100, currency:"EGP", items:[]});
  const integrationId = method==='wallet' ? process.env.PAYMOB_WALLET_ID : process.env.PAYMOB_CARD_ID;
  const key = await axios.post('https://accept.paymob.com/api/acceptance/payment_keys', {
    auth_token:token, amount_cents: amount*100, expiration:3600, order_id: order.data.id,
    billing_data:{first_name:"E3AR", last_name:"User", email:"user@e3ar.com", phone_number:phone, apartment:"NA", floor:"NA", street:"NA", building:"NA", shipping_method:"NA", postal_code:"NA", city:"Cairo", country:"EG", state:"Cairo"},
    currency:"EGP", integration_id: integrationId
  });
  return `https://accept.paymob.com/api/acceptance/iframes/${process.env.PAYMOB_IFRAME_ID}?payment_token=${key.data.token}`;
}
module.exports = { payForBooking };
