from pathlib import Path
p=Path('/mnt/data/gemini_v17')
# package
pkg=p/'package.json'; s=pkg.read_text(); s=s.replace('"@anthropic-ai/sdk": "^0.60.0",\n    ', '"@google/genai": "latest",\n    '); pkg.write_text(s)
# env
f=p/'.env.example'; s=f.read_text(); s=s.replace('ANTHROPIC_API_KEY=','GEMINI_API_KEY=\nGEMINI_MODEL=gemini-3.5-flash\n# Optional: set true to allow AI tool actions only after the user explicitly confirms in the UI\nGEMINI_ENABLE_ACTIONS=false\n'); f.write_text(s)
# server imports / init
f=p/'server/index.js'; s=f.read_text()
s=s.replace("import Anthropic from '@anthropic-ai/sdk';\n", "import { GoogleGenAI, Type } from '@google/genai';\n")
s=s.replace("const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;", "const gemini = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;\nconst GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';")
s=s.replace("ai:Boolean(anthropic)", "ai:Boolean(gemini)")
# replace all AI endpoint region from chat through classify
start=s.index("app.post('/api/ai/chat'")
end=s.index("app.post('/api/reminders'", start)
new=r'''const aiTools = [
  { name:'get_business_summary', description:'Return current business KPIs: paid revenue, receivables, expenses, profit, customers, appointments.', parameters:{type:Type.OBJECT,properties:{period_days:{type:Type.NUMBER,description:'Number of days to summarize, default 30'}},required:[]} },
  { name:'search_customers', description:'Find customers by name, phone, email, category, or address.', parameters:{type:Type.OBJECT,properties:{query:{type:Type.STRING,description:'Customer search text'}},required:['query']} },
  { name:'get_upcoming_appointments', description:'List upcoming appointments and their customers.', parameters:{type:Type.OBJECT,properties:{days:{type:Type.NUMBER,description:'How many days ahead, default 7'}},required:[]} },
  { name:'get_unpaid_invoices', description:'List unpaid or overdue invoices with customer and amount.', parameters:{type:Type.OBJECT,properties:{status:{type:Type.STRING,enum:['unpaid','overdue','all'],description:'Invoice state'}},required:[]} },
  { name:'get_expenses_summary', description:'Summarize expenses by category and total.', parameters:{type:Type.OBJECT,properties:{days:{type:Type.NUMBER,description:'Number of days, default 30'}},required:[]} },
  { name:'get_customer_360', description:'Get a complete snapshot for one customer including recent appointments and invoices.', parameters:{type:Type.OBJECT,properties:{customer_id:{type:Type.STRING,description:'Customer UUID'}},required:['customer_id']} }
];

async function aiTool(userId, name, args={}) {
  if (name==='get_business_summary') {
    const days=Math.min(365,Math.max(1,Number(args.period_days||30))); const since=new Date(Date.now()-days*86400000).toISOString();
    const [{data:inv},{data:ex},{data:c},{data:a}] = await Promise.all([
      table('invoices').select('amount,status,created_at').eq('user_id',userId).gte('created_at',since),
      table('expenses').select('amount,category,expense_date').eq('user_id',userId).gte('expense_date',since.slice(0,10)),
      table('customers').select('id').eq('user_id',userId),
      table('appointments').select('id,status').eq('user_id',userId).gte('start_time',since)
    ]);
    const revenue=(inv||[]).filter(x=>x.status==='paid').reduce((n,x)=>n+Number(x.amount||0),0); const receivables=(inv||[]).filter(x=>x.status!=='paid').reduce((n,x)=>n+Number(x.amount||0),0); const expenses=(ex||[]).reduce((n,x)=>n+Number(x.amount||0),0);
    return {period_days:days,revenue,receivables,expenses,profit:revenue-expenses,customers:(c||[]).length,appointments:(a||[]).length};
  }
  if (name==='search_customers') {
    const q=String(args.query||'').trim(); if(!q) return {results:[]}; const {data,error}=await table('customers').select('id,name,phone,email,address,tags,last_service_date,total_spending').eq('user_id',userId).or(`name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%,address.ilike.%${q}%,tags.ilike.%${q}%`).limit(20); if(error) throw new Error(error.message); return {results:data||[]};
  }
  if (name==='get_upcoming_appointments') { const days=Math.min(30,Math.max(1,Number(args.days||7))); const until=new Date(Date.now()+days*86400000).toISOString(); const {data,error}=await table('appointments').select('id,customer_id,start_time,end_time,status,service_type,location').eq('user_id',userId).gte('start_time',new Date().toISOString()).lte('start_time',until).order('start_time',{ascending:true}).limit(100); if(error)throw new Error(error.message); return {appointments:data||[]}; }
  if (name==='get_unpaid_invoices') { const st=args.status||'all'; let q=table('invoices').select('id,customer_id,amount,status,description,currency,created_at,paid_at').eq('user_id',userId); if(st==='overdue')q=q.eq('status','overdue'); else if(st==='unpaid')q=q.neq('status','paid'); else q=q.neq('status','paid'); const {data,error}=await q.order('created_at',{ascending:false}).limit(100); if(error)throw new Error(error.message); return {invoices:data||[]}; }
  if (name==='get_expenses_summary') { const days=Math.min(365,Math.max(1,Number(args.days||30))); const since=new Date(Date.now()-days*86400000).toISOString().slice(0,10); const {data,error}=await table('expenses').select('amount,category,expense_date,description').eq('user_id',userId).gte('expense_date',since).order('expense_date',{ascending:false}); if(error)throw new Error(error.message); const byCategory={}; for(const x of(data||[]))byCategory[x.category]=(byCategory[x.category]||0)+Number(x.amount||0); return {days,total:(data||[]).reduce((n,x)=>n+Number(x.amount||0),0),byCategory,items:data||[]}; }
  if (name==='get_customer_360') { const customer=await ownerCustomer({user:{id:userId}},args.customer_id); if(!customer)return {error:'Customer not found'}; const [{data:appointments},{data:invoices},{data:messages}] = await Promise.all([table('appointments').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('start_time',{ascending:false}).limit(20),table('invoices').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(20),table('messages_log').select('*').eq('user_id',userId).eq('customer_id',customer.id).order('created_at',{ascending:false}).limit(20)]); return {customer,appointments:appointments||[],invoices:invoices||[],messages:messages||[]}; }
  throw new Error('Unknown AI tool');
}

async function geminiAnswer({userId,message,attachments=[]}) {
  if(!gemini) throw new Error('AI is not configured. Add GEMINI_API_KEY in the server environment.');
  const system=`You are the intelligent operations assistant inside Pocket Office, a field-service management SaaS. Answer in the same language as the user. Use business data only for claims about the business. You may analyze customers, appointments, invoices, expenses, profitability, follow-ups, pricing, reports, workflows, and settings. If the user asks to change, delete, create, send, or schedule something, explain the proposed action and require explicit confirmation before any mutation. Never invent IDs, amounts, customers, dates, or business facts. Keep answers concise but useful.`;
  const response=await gemini.models.generateContent({model:GEMINI_MODEL,contents:[{role:'user',parts:[{text:system+'\n\nUser request:\n'+message}]}],config:{tools:[{functionDeclarations:aiTools}],temperature:0.2}});
  if(response.functionCalls?.length){
    const results=[]; for(const call of response.functionCalls){ try{results.push({name:call.name,args:call.args,result:await aiTool(userId,call.name,call.args)});}catch(e){results.push({name:call.name,args:call.args,error:e.message});} }
    const follow=await gemini.models.generateContent({model:GEMINI_MODEL,contents:[{role:'user',parts:[{text:system+'\n\nUser request:\n'+message+'\n\nTool results:\n'+JSON.stringify(results)}]}],config:{responseMimeType:'text/plain',temperature:0.2}});
    return {answer:follow.text||'تعذر إنشاء إجابة.',toolsUsed:results.map(x=>x.name)};
  }
  return {answer:response.text||'تعذر إنشاء إجابة.',toolsUsed:[]};
}

app.post('/api/ai/chat', auth, async(req,res)=>{ const message=String(req.body.message||'').trim(); if(!message)return bad(res,400,'message is required'); try{const out=await geminiAnswer({userId:uid(req),message}); res.json(out);}catch(e){res.status(503).json({error:e.message});} });

app.post('/api/ai/suggest-price', auth, async(req,res)=>{ if(!gemini)return bad(res,503,'AI is not configured'); const text=String(req.body.text||'').trim(); if(!text)return bad(res,400,'text is required'); const {data:hist}=await table('invoices').select('amount,description,currency').eq('user_id',uid(req)).eq('status','paid').order('created_at',{ascending:false}).limit(50); try{const out=await gemini.models.generateContent({model:GEMINI_MODEL,contents:`Estimate a fair home-service price. Return JSON only with low, typical, high, reason. Use the business history when relevant. Service request: ${text}\nHistory:${JSON.stringify(hist||[])}`,config:{responseMimeType:'application/json',temperature:0.2}}); return res.json(JSON.parse(out.text));}catch(e){return bad(res,503,'AI pricing failed');} });
app.post('/api/ai/summarize-note', auth, async(req,res)=>{ if(!gemini)return bad(res,503,'AI is not configured'); const note=String(req.body.note||'').trim(); if(!note)return bad(res,400,'note is required'); try{const out=await gemini.models.generateContent({model:GEMINI_MODEL,contents:`لخص ملاحظة الفني بشكل منظم بالعربية الفصحى مع: المشكلة، العمل المنجز، القطع، المتابعة.\n${note}`,config:{responseMimeType:'text/plain'}}); res.json({summary:out.text||''});}catch(e){bad(res,503,'AI summary failed');} });
app.post('/api/ai/classify-request', auth, async(req,res)=>{ if(!gemini)return bad(res,503,'AI is not configured'); const text=String(req.body.text||'').trim(); if(!text)return bad(res,400,'text is required'); try{const out=await gemini.models.generateContent({model:GEMINI_MODEL,contents:`Classify this home-service request. Return JSON only with category (urgent|normal|out_of_scope) and reason in Arabic.\n${text}`,config:{responseMimeType:'application/json'}}); res.json(JSON.parse(out.text));}catch(e){bad(res,503,'AI classification failed');} });

'''
s=s[:start]+new+s[end:]
# update old ai checks in top if any
s=s.replace("const checks={database:Boolean(supabaseAdmin),stripe:Boolean(stripe),twilio:Boolean(twilioClient),ai:Boolean(gemini)}", "const checks={database:Boolean(supabaseAdmin),stripe:Boolean(stripe),twilio:Boolean(twilioClient),ai:Boolean(gemini)}")
f.write_text(s)
# remove anthropic dep version line if exists done. update README
r=p/'README.md'; t=r.read_text(); t=t.replace('Anthropic','Gemini 3.5 Flash').replace('ANTHROPIC_API_KEY','GEMINI_API_KEY'); r.write_text(t)
# add AI notes deployment
D=p/'DEPLOYMENT_STEPS.md'; t=D.read_text(); t += '\n\n## Gemini AI\nSet GEMINI_API_KEY in Vercel/server environment. The app uses Gemini 3.5 Flash. The key is server-side only. The assistant can query business data through read-only tools and is instructed to require confirmation before mutations.\n'; D.write_text(t)
