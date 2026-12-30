'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const otp=require('../lib/totp');
const run=require('./checkout_recovery.cjs');

run(async ({lab,db,api,place,edit,orderPath,staff,online,cod,stock,tee,line})=>{
  const {gateway,paymentFor,notify}=lab;
  const key=randomUUID();
  const a=(await place(online,key)).order;
  await place({...online,paymentMethod:cod.paymentMethod},randomUUID(),409);
  assert.equal(await stock(tee),4);
  gateway.get(a.id).status='EXPIRED';
  const expired=await place(online,key,409);
  assert.equal(expired.restartCheckout,true);
  assert.equal(await stock(tee),5);

  const k=randomUUID();
  const b=(await place(online,k)).order;
  const state=gateway.get(b.id);
  state.status='PAID';
  state.attempts=[paymentFor(b.id),{...paymentFor(b.id),cf_payment_id:'other-receipt'}];
  const paid=(await place(online,k,200)).order;
  assert.equal(paid.paymentStatus,'Paid');
  assert.ok(!paid.paymentSessionId);
  assert.equal((await db.orders.getById(b.id)).paymentReviews.length,1);
  await api(orderPath(b.id)+'/delhivery-awb',{},409);
  assert.equal((await db.payments.getByOrderId(b.id)).length,1);
  console.log('PASS alternate checkout, expired sessions, delayed callbacks and multiple receipts');

  const send=global.fetch;
  global.fetch=async(url,options)=>{
    if (String(url).endsWith('/pg/orders')) throw Error('Transport failure');
    if (String(url).includes('/pg/orders/')) return Response.json({},{status:404});
    return send(url,options);
  };
  const missing=await place(online,randomUUID(),503);
  const id=missing.orderId;
  await db.query("UPDATE orders SET created_at=NOW()-INTERVAL '2 hours' WHERE id=$1",[id]);
  await api('admin/reconciliation/run',{maxAgeMinutes:30});
  assert.ok((await db.orders.getById(id)).missingPaymentAt);
  const resolve=orderPath(id)+'/resolve-missing-payment';
  const proof={reference:'sandbox-proof'};
  await api(resolve,proof,409);
  await db.query("UPDATE orders SET raw_data=raw_data||$1::jsonb WHERE id=$2",
    [JSON.stringify({missingPaymentAt:new Date(Date.now()-3600000).toISOString()}),id]);
  await api(resolve,proof,403);
  const reauth=()=>({...staff,'x-admin-totp':otp.generateTotp(process.env.ADMIN_2FA_SECRET)});
  await api(resolve,proof,200,reauth());
  await api(resolve,proof,409);
  assert.equal(await stock(tee),4);
  assert.equal((await db.orders.getById(id)).paymentResolution.reference,proof.reference);
  global.fetch=send;
  console.log('PASS unconfirmed reservation held until repeat checks and staff verification');

  const c=(await place(online)).order;
  global.fetch=async(url,options)=>String(url).includes('api.brevo.com') ?
    Response.json({message:'temporary'},{status:503}) : send(url,options);
  const get=db.orders.getAll;
  let release,ready;
  const started=new Promise(r=>ready=r);
  db.orders.getAll=async()=>{db.orders.getAll=get;const rows=await get();ready();await new Promise(r=>release=r);return rows;};
  const pending=api('admin/orders');
  await started;
  try {await notify(c.id);} finally {release();}
  await pending;
  assert.equal((await api('admin/orders')).orders.find(row=>row.id===c.id).paymentStatus,'Paid');
  for(let i=0;i<50;i++){
    const job=(await db.query('SELECT * FROM order_receipts WHERE order_id=$1',[c.id])).rows[0];
    if (job.attempts===1 && !job.claim) break;
    await wait(25);
  }
  global.fetch=send;
  const retry=orderPath(c.id)+'/retry-receipt';
  await api(retry,{});
  await api(retry,{},409);
  assert.equal(lab.mail.filter(m=>m.subject.includes(c.id)).length,1);
  console.log('PASS in-flight order reads and failed confirmation recovery');

  const d=(await place(cod)).order;
  await edit(d.id,{customer:{phone:'',address:''}},400);
  const waybill=(await api(orderPath(d.id)+'/delhivery-awb',{})).awb;
  global.fetch=async(url,options)=>String(url).includes('/api/p/edit') ?
    Response.json({success:false,remark:'Cancellation rejected: already delivered'},{status:400}):send(url,options);
  await api(orderPath(d.id)+'/delhivery-cancel',{},502);
  global.fetch=send;
  await api(orderPath(d.id)+'/delhivery-status');
  await edit(d.id,{orderStatus:'Delivered',trackingNumber:waybill});
  process.env.ADMIN_2FA_SECRET=otp.generateBase32Secret();
  await api(orderPath(d.id),{paymentStatus:'Paid'},200,reauth(),'PUT');
  assert.ok((await db.orders.getById(d.id)).paidAt);
  assert.equal((await api('orders/track?id='+d.id)).order.estimatedDelivery,null);

  const bagReference=randomUUID();
  const e=(await place({...cod,bagReference})).order;
  await place({...cod,bagReference},randomUUID(),409);
  await edit(e.id,{orderStatus:'Shipped',trackingNumber:'LOCAL-01'});
  const track=(await api('orders/track?id='+e.id)).order;
  assert.equal(track.trackingUrl,'');
  assert.equal(track.delhiveryWaybill,'');
  console.log('PASS rejected courier cancellation, COD collection and tracking');

  const productUrl='admin/products/'+tee.id;
  const latest=(await api(productUrl,{title:'Fresh',tags:'Drop',images:[{src:'/assets/uploads/front.webp'}]},200,staff,'PUT')).product;
  await api(productUrl,{expectedUpdatedAt:tee.updated_at,title:'Old'},409,staff,'PUT');
  await api(productUrl,{expectedUpdatedAt:latest.updated_at,fit:'Relaxed'},200,staff,'PUT');
  const signup=await api('auth/signup',{...lab.customer,email:'bag@example.invalid',password:randomUUID()+'Zz1!'},201,{});
  const auth={Authorization:'Bearer '+signup.token};
  const initial=[line(tee)],newer=[line(tee,1)];
  await api('cart/sync',{cart:[{...line(tee),quantity:2},line(tee,1)]},400,auth);
  await api('cart/sync',{cart:newer},200,auth);
  await api('cart/sync',{cart:[],expectedCart:initial},409,auth);
  assert.deepEqual((await api('cart',null,200,auth)).cart,newer);
  await api('cart/sync',{cart:[],expectedCart:newer},200,auth);
  await api('admin/discounts',{code:'SHIPONLY',type:'shipping',value:0,usageLimit:1},201);
  const q=await api('checkout/calculate',{items:[{...line(tee,1),quantity:2}],couponCode:'SHIPONLY'});
  assert.equal(q.coupon,null);
  console.log('PASS versioned product edit, mixed sizes, safe bag clear and no wasted shipping discount');
}).catch(err=>{console.error(err);process.exitCode=1;});
