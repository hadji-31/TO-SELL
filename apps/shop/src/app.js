import { supabase, config, isConfigured, imageUrl, whatsappUrl } from './supabase.js';

/* --------------------------------------------------------------------------
   State
   -------------------------------------------------------------------------- */
const CART_KEY = 'tosell_shop_cart_v1';
const LOYALTY_KEY = 'tosell_loyalty_code_v1';
const ORDER_KEY = 'tosell_last_order_v1';
const ACCOUNT_KEY = 'tosell_customer_token_v1';
const OFFLINE_KEY = 'tosell_shop_offline_v1';
const MAX_QTY = 99;

const state = {
  store: null,
  products: [],
  promotions: [],
  categories: [],
  offline: navigator.onLine === false,
  cart: readCart(),
  query: '',
  category: 'all',
  sort: 'name',
  selected: null,
  loading: true,
  submitting: false,
  clientId: null,
  lastOrderCode: readStorage(ORDER_KEY, ''),
  savedLoyaltyCode: readStorage(LOYALTY_KEY, ''),
  accountToken: readStorage(ACCOUNT_KEY, ''),
  account: null,
  accountTab: 'login',
  accountBusy: false,
  accountRewards: [],
  accountRedemptions: [],
  accountRewardsLoading: false,
  accountInvoices: [],
  accountDebtTotal: 0,
  accountInvoicesLoading: false
};

let booted = false;

/* --------------------------------------------------------------------------
   Tiny utilities
   -------------------------------------------------------------------------- */
function $(selector, root = document) {
  return root.querySelector(selector);
}

function escapeHtml(value) {
  const div = document.createElement('div');
  div.textContent = value == null ? '' : String(value);
  return div.innerHTML;
}

function formatNumber(value) {
  try {
    return Number(value || 0).toLocaleString('ar-DZ-u-nu-latn', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2
    });
  } catch {
    return String(value || 0);
  }
}

function currency() {
  return state.store?.currency || 'دج';
}

function formatMoney(value) {
  try {
    return `${Number(value || 0).toLocaleString('ar-DZ-u-nu-latn', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })} ${currency()}`;
  } catch {
    return `${Number(value || 0).toFixed(2)} ${currency()}`;
  }
}

function formatDate(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString('ar-DZ-u-nu-latn', {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
  } catch {
    return String(value);
  }
}

function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : raw;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (value == null || value === '') localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage can be unavailable in private mode */
  }
}

function readCart() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && item.productId && item.name)
      .map((item) => ({
        productId: String(item.productId),
        name: String(item.name),
        price: Number(item.price) || 0,
        originalPrice: Number(item.originalPrice) || 0,
        imagePath: item.imagePath || '',
        stockStatus: item.stockStatus || 'in',
        quantity: Math.min(MAX_QTY, Math.max(1, parseInt(item.quantity, 10) || 1))
      }));
  } catch {
    return [];
  }
}

function saveCart() {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(state.cart));
  } catch {
    /* ignore quota errors */
  }
}

/* --------------------------------------------------------------------------
   Offline snapshot + PWA
   -------------------------------------------------------------------------- */
let deferredInstallPrompt = null;

function readOfflineSnapshot() {
  try {
    const raw = localStorage.getItem(OFFLINE_KEY);
    if (!raw) return null;
    const snapshot = JSON.parse(raw);
    if (!snapshot?.store || !Array.isArray(snapshot.products)) return null;
    return snapshot;
  } catch {
    return null;
  }
}

function saveOfflineSnapshot() {
  if (!state.store) return;
  try {
    localStorage.setItem(OFFLINE_KEY, JSON.stringify({
      store: state.store,
      products: state.products,
      promotions: state.promotions,
      savedAt: Date.now()
    }));
  } catch {
    /* ignore quota errors */
  }
}

function showOfflineBanner() {
  const banner = document.getElementById('offlineBanner');
  if (!banner) return;
  banner.hidden = !(state.offline || navigator.onLine === false);
}

function applyOfflineSnapshot(snapshot) {
  state.store = snapshot.store;
  state.products = Array.isArray(snapshot.products) ? snapshot.products : [];
  state.promotions = Array.isArray(snapshot.promotions) ? snapshot.promotions : [];
  state.offline = true;
  state.loading = false;
  applyStore();
  renderAll();
  showOfflineBanner();
  toast('أنت غير متصل — يتم عرض آخر بيانات محفوظة.', 'warning', 6000);
}

function isNetworkFailure(error) {
  if (!error) return false;
  if (error instanceof TypeError) return true;
  return /failed to fetch|networkerror|network error|load failed|fetch failed|timeout|offline/i
    .test(String(error.message || error));
}

function setupPwa() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        /* the app still works without the worker */
      });
    });
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    document.querySelectorAll('[data-install-app]').forEach((el) => { el.hidden = false; });
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    document.querySelectorAll('[data-install-app]').forEach((el) => { el.hidden = true; });
    toast('تم تثبيت التطبيق.', 'success');
  });

  if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone) {
    document.querySelectorAll('[data-install-app]').forEach((el) => { el.hidden = true; });
  }
}

async function installApp() {
  if (!deferredInstallPrompt) {
    toast('استخدم خيار «تثبيت التطبيق» من قائمة المتصفح.', 'info');
    return;
  }

  deferredInstallPrompt.prompt();
  try {
    await deferredInstallPrompt.userChoice;
  } catch {
    /* ignore */
  }
  deferredInstallPrompt = null;
  document.querySelectorAll('[data-install-app]').forEach((el) => { el.hidden = true; });
}

async function handleOnline() {
  state.offline = false;
  showOfflineBanner();
  try {
    await loadStore();
    applyStore();
    await Promise.all([loadCatalog(), loadPromotions()]);
    state.loading = false;
    renderAll();
    saveOfflineSnapshot();
    toast('عاد الاتصال. تم تحديث المتجر.', 'success');
  } catch (error) {
    console.warn('Shop refresh after reconnect failed:', error);
  }
}

function handleOffline() {
  state.offline = true;
  showOfflineBanner();
}

function uuid() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value == null ? '' : String(value);
}

function setHidden(id, hidden) {
  const el = document.getElementById(id);
  if (el) el.hidden = hidden;
}

function toast(message, type = 'info', timeout = 3600) {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const icons = {
    success: 'fa-circle-check',
    error: 'fa-circle-exclamation',
    warning: 'fa-triangle-exclamation',
    info: 'fa-circle-info'
  };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<i class="fas ${icons[type] || icons.info}"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateX(30px)';
    el.style.transition = 'all .25s ease';
    window.setTimeout(() => el.remove(), 260);
  }, timeout);
}

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('no-scroll');
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  if (!document.querySelector('.modal-overlay.open') && !document.getElementById('cartDrawer')?.classList.contains('open')) {
    document.body.classList.remove('no-scroll');
  }
}

function closeAllModals() {
  document.querySelectorAll('.modal-overlay.open').forEach((modal) => {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  });
  closeCart();
  document.body.classList.remove('no-scroll');
}

function errorMessage(code) {
  const messages = {
    name_required: 'أدخل اسمك الكامل.',
    phone_invalid: 'رقم الهاتف غير صالح. أدخل رقماً من 8 إلى 15 رقماً.',
    address_required: 'أدخل عنوان التوصيل.',
    cart_empty: 'السلة فارغة.',
    too_many_orders: 'لديك طلبات قيد المراجعة. انتظر تأكيد البائع.',
    too_fast: 'أرسلت طلباً للتو. انتظر نصف دقيقة ثم أعد المحاولة.',
    product_unavailable: 'أحد المنتجات لم يعد متوفراً. حدّث السلة.',
    out_of_stock: 'أحد المنتجات نفد من المخزون. حدّث السلة.',
    insufficient_stock: 'الكمية المطلوبة لم تعد متوفرة. عدّل السلة.',
    quantity_invalid: 'كمية غير صالحة.',
    store_unavailable: 'المتجر غير متاح حالياً.',
    code_invalid: 'الرمز غير صالح.',
    not_found: 'لم نجد هذا الرمز.',
    server_error: 'حدث خطأ غير متوقع. حاول مرة أخرى.',
    account_exists: 'يوجد حساب مفعّل لهذه البطاقة. سجّل الدخول أو اطلب من البائع إعادة تعيين رمز الدخول.',
    invalid: 'رقم الهاتف أو الرمز أو رمز الدخول غير صحيح.',
    too_many_attempts: 'محاولات كثيرة. انتظر 15 دقيقة ثم حاول مجدداً.',
    use_card_code: 'هذا الهاتف مرتبط بأكثر من بطاقة. استخدم رمز البطاقة.',
    session_expired: 'انتهت الجلسة. سجّل الدخول من جديد.',
    pin_invalid: 'رمز الدخول يجب أن يكون من 4 إلى 6 أرقام.',
    identifier_invalid: 'أدخل رقم الهاتف أو رمز البطاقة.',
    insufficient_points: 'نقاطك غير كافية لهذه المكافأة.',
    reward_not_found: 'هذه المكافأة غير متاحة.',
    idempotency_required: 'تعذر تأكيد العملية. أعد المحاولة.',
    not_pending: 'طلب الاستبدال لم يعد قيد الانتظار.'
  };
  return messages[code] || 'حدث خطأ. حاول مرة أخرى.';
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
// Local-only debug hook so the shop UI can be previewed without Supabase.
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  window.__tosellShop = {
    state,
    renderAll,
    applyStore,
    renderCart,
    openProduct,
    openCart,
    closeCart,
    openCheckout,
    openLoyalty,
    openTrack,
    openAccount,
    renderAccountPanel,
    renderAccountDebtSection,
    renderAccountInvoicesSection,
    cardFrontInner,
    cardStageHtml
  };
}

