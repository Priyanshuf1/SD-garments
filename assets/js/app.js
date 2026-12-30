/**
 * ALLEYRICH - Official Frontend Application Engine
 * Handles State, Cart Drawer, Wishlist, Search, Modals, Product Catalog
 */

const AlleyRichApp = {
  products: [],
  collections: [],
  cart: [],
  wishlist: [],
  
  // Storage Keys
  STORAGE_CART: 'alleyrich_cart',
  STORAGE_WISHLIST: 'alleyrich_wishlist',

  escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  },

  safeUrl(url, fallback = '') {
    const raw = String(url ?? '').trim();
    if (!raw) return fallback;
    if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
    try {
      const parsed = new URL(raw, window.location.origin);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return raw;
    } catch (_) {}
    return fallback;
  },

  async init() {
    this.loadState();
    await this.fetchData();
    this.setupCountdown();
    this.setupAnnouncement();
    this.setupEventListeners();
    this.renderDynamicSections();
    this.updateCartUI();
    this.updateWishlistUI();
  },

  loadState() {
    try {
      const rawCart = localStorage.getItem(this.STORAGE_CART) || localStorage.getItem('alleyrich_cart_v1');
      this.cart = rawCart ? JSON.parse(rawCart) : [];
      const rawWish = localStorage.getItem(this.STORAGE_WISHLIST) || localStorage.getItem('alleyrich_wishlist_v1');
      this.wishlist = rawWish ? JSON.parse(rawWish) : [];
    } catch (e) {
      this.cart = [];
      this.wishlist = [];
    }
  },

  saveCart() {
    const json = JSON.stringify(this.cart);
    try {
      localStorage.setItem(this.STORAGE_CART, json);
    } catch {
      this.loadState();
      this.updateCartUI();
      this.showToast('Your bag could not be saved. Check browser storage and try again.');
      return false;
    }
    try { localStorage.setItem('alleyrich_cart_v1', json); } catch {}
    this.updateCartUI();
    try {
      if (window.QuickBuyEngine && typeof window.QuickBuyEngine.syncWithServer === 'function') {
        window.QuickBuyEngine.syncWithServer(this.cart);
      } else {
        const token = localStorage.getItem('alleyrich_token');
        const userRaw = localStorage.getItem('alleyrich_user');
        const user = userRaw ? JSON.parse(userRaw) : null;
        if (token || (user && (user.id || user.email))) {
          fetch('/api/cart/sync', {
            method: 'POST',
            credentials: 'same-origin',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { 'Authorization': `Bearer ${token}` } : {})
            },
            body: JSON.stringify({ cart: this.cart })
          }).catch(() => {});
        }
      }
    } catch (_) {}
    return true;
  },

  saveWishlist() {
    const json = JSON.stringify(this.wishlist);
    localStorage.setItem(this.STORAGE_WISHLIST, json);
    localStorage.setItem('alleyrich_wishlist_v1', json);
    this.updateWishlistUI();
  },

  async fetchData() {
    try {
      this.products = await (window.storefrontProducts ??= fetch('/api/products').then(async response => {
        if (!response.ok) throw Error('Catalog unavailable');
        const data = await response.json();
        const items = data.products ?? data;
        if (!Array.isArray(items)) throw Error('Invalid catalog');
        return items;
      }));
      const cRes = await fetch('/api/collections');
      if (cRes.ok) {
        const cData = await cRes.json();
        this.collections = cData.collections || [];
      }
    } catch (err) {
      console.warn('Local data fetch error:', err);
    }
  },

  // -------------------------------------------------------------
  // Dynamic Catalog Rendering
  // -------------------------------------------------------------
  renderDynamicSections() {
    // 1. Featured Basics Section
    const basicsContainer = document.getElementById('grid-basics');
    if (basicsContainer && this.products.length > 0) {
      // Find basic pants
      const basics = this.products.filter(p => 
        p.title.toLowerCase().includes('basic') || 
        p.title.toLowerCase().includes('balloon') || 
        p.tags.some(t => t.toLowerCase().includes('bottom') || t.toLowerCase().includes('pant'))
      ).slice(0, 8);
      
      basicsContainer.innerHTML = basics.map(p => this.createProductCardHtml(p)).join('');
    }

    // 2. Just Dropped Section
    const droppedContainer = document.getElementById('grid-dropped');
    if (droppedContainer && this.products.length > 0) {
      const dropped = this.products.filter(p => 
        p.title.toLowerCase().includes('hoodie') || 
        p.title.toLowerCase().includes('vest') || 
        p.title.toLowerCase().includes('sleeves') ||
        p.title.toLowerCase().includes('corduroy')
      ).slice(0, 8);
      
      droppedContainer.innerHTML = dropped.map(p => this.createProductCardHtml(p)).join('');
    }

    // 3. New Arrivals Main Section
    const arrivalsContainer = document.getElementById('grid-new-arrivals');
    if (arrivalsContainer && this.products.length > 0) {
      const arrivals = this.products.slice(0, 16);
      arrivalsContainer.innerHTML = arrivals.map(p => this.createProductCardHtml(p)).join('');
    }

    this.bindCardEvents();
  },

  createProductCardHtml(p) {
    const primaryImg = p.images && p.images[0] ? p.images[0].src : '';
    const secondaryImg = p.images?.[1] && !(p.images[1].position>2) ? p.images[1].src : primaryImg;
    const variant = p.variants && p.variants[0] ? p.variants[0] : null;
    
    const price = variant && variant.price !== undefined ? parseFloat(variant.price) : (p.price !== undefined ? parseFloat(p.price) : 1499);
    const comparePrice = variant && variant.compare_at_price !== undefined ? parseFloat(variant.compare_at_price) : (p.compare_at_price !== undefined ? parseFloat(p.compare_at_price) : 0);
    const hasDiscount = comparePrice > price && comparePrice > 0;
    const discountPercent = hasDiscount ? Math.round(((comparePrice - price) / comparePrice) * 100) : 0;

    const formattedPrice = '₹ ' + price.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const formattedCompare = hasDiscount ? '₹ ' + comparePrice.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
    const safeId = this.escapeHtml(p.id);
    const safeHandleAttr = this.escapeHtml(p.handle);
    const safeHandleUrl = encodeURIComponent(p.handle || '');
    const safeTitle = this.escapeHtml(p.title);
    const safePrimaryImg = this.escapeHtml(this.safeUrl(primaryImg));
    const safeSecondaryImg = this.escapeHtml(this.safeUrl(secondaryImg));

    return `
      <div class="product-card" data-id="${safeId}" data-handle="${safeHandleAttr}">
        <div class="product-card__figure">
          <a href="/products/${safeHandleUrl}" class="product-card__media">
            <img class="product-card__image product-card__image--primary object-cover aspect-tall" src="${safePrimaryImg}" alt="${safeTitle}" loading="lazy">
            ${safeSecondaryImg ? `<img class="product-card__image product-card__image--secondary" src="${safeSecondaryImg}" alt="${safeTitle}" loading="lazy">` : ''}
          </a>
        </div>
        <div class="product-card__info">
          <div class="product-card__title-row">
            <a href="/products/${safeHandleUrl}" class="product-title" title="${safeTitle}">${safeTitle}</a>
            <button type="button" class="product-card__quick-add-button quick-buy-btn" data-id="${safeId}" title="Quick Add" aria-label="Quick Add">+</button>
          </div>
          ${hasDiscount ? `
            <div class="product-card__compare-price"><span class="price-compare money">${formattedCompare}</span></div>
            <div class="product-card__discount-tag">
              <span class="zara-pct">-${discountPercent}%</span>
              <span class="zara-price price money">${formattedPrice}</span>
            </div>
          ` : `
            <div class="product-card__regular-price"><span class="price money">${formattedPrice}</span></div>
          `}
        </div>
      </div>
    `;
  },

  bindCardEvents() {
    // Quick buy trigger
    document.querySelectorAll('.quick-buy-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        const id = parseInt(btn.dataset.id);
        const p = this.products.find(x => x.id === id);
        if (p) {
          if (window.QuickBuyEngine && typeof window.QuickBuyEngine.open === 'function') {
            e.stopPropagation();
            window.QuickBuyEngine.open(p);
          } else {
            this.openQuickView(p);
          }
        }
      };
    });

    // Wishlist toggle
    document.querySelectorAll('.wishlist-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = parseInt(btn.dataset.id);
        this.toggleWishlist(id, btn);
      };
    });
  },

  // -------------------------------------------------------------
  // Wishlist Handling
  // -------------------------------------------------------------
  toggleWishlist(id, btn) {
    const idx = this.wishlist.indexOf(id);
    if (idx > -1) {
      this.wishlist.splice(idx, 1);
      btn.classList.remove('active');
      btn.querySelector('svg').setAttribute('fill', 'none');
      this.showToast('Removed from wishlist');
    } else {
      this.wishlist.push(id);
      btn.classList.add('active');
      btn.querySelector('svg').setAttribute('fill', '#ff3b30');
      this.showToast('Added to your wishlist ❤️');
    }
    this.saveWishlist();
  },

  updateWishlistUI() {
    const countEl = document.getElementById('wishlist-count');
    if (countEl) {
      countEl.textContent = this.wishlist.length;
      countEl.style.display = this.wishlist.length > 0 ? 'inline-flex' : 'none';
    }
  },

  // -------------------------------------------------------------
  // Cart Logic & Drawer
  // -------------------------------------------------------------
  addToCart(product, selectedVariant, quantity = 1) {
    const variant = selectedVariant || (product.variants && product.variants[0]) || {};
    const size = variant.title || 'M';
    const price = parseFloat(variant.price || 1499);
    const img = (product.images && product.images[0]) ? product.images[0].src : '';

    const variantId = variant.id || null;
    const existingIndex = this.cart.findIndex(item => (variantId && item.variantId ? String(item.variantId) === String(variantId) : (item.id === product.id && item.size === size)));

    if (window.AlleyBag && !window.AlleyBag.allowed(product,this.cart,quantity)) return false;
    if (variant.available === false || Number(this.cart[existingIndex]?.quantity || 0) + quantity > Math.min(10, variant.inventory_quantity ?? 0)) {
      this.showToast('Not enough stock for this selection.');
      return false;
    }
    if (existingIndex > -1) {
      this.cart[existingIndex].stockLimit = variant.inventory_quantity;
      this.cart[existingIndex].quantity = Number(this.cart[existingIndex].quantity) + quantity;
    } else {
      if (this.cart.length >= Number(document.querySelector('meta[name=cart-limit]')?.content || 50)) {
        this.showToast('Your bag is full. Remove an item before adding another.');
        return false;
      }
      this.cart.push({
        id: product.id,
        handle: product.handle,
        variantId: variantId,
        stockLimit: variant.inventory_quantity,
        dropLimit: window.AlleyBag?.limit(product),
        title: product.title,
        size: size,
        price: price,
        image: img,
        quantity: quantity
      });
    }

    if (!this.saveCart()) return false;
    this.openCart();
    this.showToast(`Added ${product.title} to cart!`);
    return true;
  },

  updateQuantity(index, delta) {
    if (!this.cart[index]) return;
    if (delta>0 && window.AlleyBag && !window.AlleyBag.allowed(this.cart[index],this.cart,delta)) return;
    if (delta > 0 && Number(this.cart[index].quantity) + delta > Math.min(10, this.cart[index].stockLimit ?? 10)) return this.showToast('Stock limit reached.');
    this.cart[index].quantity = Number(this.cart[index].quantity) + delta;
    if (this.cart[index].quantity <= 0) {
      this.cart.splice(index, 1);
    }
    this.saveCart();
  },

  updateCartUI() {
    // Header cart badge
    const totalCount = this.cart.reduce((sum, item) => sum + item.quantity, 0);
    const cartBadges = document.querySelectorAll('.cart-badge-count');
    cartBadges.forEach(b => {
      b.textContent = totalCount;
      b.style.display = totalCount > 0 ? 'flex' : 'none';
    });

    // Cart items in drawer
    const list = document.getElementById('cart-items-list');
    const subtotalEl = document.getElementById('cart-subtotal-price');
    const shippingProgress = document.getElementById('shipping-progress');
    const shippingMsg = document.getElementById('shipping-msg');
    const checkoutBtns = document.querySelectorAll('.checkout-btn');

    if (this.cart.length === 0) {
      checkoutBtns.forEach(btn => {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.style.opacity = '0.5';
        btn.style.cursor = 'not-allowed';
        btn.onclick = (e) => {
          if (e) { e.preventDefault(); e.stopImmediatePropagation(); }
          alert('Your cart is empty. Please add items before checking out.');
          return false;
        };
      });

      if (!list) return;

      list.innerHTML = `
        <div style="text-align: center; padding: 4rem 1rem; color: #888;">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom: 1rem; opacity: 0.5;">
            <circle cx="9" cy="21" r="1"></circle><circle cx="20" cy="21" r="1"></circle>
            <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"></path>
          </svg>
          <p style="font-weight: 700; text-transform: uppercase; font-size: 0.95rem; color: #fff; margin-bottom: 0.5rem;">Your Cart is Empty</p>
          <p style="font-size: 0.8rem; margin-bottom: 1.5rem;">Discover our latest streetwear drop</p>
          <a href="/collections.html" class="btn-primary" style="padding: 0.6rem 1.5rem; font-size: 0.75rem;">SHOP NEW ARRIVALS</a>
        </div>
      `;
      if (subtotalEl) subtotalEl.textContent = 'Rs. 0';
      if (shippingProgress) shippingProgress.style.width = '0%';
      if (shippingMsg) shippingMsg.innerHTML = 'Shipping calculated at checkout';

      const cartFooter = document.querySelector('.cart-footer');
      if (cartFooter) {
        let expressWrap = cartFooter.querySelector('.express-checkout-options');
        if (!expressWrap) {
          expressWrap = document.createElement('div');
          expressWrap.className = 'express-checkout-options';
          expressWrap.style.cssText = 'display:flex; gap:8px; margin-top:8px;';
          expressWrap.innerHTML = `
            <button type="button" class="express-btn-upi" style="flex:1; background:#111; color:#fff; border:1px solid #333; padding:10px 6px; font-size:11px; font-weight:800; border-radius:2px; cursor:pointer; text-transform:uppercase; display:flex; align-items:center; justify-content:center; gap:4px;">
              <span>⚡ UPI EXPRESS</span>
            </button>
            <button type="button" class="express-btn-cod" style="flex:1; background:#1f1f1f; color:#fff; border:1px solid #333; padding:10px 6px; font-size:11px; font-weight:800; border-radius:2px; cursor:pointer; text-transform:uppercase; display:flex; align-items:center; justify-content:center; gap:4px;">
              <span>📦 CASH ON DELIVERY</span>
            </button>
          `;
          cartFooter.appendChild(expressWrap);
        }
        const upiBtn = expressWrap.querySelector('.express-btn-upi');
        const codBtn = expressWrap.querySelector('.express-btn-cod');
        if (upiBtn) { upiBtn.disabled = true; upiBtn.style.opacity = '0.5'; upiBtn.style.cursor = 'not-allowed'; upiBtn.onclick = () => alert('Your cart is empty'); }
        if (codBtn) { codBtn.disabled = true; codBtn.style.opacity = '0.5'; codBtn.style.cursor = 'not-allowed'; codBtn.onclick = () => alert('Your cart is empty'); }
      }
      return;
    }

    checkoutBtns.forEach(btn => {
      btn.disabled = false;
      btn.removeAttribute('aria-disabled');
      btn.style.opacity = '1';
      btn.style.cursor = 'pointer';
      btn.onclick = () => {
        window.location.href = '/checkout';
      };
    });

    if (!list) return;

    const subtotal = this.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    if (subtotalEl) subtotalEl.textContent = `Rs. ${subtotal.toLocaleString('en-IN')}`;

    // Free shipping threshold (Rs. 1,999)
    const threshold = Number(document.querySelector('meta[name=shipping-threshold]')?.content ?? 1999);
    const progress = Math.min(100, Math.round((subtotal / threshold) * 100));
    if (shippingProgress) shippingProgress.style.width = `${progress}%`;
    if (shippingMsg) {
      if (subtotal >= threshold) {
        shippingMsg.innerHTML = '🎉 You qualify for <strong>FREE EXPRESS SHIPPING PAN INDIA!</strong>';
      } else {
        const remaining = threshold - subtotal;
        shippingMsg.innerHTML = `Add Rs. ${remaining.toLocaleString('en-IN')} more for <strong>FREE EXPRESS SHIPPING</strong>`;
      }
    }

    const cartFooter = document.querySelector('.cart-footer');
    if (cartFooter) {
      let expressWrap = cartFooter.querySelector('.express-checkout-options');
      if (!expressWrap) {
        expressWrap = document.createElement('div');
        expressWrap.className = 'express-checkout-options';
        expressWrap.style.cssText = 'display:flex; gap:8px; margin-top:8px;';
        expressWrap.innerHTML = `
          <button type="button" class="express-btn-upi" style="flex:1; background:#111; color:#fff; border:1px solid #333; padding:10px 6px; font-size:11px; font-weight:800; border-radius:2px; cursor:pointer; text-transform:uppercase; display:flex; align-items:center; justify-content:center; gap:4px;">
            <span>⚡ UPI EXPRESS</span>
          </button>
          <button type="button" class="express-btn-cod" style="flex:1; background:#1f1f1f; color:#fff; border:1px solid #333; padding:10px 6px; font-size:11px; font-weight:800; border-radius:2px; cursor:pointer; text-transform:uppercase; display:flex; align-items:center; justify-content:center; gap:4px;">
            <span>📦 CASH ON DELIVERY</span>
          </button>
        `;
        cartFooter.appendChild(expressWrap);
      }
      const upiBtn = expressWrap.querySelector('.express-btn-upi');
      const codBtn = expressWrap.querySelector('.express-btn-cod');
      if (upiBtn) { upiBtn.disabled = false; upiBtn.style.opacity = '1'; upiBtn.style.cursor = 'pointer'; upiBtn.onclick = () => { window.location.href = '/checkout?method=upi'; }; }
      if (codBtn) { codBtn.disabled = false; codBtn.style.opacity = '1'; codBtn.style.cursor = 'pointer'; codBtn.onclick = () => { window.location.href = '/checkout?method=cod'; }; }
    }

    list.innerHTML = this.cart.map((item, index) => `
      <div class="cart-item">
        <img class="cart-item-img" src="${this.escapeHtml(this.safeUrl(item.image, '/assets/photo-pending.svg'))}" alt="${this.escapeHtml(item.title)}">
        <div class="cart-item-details">
          <div class="cart-item-title">${this.escapeHtml(item.title)}</div>
          <div class="cart-item-variant">Size: <strong>${this.escapeHtml(item.size)}</strong></div>
          <div class="cart-item-bottom">
            <div class="qty-control">
              <button class="qty-btn" onclick="AlleyRichApp.updateQuantity(${index}, -1)">−</button>
              <span class="qty-val">${Number(item.quantity) || 1}</span>
              <button class="qty-btn" onclick="AlleyRichApp.updateQuantity(${index}, 1)">+</button>
            </div>
            <div class="cart-item-price">Rs. ${((Number(item.price) || 0) * (Number(item.quantity) || 1)).toLocaleString('en-IN')}</div>
          </div>
        </div>
      </div>
    `).join('');
  },

  openCart() {
    const drawer = document.getElementById('cart-drawer');
    if (drawer && !drawer.classList.contains('active')) {
      this.cartOpener = document.activeElement;
      drawer.classList.add('active');
      document.getElementById('cart-close')?.focus({preventScroll:true});
    }
    document.getElementById('drawer-backdrop')?.classList.add('active');
    document.body.style.overflow = 'hidden';
  },

  closeCart() {
    document.getElementById('cart-drawer')?.classList.remove('active');
    this.cartOpener?.focus({preventScroll:true});
    this.cartOpener = null;
    document.getElementById('drawer-backdrop')?.classList.remove('active');
    document.body.style.overflow = '';
  },

  // -------------------------------------------------------------
  // Quick View Modal
  // -------------------------------------------------------------
  openQuickView(product) {
    if (window.QuickBuyEngine && typeof window.QuickBuyEngine.open === 'function') {
      window.QuickBuyEngine.open(product);
      return;
    }
    const modal = document.getElementById('quick-view-modal');
    const container = document.getElementById('quick-view-body');
    if (!modal || !container) return;

    const initial = (product.variants || []).findIndex(v => v.available !== false && !((v.inventory_quantity ?? 0) <= 0));
    const variant = product.variants?.[initial] || product.variants?.[0] || {};
    const price = parseFloat(variant.price || 1499);
    const comparePrice = variant.compare_at_price ? parseFloat(variant.compare_at_price) : 0;
    const images = product.images && product.images.length > 0 ? product.images : [{ src: '' }];

    const mainQvImg = this.escapeHtml(this.safeUrl(images[0].src, '/assets/photo-pending.svg'));
    const safeVendor = this.escapeHtml(product.vendor || 'ALLEYRICH');
    const safeQvTitle = this.escapeHtml(product.title);
    const safeDescText = this.escapeHtml(product.body_html ? String(product.body_html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) + '...' : '');
    const safeHandleParam = encodeURIComponent(product.handle || '');

    container.innerHTML = `
      <div style="display: grid; grid-template-columns: 1fr; gap: 2rem; padding: 2rem;" class="quick-view-grid">
        <div>
          <img id="qv-main-img" src="${mainQvImg}" style="width: 100%; aspect-ratio: 3/4; object-fit: cover; border-radius: 4px; margin-bottom: 1rem;">
          <div style="display: flex; gap: 0.5rem; overflow-x: auto;">
            ${images.slice(0, 5).map(img => {
              const sImg = this.escapeHtml(this.safeUrl(img.src, '/assets/photo-pending.svg'));
              return `<img class="qv-thumb-img" src="${sImg}" data-src="${sImg}" style="width: 60px; height: 75px; object-fit: cover; border-radius: 2px; cursor: pointer; border: 1px solid #333;">`;
            }).join('')}
          </div>
        </div>

        <div style="display: flex; flex-direction: column;">
          <span style="font-size: 0.75rem; color: #888; text-transform: uppercase; letter-spacing: 0.1em; margin-bottom: 0.5rem;">${safeVendor}</span>
          <h2 style="font-size: 1.5rem; margin-bottom: 0.75rem;">${safeQvTitle}</h2>
          
          <div style="display: flex; align-items: baseline; gap: 1rem; margin-bottom: 1.25rem;">
            <span style="font-size: 1.35rem; font-weight: 800; color: #fff;">Rs. ${price.toLocaleString('en-IN')}</span>
            ${comparePrice > price ? `<span style="text-decoration: line-through; color: #888; font-size: 0.95rem;">Rs. ${parseFloat(comparePrice).toLocaleString('en-IN')}</span>` : ''}
            <span style="background: #c5312d; color: #fff; font-size: 0.7rem; font-weight: 800; padding: 0.2rem 0.5rem; border-radius: 2px;">SALE</span>
          </div>

          <p style="font-size: 0.85rem; color: #bbb; line-height: 1.6; margin-bottom: 1.5rem;">
            ${safeDescText}
          </p>

          <div style="margin-bottom: 1.5rem;">
            <label style="display: block; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; margin-bottom: 0.5rem;">SELECT SIZE</label>
            <div style="display: flex; gap: 0.5rem;" id="qv-size-selector">
              ${(product.variants || []).map((v, i) => `
                <button data-index="${i}" ${v.available === false || (v.inventory_quantity ?? 0) <= 0 ? 'disabled' : ''} class="size-pill ${i === initial ? 'selected' : ''}" style="border: 1px solid #444; background: ${i === initial ? '#fff' : '#1a1a1a'}; color: ${i === initial ? '#000' : '#fff'}; padding: 0.4rem 0.9rem; font-weight: 700; border-radius: 2px; font-size: 0.8rem;" onclick="AlleyRichApp.selectSize(this)">
                  ${this.escapeHtml(v.title)}
                </button>
              `).join('')}
            </div>
          </div>

          <div style="display: flex; gap: 1rem; margin-top: auto;">
            <button id="qv-add-btn" class="btn-primary" style="flex: 1; padding: 0.9rem;">
              ADD TO CART
            </button>
            <a href="/product.html?handle=${safeHandleParam}" class="btn-outline" style="padding: 0.9rem 1.25rem;">
              DETAILS
            </a>
          </div>
        </div>
      </div>
    `;
    container.querySelectorAll('.qv-thumb-img').forEach(thumb => {
      thumb.addEventListener('click', () => {
        const mainEl = document.getElementById('qv-main-img');
        if (mainEl) mainEl.src = thumb.dataset.src;
      });
    });

    document.getElementById('qv-add-btn').onclick = () => {
      const selected = document.querySelector('#qv-size-selector .size-pill.selected:enabled');
      if (!selected) return this.showToast('Select an available size.');
      if (this.addToCart(product, product.variants[selected.dataset.index]) === false) return;
      this.closeQuickView();
    };

    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
  },

  selectSize(btn) {
    document.querySelectorAll('#qv-size-selector .size-pill').forEach(b => {
      b.style.background = '#1a1a1a';
      b.style.color = '#fff';
      b.classList.remove('selected');
    });
    btn.style.background = '#fff';
    btn.style.color = '#000';
    btn.classList.add('selected');
  },

  closeQuickView() {
    document.getElementById('quick-view-modal')?.classList.remove('active');
    document.body.style.overflow = '';
  },

  // -------------------------------------------------------------
  // Instant Search Engine
  // -------------------------------------------------------------
  setupSearch() {
    const input = document.getElementById('search-modal-input');
    const resultsContainer = document.getElementById('search-results');
    if (!input || !resultsContainer) return;

    input.oninput = (e) => {
      const q = e.target.value.trim().toLowerCase();
      if (!q) {
        resultsContainer.innerHTML = '<p style="color: #666; font-size: 0.85rem; text-align: center; padding: 2rem;">Search for baggy pants, hoodies, vests, tees...</p>';
        return;
      }

      const matches = this.products.filter(p => 
        p.title.toLowerCase().includes(q) || 
        p.tags.some(t => t.toLowerCase().includes(q)) ||
        (p.product_type && p.product_type.toLowerCase().includes(q))
      ).slice(0, 10);

      if (matches.length === 0) {
        resultsContainer.innerHTML = `<p style="color: #888; text-align: center; padding: 2rem;">No items found for "${this.escapeHtml(q)}"</p>`;
        return;
      }

      resultsContainer.innerHTML = matches.map(p => {
        const img = this.escapeHtml(this.safeUrl(p.images && p.images[0] ? p.images[0].src : '', '/assets/photo-pending.svg'));
        const price = p.variants && p.variants[0] ? p.variants[0].price : '1,499';
        const safeTitle = this.escapeHtml(p.title);
        const safeHandleParam = encodeURIComponent(p.handle || '');
        return `
          <a href="/product.html?handle=${safeHandleParam}" class="search-result-item">
            <img src="${img}" alt="${safeTitle}">
            <div style="flex-grow: 1;">
              <h4 style="font-size: 0.85rem; margin-bottom: 0.2rem; color: #fff;">${safeTitle}</h4>
              <span style="font-size: 0.8rem; font-weight: 700; color: #aaa;">Rs. ${parseFloat(price).toLocaleString('en-IN')}</span>
            </div>
            <span style="font-size: 0.75rem; text-transform: uppercase; color: #fff; background: #222; padding: 0.3rem 0.6rem; border-radius: 2px;">VIEW</span>
          </a>
        `;
      }).join('');
    };
  },

  openSearch() {
    const modal = document.getElementById('search-modal');
    modal?.classList.add('active');
    setTimeout(() => document.getElementById('search-modal-input')?.focus(), 100);
    document.body.style.overflow = 'hidden';
  },

  closeSearch() {
    document.getElementById('search-modal')?.classList.remove('active');
    document.body.style.overflow = '';
  },

  // -------------------------------------------------------------
  // Countdown Timer
  // -------------------------------------------------------------
  setupCountdown() {
    const dEl = document.getElementById('cd-days');
    const hEl = document.getElementById('cd-hours');
    const mEl = document.getElementById('cd-mins');
    const sEl = document.getElementById('cd-secs');

    if (!dEl) return;

    // Set countdown target 24 hours into future
    const target = new Date();
    target.setHours(target.getHours() + 23);
    target.setMinutes(target.getMinutes() + 59);

    const update = () => {
      if (document.hidden) return;
      const now = new Date().getTime();
      const diff = target.getTime() - now;

      if (diff <= 0) {
        target.setDate(target.getDate() + 1);
        return;
      }

      const days = Math.floor(diff / (1000 * 60 * 60 * 24));
      const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
      const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const secs = Math.floor((diff % (1000 * 60)) / 1000);

      dEl.textContent = String(days).padStart(2, '0');
      hEl.textContent = String(hours).padStart(2, '0');
      mEl.textContent = String(mins).padStart(2, '0');
      sEl.textContent = String(secs).padStart(2, '0');
    };

    update();
    setInterval(update, 1000);
  },

  // -------------------------------------------------------------
  // Announcement Slider
  // -------------------------------------------------------------
  setupAnnouncement() {
    const slider = document.getElementById('announcement-slider');
    if (!slider) return;

    let index = 0;
    const slides = slider.querySelectorAll('.announcement-slide');
    const total = slides.length;

    const goSlide = (i) => {
      index = (i + total) % total;
      slider.style.transform = `translateX(-${index * 100}%)`;
    };

    document.getElementById('ann-prev')?.addEventListener('click', () => goSlide(index - 1));
    document.getElementById('ann-next')?.addEventListener('click', () => goSlide(index + 1));

    setInterval(() => {
      if (document.hidden) return;
      goSlide(index + 1);
    }, 4000);
  },

  // -------------------------------------------------------------
  // Toast Notifications
  // -------------------------------------------------------------
  showToast(message) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#4cd964" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>
      <span>${this.escapeHtml(message)}</span>
    `;

    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 2800);
  },

  // -------------------------------------------------------------
  // Setup Global Listeners
  // -------------------------------------------------------------
  setupEventListeners() {
    // Open/Close Cart
    document.querySelectorAll('.cart-trigger').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        this.openCart();
      });
    });

    document.getElementById('cart-close')?.addEventListener('click', () => this.closeCart());
    document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
      this.closeCart();
      this.closeMobileMenu();
    });

    // Search Trigger
    document.querySelectorAll('.search-trigger').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        this.openSearch();
      });
    });

    document.getElementById('search-modal-close')?.addEventListener('click', () => this.closeSearch());
    document.getElementById('quick-view-close')?.addEventListener('click', () => this.closeQuickView());

    // Mobile Drawer
    document.getElementById('mobile-menu-trigger')?.addEventListener('click', () => {
      document.getElementById('mobile-drawer')?.classList.add('active');
      document.getElementById('drawer-backdrop')?.classList.add('active');
    });

    document.getElementById('mobile-drawer-close')?.addEventListener('click', () => this.closeMobileMenu());

    // Escape Key closes modals
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.closeCart();
        this.closeSearch();
        this.closeQuickView();
        this.closeMobileMenu();
      }
    });

    this.setupSearch();
  },

  closeMobileMenu() {
    document.getElementById('mobile-drawer')?.classList.remove('active');
    document.getElementById('drawer-backdrop')?.classList.remove('active');
  }
};

// Auto start when DOM is ready
document.addEventListener('DOMContentLoaded', () => AlleyRichApp.init());

if (typeof window !== 'undefined') {
  window.AlleyRichApp = AlleyRichApp;
  window.AlleyrichApp = AlleyRichApp;
}
