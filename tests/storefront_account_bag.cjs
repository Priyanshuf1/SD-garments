const fs=require('fs'),path=require('path'),assert=require('node:assert/strict'),dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'alleyrich-flow-'));
// Run from the repository root. Only the isolated fixture receives writes.
fs.mkdirSync(path.join(dir,'data'));
const variants=['M','L','XL'].map((title,i)=>({title,id:101+i,price:1699,inventory_quantity:i===2?0:4}));
fs.writeFileSync(path.join(dir,'data/products.json'),JSON.stringify({products:[{id:10,title:'Fixture',handle:'basic-black-baggy-pants',variants}]}));
for(const f of ['lib','server.js'])fs.cpSync(f,path.join(dir,f),{recursive:true});
fs.writeFileSync(path.join(dir,'data/discounts.json'),JSON.stringify([{code:'LOCAL10',type:'percentage',value:10,isActive:true}]));
for(const k in process.env)if(/SUPABASE|REDIS|DATABASE|RDS_|^PG|BREVO|SMTP|RESEND|TWILIO|CASHFREE|RAZORPAY|ADMIN_|SECRET/.test(k))delete process.env[k];
Object.assign(process.env,{NODE_PATH:path.resolve('node_modules'),NODE_ENV:'test',ALLOW_JSON_FALLBACK:'true',AUTH_SESSION_SECRET:require('crypto').randomUUID()});
require('module').Module._initPaths();
const srv=require(dir+'/server.js').server;
srv.listen(0,'127.0.0.1',async()=>{try{
let token='';
async function call(route,data,method=data?'POST':'GET',status=200){
let r=await fetch('http://127.0.0.1:'+srv.address().port+'/api/'+route,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:data?JSON.stringify(data):undefined});
if(r.status!==status)throw Error(route+' '+r.status+' expected '+status);return r.json()}
const password=require('crypto').randomUUID()+'X1!', signup=async n=>(await call('auth/signup',{name:'User '+n,email:'user'+n+'@example.test',phone:'987654321'+n,password},'POST',201)).token;
const a=token=await signup(1);
await call('auth/profile',{address:'Local fixture',city:'Delhi',state:'Delhi',pincode:'110001',wishlist:['basic-black-baggy-pants']},'PUT');
assert.equal((await call('auth/me')).user.city,'Delhi');assert.equal((await call('auth/wishlist')).wishlist.length,1);console.log('PASS saved address and wishlist');
let cart=[{handle:'basic-black-baggy-pants',size:'M',quantity:1},{handle:'basic-black-baggy-pants',size:'L',quantity:1}];
await call('cart/sync',{cart});assert.equal((await call('cart')).cart.length,2);
token=await signup(2);assert.equal((await call('cart')).cart.length,0);token=a;assert.equal((await call('cart')).cart.length,2);console.log('PASS separate customer bags');
const calc=(items,code,status)=>call('checkout/calculate',{items,code},'POST',status);
let q=await calc(cart);assert.equal(q.subtotal,3398);assert.equal(q.shipping,0);assert.equal(q.items.length,2);
await calc([{...cart[0],size:'XL'}],null,409);
await calc([{...cart[0],size:'unknown'}],null,409);
await calc([{...cart[0],quantity:0}],null,400);
let d=await calc(cart,'LOCAL10');console.log('coupon discount',d.discount);assert.equal(d.discount,339.8);console.log('PASS shipping, variant integrity, quantity and coupon');
await call('cart/sync',{cart:[]});assert.equal((await call('cart')).cart.length,0);await call('auth/logout',{});await call('auth/me',null,'GET',401);console.log('PASS bag clearing and logout')
}catch(e){console.error(e.message);process.exitCode=1}finally{srv.close();srv.closeAllConnections();fs.rmSync(dir,{recursive:true,force:true})}})