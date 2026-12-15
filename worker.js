const SHUL = 'chabad-penn-wynne';
const json = (body, status=200) => Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const configured = env => Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY && env.BOT_WEBHOOK_SECRET);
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
async function db(env,params,method='GET',body,prefer) {
 const url=new URL('/rest/v1/bot_minyan_updates',env.SUPABASE_URL);
 for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
 const headers={'apikey':env.SUPABASE_SECRET_KEY,'Content-Type':'application/json'};
 if(prefer)headers.Prefer=prefer;
 const res=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 if(!res.ok) throw Error('Database request failed: '+res.status);
 return res.status===204?null:await res.json();
}
export default {async fetch(request,env){
 const url=new URL(request.url);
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