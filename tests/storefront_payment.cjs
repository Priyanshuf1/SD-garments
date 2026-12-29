'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {start} = require('./checkout_lab.cjs');

async function test() {
  const lab = await start();
  const {root,admin,customer,item,gateway,paymentFor,notify,mail,read,shipments} = lab;
  try {
    const call = async (route,body,status=200,extra={},method=body?'POST':'GET')=>{
      const res = await fetch(root+'/api/'+route,{method,headers:{'Content-Type':'application/json',...extra},
        body:body ? JSON.stringify(body) : undefined});
      const data = await res.json();
      assert.equal(res.status,status,route+' '+res.status+' '+(data.message || ''));
      return data;
    };
    const staff = {'x-admin-key':admin};
    const stock = ()=>read('products').products[0].variants[0].inventory_quantity;
    const cart = {customer,items:[item],paymentMethod:'Cashfree Online Payment',discountCode:'TRIAL10'};
    const quote = await call('checkout/calculate',cart);
    assert.equal(quote.discount,89);
    cart.total = quote.total;
    const create = (key=randomUUID(),status=201,body=cart)=>call('checkout/create-order',body,status,{'Idempotency-Key':key});
    const verify = (order,status=200)=>call('checkout/verify-payment',{orderId:order.id,checkoutToken:order.checkoutToken},status);
    const update = (id,body,status=200)=>call('admin/orders/'+id,body,status,staff,'PUT');
    const key = randomUUID();
    const initial = stock();
    const stats = async ()=>(await call('admin/stats',null,200,staff)).stats;
    const spend = async ()=>(await call('admin/customers',null,200,staff)).customers.find(c=>c.email===customer.email).totalSpent;
    async function checkInventory() {
      for (const route of ['admin/products','products']) {
        const sizes = (await call(route,null,200,route.startsWith('admin') ? staff : {})).products[0].variants;
        assert.equal(sizes.find(v=>v.title==='M').inventory_quantity,initial-1);
        assert.equal(sizes.find(v=>v.title==='L').inventory_quantity,5);
      }
    }
    assert.equal((await call('checkout/calculate',{...cart,items:[{...item,price:1}]})).total,quote.total);
    await create(randomUUID(),409,{...cart,total:quote.total-1});
    assert.equal(stock(),initial);
    const {order} = await create(key);
    const id = order.id;
    assert.match(id,/^AR-[A-F0-9]{20}$/);
    assert.equal(order.paymentStatus,'Pending');
    await checkInventory();
    assert.equal((await stats()).totalRevenue,0);
    assert.equal((await stats()).paidOrders,0);
    assert.equal(await spend(),0);
    await update(id,{orderStatus:'Cancelled'},409);
    await update(id,{trackingNumber:'pending'},409);
    await update(id,{paymentStatus:'Paid'},409);
    assert.equal(order.total,quote.total);
    assert.equal(gateway.get(id).order.order_amount,quote.total);
    assert.equal(gateway.get(id).session,order.paymentSessionId);
    const replay = (await create(key,200)).order;
    assert.equal(replay.id,id);
    assert.equal(replay.checkoutToken,order.checkoutToken);
    await create(key,409,{...cart,paymentMethod:'Cash on Delivery'});
    assert.equal(stock(),initial-1);
    assert.equal(mail.length,0);
    const route = 'admin/orders/'+id+'/';
    await call(route+'delhivery-awb',{},409,staff);
    await update(id,{orderStatus:'Shipped'},409);
    await verify(order,400);
    assert.equal(mail.length,0);
    console.log('PASS quote, discount, one stock reservation and no unpaid confirmation or dispatch');

    const payment = paymentFor(id);
    for (const patch of [{payment_amount:quote.total+0.01},{payment_currency:'USD'},{payment_status:'FAILED'}]) {
      gateway.get(id).attempts = [{...payment,...patch}];
      await verify(order,400);
    }
    assert.equal((await notify(id,{...payment,payment_amount:0})).status,400);
    assert.equal(mail.length,0);
    gateway.get(id).attempts = [payment];
    const [confirmed,hook] = await Promise.all([verify(order),notify(id)]);
    assert.equal(confirmed.order.paymentStatus,'Paid');
    assert.equal(hook.status,200);
    assert.equal((await (await notify(id)).json()).duplicate,true);
    await call(route+'cashfree-verify',{},200,staff);
    assert.equal(mail.length,1);
    assert.ok(mail[0].htmlContent.includes(id));
    assert.ok(mail[0].htmlContent.includes(quote.total.toLocaleString('en-IN')));
    assert.equal(stock(),initial-1);
    const {generateBase32Secret, generateTotp} = require('../lib/totp');
    process.env.ADMIN_2FA_SECRET = generateBase32Secret();
    try {
      assert.equal((await call('admin/orders/export',null,403,staff)).reauthRequired,true);
      const verified = {...staff, 'x-admin-totp': generateTotp(process.env.ADMIN_2FA_SECRET)};
      const report = await call('admin/orders/export',null,200,verified);
      assert.equal(report.orders.filter(o=>o.id===id && o.paymentStatus==='Paid').length,1);
    } finally {
      delete process.env.ADMIN_2FA_SECRET;
    }
    const list = (await call('admin/orders',null,200,staff)).orders.filter(o=>o.id===id);
    assert.equal(list.length,1);
    await checkInventory();
    assert.equal(list[0].paidAmountPaise,quote.total_paise);
    const paidStats = await stats();
    assert.equal(paidStats.paidOrders,1);
    assert.equal(paidStats.totalRevenue,quote.total);
    assert.equal(paidStats.averageOrderValue,quote.total);
    assert.equal(await spend(),quote.total);
    assert.equal(list[0].cashfreePaymentId,payment.cf_payment_id);
    assert.equal(list[0].discount,quote.discount);
    console.log('PASS mismatches rejected, callback and webhook race, single paid receipt and admin totals');

    await update(id,{orderStatus:'Shipped'},409);
    await update(id,{orderStatus:'Refunded'},409);
    const booking = await call(route+'delhivery-awb',{},200,staff);
    assert.equal(shipments.length,1);
    assert.equal(shipments[0].payment_mode,'Prepaid');
    assert.equal(shipments[0].cod_amount,0);
    assert.equal(shipments[0].total_amount,order.total);
    assert.equal(shipments[0].order,id);
    assert.equal((await call(route+'delhivery-status',null,200,staff)).tracking.awb,booking.awb);
    const label = await fetch(root+'/api/'+route+'shipping-label',{headers:staff});
    const text = await label.text();
    assert.ok(text.includes(booking.awb) && text.includes('PREPAID') && text.includes('NOT FOR DISPATCH'));
    await update(id,{orderStatus:'Delivered'});
    assert.equal((await notify(id)).status,200);
    const tracked = (await call('orders/track?id='+booking.awb)).order;
    assert.equal(tracked.orderStatus,'Delivered');
    assert.equal(tracked.paymentStatus,'Paid');
    assert.ok(tracked.steps.every(step=>step.status==='completed'));
    assert.equal(mail.length,1);
    console.log('PASS prepaid manifest, label, tracking, delivery and late callback');

    const second = (await create()).order;
    assert.equal((await notify(second.id)).status,200);
    assert.equal((await verify(second)).order.paymentStatus,'Paid');
    assert.equal(mail.length,2);
    const expired = (await create()).order;
    const rows = read('orders');
    rows.find(o=>o.id===expired.id).createdAt = new Date(Date.now()-7200000).toISOString();
    lab.put('orders',rows);
    assert.equal((await call('admin/reconciliation/run',{maxAgeMinutes:30},200,staff)).reconciledCount,0);
    gateway.get(expired.id).status='EXPIRED';
    const reconciliation = await call('admin/reconciliation/run',{maxAgeMinutes:30},200,staff);
    assert.equal(reconciliation.reconciledCount,1);
    assert.equal(stock(),initial-2);
    assert.equal((await (await notify(expired.id)).json()).processed,false);
    await verify(expired,409);
    assert.equal(read('orders').find(o=>o.id===expired.id).paymentReview.reference,paymentFor(expired.id).cf_payment_id);
    assert.equal(read('orders').find(o=>o.id===expired.id).orderStatus,'Cancelled');
    assert.equal(mail.length,2);
    await update(expired.id,{orderStatus:'Processing'},409);
    assert.equal((await stats()).paidOrders,2);
    assert.equal((await stats()).totalRevenue,2*quote.total);
    assert.equal(await spend(),2*quote.total);
    console.log('PASS webhook-first settlement and expired stock hold with no late reopening');

    delete process.env.CASHFREE_SECRET_KEY;
    await create(randomUUID(),503);
    assert.equal(stock(),initial-2);
    console.log('PASS no payment keys, no inventory hold');
  } finally { lab.close(); }
}
test().catch(err=>{console.error(err);process.exitCode=1;});