document.addEventListener('DOMContentLoaded', boot);
if (document.readyState !== 'loading') boot();

function boot() {
  if (booted) return;
  booted = true;

  bindEvents();
  setupPwa();
  showOfflineBanner();
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);

  if (!isConfigured || !supabase) {
    showSetup();
    return;
  }

  init();
}

function showSetup() {
  setHidden('setupBanner', false);
  setText('storeTagline', 'أكمل إعداد Supabase لعرض المنتجات');
  setText('catalogStateText', 'أضف رابط Supabase والمفتاح العام في ملف config.js ثم أعد تحميل الصفحة.');
  const stateBox = document.getElementById('catalogState');
  if (stateBox) {
    stateBox.hidden = false;
    stateBox.classList.add('error');
    stateBox.querySelector('i')?.classList.add('fa-gear');
  }
  setHidden('productsGrid', true);
  setHidden('emptyState', true);
  const checkoutBtn = $('#checkoutBtn');
  if (checkoutBtn) checkoutBtn.disabled = true;
}

async function init() {
  renderSkeletons();
  try {
    await loadStore();
    applyStore();
    await Promise.all([loadCatalog(), loadPromotions()]);
    // Do not block the catalog on a slow account refresh.
    restoreAccount();
    state.loading = false;
    renderAll();
    handleDeepLink();
    handleLoyaltyDeepLink();
    saveOfflineSnapshot();
  } catch (error) {
    state.loading = false;
    console.error('Shop init failed:', error);

    const snapshot = readOfflineSnapshot();
    if (snapshot && (navigator.onLine === false || isNetworkFailure(error))) {
      applyOfflineSnapshot(snapshot);
      handleDeepLink();
      return;
    }

    const message = error?.message === 'no_store'
      ? 'لا يوجد متجر نشط. أضف متجراً في Supabase أو تحقق من الإعدادات.'
      : 'تعذر تحميل المتجر. تحقق من الاتصال وإعدادات Supabase.';
    setText('catalogStateText', message);
    const stateBox = document.getElementById('catalogState');
    if (stateBox) {
      stateBox.hidden = false;
      stateBox.classList.add('error');
    }
    setHidden('productsGrid', true);
    toast(message, 'error', 6000);
  }
}

async function loadStore() {
  let query = supabase.from('public_store').select('*');
  if (config.storeId) query = query.eq('id', config.storeId);
  query = query.order('created_at', { ascending: true }).limit(1);

  const { data, error } = await query;
  if (error) throw error;
  if (!data || !data.length) throw new Error('no_store');
  state.store = data[0];
}

async function loadCatalog() {
  const { data, error } = await supabase
    .from('public_catalog')
    .select('*')
    .eq('store_id', state.store.id)
    .order('name', { ascending: true })
    .limit(1000);

  if (error) throw error;
  state.products = Array.isArray(data) ? data : [];
}

async function loadPromotions() {
  const { data, error } = await supabase
    .from('public_promotions')
    .select('*')
    .eq('store_id', state.store.id)
    .limit(100);

  if (error) throw error;
  state.promotions = Array.isArray(data) ? data : [];
}

async function refreshCatalog() {
  try {
    await loadCatalog();
    renderCategories();
    renderProducts();
    saveOfflineSnapshot();
  } catch (error) {
    console.error('Catalog refresh failed:', error);
  }
}

/* --------------------------------------------------------------------------
   Store chrome
   -------------------------------------------------------------------------- */
function applyStore() {
  const store = state.store;
  if (!store) return;

  document.title = `${store.name || 'متجر البائع'} — تسوق`;
  setText('storeName', store.name || 'متجر البائع');
  setText('storeTagline', 'تسوق بسهولة، واجمع نقاطك');
  setText('footerStoreName', store.name || 'متجر البائع');
  setText('heroTitle', `كل ما تحتاجه من ${store.name || 'المتجر'}`);

  const logo = document.getElementById('storeLogo');
  if (logo) {
    const logoUrl = imageUrl(store.logo_path);
    logo.innerHTML = logoUrl
      ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(store.name || '')}">`
      : '<i class="fas fa-store"></i>';
  }

  const meta = [];
  if (store.address) meta.push(`<span><i class="fas fa-location-dot"></i> ${escapeHtml(store.address)}</span>`);
  if (store.opening_hours) meta.push(`<span><i class="fas fa-clock"></i> ${escapeHtml(store.opening_hours)}</span>`);
  if (store.phone) meta.push(`<span><i class="fas fa-phone"></i> ${escapeHtml(store.phone)}</span>`);
  const heroMeta = document.getElementById('heroMeta');
  if (heroMeta) heroMeta.innerHTML = meta.join('');

  const footerInfo = [store.address, store.opening_hours, store.phone].filter(Boolean).join(' • ');
  setText('footerStoreInfo', footerInfo);

  const wa = whatsappUrl(
    store.whatsapp || store.phone,
    `مرحباً، أتواصل معكم من متجر ${store.name || ''}`
  );
  const footerWa = document.getElementById('footerWhatsapp');
  if (footerWa) {
    footerWa.href = wa || '#';
    footerWa.hidden = !wa;
  }

  updateLoyaltyTeaser();
}

