// Run a browser-storage migration twice to model returning visitors.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const code = require('node:fs').readFileSync('assets/js/brand-storage.js', 'utf8');
const entries = new Map([
  ['genrage_cart', '[{"quantity":2}]'],
  ['genrage_user', '{"id":42}'],
  ['genrage_token', 'example'],
  ['genrage_wishlist', '["shirt"]'],
  ['genrage_cart_v1', 'malformed'],
  ['unrelated', 'keep']
]);
const window = {localStorage:{
  getItem:key => entries.get(key) ?? null,
  setItem:(key,value) => entries.set(key,value),
  removeItem:key => entries.delete(key)
}};
const run = () => vm.runInNewContext(code, {window});
run();
run();
assert.equal(entries.get('alleyrich_cart'), '[{"quantity":2}]');
assert.equal(entries.get('alleyrich_user'), '{"id":42}');
assert.equal(entries.get('alleyrich_token'), 'example');
assert.equal(entries.get('alleyrich_wishlist'), '["shirt"]');
assert.equal(entries.get('genrage_cart_v1'), 'malformed');
assert.equal(entries.has('genrage_cart'), false);
entries.set('genrage_user', '{"id":19}');
entries.set('genrage_cart', '[]');
run();
assert.equal(entries.get('alleyrich_cart'), '[{"quantity":2}]');
window.clearLegacyStoreSession();
assert.equal(entries.has('genrage_cart'), false);
assert.equal(entries.get('unrelated'), 'keep');
console.log('PASS returning customer storage, repeat migration, conflicting account and logout');
