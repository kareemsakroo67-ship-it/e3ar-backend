const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const store = require('./store');
const paymob = require('./paymob');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));
const ORIGINS = (process.env.CORS_ORIGINS || 'https://kareemsakroo67-ship-it.github.io').split(',');
app.use(cors({ origin: (o, cb) => cb(null, !o || ORIGINS.includes(o) || /^http:\/\/localhost(:\d+)?$/.test(o)) }));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });

const PAYMENT_MODE = process.env.PAYMENT_MODE || (paymob.enabled() ? 'live' : 'test');
const COMMISSION = Number(process.env.COMMISSION_PCT || 15);
const TEST_TOPUP_LIMIT = 5000;
const CATEGORIES = ['كاميرات', 'جيمنج', 'سيارات', 'أدوات', 'مناسبات', 'إلكترونيات'];
const uid = () => crypto.randomBytes(8).toString('hex');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const clean = (s, max) => String(s == null ? '' : s).replace(/[<>]/g, '').trim().slice(0, max);
const PHONE = /^01[0125]\d{8}$/;
let S;

// simple in-memory rate limit
const hits = new Map();
const limit = (name, max, ms) => (req, res, next) => {
  const k = name + req.ip; const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < ms);
  if (arr.length >= max) return res.status(429).json({ error: 'محاولات كتير، جرّب بعد شوية' });
  arr.push(now); hits.set(k, arr); next();
};
setInterval(() => hits.clear(), 3600e3).unref();

const publicUser = (u) => ({ id: u.id, name: u.name, phone: u.phone, wallet: u.wallet, verification: u.verification, createdAt: u.createdAt });
// Trust score: computed only from recorded events, never typed in. Shown only when there is something to show.
//   +40 verified ID, +5 per completed booking (max 10 counted, as owner or renter), +10 member 30+ days,
//   -15 per booking the owner cancelled after it was confirmed. Clamped 0..100.
let _trustAt = 0, _trustMap = new Map();
const trustOf = (userId) => {
  if (Date.now() - _trustAt > 20e3) { _trustMap = new Map(); _trustAt = Date.now(); }
  if (_trustMap.has(userId)) return _trustMap.get(userId);
  const u = S.users.find((x) => x.id === userId); if (!u) return null;
  let deals = 0, cancels = 0;
  for (const b of S.bookings) {
    if (b.status === 'COMPLETED' && (b.ownerId === userId || b.renterId === userId)) deals++;
    if (b.status === 'CANCELLED' && b.ownerId === userId && b.cancelledBy === userId) cancels++;
  }
  const verified = u.verification === 'approved', days = Math.floor((Date.now() - Date.parse(u.createdAt)) / 864e5);
  const score = Math.max(0, Math.min(100, (verified ? 40 : 0) + Math.min(deals, 10) * 5 + (days >= 30 ? 10 : 0) - 15 * cancels));
  const t = { score, deals, cancels, verified, days, shown: deals > 0 || verified };
  _trustMap.set(userId, t); return t;
};
const publicItem = (i) => ({ video: i.video ? '/api/vid/' + i.video : null, ownerTrust: i.demo ? null : trustOf(i.ownerId), id: i.id, title: i.title, category: i.category, price: i.price, deposit: i.deposit, location: i.location, desc: i.desc, image: i.images && i.images.length ? '/api/img/' + i.images[0] : i.image, images: (i.images || []).map((x) => '/api/img/' + x), ownerId: i.ownerId, ownerName: i.ownerName, demo: !!i.demo, ownerVerified: ownerVerified(i), createdAt: i.createdAt });
const ownerVerified = (i) => { const u = S.users.find((x) => x.id === i.ownerId); return !!u && u.verification === 'approved'; };

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    const p = jwt.verify(h.replace(/^Bearer /, ''), process.env.JWT_SECRET);
    const u = S.users.find((x) => x.id === p.id);
    if (!u) return res.status(401).json({ error: 'سجّل دخول من جديد' });
    if (u.banned) return res.status(403).json({ error: 'الحساب موقوف' });
    req.user = u; next();
  } catch (e) { res.status(401).json({ error: 'سجّل دخول الأول' }); }
}
const isAdmin = (req, res, next) => {
  const k = process.env.ADMIN_KEY || ''; const g = String(req.headers['x-admin-key'] || '');
  const a = Buffer.from(k), b = Buffer.from(g);
  if (!k || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'مفتاح الأدمن غلط' });
  next();
};
const tokenFor = (u) => jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: '30d' });
const ledger = (userId, type, amount, note, ref) => S.tx.push({ id: uid(), userId, type, amount, note, ref: ref || null, at: new Date().toISOString() });

app.get('/', (req, res) => res.json({ message: 'E3AR API Running', storage: S ? app.locals.storage : 'loading' }));
app.get('/api/config', (req, res) => res.json({
  paymentMode: PAYMENT_MODE, paymobReady: paymob.enabled(), commissionPct: COMMISSION, categories: CATEGORIES, testTopupLimit: TEST_TOPUP_LIMIT,
  stats: { items: S.items.filter((i) => !i.demo).length, users: S.users.length, bookings: S.bookings.length },
}));

// ---------- auth ----------
app.post('/api/auth/register', limit('reg', 10, 3600e3), (req, res) => {
  const name = clean(req.body.name, 40), phone = clean(req.body.phone, 11), password = String(req.body.password || '');
  if (name.length < 2) return res.status(400).json({ error: 'اكتب اسمك' });
  if (!PHONE.test(phone)) return res.status(400).json({ error: 'رقم الموبايل لازم يكون مصري (01xxxxxxxxx)' });
  if (password.length < 6) return res.status(400).json({ error: 'كلمة السر 6 حروف على الأقل' });
  if (S.users.some((u) => u.phone === phone)) return res.status(409).json({ error: 'الرقم ده مسجل قبل كده' });
  const u = { id: uid(), name, phone, passHash: bcrypt.hashSync(password, 10), wallet: 0, testTopups: 0, verification: 'none', banned: false, createdAt: new Date().toISOString() };
  S.users.push(u); store.save();
  res.json({ user: publicUser(u), token: tokenFor(u) });
});
app.post('/api/auth/login', limit('login', 20, 900e3), (req, res) => {
  const u = S.users.find((x) => x.phone === clean(req.body.phone, 11));
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.passHash)) return res.status(401).json({ error: 'الرقم أو كلمة السر غلط' });
  if (u.banned) return res.status(403).json({ error: 'الحساب موقوف' });
  res.json({ user: publicUser(u), token: tokenFor(u) });
});
app.get('/api/me', auth, (req, res) => res.json({ user: { ...publicUser(req.user), trust: trustOf(req.user.id) } }));

