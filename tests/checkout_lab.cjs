// Isolated loopback application. No test payment routes or credentials in server.js.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {randomUUID,createHmac} = require('node:crypto');

async function start(port = 0) {
  if (process.env.NODE_ENV === 'production') throw Error('Local checkout lab only');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ar-checkout-'));
  const data = path.join(folder,'data');
  fs.mkdirSync(data);
  for (const file of ['lib','server.js','checkout.html','order-success.html','admin.html','pages/track-order.html',
      'assets/js','assets/css','assets/ar-logo.png','assets/photo-pending.svg']) {
    if (fs.existsSync(file)) fs.cpSync(file,path.join(folder,file),{recursive:true});
  }
  for (const key in process.env) {
    if (/SUPABASE|REDIS|DATABASE|RDS_|^PG|BREVO|SMTP|RESEND|TWILIO|CASHFREE|RAZORPAY|ADMIN_|SECRET|DELHIVERY|SYNTHETIC|TURNSTILE|COD_|GEMINI|AWS|WEBHOOK|PAYMENT|^APP_/.test(key)) delete process.env[key];
  }
  const admin = randomUUID(), secret = randomUUID();
  Object.assign(process.env,{NODE_PATH:path.resolve('node_modules'),NODE_ENV:'test',ALLOW_JSON_FALLBACK:'true',
    ADMIN_SECRET_KEY:admin,AUTH_SESSION_SECRET:randomUUID(),CASHFREE_APP_ID:randomUUID(),
    CASHFREE_SECRET_KEY:secret,CASHFREE_ENV:'sandbox',DELHIVERY_API_TOKEN:randomUUID(),
    DELHIVERY_ENV:'staging',BREVO_API_KEY:randomUUID(),TAX_RATE_PERCENT:'0',COD_FEE_PAISE:'0'});
  require('module').Module._initPaths();
  const put = (name,value)=>fs.writeFileSync(path.join(data,name+'.json'),JSON.stringify(value));
  const read = name=>JSON.parse(fs.readFileSync(path.join(data,name+'.json'),'utf8'));
  const item = {id:17,handle:'trial-shirt',title:'Trial shirt',variantId:21,size:'M',price:890,quantity:1};
  const customer = {name:'Local buyer',email:'buyer@example.invalid',phone:'9000000000',address:'Unit 1',city:'Delhi',state:'Delhi',pincode:'110001'};
  put('products',{products:[{id:item.id,title:item.title,handle:item.handle,price:890,
    images:[{src:'/assets/photo-pending.svg'}],variants:[{id:21,title:'M',price:890,inventory_quantity:12},{id:22,title:'L',price:890,inventory_quantity:5}]}]});
  for (const name of ['orders','customers','reviews','subscribers','collections']) put(name,[]);
  put('settings',{shippingThreshold:1999});
  put('discounts',[{code:'TRIAL10',type:'percentage',value:10,isActive:true}]);

  const nativeFetch = global.fetch;
  const gateway = new Map(), mail = [], shipments = [];
  let root;
  global.fetch = async (url,init={})=>{
    const target = new URL(url);
    if (target.origin === root) return nativeFetch(url,init);
    const route = target.pathname;
    if (target.hostname === 'sandbox.cashfree.com') {
      if (route === '/pg/orders') {
        const order = JSON.parse(init.body);
        const id = order.order_id;
        const session = randomUUID();
        gateway.set(id,{order,session,attempts:[]});
        return Response.json({cf_order_id:'cf-'+id,payment_session_id:session});
      }
      const id = route.split('/')[3];
      if (gateway.has(id) && route === '/pg/orders/'+id) {
        const state=gateway.get(id);
        return Response.json({...state.order,payment_session_id:state.session,order_status:state.status || 'ACTIVE'});
      }
      if (route.endsWith('/payments') && gateway.has(id)) return Response.json(gateway.get(id).attempts);
    }
    if (target.hostname === 'api.brevo.com') {
      mail.push(JSON.parse(init.body));
      return Response.json({messageId:randomUUID()},{status:201});
    }
    if (target.hostname.endsWith('.delhivery.com')) {
      if (route.includes('pin-codes')) return Response.json({delivery_codes:[{postal_code:{cod:'Y',pre_paid:'Y',pickup:'Y'}}]});
      if (route === '/api/cmu/create.json') {
        const parcel = JSON.parse(new URLSearchParams(init.body).get('data')).shipments[0];
        const waybill = 'TEST-'+String(shipments.length+1).padStart(6,'0');
        shipments.push({...parcel,waybill});
        return Response.json({success:true,packages:[{status:'Success',waybill,refnum:parcel.order}]});
      }
      if (route.includes('packages/json')) return Response.json({ShipmentData:[{Shipment:{AWB:target.searchParams.get('waybill'),
        Status:{Status:'In Transit',StatusType:'UD',StatusLocation:'Delhi',StatusDateTime:new Date().toISOString()}}}]});
      if (route.includes('packing_slip')) return Response.json({packages:[]});
      if (route === '/api/p/edit') return Response.json({status:true});
    }
    throw Error('External request disabled in checkout lab');
  };
  const paymentFor = id=>({order_id:id,cf_payment_id:'pay-'+id,payment_currency:'INR',
    payment_status:'SUCCESS',payment_amount:gateway.get(id).order.order_amount});
  const notify = async (id,payment=paymentFor(id))=>{
    const timestamp = String(Date.now());
    const body = JSON.stringify({type:'PAYMENT_SUCCESS_WEBHOOK',data:{order:{order_id:id},payment}});
    const signature = createHmac('sha256',secret).update(timestamp+body).digest('base64');
    return nativeFetch(root+'/api/webhooks/cashfree',{method:'POST',body,
      headers:{'Content-Type':'application/json','x-webhook-signature':signature,'x-webhook-timestamp':timestamp}});
  };
  const replace = (name,from,to)=>{
    const file = path.join(folder,name);
    const html = fs.readFileSync(file,'utf8');
    if (!html.includes(from)) throw Error('Missing preview hook in '+name);
    fs.writeFileSync(file,html.replace(from,()=>to));
  };
  replace('admin.html','<h2 style="margin:0;font-size:1.4rem;">ORDER BILL',
    '<p>SIMULATION · NO PAYMENT TAKEN</p><h2 style="margin:0;font-size:1.4rem;">ORDER BILL');
  replace('checkout.html','https://sdk.cashfree.com/js/v3/cashfree.js','/__lab/sdk.js');
  replace('checkout.html','</body>',`<script>
    document.addEventListener('DOMContentLoaded',()=>{
      for(const [k,v] of Object.entries(${JSON.stringify(customer)}))document.getElementById('chk-'+k).value=v;
    });
    </script></body>`);
  for (const name of ['checkout.html','order-success.html','admin.html','pages/track-order.html']) {
    replace(name,'</body>',`<a href="/" style="position:fixed;left:8px;bottom:6px;color:white;background:#292016;padding:7px 12px;font:12px sans-serif;z-index:2147483647">Local test · No real orders</a></body>`);
  }
  const app = require(path.join(folder,'server.js'));
  const server = http.createServer(async(req,res)=>{
    if (req.headers.host !== new URL(root).host || (req.headers.origin && req.headers.origin !== root)) {
      res.writeHead(403);return res.end();
    }
    if (req.url === '/') {
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.setHeader('Cache-Control','no-store');
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>ALLEYRICH · Order test</title>
      <style>body{margin:12vh auto;width:min(86%,540px);font:16px/1.6 system-ui;color:#171717}h1{letter-spacing:.19em;font:2em Georgia}a{color:inherit}button{display:block;padding:15px 22px;border:0;background:#151515;color:white;font:inherit;cursor:pointer;margin:1.4em 0}</style>
      <h1>ALLEYRICH</h1><h2>Local order test</h2>
      Use the sample details. Payments, emails and courier actions stay in this temporary store.
      <button onclick="start()">Start a test checkout</button>
      <a href="/admin.html" onclick="sessionStorage.setItem('allyrich_admin_token','${admin}')">Open test admin</a>
      <p>${mail.length} confirmation emails captured · ${shipments.length} test bookings</p>
      <script>function start(){localStorage.setItem('alleyrich_cart',JSON.stringify([${JSON.stringify(item)}]));location.href='/checkout'}</script>`);
    }
    if (req.url === '/__lab/sdk.js') {
      res.setHeader('Content-Type','application/javascript');
      return res.end(`window.Cashfree=({mode})=>({checkout:async({paymentSessionId})=>{
        if(mode!=='sandbox')throw Error('Expected sandbox mode');
        if(!confirm('Simulate successful payment? Cancel to test a closed payment window.'))return {error:{message:'Test payment cancelled.'}};
        const res=await fetch('/__lab/pay',{method:'POST',body:paymentSessionId});
        if(!res.ok)throw Error('Test session unavailable');
        return {paymentDetails:{paymentMessage:'Simulated'}};
      }});`);
    }
    if (req.url === '/__lab/pay' && req.method === 'POST') {
      let token = '';
      for await (const chunk of req) {token+=chunk; if(token.length>100)break;}
      const found = [...gateway].find(([,entry])=>entry.session===token);
      if (!found) {res.writeHead(404);return res.end();}
      found[1].attempts = [paymentFor(found[0])];
      return res.end('ok');
    }
    return app(req,res);
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  root = 'http://127.0.0.1:'+server.address().port;
  process.env.APP_ORIGIN = root;
  const close = ()=>{
    server.close(); server.closeAllConnections(); global.fetch = nativeFetch;
    fs.rmSync(folder,{recursive:true,force:true,maxRetries:3});
  };
  return {root,admin,customer,item,read,put,mail,gateway,shipments,paymentFor,notify,close,folder};
}
module.exports = {start};
if (require.main === module) start(Number(process.argv[2] || 3002)).then(({root,close})=>{
  console.log('Isolated checkout, test data only:',root);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{close();process.exit(0);});
}).catch(err=>{console.error(err);process.exitCode=1;});
