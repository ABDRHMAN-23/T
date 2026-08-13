import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import Stripe from 'stripe';
import twilio from 'twilio';
import { GoogleGenAI, Type } from '@google/genai';
import { createClient } from '@supabase/supabase-js';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);
const VERSION = '10.0.0';
const APP_URL = process.env.APP_URL || `http://localhost:${port}`;
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const supabaseAdmin = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } }) : null;
const supabaseAuth = SUPABASE_URL && SUPABASE_ANON_KEY ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } }) : null;
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const gemini = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const twilioClient = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN) : null;

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || APP_URL, credentials: true }));
app.use((req, res, next) => {
  const requestId = req.get('x-request-id') || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
});
app.use(morgan(':method :url :status :response-time ms :req[x-request-id]'));

const bucket = new Map();
const MAX_JSON = process.env.MAX_JSON || '2mb';
function rateLimit(req, res, next) {
  const key = `${req.user?.id || req.ip}:${req.method}:${req.path}`;
  const now = Date.now(); const entry = bucket.get(key) || { count: 0, reset: now + 60000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 60000; }
  entry.count += 1; bucket.set(key, entry);
  if (entry.count > 120) return res.status(429).json({ error: 'Too many requests' });
  next();
}
app.use(rateLimit);
// Drop stale in-memory limiter entries so long-running processes do not retain old keys.
setInterval(()=>{ const now=Date.now(); for(const [key,entry] of bucket){ if(entry.reset < now - 60000) bucket.delete(key); } }, 300000).unref?.();

app.get('/health/live', (_req,res)=>res.status(200).json({ok:true,service:'mas3ed-pocket-office',version:VERSION,timestamp:new Date().toISOString()}));
app.get('/health/ready', async (_req,res)=>{ let database='unconfigured'; if(supabaseAdmin){ const {error}=await table('users').select('id').limit(1); database=error?'error':'ok'; } const ok=database==='ok' || database==='unconfigured'; res.status(ok?200:503).json({ok,version:VERSION,checks:{database}}); });
app.get('/health', async (_req, res) => { const checks={database:Boolean(supabaseAdmin),stripe:Boolean(stripe),twilio:Boolean(twilioClient),ai:Boolean(gemini)}; let db='unconfigured'; if(supabaseAdmin){ const {error}=await table('users').select('id').limit(1); db=error?'error':'ok'; } const ok=db!=='error'; res.status(ok?200:503).json({ok,service:'mas3ed-pocket-office',version:VERSION,checks:{...checks,database:db},timestamp:new Date().toISOString()}); });
app.get('/api/config', (_req, res) => res.json({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: SUPABASE_ANON_KEY, appUrl: APP_URL }));

app.use('/webhooks/stripe', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: MAX_JSON }));
app.use(express.urlencoded({ extended: true }));

const bad = (res, code, msg) => res.status(code).json({ error: msg });
const uid = req => req.user?.id;
const table = name => supabaseAdmin.from(name);
function cleanId(v) { return typeof v === 'string' && /^[0-9a-f-]{20,}$/i.test(v) ? v : null; }
function moneyCents(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null; }

async function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !supabaseAdmin) return bad(res, 401, 'Authentication required');
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) return bad(res, 401, 'Invalid session');
  req.user = data.user;
  next();
}

function publicSlugOk(slug) { return /^[a-z0-9][a-z0-9-]{2,60}$/.test(String(slug || '')); }
function publicTokenOk(token){ return typeof token==='string' && /^[A-Za-z0-9_-]{20,120}$/.test(token); }
function csvValue(v){ return JSON.stringify(v ?? ''); }

app.post('/api/auth/signup', async (req, res) => {
  if (!supabaseAuth) return bad(res, 503, 'Supabase Auth is not configured');
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const name = String(req.body.name || '').trim();
  if (!email || password.length < 8) return bad(res, 400, 'Valid email and password (8+ chars) are required');
  const { data, error } = await supabaseAuth.auth.signUp({ email, password, options: { data: { name } } });
  if (error) return bad(res, 400, error.message);
  res.status(201).json({ user: data.user, session: data.session });
});

app.post('/api/auth/forgot-password', async (req,res)=>{
  if(!supabaseAuth) return bad(res,503,'Supabase Auth is not configured');
  const email=String(req.body.email||'').trim().toLowerCase();
  if(!email) return bad(res,400,'Email is required');
  const redirectTo=process.env.PASSWORD_RESET_REDIRECT_URL || `${APP_URL}/`;
  const {error}=await supabaseAuth.auth.resetPasswordForEmail(email,{redirectTo});
  if(error) return bad(res,400,error.message);
  res.json({ok:true});
});

app.post('/api/auth/refresh', async (req,res)=>{
  if(!supabaseAuth) return bad(res,503,'Supabase Auth is not configured');
  const refreshToken=String(req.body.refresh_token||'').trim();
  if(!refreshToken) return bad(res,400,'Refresh token is required');
  const {data,error}=await supabaseAuth.auth.refreshSession({refresh_token:refreshToken});
  if(error || !data?.session) return bad(res,401,'Unable to refresh session');
  res.json({user:data.user,session:data.session});
});

app.post('/api/auth/login', async (req, res) => {
  if (!supabaseAuth) return bad(res, 503, 'Supabase Auth is not configured');
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const { data, error } = await supabaseAuth.auth.signInWithPassword({ email, password });
  if (error) return bad(res, 401, error.message);
  res.json({ user: data.user, session: data.session });
});

app.post('/api/auth/logout', auth, async (_req, res) => res.json({ ok: true }));

app.get('/api/bootstrap', auth, async (req, res) => {
  if (!supabaseAdmin) return bad(res, 503, 'Database is not configured');
  const userId = uid(req);
  const [profile, customers, appointments, invoices, reminders, logs, team, reviews, notifications, expenses] = await Promise.all([
    table('users').select('*').eq('id', userId).maybeSingle(),
    table('customers').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
    table('appointments').select('*').eq('user_id', userId).order('start_time', { ascending: true }),
    table('invoices').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
    table('reminders').select('*').eq('user_id', userId).order('scheduled_at', { ascending: true }),
    table('messages_log').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(100),
    table('team_members').select('*').eq('owner_id', userId).order('created_at', { ascending: true }),
    table('reviews').select('*').eq('user_id', userId).order('requested_at', { ascending: false }),
    table('notifications').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(50),
    table('expenses').select('*').eq('user_id', userId).order('expense_date', { ascending: false }).limit(500)
  ]);
  const firstError = [profile, customers, appointments, invoices, reminders, logs, team, reviews, notifications, expenses].find(x => x.error);
  if (firstError) return bad(res, 500, firstError.error.message);
  const estimates = await table('estimates').select('*').eq('user_id', userId).order('created_at', {ascending:false}); if(estimates.error) return bad(res,500,estimates.error.message); res.json({ profile: profile.data, customers: customers.data, appointments: appointments.data, invoices: invoices.data, estimates: estimates.data, reminders: reminders.data, messages: logs.data, team: team.data, reviews: reviews.data, notifications: notifications.data, expenses: expenses.data });
});

async function ownerCustomer(req, customerId) {
  if (!cleanId(customerId)) return null;
  const { data } = await table('customers').select('*').eq('id', customerId).eq('user_id', uid(req)).maybeSingle();
  return data || null;
}
async function ownerInvoice(req, invoiceId) {
  if (!cleanId(invoiceId)) return null;
  const { data } = await table('invoices').select('*').eq('id', invoiceId).eq('user_id', uid(req)).maybeSingle();
  return data || null;
}