// ---------- items ----------
app.get('/api/items', (req, res) => {
  const { category, q, gov, mk, area } = req.query; let f = S.items;
  const part = (i, n) => String(i.location || '').split(' - ')[n];
  if (gov) f = f.filter((i) => part(i, 0) === String(gov));
  if (mk) f = f.filter((i) => part(i, 1) === String(mk));
  if (area) f = f.filter((i) => part(i, 2) === String(area));
  if (category && category !== 'الكل') f = f.filter((i) => i.category === category);
  if (q) { const s = String(q).toLowerCase(); f = f.filter((i) => (i.title + i.location).toLowerCase().includes(s)); }
  res.json(f.map(publicItem));
});
app.get('/api/items/:id', (req, res) => {
  const i = S.items.find((x) => x.id === req.params.id);
  if (!i) return res.status(404).json({ error: 'مش موجود' });
  const busy = S.bookings.filter((b) => b.itemId === i.id && b.status === 'CONFIRMED').map((b) => ({ start: b.start, end: b.end }));
  res.json({ ...publicItem(i), busy });
});
const MAX_PHOTOS = 4, MAX_PHOTO_BYTES = 300 * 1024;
app.post('/api/items', auth, limit('item', 30, 3600e3), async (req, res) => {
  const b = req.body; const title = clean(b.title, 70), price = Math.round(Number(b.price));
  if (title.length < 3) return res.status(400).json({ error: 'اكتب اسم المنتج' });
  if (!(price >= 10 && price <= 100000)) return res.status(400).json({ error: 'السعر لازم يكون بين 10 و 100000 جنيه' });
  if (!CATEGORIES.includes(b.category)) return res.status(400).json({ error: 'اختار تصنيف' });
  const photos = Array.isArray(b.photos) ? b.photos : [];
  if (photos.length > MAX_PHOTOS) return res.status(400).json({ error: 'الحد الأقصى ' + MAX_PHOTOS + ' صور' });
  const bufs = [];
  for (const p of photos) {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(p || ''));
    const buf = m && Buffer.from(m[1], 'base64');
    if (!buf || buf.length < 500 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return res.status(400).json({ error: 'صورة غير صالحة (JPEG فقط)' });
    if (buf.length > MAX_PHOTO_BYTES) return res.status(400).json({ error: 'الصورة كبيرة، جرّب صورة تانية' });
    bufs.push(buf);
  }
  const deposit = Math.max(0, Math.min(100000, Math.round(Number(b.deposit) || 0)));
  const ids = [];
  try { for (const buf of bufs) { const id = uid(); await store.saveImage(id, 'image/jpeg', buf); ids.push(id); } }
  catch (e) { return res.status(500).json({ error: 'تعذر حفظ الصور' }); }
  if (!/^[^-]{2,30} - [^-]{1,30} - [^-]{1,30}$/.test(clean(b.location, 60))) return res.status(400).json({ error: 'اختار المحافظة والمنطقة' });
  const item = { id: uid(), title, category: b.category, price, deposit, location: clean(b.location, 60), desc: clean(b.desc, 400), images: ids, ownerId: req.user.id, ownerName: req.user.name, demo: false, createdAt: new Date().toISOString() };
  S.items.unshift(item); store.save(); res.json(publicItem(item));
});
app.get('/api/img/:id', async (req, res) => {
  try {
    const im = await store.getImage(req.params.id);
    if (!im) return res.status(404).end();
    res.set({ 'Content-Type': im.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(im.data);
  } catch (e) { res.status(500).end(); }
});
// ---------- short product video: one per listing, max 3MB (about 10s), stored next to the photos ----------
const MAX_VIDEO_BYTES = 3 * 1024 * 1024;
const vidType = (buf) => (buf.length > 12 && buf.slice(4, 8).toString() === 'ftyp' ? 'video/mp4' : buf.length > 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3 ? 'video/webm' : null);
const isVid = (req) => /^video\/(mp4|webm)/.test(String(req.headers['content-type'] || ''));
app.post('/api/items/:id/video', auth, limit('vid', 10, 3600e3), express.raw({ type: isVid, limit: MAX_VIDEO_BYTES }), async (req, res) => {
  const i = S.items.find((x) => x.id === req.params.id);
  if (!i || i.ownerId !== req.user.id || i.demo) return res.status(404).json({ error: 'مش موجود' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 2000) return res.status(400).json({ error: 'الفيديو مش صالح' });
  if (buf.length > MAX_VIDEO_BYTES) return res.status(413).json({ error: 'الفيديو أكبر من 3 ميجا' });
  const mime = vidType(buf);
  if (!mime) return res.status(400).json({ error: 'الصيغة مش مدعومة (MP4 أو WebM)' });
  const id = uid();
  try { await store.saveImage(id, mime, buf); } catch (e) { return res.status(500).json({ error: 'تعذر حفظ الفيديو' }); }
  if (i.video) store.deleteImage(i.video).catch(() => {});
  i.video = id; store.save(); res.json(publicItem(i));
});
app.delete('/api/items/:id/video', auth, (req, res) => {
  const i = S.items.find((x) => x.id === req.params.id);
  if (!i || i.ownerId !== req.user.id || !i.video) return res.status(404).json({ error: 'مفيش فيديو' });
  store.deleteImage(i.video).catch(() => {}); i.video = null; store.save(); res.json({ ok: true });
});
app.get('/api/vid/:id', async (req, res) => {
  try {
    const v = await store.getImage(req.params.id);
    if (!v || !/^video\//.test(v.mime)) return res.status(404).end();
    const n = v.data.length, h = { 'Content-Type': v.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let a = m[1] === '' ? n - Number(m[2]) : Number(m[1]), z = m[1] === '' || m[2] === '' ? n - 1 : Math.min(Number(m[2]), n - 1);
      if (!(a >= 0 && a <= z && a < n)) return res.status(416).set('Content-Range', `bytes */${n}`).end();
      return res.status(206).set({ ...h, 'Content-Range': `bytes ${a}-${z}/${n}`, 'Content-Length': z - a + 1 }).end(v.data.slice(a, z + 1));
    }
    res.set({ ...h, 'Content-Length': n }).end(v.data);
  } catch (e) { res.status(500).end(); }
});
app.delete('/api/items/:id', auth, (req, res) => {
  const i = S.items.find((x) => x.id === req.params.id);
  if (!i || i.ownerId !== req.user.id) return res.status(404).json({ error: 'مش موجود' });
  if (S.bookings.some((b) => b.itemId === i.id && b.status === 'CONFIRMED')) return res.status(409).json({ error: 'في حجوزات نشطة على المنتج ده' });
  S.items = S.items.filter((x) => x.id !== i.id); (i.images || []).concat(i.video ? [i.video] : []).forEach((x) => store.deleteImage(x).catch(() => {})); store.save(); res.json({ ok: true });
});
app.get('/api/my/items', auth, (req, res) => res.json(S.items.filter((i) => i.ownerId === req.user.id).map(publicItem)));

// ---------- bookings (escrow: held until the owner confirms return) ----------
const HO_TTL = 48 * 3600e3;
const hoStage = (b, st, me) => {
  const h = b.ho && b.ho[st]; if (!h) return null;
  const live = !h.confirmedAt && h.code && Date.now() - h.createdAt < HO_TTL;
  return { photos: (h.photos || []).length, at: new Date(h.createdAt).toISOString(), confirmed: !!h.confirmedAt, confirmedAt: h.confirmedAt || null, pending: !!live, code: live && me && h.byId === me.id ? h.code : undefined };
};
const bookingView = (b, me) => { const { ho, ownerPhone, ...rest } = b; return { ...rest, handover: { pickup: hoStage(b, 'pickup', me), ret: hoStage(b, 'return', me) } }; };
// Writes new bookings to the database right away. If the DB refuses (overlap constraint, 23P01) the in-memory
// change is undone, the wallet is restored, and the caller gets a 409. Nothing is half-booked.
async function persistBookings(user, bs, res) {
  if (!store.isRelational()) { store.save(); return true; }
  try { await store.commit(); return true; }
  catch (e) {
    for (const b of bs) { S.bookings = S.bookings.filter((x) => x.id !== b.id); S.tx = S.tx.filter((t) => t.ref !== b.id); user.wallet += b.total; }
    const overlap = e && e.code === '23P01';
    if (!overlap) console.error('booking persist failed', e && e.message);
    res.status(overlap ? 409 : 500).json({ error: overlap ? 'المنتج اتحجز في نفس الوقت. جرّب تاريخ تاني' : 'تعذر حفظ الحجز، جرّب تاني' });
    return false;
  }
}
const isDate = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x) && !isNaN(Date.parse(x + 'T00:00:00Z')) && new Date(x + 'T00:00:00Z').toISOString().slice(0, 10) === x;
// Validates a booking and returns { err:[status,msg] } or { item, start, end, days, rent, total }.
// disc is a percent off the rent (bundles only); the deposit is never discounted.
const planBooking = (user, item, startIn, daysIn, disc = 0) => {
  if (!item) return { err: [404, 'المنتج مش موجود'] };
  if (item.ownerId === user.id) return { err: [400, 'مينفعش تحجز منتجك'] };
  const start = String(startIn || ''), days = Math.round(Number(daysIn));
  if (!isDate(start) || start < today()) return { err: [400, 'اختار تاريخ بداية صحيح'] };
  if (!(days >= 1 && days <= 30)) return { err: [400, 'عدد الأيام من 1 لـ 30'] };
  const end = addDays(start, days);
  if (S.bookings.some((b) => b.itemId === item.id && b.status === 'CONFIRMED' && b.start < end && start < b.end)) return { err: [409, 'المنتج محجوز في الفترة دي: ' + item.title] };
  if (item.demo && PAYMENT_MODE !== 'test') return { err: [400, 'ده عرض تجريبي'] };
  const rent = Math.round(item.price * days * (100 - disc) / 100);
  return { item, start, end, days, rent, total: rent + item.deposit };
};
const commitBooking = (user, p, bundleId) => {
  const { item, start, end, days, rent, total } = p;
  user.wallet -= total;
  const b = { id: uid(), code: 'E3AR-' + crypto.randomInt(10000, 99999), itemId: item.id, itemTitle: item.title, renterId: user.id, renterName: user.name, ownerId: item.ownerId, ownerName: item.ownerName, start, end, days, rent, deposit: item.deposit, total, commission: Math.round(rent * COMMISSION) / 100, status: 'CONFIRMED', demoItem: !!item.demo, createdAt: new Date().toISOString() };
  if (bundleId) b.bundleId = bundleId;
  S.bookings.unshift(b); ledger(user.id, 'booking', -total, `حجز ${item.title}`, b.id);
  return b;
};
app.post('/api/bookings', auth, limit('book', 30, 3600e3), async (req, res) => {
  const p = planBooking(req.user, S.items.find((x) => x.id === req.body.itemId), req.body.start, req.body.days);
  if (p.err) return res.status(p.err[0]).json({ error: p.err[1] });
  if (req.user.wallet < p.total) return res.status(402).json({ error: `رصيدك ${req.user.wallet} ج والمطلوب ${p.total} ج. اشحن المحفظة الأول` });
  const b = commitBooking(req.user, p);
  if (!(await persistBookings(req.user, [b], res))) return;
  res.json({ booking: bookingView(b), wallet: req.user.wallet });
});

// ---------- bundles: an owner groups 2-6 of their own listings at a discount ----------
const bundleView = (bn, me) => {
  const its = bn.itemIds.map((id) => S.items.find((i) => i.id === id)).filter(Boolean);
  if (its.length < 2) return null;
  const sum = its.reduce((a, i) => a + i.price, 0), dep = its.reduce((a, i) => a + i.deposit, 0);
  return { id: bn.id, title: bn.title, desc: bn.desc, discount: bn.discount, ownerId: bn.ownerId, ownerName: bn.ownerName, mine: !!(me && me.id === bn.ownerId), ownerVerified: its[0] ? ownerVerified(its[0]) : false, ownerTrust: trustOf(bn.ownerId), sumPerDay: sum, pricePerDay: Math.round(sum * (100 - bn.discount) / 100), deposit: dep, createdAt: bn.createdAt,
    items: its.map((i) => ({ id: i.id, title: i.title, price: i.price, image: i.images && i.images.length ? '/api/img/' + i.images[0] : i.image || null })) };
};
app.get('/api/bundles', softAuth, (req, res) => res.json((S.bundles || []).map((b) => bundleView(b, req.user)).filter(Boolean)));
app.post('/api/bundles', auth, limit('bn', 10, 3600e3), (req, res) => {
  S.bundles = S.bundles || [];
  const title = clean(req.body.title, 60), desc = clean(req.body.desc, 200), discount = Math.round(Number(req.body.discount));
  const ids = [...new Set(Array.isArray(req.body.itemIds) ? req.body.itemIds.map(String) : [])];
  if (title.length < 3) return res.status(400).json({ error: 'اكتب اسم الباقة' });
  if (!(discount >= 0 && discount <= 30)) return res.status(400).json({ error: 'الخصم من 0 لـ 30%' });
  if (ids.length < 2 || ids.length > 6) return res.status(400).json({ error: 'اختار من 2 لـ 6 منتجات' });
  if (!ids.every((id) => S.items.some((i) => i.id === id && i.ownerId === req.user.id && !i.demo))) return res.status(400).json({ error: 'الباقة من منتجاتك انت بس' });
  if (S.bundles.filter((b) => b.ownerId === req.user.id).length >= 5) return res.status(429).json({ error: 'الحد الأقصى 5 باقات' });
  const bn = { id: uid(), ownerId: req.user.id, ownerName: req.user.name, title, desc, discount, itemIds: ids, createdAt: new Date().toISOString() };
  S.bundles.unshift(bn); store.save(); res.json(bundleView(bn, req.user));
});
app.delete('/api/bundles/:id', auth, (req, res) => {
  const i = (S.bundles || []).findIndex((b) => b.id === req.params.id && b.ownerId === req.user.id);
  if (i < 0) return res.status(404).json({ error: 'مش موجود' });
  S.bundles.splice(i, 1); store.save(); res.json({ ok: true });
});
// All-or-nothing: every item must be free for the dates and the wallet must cover the whole total.
app.post('/api/bundles/:id/book', auth, limit('bnb', 15, 3600e3), async (req, res) => {
  const bn = (S.bundles || []).find((b) => b.id === req.params.id);
  const v = bn && bundleView(bn, req.user);
  if (!v) return res.status(404).json({ error: 'الباقة مش موجودة' });
  const plans = [];
  for (const it of v.items) { const p = planBooking(req.user, S.items.find((x) => x.id === it.id), req.body.start, req.body.days, bn.discount); if (p.err) return res.status(p.err[0]).json({ error: p.err[1] }); plans.push(p); }
  const total = plans.reduce((a, p) => a + p.total, 0);
  if (req.user.wallet < total) return res.status(402).json({ error: `رصيدك ${req.user.wallet} ج والمطلوب ${total} ج. اشحن المحفظة الأول` });
  const bs = plans.map((p) => commitBooking(req.user, p, bn.id));
  if (!(await persistBookings(req.user, bs, res))) return;
  res.json({ bookings: bs.map((b) => bookingView(b)), total, wallet: req.user.wallet });
});
const settle = (b, status) => {
  const renter = S.users.find((u) => u.id === b.renterId), owner = S.users.find((u) => u.id === b.ownerId);
  if (status === 'COMPLETED') {
    if (renter) { renter.wallet += b.deposit; ledger(renter.id, 'deposit_return', b.deposit, `استرجاع تأمين ${b.itemTitle}`, b.id); }
    if (owner) { const net = b.rent - b.commission; owner.wallet += net; ledger(owner.id, 'payout', net, `إيجار ${b.itemTitle} بعد العمولة`, b.id); }
  } else if (renter) { renter.wallet += b.total; ledger(renter.id, 'refund', b.total, `إلغاء حجز ${b.itemTitle}`, b.id); }
  b.status = status; b.settledAt = new Date().toISOString();
};
app.post('/api/bookings/:id/complete', auth, (req, res) => {
  const b = S.bookings.find((x) => x.id === req.params.id);
  if (!b || b.ownerId !== req.user.id) return res.status(404).json({ error: 'مش موجود' });
  if (b.status !== 'CONFIRMED') return res.status(409).json({ error: 'الحجز مش نشط' });
  if (b.start > today()) return res.status(409).json({ error: 'الحجز لسه ما بدأش' });
  settle(b, 'COMPLETED'); store.save(); res.json({ booking: bookingView(b, req.user) });
});
app.post('/api/bookings/:id/cancel', auth, (req, res) => {
  const b = S.bookings.find((x) => x.id === req.params.id);
  if (!b || (b.renterId !== req.user.id && b.ownerId !== req.user.id)) return res.status(404).json({ error: 'مش موجود' });
  if (b.status !== 'CONFIRMED') return res.status(409).json({ error: 'الحجز مش نشط' });
  if (b.renterId === req.user.id && b.ownerId !== req.user.id && b.start <= today()) return res.status(409).json({ error: 'الإلغاء متاح قبل يوم البداية بس' });
  b.cancelledBy = req.user.id; settle(b, 'CANCELLED'); store.save(); res.json({ booking: bookingView(b, req.user), wallet: req.user.wallet });
});
app.get('/api/my/bookings', auth, (req, res) => res.json({
  rented: S.bookings.filter((b) => b.renterId === req.user.id).map((b) => bookingView(b, req.user)),
  received: S.bookings.filter((b) => b.ownerId === req.user.id).map((b) => bookingView(b, req.user)),
}));

// ---------- QR handover with condition photos ----------
// Pickup: the owner photographs the item and shows a QR; the renter confirms.
// Return: the renter photographs the item and shows a QR; the owner confirms, which releases the escrow.
const HO_MAX = 220 * 1024;
const hoCode = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 8; i++) s += A[crypto.randomInt(A.length)]; return s; };
const hoFind = (code) => { const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (c.length !== 8) return null; for (const b of S.bookings) for (const st of ['pickup', 'return']) { const h = b.ho && b.ho[st]; if (h && h.code === c && !h.confirmedAt) return { b, st, h }; } return null; };
const hoParty = (b, st) => (st === 'pickup' ? b.renterId : b.ownerId); // who receives the item and confirms
app.post('/api/bookings/:id/handover', auth, limit('ho', 20, 3600e3), async (req, res) => {
  try {
    const b = S.bookings.find((x) => x.id === req.params.id);
    if (!b || (b.ownerId !== req.user.id && b.renterId !== req.user.id)) return res.status(404).json({ error: 'مش موجود' });
    const st = req.body.stage === 'return' ? 'return' : 'pickup';
    if (b.status !== 'CONFIRMED') return res.status(409).json({ error: 'الحجز مش نشط' });
    if (st === 'pickup' && (b.ownerId !== req.user.id || b.start > today())) return res.status(409).json({ error: 'التسليم من المالك يوم بداية الحجز أو بعده' });
    if (st === 'return' && (b.renterId !== req.user.id || !(b.ho && b.ho.pickup && b.ho.pickup.confirmedAt))) return res.status(409).json({ error: 'الرجوع من المستأجر بعد تأكيد الاستلام' });
    b.ho = b.ho || {};
    if (b.ho[st] && b.ho[st].confirmedAt) return res.status(409).json({ error: 'المرحلة دي اتأكدت قبل كده' });
    const list = Array.isArray(req.body.photos) ? req.body.photos : [];
    if (list.length < 1 || list.length > 4) return res.status(400).json({ error: 'صوّر من 1 لـ 4 صور' });
    const bufs = [];
    for (const p of list) { const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(p || '')); if (!m) return res.status(400).json({ error: 'صورة غير صالحة' }); const buf = Buffer.from(m[1], 'base64'); if (buf.length > HO_MAX || buf[0] !== 0xff || buf[1] !== 0xd8) return res.status(400).json({ error: 'الصورة كبيرة أو مش JPEG' }); bufs.push(buf); }
    if (b.ho[st]) for (const id of b.ho[st].photos || []) await store.deleteImage(id).catch(() => {});
    const ids = [];
    for (const buf of bufs) { const id = uid(); await store.saveImage(id, 'image/jpeg', buf); ids.push(id); }
    b.ho[st] = { photos: ids, byId: req.user.id, code: hoCode(), createdAt: Date.now() };
    store.save();
    res.json({ code: b.ho[st].code, expiresInHours: 48 });
  } catch (e) { res.status(500).json({ error: 'حصلت مشكلة، جرّب تاني' }); }
});
app.get('/api/handover/:code', auth, limit('hoq', 30, 3600e3), (req, res) => {
  const f = hoFind(req.params.code);
  if (!f || Date.now() - f.h.createdAt > HO_TTL || hoParty(f.b, f.st) !== req.user.id) return res.status(404).json({ error: 'الكود غلط أو منتهي أو مش ليك' });
  res.json({ bookingId: f.b.id, stage: f.st, itemTitle: f.b.itemTitle, from: f.st === 'pickup' ? f.b.ownerName : f.b.renterName, photos: f.h.photos.length, at: new Date(f.h.createdAt).toISOString() });
});
app.post('/api/handover/:code/confirm', auth, limit('hoc', 20, 3600e3), (req, res) => {
  const f = hoFind(req.params.code);
  if (!f || Date.now() - f.h.createdAt > HO_TTL || hoParty(f.b, f.st) !== req.user.id) return res.status(404).json({ error: 'الكود غلط أو منتهي أو مش ليك' });
  if (f.b.status !== 'CONFIRMED') return res.status(409).json({ error: 'الحجز مش نشط' });
  f.h.confirmedAt = new Date().toISOString(); f.h.code = null;
  if (f.st === 'return') settle(f.b, 'COMPLETED');
  store.save(); res.json({ ok: true, stage: f.st, settled: f.st === 'return' });
});
app.get('/api/bookings/:id/photos/:stage/:n', auth, async (req, res) => {
  try {
    const b = S.bookings.find((x) => x.id === req.params.id);
    if (!b || (b.ownerId !== req.user.id && b.renterId !== req.user.id)) return res.status(404).end();
    const st = req.params.stage === 'return' ? 'return' : 'pickup';
    const h = b.ho && b.ho[st]; const id = h && h.photos && h.photos[Number(req.params.n)];
    if (!id) return res.status(404).end();
    const im = await store.getImage(id); if (!im) return res.status(404).end();
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' }).send(im.data);
  } catch (e) { res.status(500).end(); }
});
async function purgeHandover() {
  try {
    const cut = Date.now() - 30 * 86400e3; let ch = false;
    for (const b of S.bookings) {
      if (!b.ho || !b.settledAt || new Date(b.settledAt).getTime() > cut) continue;
      for (const st of ['pickup', 'return']) { const h = b.ho[st]; if (h && h.photos && h.photos.length) { for (const id of h.photos) await store.deleteImage(id).catch(() => {}); h.photos = []; ch = true; } }
    }
    if (ch) store.save();
  } catch (e) {}
}
app.get('/api/my/transactions', auth, (req, res) => res.json(S.tx.filter((t) => t.userId === req.user.id).slice(-50).reverse()));