function updateLoyaltyTeaser() {
  const store = state.store;
  if (!store) return;
  const enabled = Boolean(store.loyalty_enabled);
  const text = enabled
    ? `كل 100 دج شراء = ${formatNumber(store.points_per_100)} نقطة • كل نقطة = ${formatMoney(store.point_value)} • الحد الأدنى للاستبدال ${formatNumber(store.min_redeem_points)} نقطة.`
    : 'برنامج النقاط غير مفعّل حالياً. تابع المتجر للعروض القادمة.';
  setText('loyaltyTeaserText', text);
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */
function renderAll() {
  renderOffers();
  renderCategories();
  renderProducts();
  renderCart();
}

function renderSkeletons() {
  const grid = document.getElementById('productsGrid');
  if (!grid) return;
  grid.hidden = false;
  grid.innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton"></div>').join('');
  setHidden('catalogState', true);
  setHidden('emptyState', true);
}

function renderOffers() {
  const section = document.getElementById('offersSection');
  const strip = document.getElementById('offersStrip');
  if (!section || !strip) return;

  setText('heroOfferCount', formatNumber(state.promotions.length));
  if (!state.promotions.length) {
    section.hidden = true;
    strip.innerHTML = '';
    return;
  }

  section.hidden = false;
  strip.innerHTML = state.promotions.map((promo) => {
    const value = promo.kind === 'percent'
      ? `${formatNumber(promo.value)}%`
      : formatMoney(promo.value);
    const scope = promo.scope === 'store'
      ? 'على كل المنتجات'
      : promo.scope === 'category'
        ? 'على تصنيف محدد'
        : 'على منتجات مختارة';
    const ends = promo.ends_at ? `ينتهي ${formatDate(promo.ends_at)}` : 'عرض مستمر';
    return `
      <article class="offer-card">
        <span class="offer-badge">خصم ${escapeHtml(value)}</span>
        <strong>${escapeHtml(promo.name)}</strong>
        <span>${escapeHtml(scope)} • ${escapeHtml(ends)}</span>
      </article>
    `;
  }).join('');
}

function renderCategories() {
  const chips = document.getElementById('categoryChips');
  if (!chips) return;

  const unique = [...new Set(state.products.map((product) => product.category).filter(Boolean))]
    .sort((a, b) => String(a).localeCompare(String(b), 'ar'));

  state.categories = unique;
  if (state.category !== 'all' && !unique.includes(state.category)) {
    state.category = 'all';
  }

  const items = ['all', ...unique];
  chips.innerHTML = items.map((category) => {
    const label = category === 'all' ? 'الكل' : category;
    const active = state.category === category ? ' active' : '';
    return `<button type="button" class="chip${active}" data-category="${escapeHtml(category)}">${escapeHtml(label)}</button>`;
  }).join('');
}

function filteredProducts() {
  let list = [...state.products];

  if (state.category !== 'all') {
    list = list.filter((product) => product.category === state.category);
  }

  if (state.query) {
    const query = state.query.trim().toLowerCase();
    list = list.filter((product) => {
      const haystack = `${product.name || ''} ${product.category || ''} ${product.description || ''}`.toLowerCase();
      return haystack.includes(query);
    });
  }

  switch (state.sort) {
    case 'price-asc':
      list.sort((a, b) => Number(a.final_price) - Number(b.final_price));
      break;
    case 'price-desc':
      list.sort((a, b) => Number(b.final_price) - Number(a.final_price));
      break;
    case 'discount':
      list.sort((a, b) => Number(b.discount_percent) - Number(a.discount_percent));
      break;
    default:
      list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ar'));
  }

  return list;
}

function stockInfo(status) {
  if (status === 'out') return { label: 'نفد', className: 'out' };
  if (status === 'low') return { label: 'كمية محدودة', className: 'low' };
  return { label: 'متوفر', className: 'in' };
}

function renderProducts() {
  const grid = document.getElementById('productsGrid');
  const empty = document.getElementById('emptyState');
  const stateBox = document.getElementById('catalogState');
  if (!grid) return;

  if (state.loading) {
    renderSkeletons();
    return;
  }

  if (stateBox) stateBox.hidden = true;
  grid.hidden = false;
  empty.hidden = true;

  const list = filteredProducts();
  setText('resultsCount', list.length ? `${formatNumber(list.length)} منتج` : '');

  if (!list.length) {
    grid.innerHTML = '';
    grid.hidden = true;
    empty.hidden = false;
    const heading = empty.querySelector('h3');
    const copy = empty.querySelector('p');
    if (state.products.length === 0) {
      if (heading) heading.textContent = 'لا توجد منتجات منشورة بعد';
      if (copy) copy.textContent = 'أضف منتجات من لوحة البائع وستظهر هنا تلقائياً.';
    } else {
      if (heading) heading.textContent = 'لا توجد منتجات مطابقة';
      if (copy) copy.textContent = 'جرّب كلمة بحث أخرى أو اختر تصنيفاً مختلفاً.';
    }
    return;
  }

  grid.innerHTML = list.map((product) => {
    const img = imageUrl(product.image_path);
    const original = Number(product.original_price) || 0;
    const finalPrice = Number(product.final_price) || 0;
    const discount = Math.max(0, Number(product.discount_percent) || 0);
    const stock = stockInfo(product.stock_status);
    const out = product.stock_status === 'out';
    const availableRaw = Number(product.available_quantity);
    const hasAvailable = product.available_quantity != null && Number.isFinite(availableRaw);

    return `
      <article class="product-card" data-action="openProduct" data-id="${escapeHtml(product.id)}" tabindex="0" role="button" aria-label="${escapeHtml(product.name)}">
        <div class="product-media">
          ${img
            ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(product.name)}" loading="lazy">`
            : '<i class="fas fa-box-open"></i>'}
          ${discount > 0 ? `<span class="discount-badge">-${formatNumber(discount)}%</span>` : ''}
          <span class="stock-badge ${stock.className}">${stock.label}</span>
        </div>
        <div class="product-body">
          <span class="product-category">${escapeHtml(product.category || 'منتج')}</span>
          <h3 class="product-name">${escapeHtml(product.name)}</h3>
          ${hasAvailable ? `<span class="product-qty${out ? ' out' : ''}">الكمية المتاحة: ${formatNumber(availableRaw)}</span>` : ''}
          <div class="product-foot">
            <div class="product-price-row">
              <span class="product-price">${formatMoney(finalPrice)}</span>
              ${discount > 0 ? `<span class="product-old-price">${formatMoney(original)}</span>` : ''}
            </div>
            <button type="button" class="product-add" data-action="addToCart" data-id="${escapeHtml(product.id)}" ${out ? 'disabled' : ''} aria-label="أضف ${escapeHtml(product.name)} إلى السلة">
              <i class="fas fa-plus"></i>
            </button>
          </div>
        </div>
      </article>
    `;
  }).join('');
}

function renderCart() {
  const count = state.cart.reduce((sum, item) => sum + item.quantity, 0);
  const badge = document.getElementById('cartCount');
  if (badge) {
    badge.textContent = formatNumber(count);
    badge.hidden = count === 0;
  }

  const body = document.getElementById('cartBody');
  const totalEl = document.getElementById('cartTotal');
  const checkoutBtn = document.getElementById('checkoutBtn');

  if (!body) return;

  if (!state.cart.length) {
    body.innerHTML = `
      <div class="cart-empty">
        <i class="fas fa-shopping-basket"></i>
        <p>السلة فارغة</p>
        <span>أضف منتجات من المتجر لتبدأ طلبك.</span>
      </div>
    `;
    if (totalEl) totalEl.textContent = formatMoney(0);
    if (checkoutBtn) checkoutBtn.disabled = true;
    return;
  }

  body.innerHTML = state.cart.map((item) => {
    const img = imageUrl(item.imagePath);
    return `
      <div class="cart-item">
        <div class="cart-thumb">
          ${img ? `<img src="${escapeHtml(img)}" alt="">` : '<i class="fas fa-box-open"></i>'}
        </div>
        <div class="cart-info">
          <strong>${escapeHtml(item.name)}</strong>
          <span class="cart-unit">${formatMoney(item.price)} / وحدة</span>
          <div class="cart-item-foot">
            <div class="cart-qty">
              <button type="button" data-action="cartDec" data-id="${escapeHtml(item.productId)}" aria-label="إنقاص">−</button>
              <span>${formatNumber(item.quantity)}</span>
              <button type="button" data-action="cartInc" data-id="${escapeHtml(item.productId)}" aria-label="زيادة">+</button>
            </div>
            <span class="cart-item-total">${formatMoney(item.price * item.quantity)}</span>
            <button type="button" class="cart-remove" data-action="cartRemove" data-id="${escapeHtml(item.productId)}" aria-label="حذف">
              <i class="fas fa-trash"></i>
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  if (totalEl) totalEl.textContent = formatMoney(cartTotal());
  if (checkoutBtn) checkoutBtn.disabled = false;
}

function cartTotal() {
  return state.cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

/* --------------------------------------------------------------------------
   Product detail
   -------------------------------------------------------------------------- */
function productById(id) {
  return state.products.find((product) => String(product.id) === String(id));
}

function openProduct(id, updateUrl = true) {
  const product = productById(id);
  if (!product) {
    toast('المنتج غير موجود.', 'warning');
    return;
  }

  state.selected = product;
  const img = imageUrl(product.image_path);
  const original = Number(product.original_price) || 0;
  const finalPrice = Number(product.final_price) || 0;
  const discount = Math.max(0, Number(product.discount_percent) || 0);
  const stock = stockInfo(product.stock_status);
  const availableRaw = Number(product.available_quantity);
  const hasAvailable = product.available_quantity != null && Number.isFinite(availableRaw);

  const media = document.getElementById('pdMedia');
  if (media) {
    media.innerHTML = img
      ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(product.name)}">`
      : '<i class="fas fa-box-open"></i>';
  }

  setText('pdTitle', product.name || '');
  setText('pdCategory', product.category || 'منتج');
  setText('pdDescription', product.description || 'لا يوجد وصف لهذا المنتج.');
  setText('pdPrice', formatMoney(finalPrice));
  setText('pdOldPrice', discount > 0 ? formatMoney(original) : '');

  const stockEl = document.getElementById('pdStock');
  if (stockEl) {
    stockEl.textContent = hasAvailable
      ? `${stock.label} • الكمية: ${formatNumber(availableRaw)}`
      : stock.label;
    stockEl.className = `stock-pill ${stock.className}`;
  }

  const offer = document.getElementById('pdOffer');
  if (offer) {
    if (discount > 0) {
      const ends = product.promo_ends_at ? ` • ينتهي ${formatDate(product.promo_ends_at)}` : '';
      offer.textContent = `وفّر ${formatNumber(discount)}%${ends}`;
      offer.hidden = false;
    } else {
      offer.hidden = true;
      offer.textContent = '';
    }
  }

  const qty = document.getElementById('pdQty');
  if (qty) {
    qty.value = '1';
    qty.max = String(MAX_QTY);
    qty.disabled = product.stock_status === 'out';
  }

  const addBtn = document.querySelector('[data-action="pdAddToCart"]');
  if (addBtn) addBtn.disabled = product.stock_status === 'out';

  const wa = whatsappUrl(
    state.store?.whatsapp || state.store?.phone,
    `مرحباً، أستفسر عن: ${product.name} — ${formatMoney(finalPrice)}`
  );
  const waLink = document.getElementById('pdWhatsapp');
  if (waLink) {
    waLink.href = wa || '#';
    waLink.hidden = !wa;
  }

  openModal('productModal');

  if (updateUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('p', product.id);
    history.replaceState({}, '', url);
  }
}

function closeProduct() {
  closeModal('productModal');
  state.selected = null;
  const url = new URL(window.location.href);
  url.searchParams.delete('p');
  history.replaceState({}, '', url);
}

function handleDeepLink() {
  const id = new URLSearchParams(window.location.search).get('p');
  if (!id) return;
  if (productById(id)) openProduct(id, false);
}

function handleLoyaltyDeepLink() {
  const params = new URLSearchParams(window.location.search);
  let code = params.get('loyalty');
  if (!code && window.location.hash.startsWith('#loyalty=')) {
    code = decodeURIComponent(window.location.hash.slice('#loyalty='.length));
  }
  if (!code) return;
  const input = document.getElementById('loyaltyCode');
  if (input) input.value = code;
  openLoyalty();
}

function pdQtyValue() {
  const input = document.getElementById('pdQty');
  const value = parseInt(input?.value || '1', 10);
  return Math.min(MAX_QTY, Math.max(1, Number.isFinite(value) ? value : 1));
}

/* --------------------------------------------------------------------------
   Cart actions
   -------------------------------------------------------------------------- */
function addToCart(product, quantity = 1) {
  if (!product) return;
  if (product.stock_status === 'out') {
    toast('هذا المنتج نفد من المخزون.', 'warning');
    return;
  }

  const existing = state.cart.find((item) => String(item.productId) === String(product.id));
  const qty = Math.max(1, Math.min(MAX_QTY, parseInt(quantity, 10) || 1));

  if (existing) {
    existing.quantity = Math.min(MAX_QTY, existing.quantity + qty);
    existing.price = Number(product.final_price) || existing.price;
    existing.originalPrice = Number(product.original_price) || existing.originalPrice;
    existing.imagePath = product.image_path || existing.imagePath;
    existing.stockStatus = product.stock_status || existing.stockStatus;
  } else {
    state.cart.push({
      productId: String(product.id),
      name: product.name,
      price: Number(product.final_price) || 0,
      originalPrice: Number(product.original_price) || 0,
      imagePath: product.image_path || '',
      stockStatus: product.stock_status || 'in',
      quantity: qty
    });
  }

  saveCart();
  renderCart();
  toast('تمت الإضافة إلى السلة.', 'success');
}

function addToCartById(id, quantity = 1) {
  addToCart(productById(id), quantity);
}

function cartInc(id) {
  const item = state.cart.find((entry) => String(entry.productId) === String(id));
  if (!item) return;
  item.quantity = Math.min(MAX_QTY, item.quantity + 1);
  saveCart();
  renderCart();
}

function cartDec(id) {
  const item = state.cart.find((entry) => String(entry.productId) === String(id));
  if (!item) return;
  if (item.quantity <= 1) {
    state.cart = state.cart.filter((entry) => String(entry.productId) !== String(id));
  } else {
    item.quantity -= 1;
  }
  saveCart();
  renderCart();
}

function cartRemove(id) {
  state.cart = state.cart.filter((entry) => String(entry.productId) !== String(id));
  saveCart();
  renderCart();
}

function clearCart() {
  state.cart = [];
  saveCart();
  renderCart();
}

function openCart() {
  renderCart();
  document.getElementById('cartDrawer')?.classList.add('open');
  const overlay = document.getElementById('cartOverlay');
  if (overlay) overlay.hidden = false;
  document.getElementById('cartDrawer')?.setAttribute('aria-hidden', 'false');
  document.body.classList.add('no-scroll');
}

function closeCart() {
  document.getElementById('cartDrawer')?.classList.remove('open');
  const overlay = document.getElementById('cartOverlay');
  if (overlay) overlay.hidden = true;
  document.getElementById('cartDrawer')?.setAttribute('aria-hidden', 'true');
  if (!document.querySelector('.modal-overlay.open')) {
    document.body.classList.remove('no-scroll');
  }
}

/* --------------------------------------------------------------------------
   Checkout
   -------------------------------------------------------------------------- */
function renderCheckoutSummary() {
  const summary = document.getElementById('checkoutSummary');
  if (!summary) return;
  const count = state.cart.reduce((sum, item) => sum + item.quantity, 0);
  summary.innerHTML = `
    <div class="sum-row"><span>عدد المنتجات</span><span>${formatNumber(count)}</span></div>
    <div class="sum-row"><span>المجموع التقديري</span><span>${formatMoney(cartTotal())}</span></div>
    <div class="sum-row total"><span>الإجمالي</span><strong>${formatMoney(cartTotal())}</strong></div>
  `;
}

function openCheckout() {
  if (!state.cart.length) {
    toast('السلة فارغة. أضف منتجات أولاً.', 'warning');
    return;
  }
  if (state.offline || navigator.onLine === false) {
    toast('أنت غير متصل. إرسال الطلبات يتطلب اتصالاً.', 'warning');
    return;
  }
  closeCart();
  renderCheckoutSummary();
  const error = document.getElementById('checkoutError');
  if (error) error.hidden = true;
  const loyaltyInput = document.getElementById('loyaltyCodeInput');
  if (loyaltyInput && !loyaltyInput.value && state.savedLoyaltyCode) {
    loyaltyInput.value = state.savedLoyaltyCode;
  }
  openModal('checkoutModal');
}

function setCheckoutError(message) {
  const error = document.getElementById('checkoutError');
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
  if (message) {
    error.scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast(message, 'error', 5000);
  }
}

function fulfillmentValue() {
  return document.querySelector('input[name="fulfillment"]:checked')?.value || 'pickup';
}

async function submitCheckout(event) {
  event.preventDefault();
  if (state.submitting) return;

  if (state.offline || navigator.onLine === false) {
    setCheckoutError('أنت غير متصل. تحقق من الاتصال ثم أعد المحاولة.');
    return;
  }

  setCheckoutError('');

  const honeypot = document.getElementById('companyWebsite');
  if (honeypot && honeypot.value.trim()) {
    // Some password managers autofill hidden fields. Never silently block a real order.
    honeypot.value = '';
  }

  const name = document.getElementById('custName')?.value.trim() || '';
  const phone = document.getElementById('custPhone')?.value.trim() || '';
  const note = document.getElementById('custNote')?.value.trim() || '';
  const loyaltyCode = document.getElementById('loyaltyCodeInput')?.value.trim() || '';
  const fulfillment = fulfillmentValue();
  const address = document.getElementById('custAddress')?.value.trim() || '';
  const phoneDigits = phone.replace(/\D/g, '');

  if (!state.store) {
    setCheckoutError('المتجر غير محمّل. أعد تحميل الصفحة وحاول مرة أخرى.');
    return;
  }
  if (name.length < 2) {
    setCheckoutError('أدخل اسمك الكامل.');
    document.getElementById('custName')?.focus();
    return;
  }
  if (phoneDigits.length < 8 || phoneDigits.length > 15) {
    setCheckoutError('رقم الهاتف غير صالح.');
    document.getElementById('custPhone')?.focus();
    return;
  }
  if (fulfillment === 'delivery' && address.length < 5) {
    setCheckoutError('أدخل عنوان التوصيل.');
    document.getElementById('custAddress')?.focus();
    return;
  }
  if (!state.cart.length) {
    setCheckoutError('السلة فارغة.');
    return;
  }

  setSubmitting(true);

  try {
    state.clientId = state.clientId || uuid();

    const payload = {
      store_id: state.store.id,
      client_id: state.clientId,
      customer_name: name,
      customer_phone: phone,
      loyalty_code: loyaltyCode || null,
      note: note || null,
      fulfillment,
      address: fulfillment === 'delivery' ? address : null,
      items: state.cart.map((item) => ({
        product_id: item.productId,
        quantity: item.quantity
      }))
    };

    const { data, error } = await supabase.rpc('submit_order', { p_payload: payload });
    if (error) throw error;

    if (!data || !data.ok) {
      setCheckoutError(errorMessage(data?.error));
      if (['product_unavailable', 'out_of_stock', 'insufficient_stock'].includes(data?.error)) {
        refreshCatalog();
      }
      return;
    }

    const orderCode = data.order_code;
    state.lastOrderCode = orderCode;
    writeStorage(ORDER_KEY, orderCode);

    if (data.loyalty_code) {
      state.savedLoyaltyCode = data.loyalty_code;
      writeStorage(LOYALTY_KEY, data.loyalty_code);
    }

    clearCart();
    state.clientId = null;

    closeModal('checkoutModal');
    setText('confirmedOrderCode', orderCode);
    const loyaltyBox = document.getElementById('confirmedLoyalty');
    if (loyaltyBox) {
      loyaltyBox.hidden = !data.loyalty_code;
      if (data.loyalty_code) setText('confirmedLoyaltyCode', data.loyalty_code);
    }
    openModal('confirmOrderModal');
    toast('تم إرسال الطلب بنجاح.', 'success');
  } catch (error) {
    console.error('submit_order failed:', error);
    setCheckoutError('تعذر إرسال الطلب. تحقق من الاتصال وحاول مرة أخرى.');
  } finally {
    setSubmitting(false);
  }
}

function setSubmitting(value) {
  state.submitting = value;
  const button = document.getElementById('submitOrderBtn');
  if (!button) return;
  button.disabled = value;
  button.innerHTML = value
    ? '<i class="fas fa-spinner fa-spin"></i> جاري الإرسال...'
    : '<i class="fas fa-paper-plane"></i> إرسال الطلب';
}

/* --------------------------------------------------------------------------
   Order tracking
   -------------------------------------------------------------------------- */
function statusInfo(status) {
  const map = {
    pending: { label: 'قيد المراجعة', className: 'pending', hint: 'البائع يراجع الطلب ويتحقق من التوفر.' },
    confirmed: { label: 'تم القبول', className: 'confirmed', hint: 'تم قبول طلبك. سيتم تجهيزه وتسليمه أو توصيله في الموعد المتفق عليه.' },
    completed: { label: 'تم التسليم', className: 'completed', hint: 'تم تسليم الطلب وإتمام البيع. شكراً لثقتك.' },
    rejected: { label: 'مرفوض', className: 'rejected', hint: 'لم يتم قبول الطلب. تواصل مع البائع للمزيد.' },
    cancelled: { label: 'ملغى', className: 'cancelled', hint: 'تم إلغاء الطلب.' },
    expired: { label: 'منتهي', className: 'expired', hint: 'انتهت صلاحية الطلب. أرسل طلباً جديداً.' }
  };
  return map[status] || { label: status || 'غير معروف', className: 'pending', hint: '' };
}

function fulfillmentLabel(value) {
  return value === 'delivery' ? 'توصيل' : 'استلام من المتجر';
}

async function lookupOrder(code) {
  const errorEl = document.getElementById('trackError');
  const result = document.getElementById('trackResult');
  if (errorEl) errorEl.hidden = true;
  if (result) result.innerHTML = '';

  const normalized = String(code || '').trim();
  if (!normalized) {
    if (errorEl) {
      errorEl.textContent = 'أدخل رقم الطلب.';
      errorEl.hidden = false;
    }
    return;
  }

  try {
    const { data, error } = await supabase.rpc('get_order_status', { p_code: normalized });
    if (error) throw error;

    if (!data || !data.ok) {
      if (errorEl) {
        errorEl.textContent = errorMessage(data?.error);
        errorEl.hidden = false;
      }
      return;
    }

    const status = statusInfo(data.status);
    const items = Array.isArray(data.items) ? data.items : [];
    if (result) {
      result.innerHTML = `
        <div class="track-status">
          <span class="status-pill status-${escapeHtml(status.className)}">${escapeHtml(status.label)}</span>
          <span class="status-pill status-confirmed">${escapeHtml(fulfillmentLabel(data.fulfillment))}</span>
        </div>
        <p style="font-size:13px;color:var(--gray);margin-bottom:10px">
          ${escapeHtml(data.customer_name || '')} • طلب ${escapeHtml(data.order_code || '')} • ${escapeHtml(formatDate(data.created_at))}
        </p>
        <p style="font-size:12.5px;color:var(--gray);margin-bottom:12px">${escapeHtml(status.hint)}</p>
        <div class="order-items">
          ${items.map((item) => `
            <div class="order-item">
              <span>${escapeHtml(item.name)} × ${formatNumber(item.quantity)}</span>
              <span>${formatMoney(item.line_total)}</span>
            </div>
          `).join('') || '<div class="order-item"><span>لا توجد تفاصيل</span><span>—</span></div>'}
        </div>
        <div class="order-total"><span>الإجمالي</span><strong>${formatMoney(data.total)}</strong></div>
      `;
    }
    writeStorage(ORDER_KEY, data.order_code);
    state.lastOrderCode = data.order_code;
  } catch (error) {
    console.error('get_order_status failed:', error);
    if (errorEl) {
      errorEl.textContent = 'تعذر تحميل الطلب. تحقق من الاتصال.';
      errorEl.hidden = false;
    }
  }
}

function openTrack() {
  const input = document.getElementById('trackCode');
  if (input && !input.value && state.lastOrderCode) input.value = state.lastOrderCode;
  const result = document.getElementById('trackResult');
  if (result) result.innerHTML = '';
  const error = document.getElementById('trackError');
  if (error) error.hidden = true;
  openModal('trackModal');
  if (input && input.value) lookupOrder(input.value);
}

/* --------------------------------------------------------------------------
   Loyalty
   -------------------------------------------------------------------------- */
function loyaltyKindLabel(kind) {
  const map = {
    earn: 'نقاط شراء',
    redeem: 'استبدال نقاط',
    adjust: 'تعديل يدوي',
    reversal: 'عكس حركة',
    expire: 'انتهاء نقاط'
  };
  return map[kind] || kind;
}

/* Shared flip-card component ------------------------------------------------ */
function cardModelFromAccount(account) {
  const customer = account?.customer || {};
  const code = customer.code || '';
  return {
    name: customer.name || '',
    phone: customer.phone || '',
    code,
    memberSince: customer.member_since || null,
    points: Number(account?.points) || 0,
    totalSpent: Number(account?.total_spent) || 0,
    private: true,
    settings: account?.settings || {},
    link: `${window.location.origin}${window.location.pathname}?loyalty=${encodeURIComponent(code)}`
  };
}

function cardModelFromLoyalty(data) {
  const code = data.code || '';
  return {
    name: data.name || '',
    phone: '',
    code,
    memberSince: data.member_since || null,
    points: Number(data.balance) || 0,
    totalSpent: 0,
    private: false,
    settings: data.settings || {},
    link: `${window.location.origin}${window.location.pathname}?loyalty=${encodeURIComponent(code)}`
  };
}

function cardDate(value) {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleDateString('ar-DZ-u-nu-latn', { dateStyle: 'medium' });
  } catch {
    return '—';
  }
}

function cardFrontInner(model, opts = {}) {
  const qrHtml = opts.qrUrl ? `<img src="${escapeHtml(opts.qrUrl)}" alt="QR">` : '';
  const qrRole = opts.qrUrl ? '' : ' data-role="qr"';
  return `
    <div class="slc-head">
      <div class="slc-brand">
        <span class="slc-mark">${state.store?.logo_path
          ? `<img src="${escapeHtml(imageUrl(state.store.logo_path))}" alt="">`
          : '<i class="fas fa-store"></i>'}</span>
        <div>
          <div class="slc-store">${escapeHtml(state.store?.name || 'متجر البائع')}</div>
          <div class="slc-label">Loyalty Card</div>
        </div>
      </div>
      <span class="slc-label">${escapeHtml(model.code)}</span>
    </div>
    <div class="slc-name" dir="auto">${escapeHtml(model.name)}</div>
    <div class="slc-code">${escapeHtml(model.code)}</div>
    <div class="slc-bottom">
      <div class="slc-card-tag">
        <span class="slc-label">QR</span>
        <strong>امسح الرمز لعرض البطاقة</strong>
      </div>
      <div class="slc-qr"${qrRole}>${qrHtml}</div>
    </div>
    <div class="slc-foot">
      <span>عضو منذ ${escapeHtml(cardDate(model.memberSince))}</span>
      <span>${model.private ? `${formatMoney(model.totalSpent)} مشتريات` : 'بطاقة ولاء'}</span>
    </div>
  `;
}

function cardBackInner(model, opts = {}) {
  const settings = model.settings || {};
  const per100 = Number(settings.points_per_100) || 0;
  const pointValue = Number(settings.point_value) || 0;
  const minRedeem = Number(settings.min_redeem_points) || 0;
  const info = [state.store?.phone, state.store?.opening_hours, state.store?.address]
    .filter(Boolean)
    .join(' • ');
  const barcodeHtml = opts.barcodeUrl
    ? `<img src="${escapeHtml(opts.barcodeUrl)}" alt="Barcode">`
    : '<canvas data-role="barcode"></canvas>';
  return `
    <div class="slc-back-head">
      <div>
        <div class="slc-store">${escapeHtml(state.store?.name || 'متجر البائع')}</div>
        <div class="slc-label">Loyalty Card</div>
      </div>
      <span class="slc-mark"><i class="fas fa-barcode"></i></span>
    </div>
    <div class="slc-barcode">
      ${barcodeHtml}
      <span class="slc-back-code">${escapeHtml(model.code)}</span>
    </div>
    <div class="slc-rules">
      <span>كل ${formatNumber(100)} دج = ${formatNumber(per100)} نقطة • كل نقطة = ${formatMoney(pointValue)}</span>
      <span>الحد الأدنى للاستبدال ${formatNumber(minRedeem)} نقطة</span>
      ${info ? `<span>${escapeHtml(info)}</span>` : ''}
    </div>
    <div class="slc-foot">
      <span>عضو منذ ${escapeHtml(cardDate(model.memberSince))}</span>
      <span>${escapeHtml(model.phone || '')}</span>
    </div>
  `;
}

function cardStageHtml(model, opts = {}) {
  return `
    <div class="card-stage" data-action="flipCard" role="button" tabindex="0" aria-label="اقلب بطاقة الولاء">
      <div class="card-flip">
        <div class="card-face card-skin card-front">${cardFrontInner(model, opts)}</div>
        <div class="card-face card-skin card-back">${cardBackInner(model, opts)}</div>
      </div>
      <span class="card-flip-hint"><i class="fas fa-arrows-rotate"></i> اضغط البطاقة لعرض الوجه الآخر</span>
    </div>
  `;
}

function mountCardCodes(root, model) {
  if (!root || !model?.code) return;

  const qr = root.querySelector('[data-role="qr"]');
  if (qr) {
    qr.innerHTML = '';
    if (window.QRCode) {
      try {
        new QRCode(qr, {
          text: model.link,
          width: 78,
          height: 78,
          colorDark: '#18181b',
          colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.M
        });
      } catch {
        qr.textContent = model.code;
      }
    } else {
      qr.textContent = model.code;
    }
  }

  const canvas = root.querySelector('canvas[data-role="barcode"]');
  if (canvas && window.JsBarcode) {
    try {
      window.JsBarcode(canvas, model.code, {
        format: 'CODE128',
        displayValue: false,
        width: 1.5,
        height: 40,
        margin: 0,
        background: '#ffffff',
        lineColor: '#0f172a'
      });
      canvas.style.width = '100%';
      canvas.style.height = '42px';
    } catch {
      canvas.replaceWith(document.createTextNode(model.code));
    }
  }
}

function loyaltyHistoryHtml(history) {
  const list = Array.isArray(history) ? history : [];
  if (!list.length) {
    return '<p style="font-size:12.5px;color:var(--gray)">لا توجد حركات بعد. أول عملية شراء ستمنحك نقاطاً.</p>';
  }
  return `<ul>${list.map((entry) => {
    const points = Number(entry.points) || 0;
    return `
      <li>
        <div>
          <span>${escapeHtml(loyaltyKindLabel(entry.kind))}</span>
          <small>${escapeHtml(formatDate(entry.created_at))}${entry.balance_after != null ? ` • الرصيد: ${formatNumber(entry.balance_after)}` : ''}</small>
        </div>
        <span class="${points >= 0 ? 'points-plus' : 'points-minus'}">
          ${points >= 0 ? '+' : ''}${formatNumber(points)}
        </span>
      </li>
    `;
  }).join('')}</ul>`;
}

let loyaltyLookupSeq = 0;

async function lookupLoyalty(code) {
  const seq = ++loyaltyLookupSeq;
  const errorEl = document.getElementById('loyaltyError');
  const result = document.getElementById('loyaltyResult');
  if (errorEl) errorEl.hidden = true;
  if (result) result.innerHTML = '';

  const normalized = String(code || '').trim();
  if (!normalized) {
    if (errorEl) {
      errorEl.textContent = 'أدخل رمز البطاقة.';
      errorEl.hidden = false;
    }
    return;
  }

  try {
    const { data, error } = await supabase.rpc('get_loyalty', { p_code: normalized });
    if (error) throw error;
    if (seq !== loyaltyLookupSeq) return;

    if (!data || !data.ok) {
      if (data?.error === 'not_found' && state.savedLoyaltyCode) {
        const saved = String(state.savedLoyaltyCode).replace(/\W/g, '').toUpperCase();
        const asked = normalized.replace(/\W/g, '').toUpperCase();
        if (saved === asked) {
          state.savedLoyaltyCode = '';
          writeStorage(LOYALTY_KEY, '');
        }
      }
      if (errorEl) {
        errorEl.textContent = errorMessage(data?.error);
        errorEl.hidden = false;
      }
      return;
    }

    const model = cardModelFromLoyalty(data);

    if (result) {
      result.innerHTML = `
        ${cardStageHtml(model)}
        <div class="loyalty-public-note">
          <i class="fas fa-lock"></i>
          <span>لعرض نقاطك وسجل فواتيرك واستبدال المكافآت، سجّل الدخول إلى حسابك.</span>
        </div>
        <button type="button" class="btn btn-primary btn-block" style="margin-bottom:8px" data-action="openAccount">
          <i class="fas fa-user-circle"></i> الدخول إلى حسابي
        </button>
        <button type="button" class="btn btn-outline btn-sm btn-block" style="margin-bottom:12px" data-action="copyLoyaltyLink">
          <i class="fas fa-copy"></i> نسخ رابط البطاقة
        </button>
      `;
      mountCardCodes(result, model);
    }

    state.savedLoyaltyCode = model.code || normalized;
    writeStorage(LOYALTY_KEY, state.savedLoyaltyCode);
  } catch (error) {
    console.error('get_loyalty failed:', error);
    if (seq !== loyaltyLookupSeq) return;
    if (errorEl) {
      errorEl.textContent = 'تعذر تحميل النقاط. تحقق من الاتصال.';
      errorEl.hidden = false;
    }
  }
}

function openLoyalty() {
  const input = document.getElementById('loyaltyCode');
  if (input && !input.value && state.savedLoyaltyCode) input.value = state.savedLoyaltyCode;
  const result = document.getElementById('loyaltyResult');
  if (result) result.innerHTML = '';
  const error = document.getElementById('loyaltyError');
  if (error) error.hidden = true;
  openModal('loyaltyModal');
  if (input && input.value) lookupLoyalty(input.value);
}

async function copyLoyaltyLink() {
  const code = state.savedLoyaltyCode;
  if (!code) {
    toast('اعرض البطاقة أولاً.', 'warning');
    return;
  }
  const link = `${window.location.origin}${window.location.pathname}?loyalty=${encodeURIComponent(code)}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('تم نسخ رابط البطاقة.', 'success');
  } catch {
    toast(link, 'info', 7000);
  }
}

/* --------------------------------------------------------------------------
   Customer account
   -------------------------------------------------------------------------- */
function setAccountTab(tab) {
  state.accountTab = tab === 'register' ? 'register' : 'login';
  document.querySelectorAll('.account-tab').forEach((btn) => {
    const active = btn.dataset.tab === state.accountTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  setHidden('accountLoginForm', state.accountTab !== 'login');
  setHidden('accountRegisterForm', state.accountTab !== 'register');
}

function openAccount() {
  setAccountTab(state.accountTab);
  if (state.account && state.accountToken) {
    setHidden('accountAuth', true);
    setHidden('accountPanel', false);
    renderAccountPanel();
    // Re-check in the background in case the seller reset the PIN or the session expired.
    refreshAccount().then((account) => {
      if (account) renderAccountPanel();
    });
  } else {
    setHidden('accountAuth', false);
    setHidden('accountPanel', true);
    if (state.accountToken) refreshAccount();
  }
  openModal('accountModal');
}

async function refreshAccount() {
  if (!state.accountToken) return null;
  try {
    const { data, error } = await supabase.rpc('customer_get_account', { p_token: state.accountToken });
    if (error) throw error;
    if (!data?.ok) {
      clearAccountSession();
      return null;
    }
    state.account = data.account;
    const code = data.account?.customer?.code;
    if (code) {
      state.savedLoyaltyCode = code;
      writeStorage(LOYALTY_KEY, code);
    }
    renderAccountHeader();
    return data.account;
  } catch (error) {
    console.warn('customer_get_account failed:', error);
    return null;
  }
}

async function restoreAccount() {
  if (!state.accountToken) return;
  await refreshAccount();
  renderAccountHeader();
}

function clearAccountSession() {
  state.account = null;
  state.accountToken = '';
  state.accountRewards = [];
  state.accountRedemptions = [];
  state.accountInvoices = [];
  state.accountDebtTotal = 0;
  writeStorage(ACCOUNT_KEY, '');
  setHidden('accountAuth', false);
  setHidden('accountPanel', true);
  renderAccountHeader();
}

function renderAccountHeader() {
  const btn = document.querySelector('[data-action="openAccount"]');
  if (!btn) return;
  btn.classList.toggle('has-account', Boolean(state.account));
  btn.title = state.account?.customer?.name ? `حساب ${state.account.customer.name}` : 'حسابي';
}

function setAccountBusy(buttonId, busy) {
  const btn = document.getElementById(buttonId);
  if (!btn) return;
  btn.disabled = busy;
  if (busy) {
    btn.dataset.label = btn.innerHTML;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> جاري...';
  } else if (btn.dataset.label) {
    btn.innerHTML = btn.dataset.label;
    delete btn.dataset.label;
  }
}

function setAccountError(id, message) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.hidden = !message;
}

function applyAccountSession(data) {
  state.accountToken = data.token;
  state.account = data.account;
  writeStorage(ACCOUNT_KEY, data.token);
  const code = data.account?.customer?.code;
  if (code) {
    state.savedLoyaltyCode = code;
    writeStorage(LOYALTY_KEY, code);
  }
  renderAccountHeader();
  setHidden('accountAuth', true);
  setHidden('accountPanel', false);
  renderAccountPanel();
}

async function submitAccountLogin(event) {
  event.preventDefault();
  if (state.accountBusy) return;

  const identifier = document.getElementById('loginIdentifier')?.value.trim() || '';
  const pin = (document.getElementById('loginPin')?.value || '').trim();
  setAccountError('accountLoginError', '');

  if (!identifier) {
    setAccountError('accountLoginError', 'أدخل رقم الهاتف أو رمز البطاقة.');
    return;
  }
  if (!/^[0-9]{4,6}$/.test(pin)) {
    setAccountError('accountLoginError', 'رمز الدخول يجب أن يكون من 4 إلى 6 أرقام.');
    return;
  }

  state.accountBusy = true;
  setAccountBusy('accountLoginBtn', true);
  try {
    const { data, error } = await supabase.rpc('customer_login', {
      p_identifier: identifier,
      p_pin: pin
    });
    if (error) throw error;
    if (!data?.ok) {
      setAccountError('accountLoginError', errorMessage(data?.error));
      return;
    }
    applyAccountSession(data);
    const pinInput = document.getElementById('loginPin');
    if (pinInput) pinInput.value = '';
    toast(`مرحباً ${data.account?.customer?.name || ''}!`, 'success');
  } catch (error) {
    console.error('customer_login failed:', error);
    setAccountError('accountLoginError', 'تعذر تسجيل الدخول. تحقق من الاتصال وحاول مرة أخرى.');
  } finally {
    state.accountBusy = false;
    setAccountBusy('accountLoginBtn', false);
  }
}

async function submitAccountRegister(event) {
  event.preventDefault();
  if (state.accountBusy) return;

  const code = document.getElementById('registerCode')?.value.trim() || '';
  const phone = document.getElementById('registerPhone')?.value.trim() || '';
  const pin = (document.getElementById('registerPin')?.value || '').trim();
  const confirm = (document.getElementById('registerPinConfirm')?.value || '').trim();
  const phoneDigits = phone.replace(/\D/g, '');
  setAccountError('accountRegisterError', '');

  if (code.replace(/\W/g, '').length < 6) {
    setAccountError('accountRegisterError', 'أدخل رمز البطاقة كما هو مطبوع عليها.');
    return;
  }
  if (phoneDigits.length < 8 || phoneDigits.length > 15) {
    setAccountError('accountRegisterError', 'أدخل رقم الهاتف المسجل عند البائع.');
    return;
  }
  if (!/^[0-9]{4,6}$/.test(pin)) {
    setAccountError('accountRegisterError', 'رمز الدخول يجب أن يكون من 4 إلى 6 أرقام.');
    return;
  }
  if (pin !== confirm) {
    setAccountError('accountRegisterError', 'رمز الدخول وتأكيده غير متطابقين.');
    return;
  }

  state.accountBusy = true;
  setAccountBusy('accountRegisterBtn', true);
  try {
    const { data, error } = await supabase.rpc('customer_register', {
      p_code: code,
      p_phone: phone,
      p_pin: pin
    });
    if (error) throw error;
    if (!data?.ok) {
      setAccountError(
        'accountRegisterError',
        data?.error === 'not_found'
          ? 'لم نجد بطاقة مطابقة لهذا الرمز ورقم الهاتف. تأكد من البيانات أو اطلب من البائع.'
          : errorMessage(data?.error)
      );
      return;
    }
    applyAccountSession(data);
    const pinInput = document.getElementById('registerPin');
    const confirmInput = document.getElementById('registerPinConfirm');
    if (pinInput) pinInput.value = '';
    if (confirmInput) confirmInput.value = '';
    toast('تم إنشاء حسابك. بطاقتك جاهزة!', 'success');
  } catch (error) {
    console.error('customer_register failed:', error);
    setAccountError('accountRegisterError', 'تعذر إنشاء الحساب. تحقق من الاتصال وحاول مرة أخرى.');
  } finally {
    state.accountBusy = false;
    setAccountBusy('accountRegisterBtn', false);
  }
}

function renderAccountPanel() {
  const panel = document.getElementById('accountPanel');
  if (!panel) return;
  const account = state.account;
  if (!account) {
    setHidden('accountAuth', false);
    setHidden('accountPanel', true);
    return;
  }

  const model = cardModelFromAccount(account);
  const settings = model.settings || {};
  const pointValue = Number(settings.point_value) || 0;
  const minRedeem = Number(settings.min_redeem_points) || 0;
  const initial = (model.name || '?').trim().charAt(0) || '?';

  panel.innerHTML = `
    <div class="account-panel">
      <div class="account-welcome">
        <span class="account-avatar">${escapeHtml(initial)}</span>
        <div>
          <strong>${escapeHtml(model.name || 'زبون')}</strong>
          <span>${escapeHtml(model.phone || '')}</span>
        </div>
      </div>
      ${cardStageHtml(model)}
      <div class="loyalty-balance">
        <div class="lb-name">نقاطك المتاحة</div>
        <div class="lb-points">${formatNumber(model.points)} <small>نقطة</small></div>
        <div class="lb-value">قيمتها ≈ ${formatMoney(model.points * pointValue)}</div>
        <div class="lb-hint">${settings.enabled
          ? `الحد الأدنى للاستبدال ${formatNumber(minRedeem)} نقطة`
          : 'برنامج النقاط غير مفعّل حالياً.'}</div>
      </div>
      <div id="accountDebtSection"></div>
      <div id="accountRewardsSection" class="account-rewards">
        <div class="mini-loading"><i class="fas fa-spinner fa-spin"></i> جاري تحميل المكافآت...</div>
      </div>
      <div id="accountInvoicesSection" class="account-invoices">
        <div class="mini-loading"><i class="fas fa-spinner fa-spin"></i> جاري تحميل الفواتير...</div>
      </div>
      <div class="account-panel-actions">
        <button type="button" class="btn btn-outline btn-sm" data-action="copyLoyaltyLink">
          <i class="fas fa-copy"></i> نسخ رابط البطاقة
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="logoutAccount">
          <i class="fas fa-right-from-bracket"></i> تسجيل الخروج
        </button>
      </div>
      <div class="loyalty-history">
        <h3>آخر الحركات</h3>
        ${loyaltyHistoryHtml(account.history)}
      </div>
    </div>
  `;
  mountCardCodes(panel, model);
  renderAccountHeader();
  const card = document.querySelector('#accountModal .modal-card');
  if (card) card.scrollTop = 0;
  loadAccountRewards();
  loadAccountInvoices();
}

function formatDateOnly(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleDateString('ar-DZ-u-nu-latn', { dateStyle: 'medium' });
  } catch {
    return String(value);
  }
}

function invoiceStatusInfo(status) {
  if (status === 'paid') return { label: 'مدفوعة', className: 'paid' };
  if (status === 'partial') return { label: 'جزئية', className: 'partial' };
  if (status === 'debt') return { label: 'دين', className: 'debt' };
  return { label: status || 'غير معروفة', className: 'partial' };
}

function invoiceCardHtml(invoice) {
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const status = invoiceStatusInfo(invoice.status);
  const discount = Number(invoice.discount) || 0;
  const pointsDiscount = Number(invoice.points_discount) || 0;
  const remaining = Number(invoice.remaining) || 0;

  return `
    <article class="invoice-card">
      <div class="invoice-head">
        <div>
          <strong>فاتورة #${escapeHtml(invoice.invoice_number)}</strong>
          <small>${escapeHtml(formatDate(invoice.created_at))}</small>
        </div>
        <span class="invoice-status ${status.className}">${status.label}</span>
      </div>
      <div class="invoice-items">
        ${items.length
          ? items.map((item) => `
              <div class="invoice-item">
                <span>${escapeHtml(item.name)} × ${formatNumber(item.quantity)}</span>
                <span>${formatMoney(item.line_total)}</span>
              </div>
            `).join('')
          : '<div class="invoice-item"><span>لا توجد تفاصيل</span><span>—</span></div>'}
      </div>
      <div class="invoice-totals">
        <div><span>المجموع الفرعي</span><span>${formatMoney(invoice.subtotal)}</span></div>
        ${discount > 0 ? `<div><span>الخصم</span><span>- ${formatMoney(discount)}</span></div>` : ''}
        ${pointsDiscount > 0 ? `<div><span>خصم النقاط</span><span>- ${formatMoney(pointsDiscount)}</span></div>` : ''}
        <div class="total"><span>الإجمالي</span><strong>${formatMoney(invoice.total)}</strong></div>
        <div><span>المدفوع</span><span>${formatMoney(invoice.paid)}</span></div>
        ${remaining > 0 ? `<div class="remaining"><span>المتبقي (دين)</span><strong>${formatMoney(remaining)}</strong></div>` : ''}
      </div>
      ${invoice.due_date ? `<div class="invoice-due"><i class="far fa-calendar"></i> تاريخ السداد: ${escapeHtml(formatDateOnly(invoice.due_date))}</div>` : ''}
    </article>
  `;
}

function renderAccountDebtSection() {
  const el = document.getElementById('accountDebtSection');
  if (!el) return;
  if (state.accountInvoicesLoading) {
    el.innerHTML = '';
    return;
  }

  const debt = Number(state.accountDebtTotal) || 0;
  el.innerHTML = `
    <div class="account-debt ${debt > 0 ? 'has-debt' : 'no-debt'}">
      <div class="account-debt-icon"><i class="fas fa-${debt > 0 ? 'triangle-exclamation' : 'circle-check'}"></i></div>
      <div class="account-debt-main">
        <span>${debt > 0 ? 'إجمالي المتبقي عليك (دين)' : 'حالة الحساب'}</span>
        <strong>${debt > 0 ? formatMoney(debt) : 'لا يوجد دين مستحق'}</strong>
      </div>
    </div>
  `;
}

function renderAccountInvoicesSection() {
  const el = document.getElementById('accountInvoicesSection');
  if (!el) return;

  if (state.accountInvoicesLoading) {
    el.innerHTML = '<div class="mini-loading"><i class="fas fa-spinner fa-spin"></i> جاري تحميل الفواتير...</div>';
    return;
  }

  const invoices = state.accountInvoices || [];
  if (!invoices.length) {
    el.innerHTML = `
      <div class="account-section-head"><h3>فواتيري</h3><span>0</span></div>
      <p class="account-empty">لا توجد فواتير سابقة.</p>
    `;
    return;
  }

  el.innerHTML = `
    <div class="account-section-head">
      <h3>فواتيري</h3>
      <span>${formatNumber(invoices.length)} فاتورة</span>
    </div>
    <div class="invoice-list">
      ${invoices.map(invoiceCardHtml).join('')}
    </div>
  `;
}

async function loadAccountInvoices() {
  if (!state.accountToken || !supabase) return;
  state.accountInvoicesLoading = true;
  renderAccountDebtSection();
  renderAccountInvoicesSection();

  try {
    const { data, error } = await supabase.rpc('customer_list_invoices', { p_token: state.accountToken });
    if (error) throw error;
    if (data?.error === 'session_expired') {
      clearAccountSession();
      return;
    }
    state.accountInvoices = data?.ok ? (data.invoices || []) : [];
    state.accountDebtTotal = data?.ok ? Number(data.debt_total) || 0 : 0;
  } catch (error) {
    console.warn('loadAccountInvoices failed:', error);
    state.accountInvoices = [];
    state.accountDebtTotal = 0;
  } finally {
    state.accountInvoicesLoading = false;
    renderAccountDebtSection();
    renderAccountInvoicesSection();
  }
}

function rewardStatusLabel(status) {
  if (status === 'fulfilled') return 'تم التسليم';
  if (status === 'cancelled') return 'ملغى';
  return 'قيد التسليم';
}

async function loadAccountRewards() {
  if (!state.accountToken || !supabase) return;
  state.accountRewardsLoading = true;
  renderAccountRewardsSection();
  try {
    const [rewardsRes, redemptionsRes] = await Promise.all([
      supabase.rpc('customer_list_rewards', { p_token: state.accountToken }),
      supabase.rpc('customer_list_redemptions', { p_token: state.accountToken })
    ]);
    if (rewardsRes.error) throw rewardsRes.error;
    if (redemptionsRes.error) throw redemptionsRes.error;

    if (rewardsRes.data?.error === 'session_expired' || redemptionsRes.data?.error === 'session_expired') {
      clearAccountSession();
      return;
    }

    state.accountRewards = rewardsRes.data?.ok ? (rewardsRes.data.rewards || []) : [];
    state.accountRedemptions = redemptionsRes.data?.ok ? (redemptionsRes.data.redemptions || []) : [];
  } catch (error) {
    console.warn('loadAccountRewards failed:', error);
    state.accountRewards = [];
    state.accountRedemptions = [];
  } finally {
    state.accountRewardsLoading = false;
    renderAccountRewardsSection();
  }
}

function renderAccountRewardsSection() {
  const el = document.getElementById('accountRewardsSection');
  if (!el) return;

  if (state.accountRewardsLoading) {
    el.innerHTML = '<div class="mini-loading"><i class="fas fa-spinner fa-spin"></i> جاري تحميل المكافآت...</div>';
    return;
  }

  const rewards = state.accountRewards || [];
  const redemptions = state.accountRedemptions || [];
  const rewardCards = rewards.length
    ? `<div class="reward-grid">${rewards.map((reward) => `
        <article class="reward-card${reward.can_redeem ? '' : ' is-locked'}">
          <div class="reward-card-icon"><i class="fas fa-gift"></i></div>
          <div class="reward-card-main">
            <strong>${escapeHtml(reward.name)}</strong>
            ${reward.description ? `<p>${escapeHtml(reward.description)}</p>` : ''}
            <div class="reward-card-foot">
              <span class="reward-cost"><i class="fas fa-star"></i> ${formatNumber(reward.points_cost)} نقطة</span>
              <span class="reward-stock">${reward.stock == null ? 'متاح' : reward.stock > 0 ? `${formatNumber(reward.stock)} متبقٍ` : 'نفد'}</span>
            </div>
          </div>
          <button type="button" class="btn btn-sm ${reward.can_redeem ? 'btn-primary' : 'btn-ghost'}"
            data-action="redeemReward" data-id="${escapeHtml(reward.id)}" ${reward.can_redeem ? '' : 'disabled'}>
            استبدال
          </button>
        </article>
      `).join('')}</div>`
    : '<p class="account-empty">لا توجد مكافآت متاحة حالياً.</p>';

  const redemptionList = redemptions.length
    ? `<div class="account-redemptions">
        <h3>طلبات الاستبدال</h3>
        <ul>
          ${redemptions.slice(0, 8).map((row) => `
            <li>
              <div>
                <strong>${escapeHtml(row.reward_name || 'مكافأة')}</strong>
                <small>${escapeHtml(formatDate(row.created_at))} • ${formatNumber(row.points_spent)} نقطة</small>
              </div>
              <span class="redemption-status ${escapeHtml(row.status)}">${rewardStatusLabel(row.status)}</span>
            </li>
          `).join('')}
        </ul>
      </div>`
    : '';

  el.innerHTML = `
    <div class="account-section-head">
      <h3>المكافآت</h3>
      <span>${formatNumber(rewards.length)} متاحة</span>
    </div>
    ${rewardCards}
    ${redemptionList}
  `;
}

async function redeemReward(id) {
  const reward = (state.accountRewards || []).find((entry) => entry.id === id);
  if (!reward) return;
  if (!reward.can_redeem) {
    toast('نقاطك غير كافية أو المكافأة غير متاحة.', 'warning');
    return;
  }
  if (!window.confirm(`استبدال "${reward.name}" مقابل ${formatNumber(reward.points_cost)} نقطة؟`)) return;

  try {
    const { data, error } = await supabase.rpc('redeem_reward', {
      p_token: state.accountToken,
      p_reward_id: id,
      p_idempotency_key: uuid()
    });
    if (error) throw error;
    if (!data?.ok) {
      if (data?.error === 'out_of_stock') toast('نفدت هذه المكافأة.', 'error');
      else toast(errorMessage(data?.error), 'error');
      return;
    }
    toast('تم استبدال المكافأة. سيتواصل معك البائع للتسليم.', 'success');
    await refreshAccount();
    renderAccountPanel();
  } catch (error) {
    console.error('redeem_reward failed:', error);
    toast('تعذر استبدال المكافأة. تحقق من الاتصال.', 'error');
  }
}

async function logoutAccount() {
  const token = state.accountToken;
  clearAccountSession();
  setAccountTab('login');
  toast('تم تسجيل الخروج.', 'success');
  if (token && supabase) {
    try {
      await supabase.rpc('customer_logout', { p_token: token });
    } catch {
      /* the local session is already cleared */
    }
  }
}

/* --------------------------------------------------------------------------
   Events
   -------------------------------------------------------------------------- */
function bindEvents() {
  document.addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
      const { action, id, modal } = actionEl.dataset;
      switch (action) {
        case 'openProduct':
          event.preventDefault();
          openProduct(id);
          return;
        case 'addToCart':
          event.preventDefault();
          event.stopPropagation();
          addToCartById(id, 1);
          return;
        case 'pdQtyDec':
          event.preventDefault();
          setPdQty(pdQtyValue() - 1);
          return;
        case 'pdQtyInc':
          event.preventDefault();
          setPdQty(pdQtyValue() + 1);
          return;
        case 'pdAddToCart':
          event.preventDefault();
          if (state.selected) {
            addToCart(state.selected, pdQtyValue());
            closeProduct();
          }
          return;
        case 'openCart':
          event.preventDefault();
          openCart();
          return;
        case 'closeCart':
          event.preventDefault();
          closeCart();
          return;
        case 'openCheckout':
          event.preventDefault();
          openCheckout();
          return;
        case 'cartInc':
          event.preventDefault();
          cartInc(id);
          return;
        case 'cartDec':
          event.preventDefault();
          cartDec(id);
          return;
        case 'cartRemove':
          event.preventDefault();
          cartRemove(id);
          return;
        case 'openTrack':
          event.preventDefault();
          openTrack();
          return;
        case 'openLoyalty':
          event.preventDefault();
          closeModal('accountModal');
          openLoyalty();
          return;
        case 'openAccount':
          event.preventDefault();
          closeModal('loyaltyModal');
          openAccount();
          return;
        case 'installApp':
          event.preventDefault();
          installApp();
          return;
        case 'redeemReward':
          event.preventDefault();
          redeemReward(id);
          return;
        case 'accountTab':
          event.preventDefault();
          setAccountTab(actionEl.dataset.tab);
          return;
        case 'flipCard':
          event.preventDefault();
          actionEl.closest('.card-stage')?.classList.toggle('flipped');
          return;
        case 'logoutAccount':
          event.preventDefault();
          logoutAccount();
          return;
        case 'closeModal':
          event.preventDefault();
          if (modal === 'productModal') closeProduct();
          else closeModal(modal);
          return;
        case 'copyOrderCode':
          event.preventDefault();
          copyOrderCode();
          return;
        case 'copyLoyaltyLink':
          event.preventDefault();
          copyLoyaltyLink();
          return;
        case 'trackCurrentOrder':
          event.preventDefault();
          closeModal('confirmOrderModal');
          const trackInput = document.getElementById('trackCode');
          if (trackInput) trackInput.value = state.lastOrderCode || '';
          openTrack();
          return;
        default:
          return;
      }
    }

    const categoryChip = event.target.closest('[data-category]');
    if (categoryChip) {
      state.category = categoryChip.dataset.category || 'all';
      renderCategories();
      renderProducts();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (document.getElementById('cartDrawer')?.classList.contains('open')) {
        closeCart();
        return;
      }
      const open = document.querySelectorAll('.modal-overlay.open');
      if (open.length) {
        const last = open[open.length - 1];
        if (last.id === 'productModal') closeProduct();
        else closeModal(last.id);
      }
    }

    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('product-card')) {
      event.preventDefault();
      openProduct(event.target.dataset.id);
    }

    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('card-stage')) {
      event.preventDefault();
      event.target.classList.toggle('flipped');
    }
  });

  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (event) => {
      if (event.target !== overlay) return;
      if (overlay.id === 'productModal') closeProduct();
      else closeModal(overlay.id);
    });
  });

  const cartOverlay = document.getElementById('cartOverlay');
  if (cartOverlay) cartOverlay.addEventListener('click', closeCart);

  const search = document.getElementById('searchInput');
  if (search) {
    search.addEventListener('input', () => {
      state.query = search.value;
      renderProducts();
    });
  }

  const sort = document.getElementById('sortSelect');
  if (sort) {
    sort.addEventListener('change', () => {
      state.sort = sort.value;
      renderProducts();
    });
  }

  const checkoutForm = document.getElementById('checkoutForm');
  if (checkoutForm) checkoutForm.addEventListener('submit', submitCheckout);

  const trackForm = document.getElementById('trackForm');
  if (trackForm) {
    trackForm.addEventListener('submit', (event) => {
      event.preventDefault();
      lookupOrder(document.getElementById('trackCode')?.value || '');
    });
  }

  const loyaltyForm = document.getElementById('loyaltyForm');
  if (loyaltyForm) {
    loyaltyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      lookupLoyalty(document.getElementById('loyaltyCode')?.value || '');
    });
  }

  const accountLoginForm = document.getElementById('accountLoginForm');
  if (accountLoginForm) accountLoginForm.addEventListener('submit', submitAccountLogin);

  const accountRegisterForm = document.getElementById('accountRegisterForm');
  if (accountRegisterForm) accountRegisterForm.addEventListener('submit', submitAccountRegister);

  document.querySelectorAll('input[name="fulfillment"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const addressField = document.getElementById('addressField');
      if (addressField) addressField.hidden = fulfillmentValue() !== 'delivery';
    });
  });

  const pdQty = document.getElementById('pdQty');
  if (pdQty) {
    pdQty.addEventListener('input', () => {
      pdQty.value = String(pdQtyValue());
    });
  }
}

function setPdQty(value) {
  const input = document.getElementById('pdQty');
  if (!input) return;
  input.value = String(Math.min(MAX_QTY, Math.max(1, value)));
}

async function copyOrderCode() {
  const code = state.lastOrderCode;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    toast('تم نسخ رقم الطلب.', 'success');
  } catch {
    toast(`رقم الطلب: ${code}`, 'info');
  }
}