app.get('/api/customers/:id/360', auth, async(req,res)=>{
  const customer=await ownerCustomer(req,req.params.id); if(!customer)return bad(res,404,'Customer not found');
  const userId=uid(req);
  const [appointments,invoices,estimates,messages,photos,reviews]=await Promise.all([
    table('appointments').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('start_time',{ascending:false}).limit(100),
    table('invoices').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(100),
    table('estimates').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(100),
    table('messages_log').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(100),
    table('job_photos').select('*').eq('user_id',userId).in('appointment_id',(await table('appointments').select('id').eq('user_id',userId).eq('customer_id',customer.id)).data?.map(x=>x.id)||[]),
    table('reviews').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('requested_at',{ascending:false}).limit(20)
  ]);
  res.json({customer,appointments:appointments.data||[],invoices:invoices.data||[],estimates:estimates.data||[],messages:messages.data||[],photos:photos.data||[],reviews:reviews.data||[]});
});
async function logAudit(userId, action, entityType, entityId, metadata={}){ if(!supabaseAdmin)return; await table('audit_logs').insert({user_id:userId,action,entity_type:entityType||null,entity_id:entityId||null,metadata}); }
async function notify(userId, type, title, body, entityType=null, entityId=null){ if(!supabaseAdmin)return; try{ const {data:u}=await table('users').select('notification_preferences').eq('id',userId).maybeSingle(); const prefs=u?.notification_preferences||{}; const key=type==='appointment'?'appointments':type==='invoice'?'invoices':type==='maintenance'?'maintenance':type==='team'?'team':null; if(key && prefs[key]===false)return; await table('notifications').insert({user_id:userId,type,title,body,entity_type:entityType,entity_id:entityId}); }catch{} }
async function hasAppointmentConflict(userId, startTime, endTime, ignoreId=null){ if(!startTime)return false; const start=new Date(startTime); const end=new Date(endTime||startTime); if(Number.isNaN(start.valueOf())||Number.isNaN(end.valueOf())||end<=start)return true; let q=table('appointments').select('id,start_time,end_time,status').eq('user_id',userId).neq('status','cancelled').lt('start_time',end.toISOString()).gt('end_time',start.toISOString()); if(ignoreId) q=q.neq('id',ignoreId); const {data,error}=await q; if(error) throw new Error(error.message); return (data||[]).length>0; }

app.put('/api/profile',auth,async(req,res)=>{ const allowed=['business_name','phone','email','service_area','working_hours_json','booking_slug','public_booking_enabled','timezone','currency','notification_preferences']; const patch=Object.fromEntries(Object.entries(req.body).filter(([k])=>allowed.includes(k))); if(patch.booking_slug && !publicSlugOk(patch.booking_slug)) return bad(res,400,'Invalid booking slug'); const {data,error}=await table('users').update(patch).eq('id',uid(req)).select().single(); if(error)return bad(res,400,error.message); await logAudit(uid(req),'profile.updated','user',uid(req)); res.json(data); });


app.get('/api/notifications', auth, async (req,res)=>{
  const {data,error}=await table('notifications').select('*').eq('user_id',uid(req)).order('created_at',{ascending:false}).limit(50);
  if(error)return bad(res,500,error.message); res.json(data||[]);
});
app.post('/api/notifications/:id/read', auth, async (req,res)=>{
  const {data,error}=await table('notifications').update({read_at:new Date().toISOString()}).eq('id',req.params.id).eq('user_id',uid(req)).select().single();
  if(error)return bad(res,404,error.message); res.json(data);
});
app.post('/api/notifications/read-all', auth, async (req,res)=>{
  const {error}=await table('notifications').update({read_at:new Date().toISOString()}).eq('user_id',uid(req)).is('read_at',null);
  if(error)return bad(res,400,error.message); res.json({ok:true});
});
app.get('/api/audit', auth, async (req,res)=>{
  const limit=Math.min(200,Math.max(1,Number(req.query.limit||100)));
  const {data,error}=await table('audit_logs').select('*').eq('user_id',uid(req)).order('created_at',{ascending:false}).limit(limit);
  if(error)return bad(res,500,error.message); res.json(data||[]);
});
app.get('/api/backup', auth, async (req,res)=>{
  const userId=uid(req);
  const names=['users','customers','appointments','invoices','estimates','messages_log','reminders','job_photos','reviews','team_members','audit_logs','notifications','expenses'];
  const out={version:'10.0',exported_at:new Date().toISOString(),user_id:userId,data:{}};
  for(const name of names){
    const ownerField=name==='users'?'id':(name==='team_members'?'owner_id':'user_id');
    const {data,error}=await table(name).select('*').eq(ownerField,userId);
    if(error)return bad(res,500,`Backup failed on ${name}: ${error.message}`);
    out.data[name]=data||[];
  }
  res.set('Content-Type','application/json');
  res.set('Content-Disposition',`attachment; filename=mas3ed-backup-${new Date().toISOString().slice(0,10)}.json`);
  res.send(JSON.stringify(out,null,2));
});
app.post('/api/restore', auth, async (req,res)=>{
  const body=req.body||{};
  if(!['5.0','6.0','7.0','8.0','9.0','10.0'].includes(body.version) || !body.data || typeof body.data!=='object') return bad(res,400,'Invalid backup file');
  const userId=uid(req);
  const allowed={customers:'user_id',appointments:'user_id',invoices:'user_id',estimates:'user_id',messages_log:'user_id',reminders:'user_id',job_photos:'user_id',reviews:'user_id',team_members:'owner_id'};
  const results={};
  for(const [name,rows] of Object.entries(body.data)){
    if(!allowed[name] || !Array.isArray(rows) || rows.length>2000) continue;
    const safe=rows.map(r=>{const x={...r}; if(name==='team_members'){x.owner_id=userId;}else{x.user_id=userId;} delete x.created_at; return x;});
    const {data,error}=await table(name).upsert(safe,{onConflict:'id'}).select();
    if(error)return bad(res,400,`Restore failed on ${name}: ${error.message}`);
    results[name]=data?.length||0;
  }
  await logAudit(userId,'backup.restored','backup',null,{tables:Object.keys(results)});
  res.json({ok:true,results});
});
app.put('/api/team/:id', auth, async (req,res)=>{
  const patch={}; for(const k of ['name','phone','role','status']) if(k in req.body) patch[k]=req.body[k];
  const {data,error}=await table('team_members').update(patch).eq('id',req.params.id).eq('owner_id',uid(req)).select().single();
  if(error)return bad(res,404,error.message); await logAudit(uid(req),'team.updated','team_member',data.id,{patch}); res.json(data);
});
app.delete('/api/team/:id', auth, async(req,res)=>{const {error}=await table('team_members').delete().eq('id',req.params.id).eq('owner_id',uid(req)); if(error)return bad(res,400,error.message); await logAudit(uid(req),'team.deleted','team_member',req.params.id); res.status(204).end();});
app.post('/api/maintenance/schedule', auth, async(req,res)=>{
  const customer=await ownerCustomer(req,req.body.customer_id); if(!customer)return bad(res,404,'Customer not found');
  const months=Math.min(24,Math.max(1,Number(req.body.months||6)));
  const scheduled=new Date(); scheduled.setMonth(scheduled.getMonth()+months);
  const {data,error}=await table('reminders').insert({user_id:uid(req),customer_id:customer.id,type:'maintenance',scheduled_at:scheduled.toISOString(),sent:false}).select().single();
  if(error)return bad(res,400,error.message); await logAudit(uid(req),'maintenance.scheduled','customer',customer.id,{months}); res.status(201).json(data);
});