// ---------- wallet ----------
app.post('/api/wallet/test-topup', auth, (req, res) => {
  if (PAYMENT_MODE !== 'test') return res.status(400).json({ error: 'الوضع التجريبي مقفول' });
  const amt = Math.round(Number(req.body.amount));
  if (![100, 500, 1000].includes(amt)) return res.status(400).json({ error: 'مبلغ غير صالح' });
  if ((req.user.testTopups || 0) + amt > TEST_TOPUP_LIMIT) return res.status(400).json({ error: 'وصلت للحد الأقصى للرصيد التجريبي' });
  req.user.testTopups = (req.user.testTopups || 0) + amt; req.user.wallet += amt;
  ledger(req.user.id, 'test_topup', amt, 'رصيد تجريبي (مش فلوس حقيقية)'); store.save();
  res.json({ wallet: req.user.wallet });
});
app.post('/api/wallet/paymob', auth, async (req, res) => {
  if (!paymob.enabled()) return res.status(503).json({ error: 'الدفع الحقيقي لسه ما اتفعلش' });
  const amt = Math.round(Number(req.body.amount));
  if (!(amt >= 10 && amt <= 20000)) return res.status(400).json({ error: 'المبلغ من 10 لـ 20000 ج' });
  try {
    const ref = uid(); S.tx.push({ id: ref, userId: req.user.id, type: 'paymob_pending', amount: amt, note: 'شحن عبر Paymob', ref: null, at: new Date().toISOString() });
    const url = await paymob.createPayment({ amountEgp: amt, phone: req.user.phone, name: req.user.name, method: req.body.method === 'wallet' ? 'wallet' : 'card', merchantOrderId: ref });
    store.save(); res.json({ paymentUrl: url });
  } catch (e) { res.status(502).json({ error: 'تعذر بدء الدفع' }); }
});
app.post('/api/webhooks/paymob', (req, res) => {
  const obj = req.body && req.body.obj;
  if (!paymob.verifyHmac(obj, req.query.hmac)) return res.sendStatus(401);
  if (obj.success === true && obj.pending === false) {
    const pend = S.tx.find((t) => t.id === obj.order.merchant_order_id && t.type === 'paymob_pending');
    const done = S.tx.some((t) => t.type === 'paymob_topup' && t.ref === String(obj.id));
    if (pend && !done && pend.amount * 100 === obj.amount_cents) {
      const u = S.users.find((x) => x.id === pend.userId);
      if (u) { u.wallet += pend.amount; ledger(u.id, 'paymob_topup', pend.amount, 'شحن عبر Paymob', String(obj.id)); store.save(); }
    }
  }
  res.sendStatus(200);
});

