// Uses an ephemeral local store and never touches customer data.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ar-fulfillment-'));
const data = path.join(folder,'data');
fs.mkdirSync(data);
fs.mkdirSync(path.join(folder,'assets','js'),{recursive:true});
for (const file of ['lib','server.js','index.html','collections.html','assets/js/catalog-match.js']) fs.cpSync(file,path.join(folder,file),{recursive:true});
fs.writeFileSync(path.join(data,'products.json'),JSON.stringify({products:[{id:17,title:'Test item',handle:'item',price:890,variants:[{id:21,title:'XS',price:890,inventory_quantity:2}]}]}));
fs.writeFileSync(path.join(data,'reviews.json'),'[]');
for (const key of Object.keys(process.env)) {
  if (/SUPABASE|REDIS|DATABASE|RDS_|^PG|BREVO|SMTP|RESEND|TWILIO|CASHFREE|RAZORPAY|ADMIN_|SECRET|DELHIVERY|SYNTHETIC|TURNSTILE|COD_|GEMINI|AWS/.test(key)) delete process.env[key];
}
const admin = randomUUID();
Object.assign(process.env,{NODE_PATH:path.resolve('node_modules'),NODE_ENV:'test',ALLOW_JSON_FALLBACK:'true',
  ADMIN_SECRET_KEY:admin,AUTH_SESSION_SECRET:randomUUID()});