app.post('/api/customers', auth, async (req, res) => {
  const name = String(req.body.name || '').trim(); if (!name) return bad(res, 400, 'Customer name is required');
  const payload = { name, phone: req.body.phone || null, email: req.body.email || null, address: req.body.address || null, notes: req.body.notes || null, tags: req.body.tags || 'new', preferred_currency: req.body.preferred_currency || null, user_id: uid(req) };
  const { data, error } = await table('customers').insert(payload).select().single(); if (error) return bad(res, 400, error.message); res.status(201).json(data);
});
app.put('/api/customers/:id', auth, async (req, res) => {
  const allowed=['name','phone','email','address','notes','tags','preferred_currency','last_service_date']; const patch=Object.fromEntries(Object.entries(req.body).filter(([k])=>allowed.includes(k))); const { data, error } = await table('customers').update(patch).eq('id', req.params.id).eq('user_id', uid(req)).select().single(); if (error) return bad(res, 400, error.message); res.json(data);
});
app.delete('/api/customers/:id', auth, async (req, res) => { const { error } = await table('customers').delete().eq('id', req.params.id).eq('user_id', uid(req)); if (error) return bad(res, 400, error.message); res.status(204).end(); });

function validIsoDate(v){ const d=new Date(v); return typeof v==='string' && !Number.isNaN(d.getTime()); }

app.post('/api/appointments', auth, async (req, res) => {
  if(!validIsoDate(req.body.start_time)||!validIsoDate(req.body.end_time)||new Date(req.body.end_time)<=new Date(req.body.start_time)) return bad(res,400,'Invalid appointment time range');
  if(req.body.customer_id && !(await ownerCustomer(req,req.body.customer_id))) return bad(res,403,'Invalid customer');
  if(await hasAppointmentConflict(uid(req),req.body.start_time,req.body.end_time)) return bad(res,409,'The selected time overlaps an existing appointment');
  const payload = { ...req.body, user_id: uid(req) };
  const { data, error } = await table('appointments').insert(payload).select().single();
  if (error) return bad(res, 400, error.message);
  await logAudit(uid(req),'appointment.created','appointment',data.id);
  await notify(uid(req),'appointment','موعد جديد',`${data.service_type||'خدمة'} — ${data.start_time}`,'appointment',data.id);
  res.status(201).json(data);
});

app.put('/api/appointments/:id', auth, async (req, res) => { if(!validIsoDate(req.body.start_time)||!validIsoDate(req.body.end_time)||new Date(req.body.end_time)<=new Date(req.body.start_time)) return bad(res,400,'Invalid appointment time range'); if(req.body.customer_id && !(await ownerCustomer(req,req.body.customer_id))) return bad(res,403,'Invalid customer'); if(await hasAppointmentConflict(uid(req),req.body.start_time,req.body.end_time,req.params.id)) return bad(res,409,'The selected time overlaps an existing appointment'); const { data, error } = await table('appointments').update(req.body).eq('id', req.params.id).eq('user_id', uid(req)).select().single(); if (error) return bad(res, 400, error.message); await logAudit(uid(req),'appointment.updated','appointment',data.id,{status:data.status}); await notify(uid(req),'appointment','تم تحديث الموعد',`${data.service_type||'خدمة'} — ${data.start_time}`,'appointment',data.id); res.json(data); });
app.delete('/api/appointments/:id', auth, async (req, res) => { const { error } = await table('appointments').delete().eq('id', req.params.id).eq('user_id', uid(req)); if (error) return bad(res, 400, error.message); res.status(204).end(); });

app.post('/api/invoices', auth, async (req, res) => {
  const amount=Number(req.body.amount); if(!Number.isFinite(amount)||amount<0)return bad(res,400,'Invalid invoice amount');
  if(req.body.customer_id && !(await ownerCustomer(req, req.body.customer_id))) return bad(res,403,'Invalid customer');
  const allowed=['customer_id','appointment_id','amount','status','description','paid_at','payment_method','stripe_payment_intent_id','currency'];
  const payload={}; for(const k of allowed) if(k in req.body) payload[k]=req.body[k];
  payload.user_id=uid(req); payload.amount=amount;
  const { data, error } = await table('invoices').insert(payload).select().single();
  if (error) return bad(res, 400, error.message);
  if(req.body.send_via && ['sms','whatsapp','email'].includes(req.body.send_via)) await table('invoice_deliveries').insert({invoice_id:data.id,method:req.body.send_via,recipient:null,status:'pending'});
  await logAudit(uid(req),'invoice.created','invoice',data.id,{amount:data.amount});
  await notify(uid(req),'invoice','فاتورة جديدة',`${data.amount} ${data.currency||'USD'}`,'invoice',data.id);
  res.status(201).json(data);
});

app.put('/api/invoices/:id', auth, async (req, res) => {
  const allowed=['customer_id','appointment_id','amount','status','description','paid_at','payment_method','stripe_payment_intent_id','currency'];
  const patch={}; for(const k of allowed) if(k in req.body) patch[k]=req.body[k];
  if('amount' in patch){ const n=Number(patch.amount); if(!Number.isFinite(n)||n<0)return bad(res,400,'Invalid invoice amount'); patch.amount=n; }
  if(patch.status==='paid' && !patch.paid_at) patch.paid_at=new Date().toISOString();
  if(patch.status && patch.status!=='paid' && !('paid_at' in req.body)) patch.paid_at=null;
  const { data, error } = await table('invoices').update(patch).eq('id', req.params.id).eq('user_id', uid(req)).select().single();
  if (error) return bad(res, 400, error.message); res.json(data);
});

app.post('/api/estimates', auth, async (req,res)=>{
  if(req.body.customer_id && !(await ownerCustomer(req,req.body.customer_id))) return bad(res,400,'Customer does not belong to this business');
  const amount=moneyCents(req.body.amount); if(amount===null) return bad(res,400,'Invalid amount');
  const payload={user_id:uid(req),customer_id:req.body.customer_id||null,appointment_id:req.body.appointment_id||null,amount:amount/100,status:req.body.status||'draft',description:req.body.description||null,valid_until:req.body.valid_until||null,public_token:crypto.randomBytes(24).toString('base64url')};
  const {data,error}=await table('estimates').insert(payload).select().single(); if(error)return bad(res,400,error.message); await logAudit(uid(req),'estimate.created','estimate',data.id); res.status(201).json(data);
});
app.put('/api/estimates/:id', auth, async (req,res)=>{ const {data,error}=await table('estimates').update(req.body).eq('id',req.params.id).eq('user_id',uid(req)).select().single(); if(error)return bad(res,400,error.message); await logAudit(uid(req),'estimate.updated','estimate',data.id,{status:data.status}); res.json(data); });
app.post('/api/estimates/:id/convert', auth, async (req,res)=>{ const {data:e}=await table('estimates').select('*').eq('id',req.params.id).eq('user_id',uid(req)).maybeSingle(); if(!e)return bad(res,404,'Estimate not found'); if(e.status!=='approved')return bad(res,400,'Estimate must be approved'); const {data:i,error}=await table('invoices').insert({user_id:uid(req),customer_id:e.customer_id,appointment_id:e.appointment_id,amount:e.amount,status:'sent',description:e.description}).select().single(); if(error)return bad(res,400,error.message); await logAudit(uid(req),'estimate.converted','invoice',i.id,{estimate_id:e.id}); res.status(201).json(i); });
app.post('/api/team', auth, async (req,res)=>{ const name=String(req.body.name||'').trim(); if(!name)return bad(res,400,'name is required'); const {data,error}=await table('team_members').insert({owner_id:uid(req),name,phone:req.body.phone||null,role:req.body.role||'Technician',status:'active'}).select().single(); if(error)return bad(res,400,error.message); await logAudit(uid(req),'team.created','team_member',data.id); res.status(201).json(data); });