// ---------- verification: ID photos + selfie, manual admin review, images deleted after the decision ----------
const DOC_MAX = 320 * 1024;
const jpegBuf = (p) => {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(p || ''));
  const buf = m && Buffer.from(m[1], 'base64');
  return buf && buf.length > 2000 && buf.length <= DOC_MAX && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? buf : null;
};
app.post('/api/verify/submit', auth, limit('verify', 5, 3600e3), async (req, res) => {
  if (req.user.verification === 'approved') return res.json({ verification: 'approved' });
  if (req.body.consent !== true) return res.status(400).json({ error: 'لازم توافق على استخدام الصور للتحقق' });
  const docs = { front: jpegBuf(req.body.front), back: jpegBuf(req.body.back), selfie: jpegBuf(req.body.selfie) };
  if (!docs.front || !docs.back || !docs.selfie) return res.status(400).json({ error: 'لازم 3 صور واضحة: وش البطاقة وضهرها وسيلفي' });
  try { await store.saveIdDocs(req.user.id, docs); } catch (e) { return res.status(500).json({ error: 'تعذر حفظ الصور' }); }
  req.user.verification = 'pending'; req.user.verifySubmittedAt = new Date().toISOString(); req.user.verifyConsentAt = req.user.verifySubmittedAt;
  store.save(); res.json({ verification: 'pending' });
});

