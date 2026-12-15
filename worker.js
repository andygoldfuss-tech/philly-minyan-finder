export default {
 async fetch(request, env) {
   const url = new URL(request.url);
   if (url.pathname === '/api/bot/health') {
     return Response.json({ok:true, configured: Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY && env.BOT_WEBHOOK_SECRET)}, {headers:{'Cache-Control':'no-store'}});
   }
   if (url.pathname === '/api/bot/webhook') {
     return Response.json({error:'Webhook not enabled yet'}, {status:503});
   }
   return env.ASSETS.fetch(request);
 }
};