require('module').Module._initPaths();
const file = path.join(data,'orders.json');
const order = {
  id:'AR-1',orderStatus:'Processing',paymentMethod:'Cash on Delivery (COD)',paymentStatus:'Pending COD',
  total:1599,createdAt:new Date().toISOString(),items:[{title:'Jacket',size:'L',quantity:1}],
  customer:{name:'Test',address:'Unit 1',city:'Delhi',state:'Delhi',pincode:'110001',phone:'9000000000'}
};
const awb = '140929991234';
fs.writeFileSync(file,JSON.stringify([order,
  {...order,id:'AR-2',paymentMethod:'Online',paymentStatus:'Pending'},
  {...order,id:'AR-3',orderStatus:'Delivered',trackingNumber:'1000'},
  {...order,id:'AR-4',customer:{...order.customer,phone:''}}
]));
const saved = () => JSON.parse(fs.readFileSync(file))[0];
process.env.DELHIVERY_API_TOKEN = 'offline-fixture';
process.env.DELHIVERY_ENV = 'staging';
const send = global.fetch;
let reply, sent, requests = 0, endpoint;
global.fetch = async (url,init) => {
  const target = new URL(url);
  if (target.hostname === '127.0.0.1') return send(url,init);
  if(target.pathname.includes('pin-codes')) return Response.json({delivery_codes:[{postal_code:{cod:'Y',pre_paid:'Y'}}]});
  requests++;
  endpoint = target.pathname + target.search;
  sent = init.body;
  if (reply instanceof Error) throw reply;
  return Response.json(await reply);
};
const server = require(path.join(folder,'server.js')).server;
server.listen(0,'127.0.0.1',async()=>{
  try {
    const root = 'http://127.0.0.1:'+server.address().port;
    async function call(url,method='GET',body,token,expected=200) {
      const headers = {'Content-Type':'application/json'};
      if (token) headers.Authorization = 'Bearer '+token;
      const res = await fetch(root+url,{method,headers,body:body ? JSON.stringify(body) : undefined});
      assert.equal(res.status,expected,method+' '+url+' got '+res.status+' expected '+expected);
      if (expected>=400) return;
      if (res.headers.get('content-type')==='image/jpeg') return Buffer.from(await res.arrayBuffer());
      return res.json();
    }
    const route = id => '/api/admin/orders/'+id+'/delhivery-';
    const book = (status=200,id='AR-1') => call(route(id)+'awb','POST',{},admin,status);
    const cancel = (status=200,id='AR-1') => call(route(id)+'cancel','POST',{},admin,status);
    const scan = (status=200,token=admin) => call(route('AR-1')+'status','GET',null,token,status);
    const track = (query,status=200) => call('/api/orders/track?id='+query,'GET',null,null,status);
    await scan(401,null);
    await scan(409);
    await cancel(409);
    await book(409,'AR-2');
    await cancel(409,'AR-3');
    await book(422,'AR-4');
    await book(404,'missing');
    assert.equal(requests,0);
    reply = {success:false,packages:[]};
    await book(502);
    assert.deepEqual(saved(),order);
    assert.equal(endpoint,'/api/cmu/create.json');
    const parcel = JSON.parse(new URLSearchParams(sent).get('data')).shipments[0];
    assert.equal(parcel.payment_mode,'COD');
    assert.equal(parcel.cod_amount,1599);
    assert.equal(parcel.pin,'110001');
    assert.equal(parcel.order,order.id);
    console.log('PASS dispatch eligibility, COD amount and rejected manifest');

    let release;
    reply = new Promise(resolve=>{release=resolve;});
    const first = book();
    for (let n=0;n<100 && requests<2;n++) await new Promise(resolve=>setTimeout(resolve,10));
    try {
      assert.equal(requests,2);
      await book(409);
    } finally {
      release({success:true,packages:[{status:'Success',waybill:awb}]});
    }
    assert.equal((await first).awb,awb);
    assert.equal((await book()).idempotent,true);
    assert.equal(requests,2);
    assert.equal(saved().orderStatus,'Shipped');
    assert.equal((await track(awb)).order.id,order.id);
    await call('/api/admin/orders/AR-1','DELETE',null,admin,409);
    await call('/api/admin/orders/AR-1','PUT',{orderStatus:'Cancelled'},admin,409);
    console.log('PASS concurrent booking, replay and active shipment protection');

    const snapshot = saved();
    const Status = {Status:'In Transit',StatusType:'UD',StatusLocation:'Delhi',StatusDateTime:'2026-01-01T12:00:00'};
    reply = {ShipmentData:[{Shipment:{AWB:'other',Status}}]};
    await scan(502);
    reply.ShipmentData.push({Shipment:{AWB:awb,Status,Consignee:'Private'}});
    const result = await scan();
    assert.equal(endpoint,'/api/v1/packages/json/?waybill='+awb);
    assert.equal(result.tracking.status,'In Transit');
    assert.equal(result.tracking.location,'Delhi');
    assert.ok(!JSON.stringify(result).includes('Private'));
    assert.deepEqual(saved(),snapshot);
    console.log('PASS read-only carrier monitoring with exact AWB match');

    for (reply of [{status:false},{},{status:true,rmk:'failed'},{status:true,rmk:'Cannot cancel shipment'},new Error('Timeout')]) {
      await cancel(502);
      assert.equal(endpoint,'/api/p/edit');
      assert.equal(JSON.parse(sent).waybill,awb);
      assert.deepEqual(saved(),snapshot);
    }
    reply = {status:true};
    const updated = (await cancel()).order;
    assert.equal(updated.orderStatus,'Processing');
    assert.equal(updated.lastCancelledShipment.awb,awb);
    for (const key of ['awb','trackingNumber','delhiveryWaybill','shippingLabelUrl','shippingDetails','trackingUrl']) assert.ok(!saved()[key]);
    await track(awb,404);
    assert.equal((await track('AR-1')).order.orderStatus,'Processing');
    await cancel(409);
    console.log('PASS rejected, ambiguous, timed out and confirmed cancellation with cache refresh');

    const manual = {items:[{id:17,variantId:21,size:'XS',quantity:1}],paymentMethod:'Cash on Delivery',
      customer:{...order.customer,email:'buyer@example.invalid'}};
    const create = (payload,status) => call('/api/admin/orders','POST',payload,admin,status);
    const quote = await call('/api/checkout/calculate','POST',manual);
    await create({...manual,paymentMethod:'Credit / Debit Card',paymentStatus:'Paid'},400);
    await create({...manual,total:1},409);
    await create({...manual,customer:{...manual.customer,state:''}},400);
    const created = (await create({...manual,total:quote.total},201)).order;
    assert.equal(created.customer.state,'Delhi');
    assert.equal(created.items[0].size,'XS');
    assert.equal(created.paymentStatus,'Pending COD');
    assert.equal(created.total,quote.total);
    console.log('PASS manual orders preserve the quoted amount, state and catalog size');

    // Drive the real PostgreSQL adapter against an isolated transaction fixture.
    const db = require(path.join(folder,'lib/db.js'));
    let row = {id:'AR-5',payment_status:'Paid',raw_data:{...order,id:'AR-5'},total:1599,fulfillment_status:'Processing'};
    let failSave = true;
    const statements = [];
    db.isConfigured = true;
    db.runInTransaction = async fn => fn({query:async (sql,args)=>{
      statements.push(sql);
      if (sql.startsWith('SELECT')) return {rows:[row]};
      if (failSave) throw Error('Simulated write failure');
      row = {...row,awb:args[0],fulfillment_status:args[1],raw_data:{...row.raw_data,...JSON.parse(args[2])}};
      return {rowCount:1};
    }});
    try {
      reply = {success:true,packages:[{status:'Success',waybill:awb}]};
      const failure = await fetch(root+route('AR-5')+'awb',{method:'POST',headers:{Authorization:'Bearer '+admin}});
      assert.equal(failure.status,502);
      assert.match((await failure.json()).message,new RegExp(awb));
      assert.equal(row.fulfillment_status,'Processing');
      failSave = false;
      const beforeRecovery=requests;
      await book(200,'AR-5');
      assert.equal(requests,beforeRecovery,'Recover the accepted waybill without another booking');
      const prepaid = JSON.parse(new URLSearchParams(sent).get('data')).shipments[0];
      assert.equal(prepaid.payment_mode,'Prepaid');
      assert.equal(prepaid.cod_amount,0);
      assert.equal(row.awb,awb);
      reply = {status:true};
      await cancel(200,'AR-5');
      assert.equal(row.awb,'');
      assert.equal(row.raw_data.delhiveryWaybill,'');
      assert.equal(row.fulfillment_status,'Processing');
      assert.match(statements[0],/FOR UPDATE/);
      console.log('PASS transaction locking, clear-on-reload and carrier reconciliation warning');
    } finally { db.isConfigured = false; }

    const supa = require(path.join(folder,'lib/supabase.js'));
    const from = supa.from;
    let mirror = {order_no:'AR-6',updated_at:order.createdAt,status:'processing',total_paise:159900,
      payment_method:order.paymentMethod,shipping_address:{...order.customer,items:order.items,paymentStatus:'Pending COD'}};
    supa.isConfigured = true;
    supa.from = () => ({
      filters:{},select(){return this;},eq(k,v){this.filters[k]=v;return this;},
      async execute(){return [mirror];},
      async update(patch){
        assert.equal(this.filters.order_no,mirror.order_no);
        assert.equal(this.filters.updated_at,mirror.updated_at);
        mirror={...mirror,...patch};
        return [mirror];
      }
    });
    try {
      reply = {success:true,packages:[{status:'Success',waybill:awb}]};
      await book(200,'AR-6');
      assert.equal(mirror.delhivery_waybill,awb);
      assert.equal((await book(200,'AR-6')).order.paymentStatus,'Pending COD');
      reply = {status:true};
      await cancel(200,'AR-6');
      assert.equal(mirror.delhivery_waybill,null);
      assert.equal(mirror.shipping_address.lastCancelledShipment.awb,awb);
      assert.deepEqual(mirror.shipping_address.items,order.items);
      console.log('PASS Supabase shipment fields, pending COD and order contents on reload');
    } finally { supa.from=from; supa.isConfigured=false; }
  } catch (err) {
    console.error(err);
    process.exitCode=1;
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(folder,{recursive:true,force:true});
  }
});