// ---------- leads ----------
app.post('/api/leads', limit('lead', 10, 3600e3), (req, res) => {
  const phone = clean(req.body.phone, 11);
  if (!PHONE.test(phone)) return res.status(400).json({ error: 'رقم الموبايل لازم يكون مصري (01xxxxxxxxx)' });
  if (!S.leads.some((l) => l.phone === phone)) { S.leads.push({ phone, at: new Date().toISOString() }); store.save(); }
  res.json({ ok: true });
});

// ---------- admin ----------
app.get('/api/admin/stats', isAdmin, (req, res) => {
  const real = S.bookings.filter((b) => !b.demoItem);
  const live = real.filter((b) => b.status !== 'CANCELLED');
  res.json({
    mode: PAYMENT_MODE, storage: app.locals.storage,
    users: S.users.length, items: S.items.filter((i) => !i.demo).length, demoItems: S.items.filter((i) => i.demo).length,
    bookings: S.bookings.length, active: S.bookings.filter((b) => b.status === 'CONFIRMED').length,
    gmv: live.reduce((s, b) => s + b.rent, 0), revenue: real.filter((b) => b.status === 'COMPLETED').reduce((s, b) => s + b.commission, 0),
    leads: S.leads.length, pendingVerifications: S.users.filter((u) => u.verification === 'pending').length,
    perDay: Array.from({ length: 7 }, (_, k) => { const d = addDays(today(), k - 6); return { day: d, count: S.bookings.filter((b) => b.createdAt.slice(0, 10) === d).length }; }),
  });
});
app.get('/api/admin/bookings', isAdmin, (req, res) => res.json(S.bookings));
app.get('/api/admin/users', isAdmin, (req, res) => res.json(S.users.map((u) => ({ ...publicUser(u), banned: u.banned, items: S.items.filter((i) => i.ownerId === u.id).length, bookings: S.bookings.filter((b) => b.renterId === u.id).length }))));
app.get('/api/admin/leads', isAdmin, (req, res) => res.json(S.leads));
app.get('/api/admin/verifications', isAdmin, (req, res) => res.json(S.users.filter((u) => u.verification === 'pending').map((u) => ({ id: u.id, name: u.name, phone: u.phone, submittedAt: u.verifySubmittedAt }))));
app.get('/api/admin/verifications/:id/:kind', isAdmin, async (req, res) => {
  const u = S.users.find((x) => x.id === req.params.id);
  if (!u || u.verification !== 'pending') return res.status(404).end();
  const buf = await store.getIdDoc(u.id, req.params.kind);
  if (!buf) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).send(buf);
});
app.post('/api/admin/users/:id/:action', isAdmin, async (req, res) => {
  const u = S.users.find((x) => x.id === req.params.id); if (!u) return res.status(404).json({ error: 'مش موجود' });
  const a = req.params.action;
  if (a === 'ban') u.banned = true; else if (a === 'unban') u.banned = false;
  else if (a === 'approve' || a === 'reject') {
    if (u.verification !== 'pending') return res.status(409).json({ error: 'مفيش طلب توثيق' });
    u.verification = a === 'approve' ? 'approved' : 'none'; delete u.verifySubmittedAt;
    try { await store.deleteIdDocs(u.id); } catch (e) { return res.status(500).json({ error: 'تعذر مسح الصور' }); }
  }
  else return res.status(400).json({ error: 'إجراء غير معروف' });
  store.save(); res.json({ ok: true });
});
app.post('/api/admin/bookings/:id/cancel', isAdmin, (req, res) => {
  const b = S.bookings.find((x) => x.id === req.params.id);
  if (!b || b.status !== 'CONFIRMED') return res.status(409).json({ error: 'الحجز مش نشط' });
  settle(b, 'CANCELLED'); store.save(); res.json({ ok: true });
});
app.get('/api/admin/migration', isAdmin, async (req, res) => { try { res.json(await store.status()); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/admin/db-check', isAdmin, async (req, res) => { try { res.json(await store.dbCheck()); } catch (e) { res.status(500).json({ error: e.message }); } });
// Read-only export of the in-memory state (users, items, bookings, ledger, rest) for backups.
app.get('/api/admin/export', isAdmin, (req, res) => res.json(S));
app.delete('/api/admin/items/:id', isAdmin, (req, res) => { const it = S.items.find((i) => i.id === req.params.id); if (it) (it.images || []).concat(it.video ? [it.video] : []).forEach((x) => store.deleteImage(x).catch(() => {})); S.items = S.items.filter((i) => i.id !== req.params.id); store.save(); res.json({ ok: true }); });


// ---------- reverse requests ("عايز أستأجر") ----------
const LOC3 = /^[^-]{2,30} - [^-]{1,30} - [^-]{1,30}$/;
function softAuth(req, res, next) {
  try { const p = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), process.env.JWT_SECRET); const u = S.users.find((x) => x.id === p.id); if (u && !u.banned) req.user = u; } catch (e) {}
  next();
}
const offerPublic = (o) => ({ id: o.id, userName: o.userName, verified: (S.users.find((x) => x.id === o.userId) || {}).verification === 'approved', price: o.price, note: o.note, itemId: o.itemId || null, itemTitle: o.itemTitle || null, createdAt: o.createdAt });
const reqPublic = (r, me) => {
  const mine = !!me && r.userId === me.id;
  return { id: r.id, title: r.title, category: r.category, location: r.location, needDate: r.needDate, budget: r.budget, note: r.note, userName: r.userName, status: r.status, createdAt: r.createdAt, offersCount: r.offers.length, mine, myOffer: !!me && r.offers.some((o) => o.userId === me.id), offers: mine ? r.offers.map(offerPublic) : undefined };
};
app.get('/api/requests', softAuth, (req, res) => {
  const { category, gov, mk, area } = req.query; const t = today();
  const part = (r, n) => String(r.location || '').split(' - ')[n];
  let f = (S.requests || []).filter((r) => r.status === 'open' && r.needDate >= t);
  if (category && category !== 'الكل') f = f.filter((r) => r.category === category);
  if (gov) f = f.filter((r) => part(r, 0) === String(gov));
  if (mk) f = f.filter((r) => part(r, 1) === String(mk));
  if (area) f = f.filter((r) => part(r, 2) === String(area));
  res.json(f.slice().reverse().slice(0, 60).map((r) => reqPublic(r, req.user)));
});
app.post('/api/requests', auth, limit('rq', 8, 3600e3), (req, res) => {
  S.requests = S.requests || [];
  const b = req.body || {};
  const title = clean(b.title, 80), note = clean(b.note, 300), location = clean(b.location, 90);
  if (title.length < 3) return res.status(400).json({ error: 'اكتب إنت محتاج إيه' });
  if (!CATEGORIES.includes(b.category)) return res.status(400).json({ error: 'اختار التصنيف' });
  if (!LOC3.test(location)) return res.status(400).json({ error: 'اختار المحافظة والمركز والمنطقة' });
  const needDate = String(b.needDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(needDate) || needDate < today() || needDate > addDays(today(), 180)) return res.status(400).json({ error: 'اختار تاريخ صح' });
  const budget = b.budget === '' || b.budget == null ? null : Math.round(Number(b.budget));
  if (budget != null && !(budget >= 1 && budget <= 1000000)) return res.status(400).json({ error: 'الميزانية مش مظبوطة' });
  if (S.requests.filter((r) => r.userId === req.user.id && r.status === 'open' && r.needDate >= today()).length >= 3) return res.status(400).json({ error: 'عندك 3 طلبات مفتوحة. اقفل واحد الأول' });
  const r = { id: uid(), userId: req.user.id, userName: req.user.name, title, category: b.category, location, needDate, budget, note, status: 'open', offers: [], createdAt: new Date().toISOString() };
  S.requests.push(r); store.save();
  res.json(reqPublic(r, req.user));
});
app.post('/api/requests/:id/offers', auth, limit('off', 20, 3600e3), (req, res) => {
  const r = (S.requests || []).find((x) => x.id === req.params.id);
  if (!r || r.status !== 'open' || r.needDate < today()) return res.status(404).json({ error: 'الطلب مش متاح' });
  if (r.userId === req.user.id) return res.status(400).json({ error: 'ده طلبك إنت' });
  const price = Math.round(Number(req.body.price));
  if (!(price >= 1 && price <= 1000000)) return res.status(400).json({ error: 'اكتب سعر اليوم' });
  let item = null;
  if (req.body.itemId) { item = S.items.find((i) => i.id === req.body.itemId && i.ownerId === req.user.id); if (!item) return res.status(400).json({ error: 'المنتج ده مش بتاعك' }); }
  const o = { id: uid(), userId: req.user.id, userName: req.user.name, price, note: clean(req.body.note, 200), itemId: item ? item.id : null, itemTitle: item ? item.title : null, createdAt: new Date().toISOString() };
  const ix = r.offers.findIndex((x) => x.userId === req.user.id);
  if (ix >= 0) r.offers[ix] = o; else r.offers.push(o);
  store.save(); res.json({ ok: true });
});
app.post('/api/requests/:id/close', auth, (req, res) => {
  const r = (S.requests || []).find((x) => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'مش موجود' });
  r.status = 'closed'; store.save(); res.json({ ok: true });
});
app.get('/api/my/requests', auth, (req, res) => res.json((S.requests || []).filter((r) => r.userId === req.user.id).slice().reverse().map((r) => reqPublic(r, req.user))));

