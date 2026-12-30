'use strict';
const assert=require('node:assert/strict');
const run=require('./checkout_recovery.cjs');

run(async ({lab,api,db,orderPath,staff,place,online,cod,edit,hat,stock,tee,line})=>{
  const {notify,gateway,paymentFor,shipments}=lab;
  const book=(id,status=200)=>api(orderPath(id)+'/delhivery-awb',{},status);
  const quote=()=>api('checkout/calculate',{...cod,includeOffers:true,code:'WELCOME'});
  const promo=(code,value,status=201)=>api('admin/discounts',{code,type:'fixed',value},status);
  await promo('TINY',0.001,400);
  const offer=await promo('WELCOME',120);
  assert.equal((await quote()).offers[0].discount,120);
  const url='admin/discounts/'+offer.discount.id;
  const upsert=db.coupons.upsert;
  try {
    db.coupons.upsert=async()=>{throw Error('Offline fixture')};
    await api(url,{isActive:false},500,staff,'PUT');
    assert.equal(lab.read('discounts').find(d=>d.code==='WELCOME').isActive,true);
  } finally {db.coupons.upsert=upsert;}
  await api(url,{isActive:false},200,staff,'PUT');
  assert.equal((await quote()).offers.length,0);
  await api(url,{isActive:true},200,staff,'PUT');
  await api('admin/products',{title:'Invalid',price:77.77,compare_at_price:77},400);
  const {product}=await api('admin/products',{title:'Photo roles',price:500,hoverImage:'',
    images:[{src:'/assets/uploads/front.webp'},{src:'/assets/uploads/side.webp'}]},201);
  assert.deepEqual(product.images.map(i=>i.position),[1,3]);
  console.log('PASS offers, failed update, media roles and comparison prices');

  const a=(await place(online)).order;
  const history=gateway.get(a.id);
  history.attempts=[paymentFor(a.id),{...paymentFor(a.id),cf_payment_id:'other'}];
  await notify(a.id);
  await book(a.id,409);
  assert.equal(shipments.length,0);
  assert.equal((await db.orders.getById(a.id)).paymentReview.reference,'other');
  assert.equal((await quote()).coupon,null);

  const b=(await place({...online,items:[line(tee,1)]})).order;
  const bad={...paymentFor(b.id),payment_amount:b.total-1};
  gateway.get(b.id).attempts=[bad];
  assert.equal((await notify(b.id,bad)).status,400);
  assert.equal((await notify(b.id,bad)).status,400);
  const hold=await db.orders.getById(b.id);
  assert.equal(hold.paymentStatus,'Pending');
  assert.equal(hold.paymentReviews.length,1);
  gateway.get(b.id).attempts=[paymentFor(b.id)];
  await api(orderPath(b.id)+'/cashfree-verify',{});
  const native=global.fetch;
  try {
    global.fetch=(url,options)=>String(url).endsWith('/payments')?Promise.reject(Error('offline')):native(url,options);
    const check=await api('checkout/verify-payment',{orderId:b.id,checkoutToken:b.checkoutToken},200,{});
    assert.equal(check.order.paymentStatus,'Paid');
    await book(b.id,409);
  } finally {global.fetch=native;}
  const {awb}=await book(b.id);
  assert.equal((await book(b.id)).awb,awb);
  assert.equal(shipments.length,1);
  console.log('PASS extra receipt before booking, mismatch hold, corrected reference, provider outage and retry');

  const c=(await place(cod)).order;
  const units=await stock(hat);
  await edit(c.id,{orderStatus:'Shipped',trackingNumber:'LOCAL-11'});
  await edit(c.id,{orderStatus:'Cancelled'},409);
  assert.equal(await stock(hat),units);
  await edit(c.id,{orderStatus:'Cancelled',returnConfirmed:true});
  assert.equal(await stock(hat),units+1);
  try {
    global.fetch=(url,opts)=>String(url).includes('packages/json') ?
      Response.json({ShipmentData:[{Shipment:{AWB:awb,Status:{Status:'Delivered',StatusType:'RT'}}}]}) : native(url,opts);
    await api(orderPath(b.id)+'/delhivery-status');
    const tracked=await api('orders/track?id='+b.id,null,200,{});
    assert.equal(tracked.order.orderStatus,'Return to origin');
    assert.ok(!JSON.stringify(tracked.order.steps).includes('successfully delivered'));
    const before=await stock(tee,1);
    await edit(b.id,{orderStatus:'Returned'},409);
    await edit(b.id,{orderStatus:'Returned',returnConfirmed:true});
    await edit(b.id,{orderStatus:'Returned',returnConfirmed:true},409);
    assert.equal(await stock(tee,1),before+1);
    assert.equal((await db.orders.getById(b.id)).paymentStatus,'Paid');
  } finally {global.fetch=native;}
  console.log('PASS confirmed manual restock and return scan direction');
}).catch(error=>{console.error(error);process.exitCode=1});