app.post('/api/expenses', auth, async (req,res)=>{
  const amount=Number(req.body.amount); const description=String(req.body.description||'').trim();
  if(!Number.isFinite(amount)||amount<=0||!description)return bad(res,400,'Valid amount and description are required');
  const expenseDate=/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.expense_date||''))?req.body.expense_date:new Date().toISOString().slice(0,10);
  const payload={user_id:uid(req),amount,description,category:String(req.body.category||'general'),expense_date:expenseDate,notes:String(req.body.notes||'').trim()||null};
  const {data,error}=await table('expenses').insert(payload).select().single(); if(error)return bad(res,400,error.message);
  await logAudit(uid(req),'expense.created','expense',data.id,{amount:data.amount,category:data.category});
  res.status(201).json(data);
});
app.put('/api/expenses/:id', auth, async(req,res)=>{
  const allowed=['amount','description','category','expense_date','notes']; const patch=Object.fromEntries(Object.entries(req.body).filter(([k])=>allowed.includes(k)));
  if('amount' in patch && (!Number.isFinite(Number(patch.amount))||Number(patch.amount)<=0))return bad(res,400,'Invalid amount');
  const {data,error}=await table('expenses').update(patch).eq('id',req.params.id).eq('user_id',uid(req)).select().single(); if(error)return bad(res,400,error.message);
  await logAudit(uid(req),'expense.updated','expense',data.id); res.json(data);
});
app.delete('/api/expenses/:id', auth, async(req,res)=>{const {error}=await table('expenses').delete().eq('id',req.params.id).eq('user_id',uid(req)); if(error)return bad(res,400,error.message); await logAudit(uid(req),'expense.deleted','expense',req.params.id); res.status(204).end();});
app.get('/api/reports/summary', auth, async(req,res)=>{
  const userId=uid(req); const from=/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from||''))?req.query.from:null; const to=/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to||''))?req.query.to:null;
  let iq=table('invoices').select('amount,status,created_at').eq('user_id',userId); let eq=table('expenses').select('amount,category,expense_date').eq('user_id',userId);
  if(from) { iq=iq.gte('created_at',from+'T00:00:00Z'); eq=eq.gte('expense_date',from); }
  if(to) { iq=iq.lte('created_at',to+'T23:59:59Z'); eq=eq.lte('expense_date',to); }
  const [{data:inv,error:ie},{data:ex,error:ee}] = await Promise.all([iq,eq]); if(ie||ee)return bad(res,500,(ie||ee).message);
  const revenue=(inv||[]).filter(x=>x.status==='paid').reduce((a,x)=>a+Number(x.amount||0),0); const receivables=(inv||[]).filter(x=>x.status!=='paid').reduce((a,x)=>a+Number(x.amount||0),0); const costs=(ex||[]).reduce((a,x)=>a+Number(x.amount||0),0);
  const categories={}; for(const x of (ex||[])) categories[x.category]=(categories[x.category]||0)+Number(x.amount||0);
  res.json({revenue,receivables,costs,profit:revenue-costs,invoiceCount:(inv||[]).length,expenseCount:(ex||[]).length,expenseByCategory:categories});
});
app.get('/api/maintenance/due', auth, async(req,res)=>{
  const months=Math.min(24,Math.max(1,Number(req.query.months||12))); const cutoff=new Date(); cutoff.setMonth(cutoff.getMonth()-months);
  const {data,error}=await table('customers').select('id,name,phone,last_service_date').eq('user_id',uid(req)).not('last_service_date','is',null).lte('last_service_date',cutoff.toISOString().slice(0,10)).order('last_service_date',{ascending:true}).limit(200); if(error)return bad(res,400,error.message); res.json(data||[]);
});