// ---------- sample listings (clearly flagged as demo) ----------
function seed() {
  if (S.seeded) return;
  const img = (id) => `https://images.unsplash.com/${id}?w=700&auto=format&fit=crop`;
  const mk = (title, category, price, deposit, location, desc, image) => ({ id: uid(), title, category, price, deposit, location, desc, image, ownerId: 'sample', ownerName: 'عرض تجريبي', demo: true, createdAt: new Date().toISOString() });
  S.items.push(
    mk('كاميرا Canon R50', 'كاميرات', 350, 500, 'المعادي', 'كاميرا ميرورليس مع بطاريتين', img('photo-1516035069371-29a1b244cc32')),
    mk('PS5 مع دراعين', 'جيمنج', 400, 600, 'مدينة نصر', 'جهاز مع دراعين', img('photo-1606813907291-d86efa9b94db')),
    mk('دريل بوش', 'أدوات', 120, 150, 'أكتوبر', 'دريل مع شنطة مقاسات', img('photo-1504148455328-c376907d081c')),
    mk('بدلة رجالي كلاسيك', 'مناسبات', 250, 200, 'المهندسين', 'مقاس L', img('photo-1594938298603-c8148c4dae35')),
    mk('هيونداي إلنترا 2022', 'سيارات', 900, 2000, 'التجمع', 'أوتوماتيك', img('photo-1621007947382-bb3c3994e3fb')),
    mk('آيفون 15 برو', 'إلكترونيات', 500, 1000, 'زايد', 'للتصوير والفلوج', img('photo-1592750475338-74b7b21085ab'))
  );
  S.seeded = true; store.save();
}
function migrateLoc() {
  const m = { 'المعادي': 'القاهرة - المعادي - دجلة', 'مدينة نصر': 'القاهرة - مدينة نصر - الحي السابع', 'أكتوبر': 'الجيزة - 6 أكتوبر - الحي المتميز', 'المهندسين': 'الجيزة - الدقي - المهندسين', 'التجمع': 'القاهرة - التجمع الخامس - الحي الأول', 'زايد': 'الجيزة - الشيخ زايد - الحي الأول' };
  const m2 = { 'القاهرة - المعادي': m['المعادي'], 'القاهرة - مدينة نصر': m['مدينة نصر'], 'الجيزة - 6 أكتوبر': m['أكتوبر'], 'القاهرة - التجمع الخامس': m['التجمع'], 'الجيزة - الشيخ زايد': m['زايد'], 'الجيزة - المهندسين': m['المهندسين'] }; Object.assign(m, m2);
  let ch = false; for (const i of S.items) if (i.demo && m[i.location]) { i.location = m[i.location]; ch = true; }
  if (ch) store.save();
}

