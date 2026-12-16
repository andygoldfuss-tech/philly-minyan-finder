const SHUL = 'chabad-penn-wynne';
const json = (body, status=200) => Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const configured = env => Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY && env.BOT_WEBHOOK_SECRET);
async function equalSecret(given,expected) {
 if(typeof given!=='string'||given.length>1024)return false;
 const enc=new TextEncoder();
 const [a,b]=await Promise.all([crypto.subtle.digest('SHA-256',enc.encode(given)),crypto.subtle.digest('SHA-256',enc.encode(expected))]);
 const x=new Uint8Array(a),y=new Uint8Array(b);let diff=0;
 for(let i=0;i<x.length;i++)diff|=x[i]^y[i];
 return diff===0;
}
async function authorized(req,env) {
 const given=req.headers.get('Authorization') || '';
 if(given.length>1024) return false;
 const enc=new TextEncoder();
 const [a,b]=await Promise.all([crypto.subtle.digest('SHA-256',enc.encode(given)),crypto.subtle.digest('SHA-256',enc.encode('Bearer '+env.BOT_WEBHOOK_SECRET))]);
 const x=new Uint8Array(a),y=new Uint8Array(b);let diff=0;
 for(let i=0;i<x.length;i++) diff|=x[i]^y[i];
 return diff===0;
}
function validate(payload) {
 if(!payload || typeof payload!=='object' || !['schedule','status'].includes(payload.type) || !Array.isArray(payload.sessions) || payload.sessions.length<1 || payload.sessions.length>14) throw Error('Expected type schedule or status and 1–14 sessions');
 const seen=new Set();
 return payload.sessions.map(s=>{
  if(!s || typeof s!=='object') throw Error('Invalid session');
  if(typeof s.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s.date)||!Number.isFinite(Date.parse(s.date))||new Date(s.date).toISOString().slice(0,10)!==s.date) throw Error('Invalid date');
  if(typeof s.time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) throw Error('Invalid time; use Eastern HH:MM');
  if(!['Mincha','Mincha/Maariv'].includes(s.tefillah)) throw Error('Invalid tefillah');
  if(typeof s.updated_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(s.updated_at)||!Number.isFinite(Date.parse(s.updated_at))||Date.parse(s.updated_at)>Date.now()+300000) throw Error('Invalid updated_at');
  if(s.cancelled!==undefined && typeof s.cancelled!=='boolean') throw Error('Invalid cancelled');
  const key=s.date+'|'+s.tefillah;if(seen.has(key))throw Error('Duplicate session');seen.add(key);
  const row={shul_id:SHUL,service_date:s.date,service_time:s.time,tefillah:s.tefillah,source_updated_at:new Date(s.updated_at).toISOString(),cancelled:s.cancelled===true,received_at:new Date().toISOString()};
  for(const k of ['confirmed','maybe','declined','unanswered']){
   const v=s[k]??null;if(v!==null&&(!Number.isInteger(v)||v<0||v>10000))throw Error('Invalid '+k);row[k]=v;
  }
  if(payload.type==='status'&&!row.cancelled&&row.confirmed===null)throw Error('Status requires confirmed count');
  return row;
 });
}
async function db(env,params,method='GET',body,prefer,table='bot_minyan_updates') {
 const url=new URL('/rest/v1/'+table,env.SUPABASE_URL);
 for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
 const headers={'apikey':env.SUPABASE_SECRET_KEY,'Content-Type':'application/json'};
 if(prefer)headers.Prefer=prefer;
 const res=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 if(!res.ok) throw Error('Database request failed: '+res.status);
 return res.status===204||prefer?.includes('return=minimal')?null:await res.json();
}
const scheduleEvents=new Set(['mincha.week_time','mincha.time_changed']);
const toggleEvents=new Set(['mincha.cancelled','mincha.resumed']);
const countEvents=new Set(['mincha.rsvp','mincha.minyan_reached','mincha.final']);
function dateValue(value) {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)throw Error('Invalid date');
 // Bot runs Sunday–Thursday. Do not change Friday/Shabbos schedules.
 if([5,6].includes(new Date(value).getUTCDay()))throw Error('Unsupported minyan day');
 return value;
}
function timeValue(value) {
 if(value===null)return null;
 if(typeof value!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(value))throw Error('Invalid time');
 return value;
}
function countValue(value) {
 if(!Number.isInteger(value)||value<0||value>10000)throw Error('Invalid count');
 return value;
}
function normalizeEvent(p) {
 if(!p||typeof p!=='object'||typeof p.event!=='string')throw Error('Invalid event');
 if(p.event==='test')return {test:true};
 if(p.list!=='mincha'||(!scheduleEvents.has(p.event)&&!toggleEvents.has(p.event)&&!countEvents.has(p.event)))return null;
 if(typeof p.id!=='string'||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(p.id))throw Error('Invalid event id');
 if(typeof p.at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(p.at)||!Number.isFinite(Date.parse(p.at))||Date.parse(p.at)>Date.now()+300000)throw Error('Invalid event time');
 let days;
 if(scheduleEvents.has(p.event)){
  if(!Array.isArray(p.days)||p.days.length>5)throw Error('Invalid days');
  const seen=new Set();
  const week=dateValue(p.weekStart);if(new Date(week).getUTCDay()!==0)throw Error('Invalid week start');
  days=p.days.filter(d=>d?.date!==null).map(d=>{
   const date=dateValue(d.date);
   const delta=(Date.parse(date)-Date.parse(week))/86400000;
   if(seen.has(date)||delta<0||delta>4||typeof d.cancelled!=='boolean')throw Error('Invalid schedule day');
   seen.add(date);
   return {service_date:date,service_time:timeValue(d.time),cancelled:d.cancelled};
  });
 }else if(toggleEvents.has(p.event)){
  if(p.date===null)return null;
  days=[{service_date:dateValue(p.date),service_time:timeValue(p.time),cancelled:p.event==='mincha.cancelled'}];
 }else{
  if(p.date===null)return null;
  const c=p.counts;if(!c||typeof c!=='object')throw Error('Missing counts');
  const size=countValue(c.minyanSize);if(size<1||size>100)throw Error('Invalid minyan size');
  days=[{service_date:dateValue(p.date),service_time:timeValue(p.time),confirmed:countValue(c.coming),maybe:countValue(c.maybe),declined:countValue(c.no),unanswered:countValue(c.noReply),minyan_size:size}];
 }
 return {id:p.id,occurred_at:new Date(p.at).toISOString(),event:p.event,days};
}
async function minyanWebhook(request,env,url) {
 if(request.method!=='POST')return json({error:'POST required'},405);
 if(!configured(env))return json({error:'Not configured'},503);
 if(!await equalSecret(url.searchParams.get('key'),env.BOT_WEBHOOK_SECRET))return json({error:'Unauthorized'},401);
 if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return json({error:'JSON required'},415);
 let event;
 try{
  const reader=request.body.getReader();let size=0;const chunks=[];
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>32768){await reader.cancel();return json({error:'Payload too large'},413)}chunks.push(value)}
  const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length}
  if(env.BOT_SIGNING_SECRET){
   const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.BOT_SIGNING_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
   const signature=new Uint8Array(await crypto.subtle.sign('HMAC',key,bytes));
   const expected='sha256='+Array.from(signature,b=>b.toString(16).padStart(2,'0')).join('');
   if(!await equalSecret(request.headers.get('X-Minyan-Signature'),expected))return json({error:'Unauthorized'},401);
  }
  event=normalizeEvent(JSON.parse(new TextDecoder().decode(bytes)));
 }catch{return json({error:'Invalid event'},400)}
 try{
  if(event?.test)await db(env,{select:'id',limit:'1'},'GET',undefined,undefined,'bot_minyan_events');
  else if(event)await db(env,{on_conflict:'id'},'POST',event,'resolution=ignore-duplicates,return=minimal','bot_minyan_events');
  return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
 }catch{return json({error:'Database unavailable; retry same event'},503)}
}
export default {async fetch(request,env){
 const url=new URL(request.url);
 if(url.pathname==='/api/bot/minyan')return minyanWebhook(request,env,url);
 if(url.pathname==='/api/bot/test')return new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Minyan bot connection test</title><style>body{font:16px system-ui;background:#f4f7f6;color:#15323b;max-width:520px;margin:32px auto;padding:0 18px}h1{color:#004c54}input,button{box-sizing:border-box;width:100%;font:inherit;padding:14px;border-radius:9px;margin:8px 0;border:1px solid #aabbbb}button{background:#004c54;color:white;border:0;font-weight:600}button:disabled{opacity:.55}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:white;padding:16px;border-radius:9px}</style></head><body><h1>Making a Minyan</h1><h2>Bot connection test</h2><p>This sends a dry-run request to our webhook and checks database connectivity. Choose a read-only check or an isolated write test. Test rows are excluded from the public app.</p><form id=\"test\" autocomplete=\"off\"><label for=\"key\">Bot webhook secret (not the Supabase key)</label><input id=\"key\" type=\"password\" autocomplete=\"off\" autocapitalize=\"none\" spellcheck=\"false\" required><button id=\"run\" type=\"submit\">Test connection</button><button type=\"submit\" id=\"write\">Test database writes</button></form><pre id=\"result\" role=\"status\" aria-live=\"polite\">Ready to test.</pre><script>document.getElementById('test').addEventListener('submit',async e=>{e.preventDefault();const input=document.getElementById('key'),button=document.getElementById('run'),result=document.getElementById('result');const write=e.submitter?.id==='write';const key=input.value;input.value='';button.disabled=true;result.textContent='Testing…';try{const now=new Date();const date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);const p=Object.fromEntries(date.map(x=>[x.type,x.value]));const response=await fetch('/api/bot/webhook',{method:'POST',headers:{'Authorization':'Bearer '+key,'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify({type:'status',dry_run:!write,write_test:write,sessions:[{date:p.year+'-'+p.month+'-'+p.day,time:'16:20',tefillah:'Mincha/Maariv',updated_at:now.toISOString(),confirmed:8,maybe:1,declined:0,unanswered:2}]})});const data=await response.json();result.textContent=(response.ok&&data.ok&&data.dry_run&&data.written===0?'SUCCESS — authentication and database read verified. No records written.':response.ok&&data.write_test?'SUCCESS — database insert and update verified. '+(data.cleaned?'Test row deleted.':'Test row isolated; cleanup needed.'):'Test failed (HTTP '+response.status+').')+'\\n'+JSON.stringify(data,null,2)}catch(err){result.textContent='Connection failed. Please retry.'}finally{button.disabled=false}});</script></body></html>",{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"}});
 if(url.pathname==='/api/bot/schedule'){
 if(request.method!=='GET')return json({error:'GET required'},405);
 if(!configured(env))return json({error:'Not configured'},503);
 const now=new Date(),parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(p=>[p.type,p.value]));
 const today=parts.year+'-'+parts.month+'-'+parts.day;
 try{
 const sessions=await db(env,{select:'*',service_date:'gte.'+today,order:'service_date.asc',limit:'30'},'GET',undefined,undefined,'bot_minyan_live');
 return json({ok:true,sessions});
 }catch{return json({error:'Schedule unavailable'},502)}
 }
 if(url.pathname==='/api/bot/health')return json({ok:true,configured:configured(env)});
 if(url.pathname!=='/api/bot/webhook')return env.ASSETS.fetch(request);
 if(request.method!=='POST')return json({error:'POST required'},405);
 if(!configured(env))return json({error:'Not configured'},503);
 if(!await authorized(request,env))return json({error:'Unauthorized'},401);
 if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return json({error:'JSON required'},415);
 let payload,rows;
 try{
  const reader=request.body.getReader();let size=0;const chunks=[];while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>32768){await reader.cancel();return json({error:'Payload too large'},413)}chunks.push(value)}
  const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length}payload=JSON.parse(new TextDecoder().decode(bytes));rows=validate(payload);
 }catch(e){return json({error:'Invalid payload',detail:e instanceof SyntaxError?'Invalid JSON':e.message},400)}
 try{
  if(payload.dry_run===true){await db(env,{select:'shul_id',limit:'1'});return json({ok:true,dry_run:true,validated:rows.length,written:0})}
  if(payload.write_test===true){
   // Use a distinct synthetic shul identifier; never publish test data.
   const test={...rows[0],shul_id:'__bot_test__'+crypto.randomUUID()};
   const result=await db(env,{},'POST',test,'return=representation');
   if(result?.length!==1)throw Error('Test insert failed');
   const filters={shul_id:'eq.'+test.shul_id,service_date:'eq.'+test.service_date,tefillah:'eq.'+test.tefillah};
   const patched=await db(env,filters,'PATCH',{confirmed:9},'return=representation');
   if(patched?.[0]?.confirmed!==9)throw Error('Test update failed');
   // service_role may lack DELETE on this table. Report cleanup separately.
   let cleaned=false;try{const removed=await db(env,filters,'DELETE',undefined,'return=representation');cleaned=removed?.length===1}catch{}
   return json({ok:true,write_test:true,inserted:1,updated:1,cleaned,test_id:cleaned?undefined:test.shul_id});
  }
  let applied=0;
  for(const row of rows){
   const inserted=await db(env,{on_conflict:'shul_id,service_date,tefillah'},'POST',row,'resolution=ignore-duplicates,return=representation');
   if(inserted?.length){applied++;continue}
   const filters={shul_id:'eq.'+SHUL,service_date:'eq.'+row.service_date,tefillah:'eq.'+row.tefillah,source_updated_at:'lt.'+row.source_updated_at};
   const updated=await db(env,filters,'PATCH',row,'return=representation');if(updated?.length)applied++;
  }
  return json({ok:true,applied,ignored:rows.length-applied});
 }catch(e){console.error('Bot database operation failed');return json({error:'Database unavailable; retry same payload'},502)}
}};