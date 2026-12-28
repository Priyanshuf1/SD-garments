/**
 * ALLEYRICH - Global Storefront Authentication Engine
 * Connected directly to Supabase Auth & PostgreSQL Profiles with Local JSON Fallback.
 * Features:
 * 1. Email + Password Sign In / Register (100% Free)
 * 2. Passwordless Email OTP / Magic Link (100% Free - 50,000 MAUs)
 * 3. PostgreSQL Profiles Storage & Multi-Device Wishlist Sync
 * 4. Header Dynamic Avatar & Account Modal
 */

const AuthEngine = {
  USER_KEY: 'alleyrich_user',
  TOKEN_KEY: 'alleyrich_token',

  escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  },

  getUser() {
    try {
      const raw = localStorage.getItem(this.USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  },

  getToken() {
    return localStorage.getItem(this.TOKEN_KEY) || null;
  },

  isLoggedIn() {
    return !!this.getUser();
  },

  clearSession() {
    window.clearLegacyStoreSession?.();
    for (const key of [this.USER_KEY,this.TOKEN_KEY,'alleyrich_refresh_token','bag_pending','alleyrich_cart','alleyrich_cart_v1','wishlist','alleyrich_wishlist','alleyrich_wishlist_v1']) localStorage.removeItem(key);
    if (window.AlleyRichApp) { window.AlleyRichApp.cart = []; window.AlleyRichApp.wishlist = []; }
    if (window.CollectionEngine) window.CollectionEngine.cart = [];
    window.QuickBuyEngine?.updateAllBadges?.();
    window.QuickBuyEngine?.renderGlobalCart?.();
  },

  _saveUserSession(user, token) {
    const previous = this.getUser();
    if (previous && user && (previous.email || previous.id) !== (user.email || user.id)) this.clearSession();
    if (!user) return;
    localStorage.setItem(this.USER_KEY, JSON.stringify(user));
    if (token) localStorage.setItem(this.TOKEN_KEY, token);

    // Safely merge cloud wishlist with local wishlist (NEVER overwrite local wishlist with empty array)
    try {
      let localList = [];
      const raw = localStorage.getItem('alleyrich_wishlist') || localStorage.getItem('wishlist');
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) localList = parsed;
        } catch (e) {}
      }

      const cloudList = Array.isArray(user.wishlist) ? user.wishlist : [];
      const mergedHandles = new Set();
      const mergedList = [];

      // Preserve local items first
      localList.forEach(item => {
        const h = typeof item === 'string' ? item : item?.handle;
        const cleanH = h ? String(h).split('?')[0].split('#')[0].trim() : '';
        if (cleanH && !mergedHandles.has(cleanH)) {
          mergedHandles.add(cleanH);
          mergedList.push(typeof item === 'string' ? { handle: cleanH, addedAt: new Date().toISOString() } : item);
        }
      });

      // Merge in cloud items
      cloudList.forEach(item => {
        const h = typeof item === 'string' ? item : item?.handle;
        const cleanH = h ? String(h).split('?')[0].split('#')[0].trim() : '';
        if (cleanH && !mergedHandles.has(cleanH)) {
          mergedHandles.add(cleanH);
          mergedList.push(typeof item === 'string' ? { handle: cleanH, addedAt: new Date().toISOString() } : item);
        }
      });

      user.wishlist = Array.from(mergedHandles);
      localStorage.setItem('alleyrich_wishlist', JSON.stringify(mergedList));
      localStorage.setItem('wishlist', JSON.stringify(mergedList));
      localStorage.setItem(this.USER_KEY, JSON.stringify(user));
    } catch (e) {}

    // Immediately persist user cart from cloud into localStorage across devices
    let localCart = [];
    try {
      const raw = localStorage.getItem('alleyrich_cart') || localStorage.getItem('alleyrich_cart_v1');
      if (raw) localCart = JSON.parse(raw);
    } catch (e) {}

    const cloudCart = Array.isArray(user.cart) ? user.cart : [];
    // Merge local guest cart and cloud cart so user never loses items
    if (localCart.length > 0 && cloudCart.length > 0) {
      const mergedMap = new Map();
      [...cloudCart, ...localCart].forEach(item => {
        const key = `${item.id || item.handle}_${item.size || ''}`;
        if (mergedMap.has(key)) {
          const existing = mergedMap.get(key);
          existing.quantity = Math.max(existing.quantity || 1, item.quantity || 1);
        } else {
          mergedMap.set(key, { ...item });
        }
      });
      user.cart = Array.from(mergedMap.values());
    } else if (cloudCart.length > 0) {
      user.cart = cloudCart;
    } else if (localCart.length > 0) {
      user.cart = localCart;
    }

    if (Array.isArray(user.cart) && user.cart.length > 0) {
      try {
        localStorage.setItem('alleyrich_cart', JSON.stringify(user.cart));
        localStorage.setItem('alleyrich_cart_v1', JSON.stringify(user.cart));
        if (!window.QuickBuyEngine && token) {
          fetch('/api/cart/sync', {method:'POST',keepalive:true,credentials:'same-origin',
            headers:{'Content-Type':'application/json',Authorization:'Bearer ' + token},
            body:JSON.stringify({cart:user.cart})}).catch(() => {});
        }
        if (window.QuickBuyEngine) {
          if (typeof window.QuickBuyEngine.updateAllBadges === 'function') window.QuickBuyEngine.updateAllBadges();
          if (typeof window.QuickBuyEngine.renderGlobalCart === 'function') window.QuickBuyEngine.renderGlobalCart();
          if (typeof window.QuickBuyEngine.syncWithServer === 'function') window.QuickBuyEngine.syncWithServer(user.cart);
        }
      } catch (e) {}
    }

    this.updateHeader();
    if (window.WishlistEngine) {
      window.WishlistEngine.loadUserWishlist(user);
    }
  },

  async login(email, password) {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (data.success && data.user) {
        this._saveUserSession(data.user, data.token);
        return { success: true, user: data.user };
      }
      return { success: false, message: data.message || 'Login failed' };
    } catch (err) {
      return { success: false, message: 'Network error during login' };
    }
  },

  async signup(userData) {
    try {
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(userData)
      });
      const data = await res.json();
      if (data.success && data.user) {
        this._saveUserSession(data.user, data.token);
        return { success: true, user: data.user };
      }
      return { success: false, message: data.message || 'Signup failed' };
    } catch (err) {
      return { success: false, message: 'Network error during registration' };
    }
  },

  async sendOtp(email) {
    try {
      const res = await fetch('/api/auth/send-otp', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
      });
      return await res.json();
    } catch (err) {
      return { success: false, message: 'Network error sending 6-digit code' };
    }
  },

  async sendMagicLink(email) {
    return this.sendOtp(email);
  },

  async sendForgotPasswordCode(email) {
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
      });
      return await res.json();
    } catch (err) {
      return { success: false, message: 'Network error sending password reset code' };
    }
  },

  async resetPassword(email, token, newPassword) {
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, token, newPassword })
      });
      const data = await res.json();
      if (data.success && data.user) {
        this._saveUserSession(data.user, data.token);
        return { success: true, user: data.user, message: data.message };
      }
      return { success: false, message: data.message || 'Password reset failed' };
    } catch (err) {
      return { success: false, message: 'Network error resetting password' };
    }
  },

  async changePassword(currentPassword, newPassword) {
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.getToken() || ''}`
        },
        body: JSON.stringify({ currentPassword, newPassword })
      });
      return await res.json();
    } catch (err) {
      return { success: false, message: 'Network error updating password' };
    }
  },

  async updateProfile(profileData) {
    try {
      const user = this.getUser();
      const payload = { ...profileData };
      if (user && user.id) payload.id = user.id;
      if (user && user.email && !payload.email) payload.email = user.email;

      const res = await fetch('/api/auth/profile', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.getToken() || ''}`
        },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success && data.user) {
        localStorage.setItem(this.USER_KEY, JSON.stringify(data.user));
        this.updateHeader();
        if (window.WishlistEngine && data.user.wishlist) {
          window.WishlistEngine.loadUserWishlist(data.user);
        }
        return { success: true, user: data.user, message: 'Profile updated successfully' };
      }
      return { success: false, message: data.message || 'Failed to update profile' };
    } catch (err) {
      return { success: false, message: 'Network error updating profile' };
    }
  },

  async verifyOtp(email, token) {
    try {
      const res = await fetch('/api/auth/verify-otp', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, token })
      });
      const data = await res.json();
      if (data.success && data.user) {
        this._saveUserSession(data.user, data.token);
        return { success: true, user: data.user };
      }
      return { success: false, message: data.message || 'Verification failed' };
    } catch (err) {
      return { success: false, message: 'Network error verifying code' };
    }
  },

  async logout() {
    const tok = this.getToken();
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: tok ? { 'Authorization': `Bearer ${tok}` } : {}
      });
    } catch (e) {}
    this.clearSession();
    this.updateHeader();
    if (window.location.pathname.includes('/account')) window.location.href = '/';
    else window.location.reload();
  },

  updateHeader() {
    const user = this.getUser();
    document.querySelectorAll('.header-account-link, shopify-account, [data-account-trigger]').forEach(el => {
      if (user) {
        const firstName = (user.name || user.full_name || 'Account').split(' ')[0];
        el.setAttribute('href', '/account');
        el.innerHTML = `
          <div style="display:flex; align-items:center; gap:6px; text-decoration:none; color:inherit; font-weight:700; font-size:0.8rem; letter-spacing:0.04em; text-transform:uppercase; max-width:130px; overflow:hidden;">
            <span style="display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:50%; background:#111; color:#fff; font-size:0.75rem; font-weight:800; flex-shrink:0;">
               ${this.escapeHtml(firstName.charAt(0).toUpperCase())}
            </span>
             <span class="header-account-name sm-max:hidden" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:85px;">${this.escapeHtml(firstName)}</span>
          </div>
        `;
        el.onclick = (e) => {
          // let normal navigation to /account happen
        };
      } else {
        el.setAttribute('href', '/login');
        el.innerHTML = `
          <svg aria-hidden="true" fill="none" focusable="false" width="22" height="22" class="header__nav-icon icon icon-account" viewBox="0 0 24 24" stroke="#ffffff" style="color:#ffffff !important; stroke:#ffffff !important; display:block;">
            <path d="M16.125 8.75c-.184 2.478-2.063 4.5-4.125 4.5s-3.944-2.021-4.125-4.5c-.187-2.578 1.64-4.5 4.125-4.5 2.484 0 4.313 1.969 4.125 4.5Z" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M3.017 20.747C3.783 16.5 7.922 14.25 12 14.25s8.217 2.25 8.984 6.497" stroke="#ffffff" stroke-width="2" stroke-miterlimit="10"/>
          </svg>
        `;
        el.onclick = (e) => {
          if (!window.location.pathname.includes('/login') && !window.location.pathname.includes('/account')) {
            e.preventDefault();
            this.openAuthModal();
          }
        };
      }
    });
  },

  openAuthModal(defaultTab = 'login') {
    let modal = document.getElementById('alleyrich-auth-modal');
    if (!modal) {
      this.injectModalDom();
      modal = document.getElementById('alleyrich-auth-modal');
    }
    this.switchTab(defaultTab);
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
  },

  closeAuthModal() {
    const modal = document.getElementById('alleyrich-auth-modal');
    if (modal) {
      modal.style.display = 'none';
      document.body.style.overflow = '';
    }
  },

  switchTab(tab) {
    const loginForm = document.getElementById('auth-form-login');
    const otpForm = document.getElementById('auth-form-otp');
    const signupForm = document.getElementById('auth-form-signup');
    const forgotForm = document.getElementById('auth-form-forgot');
    const tabLogin = document.getElementById('auth-tab-login');
    const tabOtp = document.getElementById('auth-tab-otp');
    const tabSignup = document.getElementById('auth-tab-signup');
    const errorBox = document.getElementById('auth-error-msg');
    const successBox = document.getElementById('auth-success-msg');
    if (errorBox) errorBox.style.display = 'none';
    if (successBox) successBox.style.display = 'none';

    if (loginForm) loginForm.style.display = tab === 'login' ? 'block' : 'none';
    if (otpForm) otpForm.style.display = tab === 'otp' ? 'block' : 'none';
    if (signupForm) signupForm.style.display = tab === 'signup' ? 'block' : 'none';
    if (forgotForm) forgotForm.style.display = tab === 'forgot' ? 'block' : 'none';

    if (tabLogin) tabLogin.style.borderBottom = tab === 'login' ? '2px solid #000' : '2px solid transparent';
    if (tabLogin) tabLogin.style.color = tab === 'login' ? '#000' : '#888';

    if (tabOtp) tabOtp.style.borderBottom = tab === 'otp' ? '2px solid #000' : '2px solid transparent';
    if (tabOtp) tabOtp.style.color = tab === 'otp' ? '#000' : '#888';

    if (tabSignup) tabSignup.style.borderBottom = tab === 'signup' ? '2px solid #000' : '2px solid transparent';
    if (tabSignup) tabSignup.style.color = tab === 'signup' ? '#000' : '#888';
  },

  injectModalDom() {
    const modal = document.createElement('div');
    modal.id = 'alleyrich-auth-modal';
    modal.style.cssText = `
      position:fixed; inset:0; z-index:99999;
      background:rgba(0,0,0,0.65); backdrop-filter:blur(6px);
      display:none; align-items:center; justify-content:center;
      padding:1.5rem;
    `;

    modal.innerHTML = `
      <div style="background:#fff; color:#111; width:min(440px, 100%); border-radius:4px; padding:2rem; box-shadow:0 20px 50px rgba(0,0,0,0.3); position:relative; font-family:inherit;">
        <button type="button" onclick="AuthEngine.closeAuthModal()" style="position:absolute; top:16px; right:16px; background:none; border:none; font-size:1.5rem; cursor:pointer; color:#777; line-height:1;">✕</button>
        
        <div style="text-align:center; margin-bottom:1.25rem;">
          <h2 style="font-family:'Shippori Mincho B1', serif; font-size:1.35rem; font-weight:600; letter-spacing:0.18em; text-transform:uppercase; margin:0 0 4px;">ALLEYRICH CLUB</h2>
          <p style="color:#666; font-size:0.8rem; margin:0;">100% Free Member Access • Supabase Secured</p>
        </div>

        <div style="display:flex; border-bottom:1px solid #eee; margin-bottom:1.25rem;">
          <button id="auth-tab-login" onclick="AuthEngine.switchTab('login')" style="flex:1; background:none; border:none; padding:8px 4px; font-weight:700; font-size:0.75rem; text-transform:uppercase; cursor:pointer; border-bottom:2px solid #000; color:#000;">Sign In</button>
          <button id="auth-tab-otp" onclick="AuthEngine.switchTab('otp')" style="flex:1; background:none; border:none; padding:8px 4px; font-weight:700; font-size:0.75rem; text-transform:uppercase; cursor:pointer; border-bottom:2px solid transparent; color:#888;">Instant OTP</button>
          <button id="auth-tab-signup" onclick="AuthEngine.switchTab('signup')" style="flex:1; background:none; border:none; padding:8px 4px; font-weight:700; font-size:0.75rem; text-transform:uppercase; cursor:pointer; border-bottom:2px solid transparent; color:#888;">Register</button>
        </div>

        <div id="auth-error-msg" style="display:none; background:#fee; color:#c00; padding:8px 12px; border-radius:3px; font-size:0.8rem; margin-bottom:1rem; font-weight:600;"></div>
        <div id="auth-success-msg" style="display:none; background:#e6f9ed; color:#0d7a3e; padding:8px 12px; border-radius:3px; font-size:0.8rem; margin-bottom:1rem; font-weight:600;"></div>

        <!-- Login Form -->
        <form id="auth-form-login" onsubmit="AuthEngine.handleLoginSubmit(event)">
          <div style="margin-bottom:1rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Email Address</label>
            <input type="email" id="login-email" required placeholder="name@example.com" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div style="margin-bottom:1.25rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Password</label>
            <input type="password" id="login-password" required placeholder="••••••••" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
            <div style="display:flex; justify-content:flex-end; margin-top:6px;">
              <a href="#" onclick="event.preventDefault(); AuthEngine.switchTab('forgot')" style="font-size:0.72rem; color:#000; font-weight:700; text-decoration:underline;">Forgot password?</a>
            </div>
          </div>
          <button type="submit" id="btn-login-submit" style="width:100%; background:#000; color:#fff; border:none; padding:12px; font-weight:800; font-size:0.85rem; letter-spacing:0.06em; text-transform:uppercase; border-radius:2px; cursor:pointer;">SIGN IN</button>
        </form>

        <!-- Forgot Password Form -->
        <form id="auth-form-forgot" style="display:none;" onsubmit="AuthEngine.handleForgotSubmit(event)">
          <div style="margin-bottom:0.75rem; text-align:left;">
            <div style="font-size:0.85rem; font-weight:800; text-transform:uppercase; margin-bottom:4px; letter-spacing:0.04em;">Reset Password</div>
            <div style="font-size:0.75rem; color:#666;">Enter your account email to receive a 6-digit security code.</div>
          </div>
          <div style="margin-bottom:1rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Email Address</label>
            <input type="email" id="forgot-email" required placeholder="name@example.com" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div id="forgot-reset-fields" style="display:none;">
            <div style="margin-bottom:0.75rem;">
              <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">6-Digit Security Code</label>
              <input type="text" id="forgot-code" placeholder="123456" maxlength="8" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:1.1rem; letter-spacing:0.2em; text-align:center; font-weight:800; outline:none;">
            </div>
            <div style="margin-bottom:0.75rem;">
              <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">New Password (Min 8 Characters)</label>
              <input type="password" id="forgot-password" placeholder="••••••••" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
            </div>
            <div style="margin-bottom:1rem;">
              <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Confirm New Password</label>
              <input type="password" id="forgot-confirm-password" placeholder="••••••••" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
            </div>
          </div>
          <button type="submit" id="btn-forgot-submit" style="width:100%; background:#000; color:#fff; border:none; padding:12px; font-weight:800; font-size:0.85rem; letter-spacing:0.06em; text-transform:uppercase; border-radius:2px; cursor:pointer;">SEND RESET CODE</button>
          <div style="text-align:center; margin-top:12px;">
            <a href="#" onclick="event.preventDefault(); AuthEngine.switchTab('login')" style="font-size:0.75rem; color:#666; font-weight:700; text-decoration:underline;">&larr; Return to Sign In</a>
          </div>
        </form>

        <!-- OTP / Magic Link Form -->
        <form id="auth-form-otp" style="display:none;" onsubmit="AuthEngine.handleOtpSubmit(event)">
          <div style="margin-bottom:1rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Email Address</label>
            <input type="email" id="otp-email" required placeholder="name@example.com" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div id="otp-code-container" style="display:none; margin-bottom:1rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Verification Code (6 Digits)</label>
            <input type="text" id="otp-code" placeholder="123456" maxlength="8" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:1.1rem; letter-spacing:0.2em; text-align:center; font-weight:800; outline:none;">
          </div>
          <button type="submit" id="btn-otp-submit" style="width:100%; background:#000; color:#fff; border:none; padding:12px; font-weight:800; font-size:0.85rem; letter-spacing:0.06em; text-transform:uppercase; border-radius:2px; cursor:pointer;">SEND LOGIN CODE</button>
        </form>

        <!-- Signup Form -->
        <form id="auth-form-signup" style="display:none;" onsubmit="AuthEngine.handleSignupSubmit(event)">
          <div style="margin-bottom:0.75rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Full Name</label>
            <input type="text" id="signup-name" required placeholder="Kabir Singhania" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div style="margin-bottom:0.75rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Email Address</label>
            <input type="email" id="signup-email" required placeholder="kabir@example.com" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div style="margin-bottom:0.75rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Phone Number</label>
            <input type="tel" id="signup-phone" placeholder="+91 98200 00000" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <div style="margin-bottom:1.15rem;">
            <label style="display:block; font-size:0.72rem; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#444;">Password (Min 8 Characters)</label>
            <input type="password" id="signup-password" required placeholder="Choose a password (min 8 chars)" style="width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #ccc; border-radius:2px; font-size:0.9rem; outline:none;">
          </div>
          <button type="submit" id="btn-signup-submit" style="width:100%; background:#000; color:#fff; border:none; padding:12px; font-weight:800; font-size:0.85rem; letter-spacing:0.06em; text-transform:uppercase; border-radius:2px; cursor:pointer;">CREATE ACCOUNT</button>
        </form>
      </div>
    `;

    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) this.closeAuthModal();
    });
  },

  async handleLoginSubmit(e) {
    e.preventDefault();
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    const errBox = document.getElementById('auth-error-msg');
    const submitBtn = document.getElementById('btn-login-submit');

    submitBtn.textContent = 'SIGNING IN...';
    submitBtn.disabled = true;

    const res = await this.login(email, password);
    submitBtn.textContent = 'SIGN IN';
    submitBtn.disabled = false;

    if (res.success) {
      this.closeAuthModal();
      if (window.location.pathname.includes('/login')) {
        window.location.href = '/account';
      } else if (window.location.pathname.includes('/account') && typeof window.initAccount === 'function') {
        window.initAccount();
      }
    } else {
      errBox.textContent = res.message || 'Login failed';
      errBox.style.display = 'block';
    }
  },

  async handleForgotSubmit(e) {
    e.preventDefault();
    const emailInput = document.getElementById('forgot-email');
    const codeInput = document.getElementById('forgot-code');
    const pwdInput = document.getElementById('forgot-password');
    const confirmInput = document.getElementById('forgot-confirm-password');
    const resetFields = document.getElementById('forgot-reset-fields');
    const submitBtn = document.getElementById('btn-forgot-submit');
    const errBox = document.getElementById('auth-error-msg');
    const successBox = document.getElementById('auth-success-msg');

    errBox.style.display = 'none';
    successBox.style.display = 'none';

    // Step 1: Send Reset Code
    if (resetFields.style.display === 'none') {
      submitBtn.textContent = 'SENDING RESET CODE...';
      submitBtn.disabled = true;

      const res = await this.sendForgotPasswordCode(emailInput.value);
      submitBtn.disabled = false;

      if (res.success) {
        successBox.textContent = res.message || 'A 6-digit password reset code has been sent to your email.';
        successBox.style.display = 'block';
        resetFields.style.display = 'block';
        emailInput.readOnly = true;
        if (res.devCode) {
          codeInput.value = res.devCode;
        }
        submitBtn.textContent = 'RESET PASSWORD & SIGN IN';
        codeInput.focus();
      } else {
        errBox.textContent = res.message || 'Failed to dispatch reset code';
        errBox.style.display = 'block';
        submitBtn.textContent = 'SEND RESET CODE';
      }
    } else {
      // Step 2: Verify & Reset
      const code = (codeInput.value || '').trim();
      const newPwd = pwdInput.value || '';
      const confirmPwd = confirmInput.value || '';

      if (!code) {
        errBox.textContent = 'Please enter the 6-digit verification code';
        errBox.style.display = 'block';
        return;
      }
      if (newPwd.length < 8) {
        errBox.textContent = 'Password must be at least 8 characters long';
        errBox.style.display = 'block';
        return;
      }
      if (newPwd !== confirmPwd) {
        errBox.textContent = 'Passwords do not match';
        errBox.style.display = 'block';
        return;
      }

      submitBtn.textContent = 'RESETTING PASSWORD...';
      submitBtn.disabled = true;

      const res = await this.resetPassword(emailInput.value, code, newPwd);
      submitBtn.textContent = 'RESET PASSWORD & SIGN IN';
      submitBtn.disabled = false;

      if (res.success) {
        this.closeAuthModal();
        if (window.location.pathname.includes('/login') || window.location.pathname.includes('/account')) {
          window.location.href = '/account';
        } else {
          window.location.reload();
        }
      } else {
        errBox.textContent = res.message || 'Password reset failed';
        errBox.style.display = 'block';
      }
    }
  },

  async handleOtpSubmit(e) {
    e.preventDefault();
    const emailInput = document.getElementById('otp-email');
    const codeInput = document.getElementById('otp-code');
    const codeContainer = document.getElementById('otp-code-container');
    const submitBtn = document.getElementById('btn-otp-submit');
    const errBox = document.getElementById('auth-error-msg');
    const successBox = document.getElementById('auth-success-msg');

    errBox.style.display = 'none';
    successBox.style.display = 'none';

    // Step 1: Send OTP
    if (codeContainer.style.display === 'none') {
      submitBtn.textContent = 'SENDING CODE...';
      submitBtn.disabled = true;

      const res = await this.sendMagicLink(emailInput.value);
      submitBtn.disabled = false;

      if (res.success) {
        const cleanEmail = emailInput.value.trim();
        let devBadge = '';
        if (res.devCode) {
          devBadge = `<div style="margin-top:8px; padding:6px 10px; background:#fff3cd; color:#856404; border-radius:4px; font-size:0.75rem; font-weight:700;">Demo / Fallback Code: <span style="font-size:1rem; letter-spacing:0.12em; color:#000;">${this.escapeHtml(res.devCode)}</span></div>`;
        }
        successBox.innerHTML = `
          <div style="line-height:1.5;">
            <div style="font-weight:800; font-size:0.9rem; margin-bottom:4px;">📧 Login Code Dispatched</div>
            <div>A 6-digit verification code has been dispatched to <strong>${this.escapeHtml(cleanEmail)}</strong>.</div>
            <div style="font-size:0.75rem; color:#444; margin-top:6px;">Please check your Gmail inbox (and Spam or Promotions folder) and enter the 6-digit code below.</div>
            ${devBadge}
          </div>
        `;
        successBox.style.display = 'block';
        codeContainer.style.display = 'block';
        if (res.devCode) {
          codeInput.value = res.devCode;
        }
        emailInput.readOnly = true;
        submitBtn.textContent = 'VERIFY & SIGN IN';
        codeInput.focus();
      } else {
        errBox.textContent = res.message || 'Failed to send verification code';
        errBox.style.display = 'block';
        submitBtn.textContent = 'SEND LOGIN CODE';
      }
    } else {
      // Step 2: Verify OTP
      submitBtn.textContent = 'VERIFYING...';
      submitBtn.disabled = true;

      const res = await this.verifyOtp(emailInput.value, codeInput.value);
      submitBtn.textContent = 'VERIFY & SIGN IN';
      submitBtn.disabled = false;

      if (res.success) {
        this.closeAuthModal();
        if (window.location.pathname.includes('/login')) {
          window.location.href = '/account';
        } else if (window.location.pathname.includes('/account') && typeof window.initAccount === 'function') {
          window.initAccount();
        }
      } else {
        errBox.textContent = res.message || 'Invalid or expired code';
        errBox.style.display = 'block';
      }
    }
  },

  async handleSignupSubmit(e) {
    e.preventDefault();
    const name = document.getElementById('signup-name').value;
    const email = document.getElementById('signup-email').value;
    const phone = document.getElementById('signup-phone').value;
    const password = document.getElementById('signup-password').value;
    const errBox = document.getElementById('auth-error-msg');
    const submitBtn = document.getElementById('btn-signup-submit');

    submitBtn.textContent = 'CREATING...';
    submitBtn.disabled = true;

    const res = await this.signup({ name, email, phone, password });
    submitBtn.textContent = 'CREATE ACCOUNT';
    submitBtn.disabled = false;

    if (res.success) {
      this.closeAuthModal();
      if (window.location.pathname.includes('/login')) {
        window.location.href = '/account';
      } else if (window.location.pathname.includes('/account') && typeof window.initAccount === 'function') {
        window.initAccount();
      }
    } else {
      errBox.textContent = res.message || 'Signup failed';
      errBox.style.display = 'block';
    }
  },

  /**
   * Handle Supabase Magic Link and OAuth Callbacks from URL hash
   */
  async handleUrlAuthCallback() {
    try {
      const hash = window.location.hash ? window.location.hash.substring(1) : '';
      const search = window.location.search ? window.location.search.substring(1) : '';
      const params = new URLSearchParams(hash || search);

      const accessToken = params.get('access_token');
      const refreshToken = params.get('refresh_token');
      const errorDesc = params.get('error_description');

      if (errorDesc) {
        console.warn('Auth callback message:', errorDesc);
        return;
      }

      if (accessToken) {
        console.log('🔑 Processing Supabase email auth callback...');
        let user = null;
        let verified = false;
        try {
          const uRes = await fetch('https://shhjnxarewideotbhzby.supabase.co/auth/v1/user', {
            headers: {
              'apikey': 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InNoaGpueGFyZXdpZGVvdGJoemJ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTIzMTQ4OTAsImV4cCI6MjEwNzg5MDg5MH0.EXo3CsahywhVMbLYqinayGzpgPR4ro_UzOKsEWUjBIE',
              'Authorization': `Bearer ${accessToken}`
            }
          });
          if (uRes.ok) {
            const uData = await uRes.json();
            if (uData && uData.id && uData.email) {
              verified = true;
              user = {
                id: uData.id,
                email: uData.email,
                name: uData.user_metadata?.full_name || uData.user_metadata?.name || uData.email.split('@')[0],
                phone: uData.user_metadata?.phone || '',
                city: '',
                state: '',
                address: '',
                locality: '',
                pincode: '',
                country: 'India',
                ordersCount: 0,
                totalSpent: 0,
                tags: ['Storefront Member', 'Supabase Link Verified'],
                status: 'Active',
                wishlist: []
              };
            }
          }
        } catch (e) {}

        // Remove hash/query tokens from URL regardless of outcome
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, '', window.location.pathname);
        }

        if (!verified || !user) {
          console.warn('Auth callback token could not be verified. Refusing to create local session.');
          return;
        }

        localStorage.setItem(this.USER_KEY, JSON.stringify(user));
        localStorage.setItem(this.TOKEN_KEY, accessToken);
        if (refreshToken) localStorage.setItem('alleyrich_refresh_token', refreshToken);

        this.updateHeader();
        if (window.WishlistEngine) {
          window.WishlistEngine.syncWithServer();
        }

        // Show welcome toast
        const toast = document.createElement('div');
        toast.style.cssText = 'position:fixed; bottom:24px; right:24px; background:#000; color:#fff; padding:14px 22px; border-radius:4px; font-weight:800; font-size:0.85rem; z-index:999999; box-shadow:0 10px 30px rgba(0,0,0,0.3); letter-spacing:0.04em; text-transform:uppercase;';
        toast.textContent = '✓ SIGNED IN SUCCESSFULLY — WELCOME BACK';
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 4000);

        if (window.location.pathname.includes('/login')) {
          window.location.href = '/account';
        }
      }
    } catch (e) {
      console.warn('Error handling URL auth callback:', e);
    }
  },

  async refreshUser() {
    try {
      const user = this.getUser();
      const token = this.getToken();
      if (!user && !token) return;
      const res = await fetch(`/api/auth/me?userId=${encodeURIComponent(user?.id || '')}`, {
        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
      });
      if (this.getToken() !== token || !this.getUser() && !token) return;
      if (res.status === 401) { this.clearSession(); this.updateHeader(); return; }
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.user && this.getToken() === token) {
          // A profile refresh must never re-merge a stale bag or wishlist.
          localStorage.setItem(this.USER_KEY, JSON.stringify({...data.user, cart:this.getUser()?.cart ?? data.user.cart}));
          this.updateHeader();
        }
      }
    } catch (e) {}
  },

  init() {
    this.handleUrlAuthCallback();
    this.updateHeader();
    this.refreshUser();
  }
};

window.addEventListener('storage', event => {
  if (event.key === AuthEngine.TOKEN_KEY && !location.pathname.startsWith('/checkout')) location.reload();
  if (event.key === 'alleyrich_cart' && window.QuickBuyEngine) {
    const cart = window.QuickBuyEngine.getCart();
    if (window.AlleyRichApp) {
      window.AlleyRichApp.cart = cart;
      window.AlleyRichApp.updateCartUI();
    }
    if (window.CollectionEngine) {
      window.CollectionEngine.cart = cart;
      window.CollectionEngine.updateCartUi();
    }
    window.QuickBuyEngine.updateAllBadges();
    window.QuickBuyEngine.renderGlobalCart();
  }
});
document.addEventListener('DOMContentLoaded', () => {
  AuthEngine.init();
});

if (typeof window !== 'undefined') {
  window.AuthEngine = AuthEngine;
}