// ID photos not reviewed within 14 days are deleted and the request is cleared.
async function purgeStaleDocs() {
  const cutoff = Date.now() - 14 * 864e5;
  for (const u of S.users) if (u.verification === 'pending' && u.verifySubmittedAt && Date.parse(u.verifySubmittedAt) < cutoff) {
    try { await store.deleteIdDocs(u.id); u.verification = 'none'; delete u.verifySubmittedAt; store.save(); } catch (e) {}
  }
}
// JSON errors only: no stack traces to clients.
app.use((err, req, res, next) => { const st = err.status || err.statusCode || 500; res.status(st).json({ error: st === 413 ? 'الملف أكبر من الحد المسموح' : st === 400 ? 'طلب غير صالح' : 'حصل خطأ في السيرفر' }); });
(async () => {
  if (!process.env.JWT_SECRET) { console.error('JWT_SECRET missing'); process.exit(1); }
  app.locals.storage = await store.init();
  S = store.get(); seed(); migrateLoc(); purgeStaleDocs(); purgeHandover(); setInterval(purgeHandover, 6 * 3600e3).unref(); setInterval(purgeStaleDocs, 6 * 3600e3).unref();
  app.listen(process.env.PORT || 5000, () => console.log('E3AR backend up, storage:', app.locals.storage));
})();
process.on('SIGTERM', async () => { try { await store.flush(); } catch (e) {} process.exit(0); });
