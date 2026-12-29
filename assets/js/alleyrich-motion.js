/**
 * ALLEYRICH Motion Engine — Squash & Stretch, Anticipation, Staging,
 * Pose to Pose, Follow-through, Slow In/Slow Out, Moving in Arcs,
 * Secondary Action & Snappy Timing
 * - Snappy Timing: short durations on micro-interactions, instant tactile response,
 *   measured timing for larger panels/modals, zero interaction blocking
 * - Secondary Action: brief supporting icon, cart, chevron & notice cues
 * - Moving in Arcs: gentle curved trajectories on decorative icons, badges & floating widgets
 * - Follow-through: delayed settling of secondary items & icon glyphs after primary motion
 * - Pose to Pose: controlled Start -> Intermediate -> Final states for opening/closing
 *   menus, modal dialogs, expanding cards, image transitions, nav flows & feedback states
 * - Staging: calm backdrops, clear focal transitions & quiet sibling focus
 * - Anticipation: short preparatory cues before clicks, menus & expansions
 * - Squash & Stretch: subtle scale compression on press and smooth return on release
 */
(function () {
  'use strict';

  if (window.AlleyrichMotion) return;

  const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
  const ALL_MOTION_CLASSES = [
    'ar-squash-pop',
    'ar-squash-btn',
    'ar-squash-object',
    'ar-squash-card',
    'ar-anticipate-btn-cue',
    'ar-anticipate-icon-cue',
    'ar-anticipate-card-cue',
    'ar-anticipate-chevron-cue',
    'ar-anticipate-arrow-next',
    'ar-anticipate-arrow-prev',
    'ar-stage-focus',
    'ar-stage-soft',
    'ar-stage-notice',
    'ar-pose-image-swap',
    'ar-pose-content-flow',
    'ar-pose-feedback',
    'ar-follow-icon-glyph',
    'ar-follow-card-info',
    'ar-follow-panel-left',
    'ar-follow-panel-right',
    'ar-follow-delay-1',
    'ar-follow-delay-2',
    'ar-arc-object',
    'ar-secondary-cart-icon',
    'ar-secondary-icon-nudge',
    'ar-secondary-icon-confirm',
    'ar-feedback-action-punch',
    'ar-feedback-success',
    'ar-feedback-error',
    'ar-feedback-heart-burst',
    'ar-feedback-icon-burst'
  ];

  const lastCueTimestamp = new WeakMap();
  let pendingChipCat = null;
  let pendingChipAt = 0;
  let isPageScrolling = false;
  let scrollIdleTimer = null;
  window.addEventListener('scroll', () => {
    isPageScrolling = true;
    if (scrollIdleTimer) clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => { isPageScrolling = false; }, 160);
  }, { passive: true });

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia(REDUCED_MOTION_QUERY).matches);
  }

  /**
   * Plays a transform/opacity keyframe class cleanly and returns element to exact resting pose.
   */
  function play(el, className, fallbackMs = 260) {
    if (!el || !className || prefersReducedMotion()) return;

    const hadClass = el.classList.contains(className);
    ALL_MOTION_CLASSES.forEach(cls => el.classList.remove(cls));
    if (hadClass) void el.offsetWidth;
    el.classList.add(className);

    let cleared = false;
    const cleanup = () => {
      if (cleared) return;
      cleared = true;
      el.classList.remove(className);
      el.removeEventListener('animationend', cleanup);
    };

    el.addEventListener('animationend', cleanup, { once: true });
    setTimeout(cleanup, fallbackMs);
  }

  /**
   * Plays a temporary closing pose class before an element settles hidden.
   */
  function playClosingPose(el, closingClass, durationMs = 220, isReopeningFn) {
    if (!el || !closingClass || prefersReducedMotion()) return;
    el.classList.remove(closingClass);
    void el.offsetWidth;
    el.classList.add(closingClass);

    let cleared = false;
    const finish = () => {
      if (cleared) return;
      cleared = true;
      el.classList.remove(closingClass);
      el.removeEventListener('animationend', finish);
    };

    el.addEventListener('animationend', (e) => {
      if (e.target === el || isReopeningFn?.()) finish();
    });
    setTimeout(finish, durationMs);
  }

  function playSecondaryCartIcons() {
    document.querySelectorAll('.cart-trigger svg, .header__cart-link svg, a[aria-controls="cart-drawer"] svg, button:has(#header-cart-badge) svg, button:has(.cart-badge-count) svg')
      .forEach(svg => play(svg, 'ar-secondary-cart-icon', 240));
  }

  /**
   * Curved badge hop + supporting icon Secondary Action when cart/wishlist badge counts update.
   */
  function triggerBadgePop(badgeEl) {
    if (!badgeEl) return;
    play(badgeEl, 'ar-arc-object', 250);
    const wrapper = badgeEl.closest('.nav-icon-wrapper, .relative, .header__icon-wrapper, .header-action-item');
    const parentBtn = badgeEl.closest('a, button')
      || (wrapper ? wrapper.querySelector('a, button') : null)
      || (badgeEl.parentElement ? badgeEl.parentElement.querySelector('a, button') : null);
    if (parentBtn) {
      play(parentBtn, 'ar-feedback-icon-burst', 300);
      const isCart = badgeEl.matches('.cart-badge-count, #cart-count, #header-cart-badge, .header__cart-dot');
      const iconSvg = parentBtn.querySelector('svg');
      if (iconSvg) {
        play(iconSvg, isCart ? 'ar-secondary-cart-icon' : 'ar-secondary-icon-confirm', 240);
      }
    }
  }

  const CLICK_RULES = [
    {
      selector: '.wishlist-btn, .ar-wishlist-btn, #pdp-wishlist-btn',
      cls: 'ar-feedback-heart-burst',
      ms: 320
    },
    {
      selector: '#pdp-add-cart-btn, #qb-btn-add, #pdp-sticky-add-btn, #pdp-buy-now-btn, #qb-btn-buy-now, #global-cart-checkout-btn, .checkout-btn, #btn-submit-order, #btn-login-submit, .site-footer__newsletter-btn, button[onclick*="applyPromo"], #pdp-pincode-check-btn, .add-to-cart-btn, .btn-add-to-cart, .buy-now-btn, .btn-buy-now, .product-card__quick-add-button, .quick-buy-btn, [data-quick-buy], button[type="submit"]',
      cls: 'ar-feedback-action-punch',
      ms: 280
    },
    {
      selector: '.header-actions a, .header-actions button, .header-actions-group a, .header-actions-group button, .action-btn, .action-touch-btn, .ar-wishlist-btn, .wishlist-btn, #pdp-wishlist-btn, .product-card__quick-add-button, .quick-buy-btn, [data-quick-buy], .qty-btn, .qb-qty-btn, .cart-qty-btn, .prev-next-button, .carousel-prev-button, .carousel-next-button, [data-carousel-next], [data-carousel-prev], .circle-button, .quick-buy-close-btn, .ar-chat-trigger, #ar-ai-launcher',
      cls: 'ar-squash-object',
      ms: 250
    },
    {
      selector: '.button, .btn, .btn-primary, .btn-complete, .btn-filter-toggle, .gokwik-checkout-btn, .checkout-btn, #btn-submit-order, .qb-btn, .qb-add-btn, .qb-btn-add, .qb-btn-buy-now, .qb-checkout-btn, .add-to-cart-btn, .buy-now-btn, .btn-add-to-cart, .btn-buy-now, .cookie-popup__btn, #cookie-btn-accept, #cookie-btn-essential, .ar-size-modal-close, .hero-cta, #pdp-pincode-check-btn, #pdp-sticky-add-btn, #global-cart-checkout-btn, #global-express-upi, #global-express-cod, .site-footer__newsletter-btn, .size-option-pill, .size-pill, .qb-size-pill, .category-chip, .mobile-cat-chip, .filter-chip, .filter-chip-btn, .variant-pill, .ar-size-tab, .ar-size-unit-btn, button[type="submit"]',
      cls: 'ar-squash-btn',
      ms: 240
    },
    {
      selector: '.payment-option, product-card, .product-card',
      cls: 'ar-squash-card',
      ms: 230
    }
  ];

  const ANTICIPATION_CUE_RULES = [
    {
      selector: '.prev-next-button--next, .carousel-next-button, [data-carousel-next]',
      targetSelector: 'svg',
      cls: 'ar-anticipate-arrow-next',
      ms: 180
    },
    {
      selector: '.prev-next-button--prev, .carousel-prev-button, [data-carousel-prev]',
      targetSelector: 'svg',
      cls: 'ar-anticipate-arrow-prev',
      ms: 180
    },
    {
      selector: '.nav-item-dropdown > .header-nav-link, .header__menu-disclosure > summary, .mobile-accordion-header, .accordion-header',
      targetSelector: 'svg',
      cls: 'ar-anticipate-chevron-cue',
      fallbackSelf: true,
      ms: 170
    },
    {
      selector: '.header-actions a, .header-actions button, .header-actions-group a, .header-actions-group button, .action-btn, .action-touch-btn, .ar-wishlist-btn, .wishlist-btn, #pdp-wishlist-btn, .product-card__quick-add-button, .quick-buy-btn, [data-quick-buy], .qty-btn, .qb-qty-btn, .cart-qty-btn, .ar-chat-trigger, #ar-ai-launcher',
      cls: 'ar-anticipate-icon-cue',
      ms: 170
    },
    {
      selector: '.button, .btn, .btn-primary, .btn-complete, .btn-filter-toggle, .gokwik-checkout-btn, .checkout-btn, #btn-submit-order, .qb-btn, .qb-add-btn, .qb-btn-add, .qb-btn-buy-now, .qb-checkout-btn, .add-to-cart-btn, .buy-now-btn, .btn-add-to-cart, .btn-buy-now, .cookie-popup__btn, #cookie-btn-accept, #cookie-btn-essential, .hero-cta, #pdp-pincode-check-btn, #pdp-sticky-add-btn, #global-cart-checkout-btn, #global-express-upi, #global-express-cod, .site-footer__newsletter-btn, button[type="submit"], .size-option-pill, .size-pill, .qb-size-pill, .category-chip, .filter-chip-btn',
      cls: 'ar-anticipate-btn-cue',
      ms: 175
    },
    {
      selector: 'product-card, .product-card',
      cls: 'ar-anticipate-card-cue',
      ms: 185
    }
  ];

  function stageTargetChanges(target) {
    if (target.closest('.pdp-thumb-img')) {
      const mainImg = document.getElementById('main-product-img');
      if (mainImg) play(mainImg, 'ar-pose-image-swap', 230);
    }
    if (target.closest('.size-option-pill')) {
      const pricing = document.querySelector('.pdp-pricing');
      if (pricing) play(pricing, 'ar-pose-content-flow', 220);
    }
    if (target.closest('.ar-size-tab, .ar-size-unit-btn')) {
      const table = document.getElementById('ar-size-table');
      if (table) play(table, 'ar-pose-content-flow', 220);
    }
    if (target.closest('.category-chip, .filter-chip-btn')) {
      const grid = document.getElementById('product-grid') || document.getElementById('products-grid') || document.querySelector('.product-grid');
      if (grid) play(grid, 'ar-pose-content-flow', 230);
    }
  }

  function playFollowThroughList(nodes, sideClass) {
    if (prefersReducedMotion() || !nodes || !nodes.length) return;
    const delayClasses = ['', 'ar-follow-delay-1', 'ar-follow-delay-2'];
    Array.from(nodes).slice(0, 6).forEach((el, idx) => {
      if (!el) return;
      el.classList.remove(sideClass, 'ar-follow-delay-1', 'ar-follow-delay-2');
      void el.offsetWidth;
      const dCls = delayClasses[Math.min(Math.floor(idx / 2), 2)];
      el.classList.add(sideClass);
      if (dCls) el.classList.add(dCls);

      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        el.classList.remove(sideClass, 'ar-follow-delay-1', 'ar-follow-delay-2');
        el.removeEventListener('animationend', cleanup);
      };
      el.addEventListener('animationend', cleanup, { once: true });
      setTimeout(cleanup, 300);
    });
  }

  function applySecondaryActions(target) {
    // 1. Cart button & Add-to-Cart click -> supporting shopping-bag icon dip-and-lift
    if (target.closest('.cart-trigger, [data-open-cart], [aria-controls="cart-drawer"], .header__cart-link a, #pdp-add-cart-btn, #qb-btn-add, #pdp-sticky-add-btn, .product-card__quick-add-button, .quick-buy-btn, [data-quick-buy], .add-to-cart-btn, .btn-add-to-cart')) {
      playSecondaryCartIcons();
    }

    // 2. Pincode check click -> supporting Delhivery truck icon nudge
    if (target.closest('#pdp-pincode-check-btn')) {
      const truck = document.querySelector('.delhivery-estimator svg');
      if (truck) play(truck, 'ar-secondary-icon-nudge', 210);
    }

    // 3. Express payment CTA click -> supporting inner icon/span nudge
    const expressBtn = target.closest('#global-express-upi, #global-express-cod');
    if (expressBtn) {
      const inner = expressBtn.querySelector('span');
      if (inner) play(inner, 'ar-secondary-icon-nudge', 210);
    }

    function burstActionTriggers(selector) {
      const seen = new Set();
      document.querySelectorAll(selector).forEach(node => {
        const trigger = node.matches('a, button') ? node : (node.querySelector('a, button') || node.closest('a, button') || node);
        if (!seen.has(trigger)) {
          seen.add(trigger);
          play(trigger, 'ar-feedback-icon-burst', 300);
        }
      });
    }

    // 4. Item wishlist save -> supporting header wishlist heart confirmation & icon burst
    if (target.closest('.wishlist-btn, .ar-wishlist-btn, #pdp-wishlist-btn')) {
      document.querySelectorAll('#wishlist-header-btn svg, .header__wishlist-link svg, .header-actions a[href*="view=wishlist"] svg, .header-actions-group a[href*="view=wishlist"] svg')
        .forEach(svg => play(svg, 'ar-secondary-icon-confirm', 210));
      burstActionTriggers('#wishlist-header-btn, .header__wishlist-link, .header-actions a[href*="view=wishlist"], .header-actions-group a[href*="view=wishlist"]');
    }

    // 5. Add-to-cart action -> supporting header cart trigger icon burst
    if (target.closest('#pdp-add-cart-btn, #qb-btn-add, #pdp-sticky-add-btn, .add-to-cart-btn, .btn-add-to-cart, .product-card__quick-add-button')) {
      burstActionTriggers('#cart-drawer-trigger, .cart-trigger, .header__cart-link, a[aria-controls="cart-drawer"], a[href*="/cart"]');
    }

    // 5. Interactive card selection -> supporting quick-add or radio indicator confirm
    const card = target.closest('product-card, .product-card');
    if (card && !target.closest('button, a.ar-wishlist-btn')) {
      const qaBtn = card.querySelector('.product-card__quick-add-button');
      if (qaBtn) play(qaBtn, 'ar-secondary-icon-confirm', 200);
    }
    const payOpt = target.closest('.payment-option');
    if (payOpt) {
      const radio = payOpt.querySelector('input[type="radio"]');
      if (radio) play(radio, 'ar-secondary-icon-confirm', 200);
    }
  }

  function applyFollowThroughClicks(target) {
    // 1. Secondary inner glyph follows icon button compression/release
    const iconTrigger = target.closest('.header-actions a, .header-actions button, .header-actions-group a, .header-actions-group button, .action-btn, .action-touch-btn, .prev-next-button, .carousel-prev-button, .carousel-next-button, [data-carousel-next], [data-carousel-prev], .circle-button, .ar-chat-trigger, #ar-ai-launcher, .mobile-accordion-header, .accordion-header');
    if (iconTrigger && !iconTrigger.disabled && !target.closest('.ar-wishlist-btn, .wishlist-btn, #pdp-wishlist-btn') && !iconTrigger.matches('.cart-trigger, [data-open-cart], [aria-controls="cart-drawer"]')) {
      const chatIconWrap = iconTrigger.classList.contains('ar-chat-trigger') ? iconTrigger.querySelector('.ar-chat-trigger__icon') : null;
      if (chatIconWrap) {
        play(chatIconWrap, 'ar-arc-object', 240);
      } else {
        const glyph = iconTrigger.querySelector('svg, img');
        if (glyph) play(glyph, 'ar-follow-icon-glyph', 220);
      }
    }

    // 2. Product card metadata settles subtly after card selection tap
    const card = target.closest('product-card, .product-card');
    if (card && !target.closest('button, a.ar-wishlist-btn')) {
      const info = card.querySelector('.product-card__info');
      if (info) play(info, 'ar-follow-card-info', 220);
    }
  }

  function handleClick(e) {
    if (prefersReducedMotion()) return;
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    const clickedChip = target.closest('.category-chip');
    if (clickedChip) {
      pendingChipCat = clickedChip.dataset.cat || 'all';
      pendingChipAt = Date.now();
    }

    stageTargetChanges(target);
    applyFollowThroughClicks(target);
    applySecondaryActions(target);

    for (const rule of CLICK_RULES) {
      const el = target.closest(rule.selector);
      if (el && !el.disabled) {
        play(el, rule.cls, rule.ms);
        return;
      }
    }
  }

  function handleChange(e) {
    if (prefersReducedMotion()) return;
    const target = e.target;
    if (!target) return;
    if (target.id === 'sort-select') {
      const grid = document.getElementById('product-grid') || document.getElementById('products-grid') || document.querySelector('.product-grid');
      if (grid) play(grid, 'ar-pose-content-flow', 230);
    }
  }

  function handlePreparatoryCue(e) {
    if (isPageScrolling || prefersReducedMotion()) return;
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    if (e.type === 'pointerenter' && e.pointerType === 'touch') return;

    const now = performance.now();
    for (const rule of ANTICIPATION_CUE_RULES) {
      const match = target.closest(rule.selector);
      if (!match || match.disabled) continue;
      if (e.type === 'pointerenter' && e.target !== match) continue;

      const animEl = rule.targetSelector
        ? (match.querySelector(rule.targetSelector) || (rule.fallbackSelf ? match : null))
        : match;
      if (!animEl) return;

      if (animEl.matches && animEl.matches('.category-chip') && pendingChipAt && (Date.now() - pendingChipAt < 260)) return;
      if (ALL_MOTION_CLASSES.some(c => animEl.classList.contains(c) && !c.startsWith('ar-anticipate-'))) return;

      const prev = lastCueTimestamp.get(animEl) || 0;
      if (now - prev < 190) return;

      lastCueTimestamp.set(animEl, now);
      play(animEl, rule.cls, rule.ms);
      return;
    }
  }

  /**
   * Observes class transitions on menus/modals to run deterministic closing poses
   * and observes inline notification/loading state feedback.
   */
  function setupPoseAndFeedbackObservers() {
    if (prefersReducedMotion() || typeof MutationObserver === 'undefined') return;

    // Watch direct body additions once (debounced) so async-injected drawers/modals still bind without layout churn.
    if (document.body && !document.body.dataset.arBodyPoseObserved) {
      document.body.dataset.arBodyPoseObserved = 'true';
      let rebindTimer = null;
      const bodyObs = new MutationObserver((mutations) => {
        let relevant = false;
        for (const m of mutations) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && (n.id === 'quick-buy-drawer' || n.id === 'ar-ai-modal' || n.id === 'sidebar-menu' || n.matches?.('.nav-item-dropdown, [id*="drawer"], [id*="modal"]') || n.querySelector?.('#quick-buy-drawer, #ar-ai-modal, #sidebar-menu, .nav-item-dropdown'))) {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
        }
        if (!relevant) return;
        if (rebindTimer) clearTimeout(rebindTimer);
        rebindTimer = setTimeout(setupPoseAndFeedbackObservers, 220);
      });
      bodyObs.observe(document.body, { childList: true });
    }

    // 1. Dropdown Menus Closing Pose (.nav-item-dropdown.is-open removal + hover exit)
    document.querySelectorAll('.nav-item-dropdown').forEach(dropdown => {
      if (dropdown.dataset.arPoseObserved) return;
      dropdown.dataset.arPoseObserved = 'true';
      let wasOpen = dropdown.classList.contains('is-open');
      const obs = new MutationObserver(() => {
        const isOpen = dropdown.classList.contains('is-open');
        const menu = dropdown.querySelector('.nav-dropdown-menu');
        if (!menu) return;
        if (isOpen && !wasOpen) {
          menu.classList.remove('ar-pose-menu-closing');
        } else if (!isOpen && wasOpen) {
          playClosingPose(menu, 'ar-pose-menu-closing', 165, () => dropdown.classList.contains('is-open'));
        }
        wasOpen = isOpen;
      });
      obs.observe(dropdown, { attributes: true, attributeFilter: ['class'] });

      dropdown.addEventListener('pointerenter', () => {
        const menu = dropdown.querySelector('.nav-dropdown-menu');
        if (menu) menu.classList.remove('ar-pose-menu-closing');
      });
      dropdown.addEventListener('pointerleave', (ev) => {
        if (ev.pointerType === 'touch' || dropdown.classList.contains('is-open')) return;
        const menu = dropdown.querySelector('.nav-dropdown-menu');
        if (menu) {
          playClosingPose(menu, 'ar-pose-menu-closing', 165, () => dropdown.matches(':hover') || dropdown.classList.contains('is-open'));
        }
      });
    });

    // 2. Quick-Buy Drawer Closing Pose (#quick-buy-drawer.active removal)
    const qbDrawer = document.getElementById('quick-buy-drawer');
    if (qbDrawer && !qbDrawer.dataset.arPoseModalObserved) {
      qbDrawer.dataset.arPoseModalObserved = 'true';
      let wasOpen = qbDrawer.classList.contains('active');
      const obs = new MutationObserver(() => {
        const isOpen = qbDrawer.classList.contains('active');
        if (isOpen && !wasOpen) {
          qbDrawer.classList.remove('ar-pose-qb-closing');
        } else if (!isOpen && wasOpen) {
          playClosingPose(qbDrawer, 'ar-pose-qb-closing', 195, () => qbDrawer.classList.contains('active'));
        }
        wasOpen = isOpen;
      });
      obs.observe(qbDrawer, { attributes: true, attributeFilter: ['class'] });
    }

    // 3. Feedback / Status Containers (#pdp-pincode-result, auth/checkout/track feedback & alerts)
    function isFeedbackVisible(node) {
      if (!node || node.hidden || node.style.display === 'none') return false;
      if (window.getComputedStyle && window.getComputedStyle(node).display === 'none') return false;
      return node.textContent.trim().length > 0;
    }

    function classifyFeedback(id, node) {
      if (id === 'auth-error-msg' || id === 'error-alert' || id === 'error-message') return 'error';
      if (id === 'auth-success-msg' || id === 'success-alert') return 'success';
      const inlineColor = (node.style && node.style.color ? node.style.color : '').toLowerCase().trim();
      const compColor = (window.getComputedStyle ? window.getComputedStyle(node).color : '').toLowerCase().trim();
      const color = inlineColor || compColor;
      const txt = node.textContent || '';
      const errorColors = ['#c5312d', '#e50914', '#c00', '#dc2626', '#ef4444', '#b91c1c', 'rgb(197, 49, 45)', 'rgb(229, 9, 20)', 'rgb(204, 0, 0)', 'rgb(255, 107, 107)', 'rgb(220, 38, 38)', 'rgb(239, 68, 68)'];
      const successColors = ['#2e7d32', '#0d7a3e', '#4ade80', '#16a34a', '#15803d', 'rgb(46, 125, 50)', 'rgb(13, 122, 62)', 'rgb(74, 222, 128)', 'rgb(22, 163, 74)'];
      if (errorColors.includes(color) || /⚠️|❌|invalid|please enter|failed|error|not currently serviceable|no shipment|unable to connect|expired|already/i.test(txt)) {
        return 'error';
      }
      if (successColors.includes(color) || /✓|✅|applied|saved ₹|welcome|confirmed|success|sent|2-3 days via delhivery/i.test(txt)) {
        return 'success';
      }
      return 'notice';
    }

    ['pdp-pincode-result', 'auth-error-msg', 'auth-success-msg', 'error-alert', 'success-alert', 'error-message', 'discount-applied-msg', 'search-active-banner'].forEach(id => {
      const node = document.getElementById(id);
      if (!node || node.dataset.arObserved) return;
      node.dataset.arObserved = 'true';
      let lastVisible = isFeedbackVisible(node);
      let lastText = node.textContent;
      const obs = new MutationObserver(() => {
        const isVisible = isFeedbackVisible(node);
        if (isVisible && (!lastVisible || node.textContent !== lastText)) {
          lastText = node.textContent;
          const kind = classifyFeedback(id, node);
          if (kind === 'error') {
            play(node, 'ar-feedback-error', 420);
            if (id === 'pdp-pincode-result') {
              const pinInput = document.getElementById('pdp-pincode-input');
              if (pinInput) play(pinInput, 'ar-feedback-error', 420);
            } else if (id === 'discount-applied-msg') {
              const promoInput = document.getElementById('discount-code');
              if (promoInput) play(promoInput, 'ar-feedback-error', 420);
            }
          } else if (kind === 'success') {
            play(node, 'ar-feedback-success', 420);
          } else {
            play(node, 'ar-pose-feedback', 220);
          }
          if (id === 'pdp-pincode-result') {
            const truck = document.querySelector('.delhivery-estimator svg');
            if (truck) play(truck, 'ar-secondary-icon-nudge', 210);
          }
        } else if (!isVisible) {
          lastText = '';
        }
        lastVisible = isVisible;
      });
      obs.observe(node, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    });

    // 3b. Collections Category Chips (#category-chips rebuilds innerHTML on click)
    const chipsWrap = document.getElementById('category-chips');
    if (chipsWrap && !chipsWrap.dataset.arChipObserved) {
      chipsWrap.dataset.arChipObserved = 'true';
      const chipObs = new MutationObserver(() => {
        if (pendingChipAt && (Date.now() - pendingChipAt < 350)) {
          const cat = pendingChipCat;
          const freshChip = (cat && chipsWrap.querySelector(`.category-chip[data-cat="${cat}"]`)) || chipsWrap.querySelector('.category-chip.active');
          pendingChipCat = null;
          pendingChipAt = Date.now();
          if (freshChip) play(freshChip, 'ar-squash-btn', 240);
        }
      });
      chipObs.observe(chipsWrap, { childList: true });
    }

    // 4. Collections Grid & Count Feedback (#page-count-text transition when loading finishes)
    const countEl = document.getElementById('page-count-text');
    if (countEl && !countEl.dataset.arObserved) {
      countEl.dataset.arObserved = 'true';
      let lastVal = countEl.textContent;
      const obs = new MutationObserver(() => {
        if (countEl.textContent !== lastVal) {
          lastVal = countEl.textContent;
          play(countEl, 'ar-pose-feedback', 210);
          const grid = document.getElementById('product-grid');
          if (grid && grid.children.length > 0) {
            play(grid, 'ar-pose-content-flow', 230);
          }
        }
      });
      obs.observe(countEl, { childList: true, characterData: true, subtree: true });
    }
    // 5. Navigation Panels & Slide Drawers Follow-through (secondary items settle after slide stops)
    const drawerConfigs = [
      { id: 'mobile-nav-drawer', side: 'ar-follow-panel-left', childSel: 'nav > a, nav > .mobile-accordion' },
      { id: 'filter-drawer-aside', side: 'ar-follow-panel-right', childSel: '.filter-section-title, .filter-chips-wrap' },
      { id: 'cart-drawer-aside', side: 'ar-follow-panel-right', childSel: ':scope > div, #cart-items-container, .cart-footer' },
      { id: 'global-cart-drawer', side: 'ar-follow-panel-right', childSel: ':scope > div, .global-free-shipping-bar, #global-cart-items' }
    ];
    drawerConfigs.forEach(cfg => {
      const drawer = document.getElementById(cfg.id);
      if (!drawer || drawer.dataset.arFollowObserved) return;
      drawer.dataset.arFollowObserved = 'true';
      const checkOpen = () => drawer.classList.contains('is-open') ||
        drawer.classList.contains('active') ||
        /^translate[XY]\(0(px)?\)$/i.test((drawer.style.transform || '').trim());
      let wasOpen = checkOpen();
      const obs = new MutationObserver(() => {
        const isOpen = checkOpen();
        if (isOpen && !wasOpen) {
          playFollowThroughList(drawer.querySelectorAll(cfg.childSel), cfg.side);
        }
        wasOpen = isOpen;
      });
      obs.observe(drawer, { attributes: true, attributeFilter: ['style', 'class'] });
    });

    const sidebarMenu = document.getElementById('sidebar-menu');
    if (sidebarMenu && !sidebarMenu.dataset.arFollowObserved) {
      sidebarMenu.dataset.arFollowObserved = 'true';
      let wasOpen = sidebarMenu.hasAttribute('open');
      const obs = new MutationObserver(() => {
        const isOpen = sidebarMenu.hasAttribute('open');
        if (isOpen && !wasOpen) {
          playFollowThroughList(sidebarMenu.querySelectorAll('.header-sidebar__main-panel .header-sidebar__linklist > li'), 'ar-follow-panel-left');
        }
        wasOpen = isOpen;
      });
      obs.observe(sidebarMenu, { attributes: true, attributeFilter: ['open'] });

      sidebarMenu.querySelectorAll('.header-sidebar__sub-panel').forEach(sub => {
        if (sub.dataset.arSubFollowObserved) return;
        sub.dataset.arSubFollowObserved = 'true';
        let wasHidden = sub.hasAttribute('hidden');
        const subObs = new MutationObserver(() => {
          const isHidden = sub.hasAttribute('hidden');
          if (!isHidden && wasHidden) {
            playFollowThroughList(sub.querySelectorAll('.header-sidebar__linklist > li'), 'ar-follow-panel-left');
          }
          wasHidden = isHidden;
        });
        subObs.observe(sub, { attributes: true, attributeFilter: ['hidden'] });
      });
    }

    // 6. Floating AI Assistant Closing Arc (#ar-ai-modal display flex -> none)
    const aiModal = document.getElementById('ar-ai-modal');
    if (aiModal && !aiModal.dataset.arArcObserved) {
      aiModal.dataset.arArcObserved = 'true';
      let wasAiOpen = aiModal.style.display === 'flex';
      const obs = new MutationObserver(() => {
        const isAiOpen = aiModal.style.display === 'flex';
        if (isAiOpen && !wasAiOpen) {
          aiModal.classList.remove('ar-pose-ai-closing');
        } else if (!isAiOpen && wasAiOpen) {
          playClosingPose(aiModal, 'ar-pose-ai-closing', 205, () => aiModal.style.display === 'flex');
        }
        wasAiOpen = isAiOpen;
      });
      obs.observe(aiModal, { attributes: true, attributeFilter: ['style'] });
    }
  }

  function handleSubmit(e) {
    if (prefersReducedMotion()) return;
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitBtn = (e.submitter && e.submitter.matches && e.submitter.matches('button, input[type="submit"]'))
      ? e.submitter
      : form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    if (submitBtn) {
      play(submitBtn, 'ar-feedback-action-punch', 280);
    }
  }

  function handleInvalid(e) {
    if (prefersReducedMotion()) return;
    const field = e.target;
    if (!(field instanceof HTMLElement)) return;
    const now = Date.now();
    const last = lastCueTimestamp.get(field) || 0;
    if (now - last < 160) return;
    lastCueTimestamp.set(field, now);
    play(field, 'ar-feedback-error', 420);
  }

  window.addEventListener('click', handleClick, true);
  document.addEventListener('change', handleChange, true);
  document.addEventListener('submit', handleSubmit, true);
  document.addEventListener('invalid', handleInvalid, true);
  document.addEventListener('pointerenter', handlePreparatoryCue, true);
  document.addEventListener('focusin', handlePreparatoryCue, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupPoseAndFeedbackObservers);
  } else {
    setupPoseAndFeedbackObservers();
  }

  // Re-run observer binding gently after dynamically injected QuickBuy/Auth/SizeGuide modals mount
  window.addEventListener('load', setupPoseAndFeedbackObservers);

  window.AlleyrichMotion = {
    play,
    triggerBadgePop,
    setupPoseAndFeedbackObservers,
    prefersReducedMotion
  };
})();