app.get('/api/export/report', auth, async(req,res)=>{const userId=uid(req); const [{data:inv},{data:ex},{data:apps}]=await Promise.all([table('invoices').select('amount,status,created_at').eq('user_id',userId).order('created_at',{ascending:false}),table('expenses').select('amount,category,expense_date,description').eq('user_id',userId).order('expense_date',{ascending:false}),table('appointments').select('status,start_time,service_type').eq('user_id',userId).order('start_time',{ascending:false})]);const revenue=(inv||[]).filter(x=>x.status==='paid').reduce((a,x)=>a+Number(x.amount||0),0),costs=(ex||[]).reduce((a,x)=>a+Number(x.amount||0),0);const lines=['metric,value','revenue,'+revenue,'expenses,'+costs,'profit,'+(revenue-costs),'appointments,'+(apps||[]).length];res.set('Content-Type','text/csv; charset=utf-8').set('Content-Disposition','attachment; filename=business-report.csv').send('\ufeff'+lines.join('\n'));});
app.get('/api/export/:entity', auth, async(req,res)=>{ const map={customers:'customers',appointments:'appointments',invoices:'invoices',estimates:'estimates',messages:'messages_log'}; const tableName=map[req.params.entity]; if(!tableName)return bad(res,404,'Unsupported export'); const {data,error}=await table(tableName).select('*').eq('user_id',uid(req)).limit(5000); if(error)return bad(res,400,error.message); const rows=data||[]; const fields=[...new Set(rows.flatMap(r=>Object.keys(r)))]; const csv=[fields.join(','),...rows.map(r=>fields.map(f=>JSON.stringify(r[f]??'')).join(','))].join('\n'); res.set('Content-Type','text/csv; charset=utf-8'); res.set('Content-Disposition',`attachment; filename=${req.params.entity}.csv`); res.send('\ufeff'+csv); });
const aiTools = [
  { name:'get_business_summary', description:'Return business KPIs for a period.', parameters:{type:Type.OBJECT,properties:{period_days:{type:Type.NUMBER,description:'Number of days, default 30'}},required:[]} },
  { name:'search_customers', description:'Find customers by name, phone, email, address, or category.', parameters:{type:Type.OBJECT,properties:{query:{type:Type.STRING}},required:['query']} },
  { name:'get_upcoming_appointments', description:'List upcoming appointments.', parameters:{type:Type.OBJECT,properties:{days:{type:Type.NUMBER,description:'Number of days ahead, default 7'}},required:[]} },
  { name:'get_unpaid_invoices', description:'List unpaid or overdue invoices.', parameters:{type:Type.OBJECT,properties:{status:{type:Type.STRING,enum:['unpaid','overdue','all']}},required:[]} },
  { name:'get_expenses_summary', description:'Summarize recent expenses by category.', parameters:{type:Type.OBJECT,properties:{days:{type:Type.NUMBER,description:'Number of days, default 30'}},required:[]} },
  { name:'get_customer_360', description:'Get one customer snapshot with appointments and invoices.', parameters:{type:Type.OBJECT,properties:{customer_id:{type:Type.STRING}},required:['customer_id']} }
];
async function aiTool(userId,name,args={}) {
  if(name==='get_business_summary') { const days=Math.min(365,Math.max(1,Number(args.period_days||30))); const since=new Date(Date.now()-days*86400000).toISOString(); const [{data:inv},{data:ex},{data:c},{data:a}]=await Promise.all([table('invoices').select('amount,status').eq('user_id',userId).gte('created_at',since),table('expenses').select('amount,category').eq('user_id',userId).gte('expense_date',since.slice(0,10)),table('customers').select('id').eq('user_id',userId),table('appointments').select('id,status').eq('user_id',userId).gte('start_time',since)]); const revenue=(inv||[]).filter(x=>x.status==='paid').reduce((n,x)=>n+Number(x.amount||0),0),receivables=(inv||[]).filter(x=>x.status!=='paid').reduce((n,x)=>n+Number(x.amount||0),0),expenses=(ex||[]).reduce((n,x)=>n+Number(x.amount||0),0); return {days,revenue,receivables,expenses,profit:revenue-expenses,customers:(c||[]).length,appointments:(a||[]).length}; }
  if(name==='search_customers'){const q=String(args.query||'').trim(); if(!q)return {results:[]}; const {data,error}=await table('customers').select('id,name,phone,email,address,tags,last_service_date,total_spending').eq('user_id',userId).or(`name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%,address.ilike.%${q}%,tags.ilike.%${q}%`).limit(20); if(error)throw new Error(error.message); return {results:data||[]};}
  if(name==='get_upcoming_appointments'){const days=Math.min(30,Math.max(1,Number(args.days||7))); const {data,error}=await table('appointments').select('id,customer_id,start_time,end_time,status,service_type,location').eq('user_id',userId).gte('start_time',new Date().toISOString()).lte('start_time',new Date(Date.now()+days*86400000).toISOString()).order('start_time',{ascending:true}).limit(100); if(error)throw new Error(error.message); return {appointments:data||[]};}
  if(name==='get_unpaid_invoices'){let q=table('invoices').select('id,customer_id,amount,status,description,currency,created_at,paid_at').eq('user_id',userId).neq('status','paid'); if(args.status==='overdue')q=q.eq('status','overdue'); const {data,error}=await q.order('created_at',{ascending:false}).limit(100); if(error)throw new Error(error.message); return {invoices:data||[]};}
  if(name==='get_expenses_summary'){const days=Math.min(365,Math.max(1,Number(args.days||30))); const {data,error}=await table('expenses').select('amount,category,expense_date,description').eq('user_id',userId).gte('expense_date',new Date(Date.now()-days*86400000).toISOString().slice(0,10)); if(error)throw new Error(error.message); const byCategory={}; for(const x of(data||[]))byCategory[x.category]=(byCategory[x.category]||0)+Number(x.amount||0); return {days,total:(data||[]).reduce((n,x)=>n+Number(x.amount||0),0),byCategory,items:data||[]};}
  if(name==='get_customer_360'){const {data:customer}=await table('customers').select('*').eq('id',args.customer_id).eq('user_id',userId).maybeSingle(); if(!customer)return {error:'Customer not found'}; const [{data:appointments},{data:invoices},{data:messages}]=await Promise.all([table('appointments').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('start_time',{ascending:false}).limit(20),table('invoices').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(20),table('messages_log').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(20)]); return {customer,appointments:appointments||[],invoices:invoices||[],messages:messages||[]};}
  throw new Error('Unknown AI tool');
}
async function geminiGenerate(contents,config={}){if(!gemini)throw new Error('AI is not configured. Add GEMINI_API_KEY in the server environment.'); return gemini.models.generateContent({model:GEMINI_MODEL,contents,config});}
async function geminiAnswer(userId,message){const system='You are the intelligent business assistant inside Pocket Office. Answer in the same language as the user. Use business data only for business facts. You can analyze customers, schedules, invoices, expenses, profit, follow-ups, pricing, reports and workflow. Never invent business data. If the user asks to create, edit, delete, send or schedule something, explain the proposed action and require explicit confirmation before changing data.'; const r=await geminiGenerate([{role:'user',parts:[{text:system+'\n\nUser:\n'+message}]}],{tools:[{functionDeclarations:aiTools}],responseMimeType:'text/plain'}); if(r.functionCalls?.length){const results=[];for(const c of r.functionCalls){try{results.push({name:c.name,args:c.args,result:await aiTool(userId,c.name,c.args)})}catch(e){results.push({name:c.name,error:e.message})}} const follow=await geminiGenerate([{role:'user',parts:[{text:system+'\n\nUser:\n'+message+'\n\nTool results:\n'+JSON.stringify(results)}]}],{responseMimeType:'text/plain'}); return {answer:follow.text||'',toolsUsed:results.map(x=>x.name)};} return {answer:r.text||'',toolsUsed:[]};}
app.post('/api/ai/chat',auth,async(req,res)=>{const message=String(req.body.message||'').trim();if(!message)return bad(res,400,'message is required');try{res.json(await geminiAnswer(uid(req),message));}catch(e){res.status(503).json({error:e.message});}});
app.post('/api/ai/suggest-price',auth,async(req,res)=>{const text=String(req.body.text||'').trim();if(!text)return bad(res,400,'text is required');const {data:hist}=await table('invoices').select('amount,description,currency').eq('user_id',uid(req)).eq('status','paid').order('created_at',{ascending:false}).limit(50);try{const r=await geminiGenerate(`Estimate a fair home-service price. Return JSON only with low, typical, high, reason. Use the business history. Request: ${text}\nHistory:${JSON.stringify(hist||[])}`,{responseMimeType:'application/json'});res.json(JSON.parse(r.text));}catch(e){bad(res,503,'AI pricing failed');}});
app.post('/api/ai/summarize-note',auth,async(req,res)=>{const note=String(req.body.note||'').trim();if(!note)return bad(res,400,'note is required');try{const r=await geminiGenerate(`لخّص ملاحظة الفني بالعربية الفصحى إلى: المشكلة، العمل المنجز، القطع، المتابعة.
${note}`,{responseMimeType:'text/plain'});res.json({summary:r.text||''});}catch(e){bad(res,503,'AI summary failed');}});
app.post('/api/ai/classify-request',auth,async(req,res)=>{const text=String(req.body.text||'').trim();if(!text)return bad(res,400,'text is required');try{const r=await geminiGenerate(`صنّف طلب خدمة منزلية. أعد JSON فقط: {\"category\":\"urgent|normal|out_of_scope\",\"reason\":\"سبب بالعربية\"}.
${text}`,{responseMimeType:'application/json'});res.json(JSON.parse(r.text));}catch(e){bad(res,503,'AI classification failed');}});

app.post('/api/reminders', auth, async (req, res) => {
  if(req.body.customer_id && !(await ownerCustomer(req,req.body.customer_id))) return bad(res,403,'Invalid customer');
  if(req.body.appointment_id){ const {data:a}=await table('appointments').select('id').eq('id',req.body.appointment_id).eq('user_id',uid(req)).maybeSingle(); if(!a)return bad(res,403,'Invalid appointment'); }
  const payload = { ...req.body, user_id: uid(req) }; const { data, error } = await table('reminders').insert(payload).select().single(); if (error) return bad(res, 400, error.message); res.status(201).json(data); });

