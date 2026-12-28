// Migrate only known storefront keys. Never replace a newer account or bag.
(() => {
  const keys = ['user','token','refresh_token','cart','cart_v1','wishlist','wishlist_v1','user_pincode'];
  try {
    const store = window.localStorage;
    const legacy = key => 'genrage_' + key;
    const current = key => 'alleyrich_' + key;
    window.clearLegacyStoreSession = () => keys.forEach(key => store.removeItem(legacy(key)));
    const oldUser = JSON.parse(store.getItem(legacy('user')) || 'null');
    const newUser = JSON.parse(store.getItem(current('user')) || 'null');
    if (newUser && oldUser && (newUser.email || newUser.id) !== (oldUser.email || oldUser.id)) return;
    for (const key of keys) {
      const raw = store.getItem(legacy(key));
      if (raw === null) continue;
      if (/^(cart|wishlist)/.test(key)) {
        try { if (!Array.isArray(JSON.parse(raw))) continue; } catch { continue; }
      }
      if (store.getItem(current(key)) === null) store.setItem(current(key), raw);
      if (store.getItem(current(key)) === raw) store.removeItem(legacy(key));
    }
  } catch { /* Storage blocked or full. Keep unconverted records intact. */ }
})();
