const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const { payForBooking } = require('./paymob');
const app = express();
app.use(express.json());
app.use(cors());

let users = [
  {id:'1', name:'كريم س.', phone:'01012345678', wallet:1250, verified:true, banned:false},
  {id:'2', name:'يوسف م.', phone:'01198765432', wallet:800, verified:true, banned:false},
];
let items = [
  {id:'1', title:'كاميرا Canon R50', category:'كاميرات', price:350, location:'المعادي', owner:'كريم س.', rating:4.9, image:'https://images.unsplash.com/photo-1516035069371-29a1b244cc32?w=600', desc:'كاميرا بحالة ممتازة'},
  {id:'2', title:'PS5 + دراعين', category:'جيمنج', price:400, location:'مدينة نصر', owner:'يوسف م.', rating:5.0, image:'https://images.unsplash.com/photo-1606813907291-d86efa9b94db?w=600', desc:'PS5 جديد'},
  {id:'3', title:'دريل بوش', category:'أدوات', price:120, location:'اكتوبر', owner:'احمد ع.', rating:4.8, image:'https://images.unsplash.com/photo-1504148455328-c376907d081c?w=600', desc:'دريل احترافي'},
  {id:'4', title:'النترا 2022', category:'سيارات', price:900, location:'التجمع', owner:'عمر خ.', rating:4.7, image:'https://images.unsplash.com/photo-1621007947382-bb3c3994e3fb?w=600', desc:'اوتوماتيك'},
  {id:'5', title:'بدلة كلاسيك', category:'مناسبات', price:250, location:'المهندسين', owner:'Elegant', rating:4.9, image:'https://images.unsplash.com/photo-1594938298603-c8148c4dae35?w=600', desc:'مقاس L'},
  {id:'6', title:'ايفون 15 برو', category:'كاميرات', price:500, location:'زايد', owner:'سارة ا.', rating:5.0, image:'https://images.unsplash.com/photo-1592750475338-74b7b21085ab?w=600', desc:'للتصوير'},
];
let bookings = [];
let leads = [];

app.get('/', (req,res)=> res.json({message:'E3AR API Running'}));

app.get('/api/items', (req,res)=>{
  const {category, q} = req.query;
  let f = items;
  if(category && category!=='الكل') f = f.filter(i=>i.category===category);
  if(q) f = f.filter(i=>i.title.includes(q) || i.location.includes(q));
  res.json(f);
});

app.post('/api/items', (req,res)=>{
  const item = {id: String(Date.now()), rating:5, ...req.body};
  items.unshift(item);
  res.json(item);
});

app.post('/api/auth/register', (req,res)=>{
  const {name, phone} = req.body;
  const user = {id:String(Date.now()), name, phone, wallet:0, verified:false, banned:false};
  users.push(user);
  const token = jwt.sign({id:user.id}, process.env.JWT_SECRET);
  res.json({user, token});
});

app.post('/api/bookings/pay', async (req,res)=>{
  try{
    const {amount, phone, method} = req.body;
    const url = await payForBooking(amount, phone, method);
    res.json({paymentUrl: url});
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/webhooks/paymob', (req,res)=>{
  if(req.body.obj?.success){
    bookings.push({id:String(Date.now()), total:req.body.obj.amount_cents/100, status:'CONFIRMED', code:'E3AR-'+Math.floor(Math.random()*9000+1000), item:'حجز جديد', renter:'عميل', days:2});
  }
  res.sendStatus(200);
});

app.post('/api/leads', (req,res)=>{
  leads.push(req.body);
  res.json({ok:true, count: leads.length});
});

app.post('/api/verify', (req,res)=>{
  const {nationalId} = req.body;
  if(nationalId && nationalId.length===14) return res.json({verified:true});
  res.status(400).json({verified:false});
});

const isAdmin = (req,res,next)=>{ if(!process.env.ADMIN_KEY || req.headers['x-admin-key']!==process.env.ADMIN_KEY) return res.status(403).json({error:'not admin'}); next(); };
app.get('/api/admin/stats', isAdmin, (req,res)=>{
  const revenue = bookings.reduce((s,b)=>s+b.total*0.15,0);
  const gmv = bookings.reduce((s,b)=>s+b.total,0);
  res.json({users: users.length, items: items.length, bookings: bookings.length, revenue, gmv, leads: leads.length});
});
app.get('/api/admin/bookings', isAdmin, (req,res)=> res.json(bookings));
app.get('/api/admin/users', isAdmin, (req,res)=> res.json(users));
app.post('/api/admin/ban/:id', isAdmin, (req,res)=>{ users = users.map(u=> u.id===req.params.id ? {...u, banned:true} : u); res.json({ok:true}); });
app.post('/api/admin/refund/:id', isAdmin, (req,res)=>{ bookings = bookings.filter(b=>b.id!==req.params.id); res.json({ok:true}); });

app.listen(process.env.PORT||5000, ()=> console.log('E3AR Backend Running'));