app.delete('/api/invoices/:id', auth, async(req,res)=>{const {error}=await table('invoices').delete().eq('id',req.params.id).eq('user_id',uid(req)); if(error)return bad(res,400,error.message); await logAudit(uid(req),'invoice.deleted','invoice',req.params.id); res.status(204).end();});

app.patch('/api/invoices/:id/status', auth, async(req,res)=>{
  const allowed=['draft','sent','paid','overdue']; const status=String(req.body.status||''); if(!allowed.includes(status))return bad(res,400,'Invalid invoice status');
  const inv=await ownerInvoice(req,req.params.id); if(!inv)return bad(res,404,'Invoice not found');
  const patch={status,paid_at:status==='paid'?new Date().toISOString():null};
  const {data,error}=await table('invoices').update(patch).eq('id',inv.id).eq('user_id',uid(req)).select().single(); if(error)return bad(res,400,error.message);
  await logAudit(uid(req),'invoice.status_changed','invoice',inv.id,{from:inv.status,to:status}); await notify(uid(req),'invoice','تحديث فاتورة',`تم تغيير حالة الفاتورة إلى ${status}`,'invoice',inv.id); res.json(data);
});

app.post('/api/invoices/mark-overdue', auth, async(req,res)=>{
  const cutoff=req.body.cutoff||new Date().toISOString(); const {data,error}=await table('invoices').update({status:'overdue'}).eq('user_id',uid(req)).in('status',['sent']).lt('created_at',cutoff).select(); if(error)return bad(res,400,error.message);
  await logAudit(uid(req),'invoice.overdue_scan','invoice',null,{count:data?.length||0}); res.json({updated:data?.length||0});
});

app.post('/api/payments/create-invoice-session', auth, async (req, res) => {
  if (!stripe) return bad(res, 503, 'Stripe is not configured');
  const invoice = await ownerInvoice(req, req.body.invoiceId); if (!invoice) return bad(res, 404, 'Invoice not found');
  const cents = moneyCents(invoice.amount); if (cents === null) return bad(res, 400, 'Invalid invoice amount');
  let customerEmail; if (invoice.customer_id) customerEmail = (await ownerCustomer(req, invoice.customer_id))?.email || undefined;
  const session = await stripe.checkout.sessions.create({ mode: 'payment', customer_email: customerEmail, line_items: [{ price_data: { currency: 'usd', product_data: { name: invoice.description || `Invoice ${invoice.id}` }, unit_amount: cents }, quantity: 1 }], success_url: `${APP_URL}/?payment=success`, cancel_url: `${APP_URL}/?payment=cancelled`, metadata: { invoice_id: invoice.id, user_id: uid(req) } });
  res.json({ url: session.url });
});

app.post('/api/billing/portal', auth, async (req,res)=>{
  if(!stripe) return bad(res,503,'Stripe is not configured');
  const user=await table('users').select('stripe_customer_id').eq('id',uid(req)).maybeSingle();
  const customerId=user.data?.stripe_customer_id;
  if(!customerId) return bad(res,400,'No Stripe customer is linked to this account');
  const session=await stripe.billingPortal.sessions.create({customer:customerId,return_url:APP_URL});
  res.json({url:session.url});
});

app.post('/api/sms/send', auth, async (req, res) => {
  if (!twilioClient || !process.env.TWILIO_PHONE_NUMBER) return bad(res, 503, 'Twilio is not configured');
  const to = String(req.body.to || '').trim(); const body = String(req.body.body || '').trim(); if (!to || !body) return bad(res, 400, 'to and body are required');
  const message = await twilioClient.messages.create({ from: process.env.TWILIO_PHONE_NUMBER, to, body });
  await table('messages_log').insert({ user_id: uid(req), customer_id: req.body.customer_id || null, type: 'sms', direction: 'out', content: body, provider_id: message.sid });
  res.json({ sid: message.sid });
});

app.post('/api/photos/sign', auth, async (req, res) => {
  if (!supabaseAdmin) return bad(res, 503, 'Storage is not configured');
  const pathKey = String(req.body.path || '').trim(); if (!pathKey || pathKey.includes('..')) return bad(res, 400, 'Invalid path');
  const objectPath = `${uid(req)}/${pathKey}`;
  const { data, error } = await supabaseAdmin.storage.from('job-photos').createSignedUploadUrl(objectPath);
  if (error) return bad(res, 400, error.message); res.json({ path: objectPath, token: data.token, signedUrl: data.signedUrl });
});

app.post('/api/reviews/request', auth, async (req, res) => {
  const customer = await ownerCustomer(req, req.body.customer_id); if (!customer) return bad(res, 404, 'Customer not found');
  const appointmentId = cleanId(req.body.appointment_id);
  const link = `${APP_URL}/review/${uid(req)}/${appointmentId || 'general'}`;
  const msg = `شكرًا لاختيارك خدماتنا. نود معرفة رأيك: ${link}`;
  if (twilioClient && process.env.TWILIO_PHONE_NUMBER && customer.phone) await twilioClient.messages.create({ from: process.env.TWILIO_PHONE_NUMBER, to: customer.phone, body: msg });
  const { data, error } = await table('reviews').insert({ user_id: uid(req), customer_id: customer.id, appointment_id: appointmentId, requested_at: new Date().toISOString() }).select().single();
  if (error) return bad(res, 400, error.message); res.json({ review: data, link, sent: Boolean(twilioClient && customer.phone) });
});

app.get('/api/public/estimate/:token', async(req,res)=>{ if(!publicTokenOk(req.params.token)||!supabaseAdmin)return bad(res,404,'Estimate not found'); const {data:e,error}=await table('estimates').select('id,amount,status,description,valid_until,created_at,public_token,user_id,customer_id').eq('public_token',req.params.token).maybeSingle(); if(error||!e)return bad(res,404,'Estimate not found'); const {data:u}=await table('users').select('business_name,phone,email').eq('id',e.user_id).maybeSingle(); const {data:c}=await table('customers').select('name').eq('id',e.customer_id).maybeSingle(); res.json({estimate:e,business:u||{},customer:c||{}}); });
app.post('/api/public/estimate/:token/approve', async(req,res)=>{ if(!publicTokenOk(req.params.token)||!supabaseAdmin)return bad(res,404,'Estimate not found'); const {data:e}=await table('estimates').select('*').eq('public_token',req.params.token).maybeSingle(); if(!e)return bad(res,404,'Estimate not found'); if(e.status!=='sent')return bad(res,400,'Estimate is not available for approval'); const {data,error}=await table('estimates').update({status:'approved',approved_at:new Date().toISOString()}).eq('id',e.id).select().single(); if(error)return bad(res,400,error.message); await logAudit(e.user_id,'estimate.approved_public','estimate',e.id); await notify(e.user_id,'invoice','تم اعتماد عرض سعر','تم اعتماد عرض السعر من العميل','estimate',e.id); res.json(data); });

app.get('/api/public/booking/:slug', async (req, res) => {
  if (!supabaseAdmin || !publicSlugOk(req.params.slug)) return bad(res, 404, 'Booking page not found');
  const { data, error } = await table('users').select('id,business_name,service_area,working_hours_json,booking_slug,public_booking_enabled').eq('booking_slug', req.params.slug).eq('public_booking_enabled', true).maybeSingle();
  if (error || !data) return bad(res, 404, 'Booking page not found');
  res.json({ business: data });
});
app.get('/api/public/booking/:slug/availability', async (req,res)=>{ if(!supabaseAdmin||!publicSlugOk(req.params.slug))return bad(res,404,'Booking page not found'); const {data:owner}=await table('users').select('id').eq('booking_slug',req.params.slug).eq('public_booking_enabled',true).maybeSingle(); if(!owner)return bad(res,404,'Booking page not found'); const day=String(req.query.day||''); if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return bad(res,400,'day required'); const {data}=await table('appointments').select('start_time,end_time').eq('user_id',owner.id).gte('start_time',day+'T00:00:00Z').lt('start_time',day+'T23:59:59Z').neq('status','cancelled'); const busy=(data||[]).map(x=>({start:x.start_time,end:x.end_time})); res.json({busy}); });

app.post('/api/public/booking/:slug', async (req, res) => {
  if (!supabaseAdmin || !publicSlugOk(req.params.slug)) return bad(res, 404, 'Booking page not found');
  const { data: owner } = await table('users').select('id,business_name').eq('booking_slug', req.params.slug).eq('public_booking_enabled', true).maybeSingle();
  if (!owner) return bad(res, 404, 'Booking page not found');
  const name = String(req.body.name || '').trim(); const phone = String(req.body.phone || '').trim(); const start = String(req.body.start_time || '').trim();
  if (!name || !phone || !start) return bad(res, 400, 'name, phone and start_time are required');
  const startDate=new Date(start); const endDate=req.body.end_time?new Date(req.body.end_time):new Date(startDate.getTime()+3600000); if(Number.isNaN(startDate.getTime())||Number.isNaN(endDate.getTime())||endDate<=startDate)return bad(res,400,'Invalid booking time'); const {data:overlap}=await table('appointments').select('id').eq('user_id',owner.id).neq('status','cancelled').lt('start_time',endDate.toISOString()).gt('end_time',startDate.toISOString()).limit(1); if(overlap?.length)return bad(res,409,'هذا الوقت لم يعد متاحًا');
  let customer = await table('customers').select('*').eq('user_id', owner.id).eq('phone', phone).maybeSingle();
  if (!customer.data) { customer = await table('customers').insert({ user_id: owner.id, name, phone, email: req.body.email || null, address: req.body.address || null, tags: 'new' }).select().single(); }
  if (customer.error) return bad(res, 400, customer.error.message);
  const { data: appointment, error } = await table('appointments').insert({ user_id: owner.id, customer_id: customer.data.id, start_time: start, end_time: req.body.end_time || null, service_type: String(req.body.service_type || 'General service'), status: 'pending', location: req.body.address || null }).select().single();
  if (error) return bad(res, 400, error.message);
  res.status(201).json({ appointment, business: owner.business_name });
});

app.post('/webhooks/twilio/incoming', async (req, res) => {
  if (process.env.TWILIO_AUTH_TOKEN && !twilio.validateRequest(process.env.TWILIO_AUTH_TOKEN, req.header('x-twilio-signature') || '', `${APP_URL}${req.originalUrl}`, req.body)) return res.status(403).send('Forbidden');
  const from = String(req.body.From || ''); const to = String(req.body.To || ''); const body = String(req.body.Body || '');
  if (supabaseAdmin && to) {
    const { data: owner } = await table('users').select('id').eq('twilio_phone', to).maybeSingle();
    if (owner) {
      const { data: customer } = await table('customers').select('id').eq('user_id', owner.id).eq('phone', from).maybeSingle();
      await table('messages_log').insert({ user_id: owner.id, customer_id: customer?.id || null, type: 'sms', direction: 'in', content: body, provider_id: req.body.MessageSid || null });
    }
  }
  const twiml = new twilio.twiml.MessagingResponse(); twiml.message('شكرًا لتواصلك معنا. تم استلام رسالتك وسنعود إليك بأقرب وقت.'); res.type('text/xml').send(twiml.toString());
});

app.post('/webhooks/stripe', async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe not configured');
  let event; try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); } catch (err) { return res.status(400).send(`Webhook Error: ${err.message}`); }
  if (supabaseAdmin) {
    const { data: inserted, error: dedupeError } = await table('webhook_events').insert({provider:'stripe',event_id:event.id,event_type:event.type}).select('id').maybeSingle();
    if (dedupeError && dedupeError.code === '23505') return res.json({received:true,duplicate:true});
    if (dedupeError) return res.status(500).send('Webhook persistence failed');
    if (!inserted) return res.json({received:true,duplicate:true});
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object; const invoiceId = cleanId(session.metadata?.invoice_id); const userId = cleanId(session.metadata?.user_id);
    if (invoiceId && userId && supabaseAdmin) await table('invoices').update({ status: 'paid', paid_at: new Date().toISOString(), payment_method: 'stripe' }).eq('id', invoiceId).eq('user_id', userId);
  }
  if (supabaseAdmin) await table('webhook_events').update({processed_at:new Date().toISOString()}).eq('provider','stripe').eq('event_id',event.id);
  res.json({ received: true });
});


async function processDueWork({userId=null, limit=100}={}) {
  if (!supabaseAdmin) return {processed:0, sent:0, overdue:0, skipped:0, details:[]};
  const now = new Date().toISOString();
  let q = table('reminders').select('id,user_id,customer_id,appointment_id,type,scheduled_at,sent').eq('sent',false).lte('scheduled_at',now).order('scheduled_at',{ascending:true}).limit(limit);
  if (userId) q=q.eq('user_id',userId);
  const {data:reminders,error}=await q; if(error) throw error;
  let sent=0, skipped=0; const details=[];
  for(const r of reminders||[]){
    let customer=null;
    if(r.customer_id){ const x=await table('customers').select('id,name,phone').eq('id',r.customer_id).eq('user_id',r.user_id).maybeSingle(); customer=x.data||null; }
    let delivered=false;
    if(customer?.phone && twilioClient && process.env.TWILIO_PHONE_NUMBER){
      const text=r.type==='maintenance' ? `تذكير صيانة: حان موعد متابعة الخدمة مع ${customer.name}.` : `تذكير: لديك موعد خدمة قريب مع ${customer.name}.`;
      try{ const m=await twilioClient.messages.create({from:process.env.TWILIO_PHONE_NUMBER,to:customer.phone,body:text}); await table('messages_log').insert({user_id:r.user_id,customer_id:customer.id,type:'sms',direction:'out',content:text,provider_id:m.sid}); delivered=true; sent++; }catch{ skipped++; }
    } else skipped++;
    await table('reminders').update({sent:true,sent_at:new Date().toISOString()}).eq('id',r.id).eq('user_id',r.user_id);
    await notify(r.user_id,'maintenance','تمت معالجة تذكير',customer?`${customer.name} — ${r.type}`:r.type,'reminder',r.id);
    details.push({id:r.id,delivered});
  }
  let overdue=0;
  let iq=table('invoices').select('id,user_id,status,created_at').neq('status','paid').neq('status','overdue').lt('created_at',new Date(Date.now()-14*86400000).toISOString()).limit(limit);
  if(userId) iq=iq.eq('user_id',userId);
  const {data:oldInvoices}=await iq;
  if(oldInvoices?.length){
    const ids=oldInvoices.map(x=>x.id);
    const {error:e}=await table('invoices').update({status:'overdue'}).in('id',ids); if(!e){overdue=ids.length; for(const i of oldInvoices){await logAudit(i.user_id,'invoice.auto_overdue','invoice',i.id); await notify(i.user_id,'invoice','فاتورة متأخرة','تم تحويل الفاتورة إلى متأخرة تلقائيًا','invoice',i.id);}}
  }
  return {processed:(reminders||[]).length,sent,overdue,skipped,details};
}

app.post('/api/automation/run', async (req,res)=>{
  const secret=process.env.CRON_SECRET;
  if(!secret || req.get('x-cron-secret')!==secret) return bad(res,401,'Automation secret required');
  try{ const result=await processDueWork({limit:Math.min(200,Math.max(1,Number(req.body?.limit||100)))}); res.json({ok:true,...result,ran_at:new Date().toISOString()}); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.get('/api/search', auth, async (req,res)=>{
  const q=String(req.query.q||'').trim().slice(0,80); if(q.length<2)return res.json({customers:[],invoices:[],appointments:[],estimates:[]});
  const userId=uid(req), pattern=`%${q.replace(/[%_]/g,'')}%`;
  const [c,i,a,e]=await Promise.all([
    table('customers').select('id,name,phone,email,address').eq('user_id',userId).or(`name.ilike.${pattern},phone.ilike.${pattern},email.ilike.${pattern}`).limit(20),
    table('invoices').select('id,amount,status,description,created_at,customer_id').eq('user_id',userId).or(`description.ilike.${pattern}`).limit(20),
    table('appointments').select('id,start_time,status,service_type,customer_id').eq('user_id',userId).or(`service_type.ilike.${pattern}`).limit(20),
    table('estimates').select('id,amount,status,description,created_at,customer_id').eq('user_id',userId).or(`description.ilike.${pattern}`).limit(20)
  ]); res.json({customers:c.data||[],invoices:i.data||[],appointments:a.data||[],estimates:e.data||[]});
});

app.get('/api/dashboard/metrics', auth, async(req,res)=>{
  const userId=uid(req); const [c,a,i,e,ex]=await Promise.all([
    table('customers').select('id',{count:'exact',head:true}).eq('user_id',userId),
    table('appointments').select('id,status,start_time',{count:'exact'}).eq('user_id',userId),
    table('invoices').select('amount,status',{count:'exact'}).eq('user_id',userId),
    table('estimates').select('amount,status',{count:'exact'}).eq('user_id',userId),
    table('expenses').select('amount',{count:'exact'}).eq('user_id',userId)
  ]);
  const invoices=i.data||[]; const expenses=ex.data||[];
  const revenue=invoices.filter(x=>x.status==='paid').reduce((n,x)=>n+Number(x.amount||0),0), receivables=invoices.filter(x=>x.status!=='paid').reduce((n,x)=>n+Number(x.amount||0),0), costs=expenses.reduce((n,x)=>n+Number(x.amount||0),0);
  const today=new Date().toISOString().slice(0,10); const todayAppointments=(a.data||[]).filter(x=>String(x.start_time||'').slice(0,10)===today).length;
  res.json({customers:c.count||0,appointments:a.count||0,invoices:i.count||0,estimates:e.count||0,expenses:ex.count||0,todayAppointments,revenue,receivables,costs,profit:revenue-costs});
});

app.get('/api/followups', auth, async(req,res)=>{
  const days=Math.min(365,Math.max(7,Number(req.query.days||90)));
  const cutoff=new Date(Date.now()-days*86400000).toISOString();
  const [{data:customers},{data:appts}]=await Promise.all([
    table('customers').select('id,name,phone,email,last_service_date,tags,created_at').eq('user_id',uid(req)).order('created_at',{ascending:false}).limit(5000),
    table('appointments').select('customer_id,start_time,status').eq('user_id',uid(req)).order('start_time',{ascending:false}).limit(10000)
  ]);
  const lastByCustomer=new Map();
  for(const a of appts||[]){ if(!a.customer_id || !a.start_time) continue; if(!lastByCustomer.has(a.customer_id)) lastByCustomer.set(a.customer_id,a.start_time); }
  const rows=(customers||[]).map(c=>({customer:c,last_service:lastByCustomer.get(c.id)||c.last_service_date||null})).filter(x=>!x.last_service || new Date(x.last_service)<new Date(cutoff));
  res.json({days,items:rows.slice(0,200)});
});

app.get('/api/export/all', auth, async(req,res)=>{
  const userId=uid(req);
  const names=['users','customers','appointments','invoices','estimates','messages_log','reminders','job_photos','reviews','team_members','audit_logs','notifications','expenses'];
  const out={exported_at:new Date().toISOString(),data:{}};
  for(const name of names){ const ownerField=name==='users'?'id':(name==='team_members'?'owner_id':'user_id'); const {data,error}=await table(name).select('*').eq(ownerField,userId); if(error)return bad(res,500,`Export failed on ${name}: ${error.message}`); out.data[name]=data||[]; }
  res.set('Content-Type','application/json'); res.set('Content-Disposition',`attachment; filename=mas3ed-full-export-${new Date().toISOString().slice(0,10)}.json`); res.send(JSON.stringify(out,null,2));
});

app.post('/api/followups/remind', auth, async(req,res)=>{
  const customer=await ownerCustomer(req,req.body.customer_id); if(!customer)return bad(res,404,'Customer not found');
  const when=new Date(Date.now()+60000);
  const {data,error}=await table('reminders').insert({user_id:uid(req),customer_id:customer.id,type:'maintenance',scheduled_at:when.toISOString(),sent:false}).select().single();
  if(error)return bad(res,400,error.message); await logAudit(uid(req),'followup.reminder_created','customer',customer.id); res.status(201).json(data);
});

app.post('/api/photos/register', auth, async(req,res)=>{
  const appointmentId=cleanId(req.body.appointment_id), photoUrl=String(req.body.photo_url||'').trim(), type=String(req.body.type||'');
  if(!appointmentId || !photoUrl || !['before','after'].includes(type)) return bad(res,400,'appointment_id, photo_url and valid type are required');
  const {data:appt}=await table('appointments').select('id').eq('id',appointmentId).eq('user_id',uid(req)).maybeSingle(); if(!appt)return bad(res,404,'Appointment not found');
  const {data,error}=await table('job_photos').insert({user_id:uid(req),appointment_id:appointmentId,photo_url:photoUrl,type}).select().single(); if(error)return bad(res,400,error.message);
  await logAudit(uid(req),'job_photo.added','appointment',appointmentId,{type}); res.status(201).json(data);
});

app.use(express.static(path.join(__dirname, '..', 'public'), { etag: true, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.get('/estimate/:token', (_req,res)=>res.sendFile(path.join(__dirname,'..','public','estimate.html')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.use((err, req, res, _next) => {
  console.error(JSON.stringify({requestId:req.requestId,error:err?.message,stack:process.env.NODE_ENV==='production'?undefined:err?.stack}));
  if(res.headersSent) return;
  res.status(Number(err?.status)||500).json({error:'Internal server error',requestId:req.requestId});
});
const server=app.listen(port, () => console.log(`Mas3ed v${VERSION} running on ${APP_URL}`));
const shutdown=signal=>{ console.log(`${signal}: shutting down`); server.close(()=>process.exit(0)); setTimeout(()=>process.exit(1),5000).unref?.(); };
process.on('SIGTERM',()=>shutdown('SIGTERM')); process.on('SIGINT',()=>shutdown('SIGINT'));
