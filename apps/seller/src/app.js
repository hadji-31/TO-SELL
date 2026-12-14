import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

/* ==========================================================================
   Config / client
   ========================================================================== */
const config = window.TOSELL_CONFIG || {};
const configured = Boolean(
  config.supabaseUrl &&
  config.supabaseAnonKey &&
  !config.supabaseUrl.includes('YOUR-PROJECT') &&
  !config.supabaseAnonKey.includes('YOUR-ANON-KEY')
);

const sb = configured
  ? createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    })
  : null;

/* ==========================================================================
   Constants / state
   ========================================================================== */
const CART_KEY = 'tosell_seller_cart_v1';
const OUTBOX_KEY = 'tosell_seller_outbox_v1';
const CACHE_KEY = 'tosell_seller_cache_v1';
const THEME_KEY = 'tosell_seller_theme';
const MAX_QTY = 9999;
let loyaltyRefreshSeq = 0;

const state = {
  session: null,
  store: null,
  loyalty: null,
  categories: [],
  products: [],
  customers: [],
  invoices: [],
  invoiceItems: [],
  promotions: [],
  promotionTargets: [],
  orders: [],
  orderItems: [],
  debts: [],
  followups: [],
  rewards: [],
  redemptions: [],
  loyaltyStats: null,
  cart: readJSON(CART_KEY, []),
  selectedCustomerId: null,
  pendingProductImage: undefined,
  newCustomerForSale: false,
  currentInvoiceId: null,
  currentOrderId: null,
  pointsCustomerId: null,
  cardCustomerId: null,
  editingInvoiceId: null,
  editingInvoice: null,
  editingCustomerId: null,
  editingItems: [],
  editingOriginalItems: [],
  activeTab: 'saleTab',
  bootstrapped: false,
  starting: false,
  online: navigator.onLine !== false,
  flushing: false,
  submittingSale: false,
  pollTimer: null,
  outboxTimer: null
};

let _confirmResolve = null;

/* ==========================================================================
   Utilities
   ========================================================================== */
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
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString('ar-DZ-u-nu-latn', {
      dateStyle: 'short',
      timeStyle: 'short'
    });
  } catch {
    return String(value);
  }
}

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function toIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function uuid() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    return (char === 'x' ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value == null ? '' : String(value);
}

function readJSON(key, fallback) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage quota / private mode */
  }
}

function imageUrl(path) {
  return publicImageUrl(path);
}

// Supabase public storage URL (kept in one place so the path is easy to verify).
function publicImageUrl(path) {
  if (!path) return '';
  if (/^(https?:|data:|blob:)/i.test(path)) return path;
  if (!config.supabaseUrl) return '';
  const base = config.supabaseUrl.replace(/\/+$/, '');
  const encoded = String(path)
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${base}/storage/v1/object/public/product-images/${encoded}`;
}

function notify(message, type = 'info') {
  const icons = {
    success: '✅',
    error: '❌',
    warning: '⚠️',
    info: 'ℹ️'
  };
  document.querySelectorAll('.notification').forEach((node) => node.remove());
  const el = document.createElement('div');
  el.className = `notification n-${type}`;
  el.innerHTML = `<span class="n-icon">${icons[type] || icons.info}</span><span class="n-msg">${escapeHtml(message)}</span>`;
  document.body.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .3s';
    window.setTimeout(() => el.remove(), 300);
  }, 3200);
}

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.add('open');
  document.body.classList.add('no-scroll');
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove('open');
  if (id === 'confirmModal' && _confirmResolve) {
    const resolve = _confirmResolve;
    _confirmResolve = null;
    resolve(false);
  }
  if (!document.querySelector('.modal-overlay.open')) {
    document.body.classList.remove('no-scroll');
  }
}

function closeAllModals() {
  const hasConfirm = Boolean(_confirmResolve);
  document.querySelectorAll('.modal-overlay.open').forEach((modal) => {
    modal.classList.remove('open');
  });
  document.body.classList.remove('no-scroll');
  if (hasConfirm && _confirmResolve) {
    const resolve = _confirmResolve;
    _confirmResolve = null;
    resolve(false);
  }
}

function appConfirm(message, options = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirmModal');
    if (!modal) {
      resolve(window.confirm(message));
      return;
    }
    const danger = options.danger !== false;
    const icon = document.getElementById('confirmIcon');
    const ok = document.getElementById('confirmOkBtn');
    document.getElementById('confirmMsg').textContent = message;
    document.getElementById('confirmTitle').textContent = options.title || 'تأكيد العملية';
    icon.className = `confirm-icon ${danger ? 'c-danger' : 'c-warning'}`;
    icon.innerHTML = `<i class="fas ${danger ? 'fa-exclamation-triangle' : 'fa-exclamation-circle'}"></i>`;
    ok.className = `btn ${danger ? 'btn-danger' : 'btn-warning'}`;
    ok.textContent = options.okText || 'تأكيد';
    document.getElementById('confirmCancelBtn').textContent = options.cancelText || 'إلغاء';
    if (_confirmResolve) {
      try { _confirmResolve(false); } catch { /* noop */ }
    }
    _confirmResolve = resolve;
    openModal('confirmModal');
  });
}

function finishConfirm(value) {
  const resolve = _confirmResolve;
  _confirmResolve = null;
  closeModal('confirmModal');
  if (resolve) resolve(value);
}

function newIdempotencyKey() {
  try {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  } catch { /* fall through */ }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

let deferredInstallPrompt = null;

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
    notify('تم تثبيت التطبيق.', 'success');
  });

  if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone) {
    document.querySelectorAll('[data-install-app]').forEach((el) => { el.hidden = true; });
  }
}

async function installApp() {
  if (!deferredInstallPrompt) {
    notify('استخدم خيار «تثبيت التطبيق» من قائمة المتصفح.', 'info');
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

function setLoading(show, text = 'جاري التحميل...') {
  const overlay = document.getElementById('loadingOverlay');
  if (!overlay) return;
  overlay.classList.toggle('show', Boolean(show));
  const label = document.getElementById('loadingText');
  if (label) label.textContent = text;
}

function isNetworkError(error) {
  if (!error) return false;
  if (error instanceof TypeError) return true;
  return /failed to fetch|networkerror|network error|load failed|fetch failed|timeout|offline/i.test(String(error.message || error));
}

function rpcErrorText(data) {
  const map = {
    auth_required: 'انتهت الجلسة. سجّل الدخول من جديد.',
    forbidden: 'لا تملك صلاحية لهذا المتجر.',
    cart_empty: 'السلة فارغة.',
    quantity_invalid: 'كمية غير صالحة.',
    product_not_found: 'المنتج غير موجود.',
    product_unavailable: 'المنتج غير متاح.',
    out_of_stock: 'المنتج نفد من المخزون.',
    insufficient_stock: 'الكمية المتاحة غير كافية.',
    customer_not_found: 'الزبون غير موجود.',
    customer_required: 'البيع بالدين يتطلب زبوناً مسجلاً.',
    below_min_redeem: 'عدد النقاط أقل من الحد الأدنى للاستبدال.',
    insufficient_points: 'نقاط الزبون غير كافية.',
    no_remaining: 'لا يوجد دين متبقٍ.',
    amount_invalid: 'المبلغ غير صالح.',
    not_found: 'العنصر غير موجود.',
    not_pending: 'الطلب لم يعد معلقاً.',
    not_accepted: 'يجب قبول الطلب أولاً قبل التسليم.',
    cannot_cancel: 'لا يمكن إلغاء طلب تم تسليمه.',
    order_empty: 'الطلب لا يحتوي على منتجات.',
    too_many_orders: 'طلبات كثيرة لنفس الرقم.',
    too_fast: 'محاولة سريعة جداً.',
    adjust_limit: 'تعديل النقاط أكبر من الحد المسموح لكل عملية.',
    daily_limit: 'تجاوزت الحد اليومي لتعديل النقاط.',
    name_required: 'اسم المكافأة مطلوب.',
    cost_invalid: 'تكلفة المكافأة يجب أن تكون أكبر من صفر.',
    stock_invalid: 'المخزون غير صالح.',
    reward_not_found: 'المكافأة غير موجودة أو غير متاحة.',
    idempotency_required: 'تعذر تأكيد العملية. أعد المحاولة.',
    server_error: 'خطأ في الخادم. حاول مرة أخرى.'
  };
  const detail = String(data?.detail || '');
  if (detail.includes('insufficient_points')) return map.insufficient_points;
  return map[data?.error] || data?.error || 'حدث خطأ غير معروف';
}

/* ==========================================================================
   Offline cache / outbox
   ========================================================================== */
function readOutbox() {
  const queue = readJSON(OUTBOX_KEY, []);
  return Array.isArray(queue) ? queue : [];
}

function writeOutbox(queue) {
  writeJSON(OUTBOX_KEY, Array.isArray(queue) ? queue : []);
}

function queueSale(payload) {
  const queue = readOutbox();
  queue.push(payload);
  writeOutbox(queue);
  optimisticDeduct(payload.items);
  resetSale({ keepCustomer: false });
  updateConnectionPill();
  notify('تم حفظ البيع محلياً. سيُزامَن تلقائياً عند عودة الاتصال.', 'warning', 5000);
}

function optimisticDeduct(items) {
  for (const item of items || []) {
    const product = productById(item.product_id);
    if (!product) continue;
    product.quantity = Math.max(0, Number(product.quantity) - Number(item.quantity));
  }
  renderProductsGrid();
  renderInventory();
  renderFinancial();
}

async function flushOutbox() {
  if (state.flushing || !state.online || !state.session || !sb) return;
  const queue = readOutbox();
  if (!queue.length) {
    updateConnectionPill();
    return;
  }

  state.flushing = true;
  updateConnectionPill();

  const remaining = [];
  let synced = 0;

  for (let i = 0; i < queue.length; i += 1) {
    const payload = queue[i];
    try {
      const { data, error } = await sb.rpc('create_sale', { p_payload: payload });
      if (error) throw error;
      if (!data?.ok) {
        if (data?.error === 'auth_required') {
          remaining.push(...queue.slice(i));
          notify('انتهت الجلسة. سجّل الدخول لإتمام مزامنة المبيعات المعلقة.', 'warning', 6000);
          break;
        }
        notify(`تعذر مزامنة بيع: ${rpcErrorText(data)}`, 'error', 5000);
        continue;
      }
      synced += 1;
    } catch (error) {
      if (isNetworkError(error)) {
        remaining.push(...queue.slice(i));
        break;
      }
      notify(`تعذر مزامنة بيع: ${error.message || error}`, 'error', 5000);
    }
  }

  writeOutbox(remaining);
  state.flushing = false;
  updateConnectionPill();

  const processed = queue.length - remaining.length;
  if (processed > 0) {
    if (synced > 0) {
      notify(`تمت مزامنة ${formatNumber(synced)} عملية بيع.`, 'success');
    }
    await reloadData({ silent: true });
  }
}

function updateConnectionPill() {
  const pill = document.getElementById('connectionPill');
  const label = document.getElementById('connectionLabel');
  const warning = document.getElementById('offlineWarning');
  const pending = readOutbox().length;

  if (!pill || !label) return;

  pill.classList.remove('offline', 'syncing');
  if (!state.online) {
    pill.classList.add('offline');
    label.textContent = pending ? `غير متصل • ${formatNumber(pending)} بانتظار` : 'غير متصل';
  } else if (state.flushing) {
    pill.classList.add('syncing');
    label.textContent = 'جاري المزامنة...';
  } else {
    label.textContent = pending ? `متصل • ${formatNumber(pending)} بانتظار` : 'متصل';
  }

  if (warning) warning.style.display = state.online ? 'none' : 'block';
}

/* ==========================================================================
   Auth
   ========================================================================== */
function showAuth(message = '') {
  const overlay = document.getElementById('authOverlay');
  const app = document.getElementById('app');
  const error = document.getElementById('authError');
  if (overlay) overlay.style.display = 'flex';
  if (app) app.style.display = 'none';
  if (error) {
    error.textContent = message;
    error.style.display = message ? 'block' : 'none';
  }
}

function hideAuth() {
  const overlay = document.getElementById('authOverlay');
  const app = document.getElementById('app');
  if (overlay) overlay.style.display = 'none';
  if (app) app.style.display = 'block';
}

function authErrorMessage(error) {
  const message = String(error?.message || '');
  if (/invalid login credentials/i.test(message)) {
    return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
  }
  if (/email not confirmed|email.*not.*confirmed/i.test(message)) {
    return 'البريد الإلكتروني غير مؤكد. افتح Supabase → Authentication → Users وأكّد المستخدم، أو أنشئه من جديد مع تفعيل Auto Confirm.';
  }
  if (/user not found/i.test(message)) {
    return 'لا يوجد مستخدم بهذا البريد. أنشئ المستخدم من لوحة Supabase أولاً.';
  }
  if (/rate limit|too many requests|email rate limit/i.test(message)) {
    return 'محاولات كثيرة. انتظر قليلاً ثم أعد المحاولة.';
  }
  if (/failed to fetch|network|fetch failed|load failed/i.test(message)) {
    return 'تعذر الاتصال بـ Supabase. تحقق من الرابط والمفتاح في config.js ومن الإنترنت.';
  }
  return message || 'تعذر تسجيل الدخول.';
}

async function handleLogin(event) {
  event.preventDefault();
  if (!configured || !sb) {
    showAuth('أضف رابط Supabase والمفتاح العام في config.js أولاً.');
    return;
  }

  const email = document.getElementById('loginEmail')?.value.trim() || '';
  const password = document.getElementById('loginPassword')?.value || '';
  const button = document.getElementById('loginBtn');
  const errorBox = document.getElementById('authError');

  if (!email || !password) {
    if (errorBox) {
      errorBox.textContent = 'أدخل البريد الإلكتروني وكلمة المرور.';
      errorBox.style.display = 'block';
    }
    return;
  }

  button.disabled = true;
  button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> جاري الدخول...';
  if (errorBox) errorBox.style.display = 'none';

  try {
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
    state.session = data.session;
    await startApp();
  } catch (error) {
    showAuth(authErrorMessage(error));
  } finally {
    button.disabled = false;
    button.innerHTML = '<i class="fas fa-right-to-bracket"></i> دخول';
  }
}

async function signOut() {
  stopTimers();
  try { await sb?.auth.signOut(); } catch { /* ignore */ }
  try { localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
  state.session = null;
  state.bootstrapped = false;
  state.store = null;
  state.products = [];
  state.customers = [];
  state.invoices = [];
  state.invoiceItems = [];
  state.promotions = [];
  state.promotionTargets = [];
  state.orders = [];
  state.orderItems = [];
  showAuth();
}

function applySavedTheme() {
  let theme = 'light';
  try { theme = localStorage.getItem(THEME_KEY) || 'light'; } catch { /* ignore */ }
  if (theme === 'dark') {
    document.body.setAttribute('data-theme', 'dark');
    const button = document.getElementById('themeToggle');
    if (button) button.innerHTML = '☀️ <span>نهاري</span>';
  }
}

function toggleTheme() {
  const dark = document.body.getAttribute('data-theme') === 'dark';
  if (dark) {
    document.body.removeAttribute('data-theme');
    try { localStorage.setItem(THEME_KEY, 'light'); } catch { /* ignore */ }
    const button = document.getElementById('themeToggle');
    if (button) button.innerHTML = '🌙 <span>ليلي</span>';
  } else {
    document.body.setAttribute('data-theme', 'dark');
    try { localStorage.setItem(THEME_KEY, 'dark'); } catch { /* ignore */ }
    const button = document.getElementById('themeToggle');
    if (button) button.innerHTML = '☀️ <span>نهاري</span>';
  }
}

/* ==========================================================================
   Workspace loading
   ========================================================================== */
async function startApp() {
  if (!sb) {
    showAuth('أضف إعدادات Supabase في config.js.');
    return;
  }
  if (state.bootstrapped) {
    hideAuth();
    return;
  }
  if (state.starting) return;
  state.starting = true;
  setLoading(true, 'جاري تحميل المتجر...');

  try {
    const workspace = await fetchWorkspace();
    applyWorkspace(workspace);
    state.bootstrapped = true;
    hideAuth();
    applyStoreChrome();
    renderAll();
    startTimers();
    await flushOutbox();
  } catch (error) {
    console.error('startApp failed:', error);

    if (error?.message === 'no_store') {
      await signOut();
      showAuth('تم تسجيل الدخول لكن لا يوجد متجر مرتبط بهذا الحساب. أنشئ المستخدم بعد تطبيق migrations، أو أضف profile يدوياً (انظر README → Troubleshooting).');
      return;
    }

    const cached = loadCache();
    if (cached) {
      applyWorkspace(cached);
      state.bootstrapped = true;
      hideAuth();
      applyStoreChrome();
      renderAll();
      updateConnectionPill();
      notify('تعذر الاتصال — تم تحميل آخر بيانات محفوظة.', 'warning', 5000);
      startTimers();
    } else {
      showAuth('تعذر تحميل بيانات المتجر. تحقق من الاتصال ثم أعد المحاولة.');
    }
  } finally {
    state.starting = false;
    setLoading(false);
  }
}

async function fetchWorkspace() {
  const storeRes = await sb
    .from('stores')
    .select('*')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (storeRes.error) throw storeRes.error;
  if (!storeRes.data) throw new Error('no_store');

  const store = storeRes.data;

  const [
    loyaltyRes,
    categoriesRes,
    productsRes,
    customersRes,
    promotionsRes,
    ordersRes,
    invoicesRes,
    debtsRes,
    followupsRes,
    loyaltyRewardsRes,
    loyaltyRedemptionsRes,
    loyaltyStatsRes
  ] = await Promise.all([
    sb.from('loyalty_settings').select('*').eq('store_id', store.id).maybeSingle(),
    sb.from('categories').select('*').eq('store_id', store.id).order('sort_order', { ascending: true }),
    sb.from('products').select('*').eq('store_id', store.id).order('name', { ascending: true }).limit(2000),
    sb.from('seller_customers').select('*').eq('store_id', store.id).order('name', { ascending: true }).limit(2000),
    sb.from('promotions').select('*').eq('store_id', store.id).order('created_at', { ascending: false }).limit(300),
    sb.from('orders').select('*').eq('store_id', store.id).order('created_at', { ascending: false }).limit(100),
    sb.from('invoices').select('*').eq('store_id', store.id).order('created_at', { ascending: false }).limit(300),
    sb.from('seller_debts').select('*').eq('store_id', store.id).order('due_date', { ascending: true, nullsFirst: false }),
    sb.from('debt_followups').select('*').eq('store_id', store.id).order('follow_up_at', { ascending: true }),
    sb.from('loyalty_rewards').select('*').eq('store_id', store.id).is('deleted_at', null).order('points_cost', { ascending: true }).limit(300),
    sb.from('loyalty_redemptions')
      .select('*, reward:loyalty_rewards!reward_id(name,points_cost), customer:customers!customer_id(name,phone)')
      .eq('store_id', store.id)
      .order('created_at', { ascending: false })
      .limit(200),
    sb.rpc('seller_loyalty_dashboard')
  ]);

  for (const result of [loyaltyRes, categoriesRes, productsRes, customersRes, promotionsRes, ordersRes, invoicesRes, debtsRes, followupsRes, loyaltyRewardsRes, loyaltyRedemptionsRes, loyaltyStatsRes]) {
    if (result.error) throw result.error;
  }

  const invoices = invoicesRes.data || [];
  const invoiceIds = invoices.map((invoice) => invoice.id);
  const invoiceItems = invoiceIds.length
    ? await fetchByIds('invoice_items', 'invoice_id', invoiceIds)
    : [];

  const promotions = promotionsRes.data || [];
  const promotionIds = promotions.map((promotion) => promotion.id);
  const promotionTargets = promotionIds.length
    ? await fetchByIds('promotion_targets', 'promotion_id', promotionIds)
    : [];

  const orders = ordersRes.data || [];
  const orderIds = orders.map((order) => order.id);
  const orderItems = orderIds.length
    ? await fetchByIds('order_items', 'order_id', orderIds)
    : [];

  return {
    store,
    loyalty: loyaltyRes.data,
    categories: categoriesRes.data || [],
    products: productsRes.data || [],
    customers: customersRes.data || [],
    promotions,
    promotionTargets,
    orders,
    orderItems,
    invoices,
    invoiceItems,
    debts: debtsRes.data || [],
    followups: followupsRes.data || [],
    rewards: loyaltyRewardsRes.data || [],
    redemptions: loyaltyRedemptionsRes.data || [],
    loyaltyStats: loyaltyStatsRes.data?.ok ? loyaltyStatsRes.data : null
  };
}

async function fetchByIds(table, column, ids) {
  const rows = [];
  for (let index = 0; index < ids.length; index += 100) {
    const chunk = ids.slice(index, index + 100);
    const { data, error } = await sb.from(table).select('*').in(column, chunk);
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

function applyWorkspace(workspace) {
  state.store = workspace.store;
  state.loyalty = workspace.loyalty || {
    store_id: workspace.store.id,
    is_active: false,
    points_per_100: 1,
    point_value: 1,
    min_redeem_points: 100,
    expiry_days: null
  };
  state.categories = workspace.categories || [];
  state.products = workspace.products || [];
  state.customers = workspace.customers || [];
  state.promotions = workspace.promotions || [];
  state.promotionTargets = workspace.promotionTargets || [];
  state.orders = workspace.orders || [];
  state.orderItems = workspace.orderItems || [];
  state.invoices = workspace.invoices || [];
  state.invoiceItems = workspace.invoiceItems || [];
  state.debts = workspace.debts || [];
  state.followups = workspace.followups || [];
  state.rewards = workspace.rewards || [];
  state.redemptions = workspace.redemptions || [];
  state.loyaltyStats = workspace.loyaltyStats || null;

  if (state.selectedCustomerId && !productCustomerExists(state.selectedCustomerId)) {
    state.selectedCustomerId = null;
  }

  syncCartWithProducts();
  saveCache();
}

function saveCache() {
  writeJSON(CACHE_KEY, {
    userId: state.session?.user?.id || null,
    store: state.store,
    loyalty: state.loyalty,
    categories: state.categories,
    products: state.products,
    customers: state.customers,
    promotions: state.promotions,
    promotionTargets: state.promotionTargets,
    orders: state.orders,
    orderItems: state.orderItems,
    invoices: state.invoices,
    invoiceItems: state.invoiceItems,
    debts: state.debts,
    followups: state.followups,
    rewards: state.rewards,
    redemptions: state.redemptions,
    loyaltyStats: state.loyaltyStats,
    savedAt: Date.now()
  });
}

function loadCache() {
  const cached = readJSON(CACHE_KEY, null);
  if (!cached || !cached.store) return null;
  if (cached.userId && state.session?.user?.id && cached.userId !== state.session.user.id) return null;
  return cached;
}

async function reloadData({ silent = false } = {}) {
  loyaltyRefreshSeq += 1;
  try {
    const workspace = await fetchWorkspace();
    applyWorkspace(workspace);
    applyStoreChrome();
    renderAll();
    if (!silent) notify('تم تحديث البيانات.', 'success');
  } catch (error) {
    console.error('reloadData failed:', error);
    if (!silent) notify('تعذر تحديث البيانات. تحقق من الاتصال.', 'error');
  }
}

/* ==========================================================================
   Cart persistence / prices
   ========================================================================== */
function readCartStorage() {
  const saved = readJSON(CART_KEY, []);
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((item) => item && item.productId && item.name)
    .map((item) => ({
      productId: String(item.productId),
      name: String(item.name),
      price: Number(item.price) || 0,
      originalPrice: Number(item.originalPrice) || 0,
      quantity: Math.min(MAX_QTY, Math.max(1, parseInt(item.quantity, 10) || 1)),
      imagePath: item.imagePath || ''
    }));
}

state.cart = readCartStorage();

function saveCart() {
  writeJSON(CART_KEY, state.cart);
}

function cartSubtotal() {
  return state.cart.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0);
}

function cartCount() {
  return state.cart.reduce((sum, item) => sum + Number(item.quantity), 0);
}

function selectedCustomer() {
  return state.customers.find((customer) => customer.id === state.selectedCustomerId) || null;
}

function productById(id) {
  return state.products.find((product) => String(product.id) === String(id)) || null;
}

function customerById(id) {
  return state.customers.find((customer) => customer.id === id) || null;
}

function productCustomerExists(id) {
  return state.customers.some((customer) => customer.id === id);
}

function syncCartWithProducts() {
  const next = [];
  for (const item of state.cart) {
    const product = productById(item.productId);
    if (!product) continue;
    const price = effectivePrice(product);
    next.push({
      productId: product.id,
      name: product.name,
      price: price.finalPrice,
      originalPrice: price.originalPrice,
      quantity: Math.min(MAX_QTY, Math.max(1, Number(item.quantity) || 1)),
      imagePath: product.image_path || ''
    });
  }
  state.cart = next;
  saveCart();
}

/* ==========================================================================
   Pricing (mirrors private.product_price in SQL)
   ========================================================================== */
function promotionIsActive(promotion) {
  if (!promotion.is_active) return false;
  const now = Date.now();
  if (promotion.starts_at && new Date(promotion.starts_at).getTime() > now) return false;
  if (promotion.ends_at && new Date(promotion.ends_at).getTime() < now) return false;
  return true;
}

function promotionAppliesTo(promotion, product) {
  if (!promotionIsActive(promotion)) return false;
  if (promotion.scope === 'store') return true;
  const targets = state.promotionTargets.filter((target) => target.promotion_id === promotion.id);
  if (promotion.scope === 'product') {
    return targets.some((target) => target.product_id === product.id);
  }
  if (promotion.scope === 'category') {
    return Boolean(product.category_id) && targets.some((target) => target.category_id === product.category_id);
  }
  return false;
}

function effectivePrice(product) {
  const originalPrice = Number(product.sell_price) || 0;
  const candidates = [{
    finalPrice: originalPrice,
    rank: 9,
    label: '',
    endsAt: null
  }];

  if (product.sale_price != null) {
    const now = Date.now();
    const startsOk = !product.sale_starts_at || new Date(product.sale_starts_at).getTime() <= now;
    const endsOk = !product.sale_ends_at || new Date(product.sale_ends_at).getTime() >= now;
    if (startsOk && endsOk) {
      candidates.push({
        finalPrice: Math.max(0, Number(product.sale_price)),
        rank: 1,
        label: 'سعر عرض',
        endsAt: product.sale_ends_at
      });
    }
  }

  for (const promotion of state.promotions) {
    if (!promotionAppliesTo(promotion, product)) continue;
    const value = Number(promotion.value) || 0;
    const finalPrice = promotion.kind === 'percent'
      ? Math.max(0, originalPrice * (1 - value / 100))
      : Math.max(0, originalPrice - value);
    candidates.push({
      finalPrice: Math.round(finalPrice * 100) / 100,
      rank: promotion.scope === 'product' ? 2 : promotion.scope === 'category' ? 3 : 4,
      label: promotion.name,
      endsAt: promotion.ends_at
    });
  }

  candidates.sort((a, b) => a.finalPrice - b.finalPrice || a.rank - b.rank);
  const best = candidates[0];
  return {
    originalPrice,
    finalPrice: best.finalPrice,
    discountPercent: originalPrice > 0 && best.finalPrice < originalPrice
      ? Math.max(0, Math.round((1 - best.finalPrice / originalPrice) * 100))
      : 0,
    label: best.label,
    endsAt: best.endsAt
  };
}

/* ==========================================================================
   Sale helpers
   ========================================================================== */
function resetSale({ keepCustomer = false } = {}) {
  state.cart = [];
  saveCart();
  const discount = document.getElementById('cartDiscount');
  const paid = document.getElementById('payAmount');
  const redeem = document.getElementById('redeemPoints');
  const due = document.getElementById('payDueDate');
  const method = document.getElementById('payMethod');
  if (discount) discount.value = '0';
  if (paid) paid.value = '';
  if (redeem) redeem.value = '0';
  if (due) due.value = '';
  if (method) method.value = 'cash';
  if (!keepCustomer) state.selectedCustomerId = null;
  if (paid) paid.disabled = false;
  renderCart();
  renderProductsGrid();
}

function addToCart(productId) {
  const product = productById(productId);
  if (!product) {
    notify('المنتج غير موجود.', 'warning');
    return;
  }
  if (Number(product.quantity) <= 0) {
    notify('هذا المنتج نفد من المخزون.', 'warning');
    return;
  }

  const price = effectivePrice(product);
  const existing = state.cart.find((item) => String(item.productId) === String(product.id));

  if (existing) {
    if (existing.quantity >= Number(product.quantity)) {
      notify('الكمية المتاحة غير كافية.', 'warning');
      return;
    }
    existing.quantity += 1;
    existing.price = price.finalPrice;
    existing.originalPrice = price.originalPrice;
  } else {
    state.cart.push({
      productId: product.id,
      name: product.name,
      price: price.finalPrice,
      originalPrice: price.originalPrice,
      quantity: 1,
      imagePath: product.image_path || ''
    });
  }

  saveCart();
  renderCart();
}

function cartInc(productId) {
  const item = state.cart.find((entry) => String(entry.productId) === String(productId));
  const product = productById(productId);
  if (!item) return;
  if (!product || item.quantity >= Number(product.quantity)) {
    notify('الكمية المتاحة غير كافية.', 'warning');
    return;
  }
  item.quantity += 1;
  saveCart();
  renderCart();
}

function cartDec(productId) {
  const item = state.cart.find((entry) => String(entry.productId) === String(productId));
  if (!item) return;
  if (item.quantity <= 1) {
    state.cart = state.cart.filter((entry) => String(entry.productId) !== String(productId));
  } else {
    item.quantity -= 1;
  }
  saveCart();
  renderCart();
}

function cartRemove(productId) {
  state.cart = state.cart.filter((entry) => String(entry.productId) !== String(productId));
  saveCart();
  renderCart();
}

function cartDiscountValue() {
  const input = document.getElementById('cartDiscount');
  return Math.max(0, Number(input?.value || 0) || 0);
}

function redeemPointsValue() {
  const input = document.getElementById('redeemPoints');
  return Math.max(0, parseInt(input?.value || '0', 10) || 0);
}

function saleTotals() {
  const subtotal = cartSubtotal();
  const discount = Math.min(subtotal, cartDiscountValue());
  const customer = selectedCustomer();
  const loyalty = state.loyalty || {};
  const pointValue = Number(loyalty.point_value) || 0;
  const minRedeem = Number(loyalty.min_redeem_points) || 0;
  const redeem = customer ? redeemPointsValue() : 0;
  const redeemCapped = customer ? Math.min(redeem, Number(customer.points_balance) || 0) : 0;
  const redeemEligible = Boolean(customer) && redeemCapped > 0 && redeemCapped >= minRedeem;
  const pointsDiscount = redeemEligible
    ? Math.min(
        Math.max(0, subtotal - discount),
        Math.round(redeemCapped * pointValue * 100) / 100
      )
    : 0;
  const total = Math.max(0, Math.round((subtotal - discount - pointsDiscount) * 100) / 100);
  return {
    subtotal,
    discount,
    customer,
    pointValue,
    minRedeem,
    redeem: redeemCapped,
    redeemEligible,
    pointsDiscount,
    total
  };
}

function currentPaidValue(total, method) {
  const input = document.getElementById('payAmount');
  if (!input) return method === 'debt' ? 0 : total;
  if (input.value === '') return method === 'debt' ? 0 : total;
  return Math.min(total, Math.max(0, Number(input.value) || 0));
}

function renderCart() {
  const container = document.getElementById('cartItems');
  const count = document.getElementById('cartCount');
  if (count) count.textContent = formatNumber(cartCount());

  if (!container) return;

  if (!state.cart.length) {
    container.innerHTML = '<div class="empty-panel" style="padding:20px"><i class="fas fa-shopping-basket"></i><p>السلة فارغة</p></div>';
  } else {
    container.innerHTML = state.cart.map((item) => `
      <div class="cart-line">
        <div style="flex:1;min-width:0">
          <div class="cl-name">${escapeHtml(item.name)}</div>
          <div class="cl-sub">${formatMoney(item.price)} × ${formatNumber(item.quantity)}</div>
        </div>
        <div style="display:flex;align-items:center;gap:4px">
          <button type="button" class="btn btn-outline btn-sm" style="width:32px;min-height:32px;padding:0" data-action="cartDec" data-id="${escapeHtml(item.productId)}">−</button>
          <span style="font-weight:800;min-width:22px;text-align:center">${formatNumber(item.quantity)}</span>
          <button type="button" class="btn btn-outline btn-sm" style="width:32px;min-height:32px;padding:0" data-action="cartInc" data-id="${escapeHtml(item.productId)}">+</button>
          <button type="button" class="btn btn-outline btn-sm" style="width:32px;min-height:32px;padding:0;color:var(--danger)" data-action="cartRemove" data-id="${escapeHtml(item.productId)}"><i class="fas fa-trash"></i></button>
        </div>
        <div class="cl-total">${formatMoney(item.price * item.quantity)}</div>
      </div>
    `).join('');
  }

  renderCartTotals();
}

function renderCartTotals() {
  const totals = saleTotals();
  const customer = totals.customer;
  const method = document.getElementById('payMethod')?.value || 'cash';
  const paid = currentPaidValue(totals.total, method);
  const loyalty = state.loyalty || {};
  const earnRate = Number(loyalty.points_per_100) || 0;
  const earn = customer && loyalty.is_active
    ? Math.floor((paid / 100) * earnRate)
    : 0;

  const totalEl = document.getElementById('cartTotal');
  if (totalEl) totalEl.textContent = formatMoney(totals.total);

  const label = document.getElementById('saleCustomerLabel');
  const pointsEl = document.getElementById('saleCustomerPoints');
  if (label) label.textContent = customer ? customer.name : 'زبون عابر';
  if (pointsEl) {
    pointsEl.textContent = customer
      ? `النقاط المتاحة: ${formatNumber(customer.points_balance || 0)}`
      : 'اختر زبوناً لتسجيل النقاط';
  }

  const preview = document.getElementById('pointsPreview');
  if (preview) {
    if (!customer) {
      preview.innerHTML = 'بدون زبون مسجل لن تُحتسب نقاط.';
    } else if (!loyalty.is_active) {
      preview.innerHTML = 'برنامج النقاط غير مفعّل حالياً.';
    } else {
      const minRedeem = Number(loyalty.min_redeem_points) || 0;
      const pointValue = Number(loyalty.point_value) || 0;
      preview.innerHTML = `
        متاح: <strong>${formatNumber(customer.points_balance || 0)}</strong> نقطة
        • قيمة النقطة: <strong>${formatMoney(pointValue)}</strong>
        ${minRedeem ? ` • الحد الأدنى للاستبدال: <strong>${formatNumber(minRedeem)}</strong>` : ''}
        • سيحصل على: <strong>${formatNumber(earn)}</strong> نقطة
        ${totals.redeem > 0 && totals.redeemEligible ? ` • سيُخصم: <strong>${formatMoney(totals.pointsDiscount)}</strong>` : ''}
        ${totals.redeem > 0 && !totals.redeemEligible ? ' • النقاط المدخلة أقل من الحد الأدنى للاستبدال' : ''}
        ${method === 'debt' ? ` • المتبقي كدين: <strong>${formatMoney(Math.max(0, totals.total - paid))}</strong>` : ''}
      `;
    }
  }

  const paidInput = document.getElementById('payAmount');
  if (paidInput) {
    paidInput.disabled = false;
    paidInput.placeholder = method === 'debt' ? 'فارغ = دين كامل' : 'فارغ = كامل';
  }

  const confirmButton = document.getElementById('confirmSaleBtn');
  if (confirmButton) confirmButton.disabled = !state.cart.length || state.submittingSale;
  const quickButton = document.getElementById('quickSaleBtn');
  if (quickButton) quickButton.disabled = !state.cart.length || state.submittingSale;
}

/* ==========================================================================
   Customer selection
   ========================================================================== */
function openCustomerSelect() {
  const search = document.getElementById('customerSelectSearch');
  if (search) search.value = '';
  renderCustomerSelect();
  openModal('customerSelectModal');
}

function renderCustomerSelect() {
  const list = document.getElementById('customerSelectList');
  if (!list) return;
  const query = (document.getElementById('customerSelectSearch')?.value || '').trim().toLowerCase();

  const filtered = state.customers.filter((customer) => {
    if (!query) return true;
    return `${customer.name || ''} ${customer.phone || ''}`.toLowerCase().includes(query);
  });

  let html = `
    <button type="button" class="customer-option ${state.selectedCustomerId ? '' : 'selected'}" data-action="selectCustomerOption" data-id="">
      <div><div class="co-name">🛒 زبون عابر</div><div class="co-detail">بدون تسجيل نقاط أو دين</div></div>
      <i class="fas fa-check-circle" style="color:${state.selectedCustomerId ? 'transparent' : 'var(--accent)'}"></i>
    </button>
  `;

  html += filtered.map((customer) => `
    <button type="button" class="customer-option ${state.selectedCustomerId === customer.id ? 'selected' : ''}" data-action="selectCustomerOption" data-id="${escapeHtml(customer.id)}">
      <div>
        <div class="co-name">${escapeHtml(customer.name)}</div>
        <div class="co-detail">${escapeHtml(customer.phone || '—')} • نقاط: ${formatNumber(customer.points_balance || 0)} • دين: ${formatMoney(customer.debt || 0)}</div>
      </div>
      <i class="fas fa-check-circle" style="color:${state.selectedCustomerId === customer.id ? 'var(--accent)' : 'transparent'}"></i>
    </button>
  `).join('');

  if (!filtered.length && query) {
    html += '<div class="empty-panel" style="padding:16px"><p>لا يوجد زبون مطابق.</p></div>';
  }

  list.innerHTML = html;
}

function chooseCustomer(id) {
  state.selectedCustomerId = id || null;
  closeModal('customerSelectModal');
  renderCart();
}

/* ==========================================================================
   Product UI
   ========================================================================== */
function renderProductsGrid() {
  const grid = document.getElementById('productsGrid');
  if (!grid) return;

  const query = (document.getElementById('productSearch')?.value || '').trim().toLowerCase();
  const list = state.products.filter((product) => {
    if (!query) return true;
    return `${product.name || ''} ${product.code || ''}`.toLowerCase().includes(query);
  });

  if (!list.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><i class="fas fa-box-open"></i><p>لا توجد منتجات. أضف منتجاً للبدء.</p></div>';
    return;
  }

  grid.innerHTML = list.map((product) => {
    const price = effectivePrice(product);
    const img = publicImageUrl(product.image_path);
    const low = Number(product.quantity) > 0 && Number(product.quantity) <= lowStockLimit(product);
    const badgeClass = Number(product.quantity) <= 0 ? ' low' : (low ? ' low' : '');
    return `
      <div class="product-card" data-action="addToCart" data-id="${escapeHtml(product.id)}" role="button" tabindex="0">
        <span class="stock-badge${badgeClass}">${Number(product.quantity) <= 0 ? 'نفد' : `متوفر: ${formatNumber(product.quantity)}`}</span>
        <div class="img-wrap">
          ${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(product.name)}" loading="lazy">` : '<i class="fas fa-box-open"></i>'}
        </div>
        <div class="card-body">
          <div class="name">${escapeHtml(product.name)}${product.is_published ? '' : ' <span class="tiny muted">(غير منشور)</span>'}</div>
          <div class="price">${formatMoney(price.finalPrice)}${price.discountPercent ? ` <span class="old-price">${formatMoney(price.originalPrice)}</span>` : ''}</div>
        </div>
        <button type="button" class="card-add-btn" data-action="addToCart" data-id="${escapeHtml(product.id)}" aria-label="أضف إلى السلة">+</button>
      </div>
    `;
  }).join('');
}

function lowStockLimit(product) {
  return Number(product.low_stock_threshold ?? state.store?.low_stock_threshold ?? 5);
}

function renderInventory() {
  const tbody = document.getElementById('inventoryTableBody');
  if (!tbody) return;
  const query = (document.getElementById('inventorySearch')?.value || '').trim().toLowerCase();
  const filter = document.getElementById('inventoryFilter')?.value || 'all';

  const list = state.products.filter((product) => {
    const matches = !query || `${product.name || ''} ${product.code || ''}`.toLowerCase().includes(query);
    if (!matches) return false;
    if (filter === 'low') return Number(product.quantity) > 0 && Number(product.quantity) <= lowStockLimit(product);
    if (filter === 'out') return Number(product.quantity) <= 0;
    if (filter === 'unpublished') return !product.is_published;
    return true;
  });

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted no-label" style="padding:26px">لا توجد منتجات مطابقة.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((product) => {
    const img = publicImageUrl(product.image_path);
    const price = effectivePrice(product);
    const low = Number(product.quantity) > 0 && Number(product.quantity) <= lowStockLimit(product);
    return `
      <tr>
        <td data-label="الصورة" class="no-label">${img ? `<img class="thumb" src="${escapeHtml(img)}" alt="">` : '<div class="thumb-placeholder"><i class="fas fa-box-open"></i></div>'}</td>
        <td data-label="المنتج"><strong>${escapeHtml(product.name)}</strong>${product.code ? `<div class="tiny muted">#${escapeHtml(product.code)}</div>` : ''}</td>
        <td data-label="الكمية" class="${Number(product.quantity) <= 0 || low ? 'low-stock' : ''}">
          ${formatNumber(product.quantity)}
          ${Number(product.reserved_quantity) > 0 ? `<div class="tiny muted">محجوز: ${formatNumber(product.reserved_quantity)}</div>` : ''}
        </td>
        <td data-label="سعر الشراء">${formatMoney(product.purchase_price)}</td>
        <td data-label="سعر البيع">${formatMoney(price.finalPrice)}${price.discountPercent ? `<div class="tiny muted" style="text-decoration:line-through">${formatMoney(price.originalPrice)}</div>` : ''}</td>
        <td data-label="الحالة">${product.is_published ? '<span class="status-pill status-completed">منشور</span>' : '<span class="status-pill status-pending">غير منشور</span>'}</td>
        <td data-label="الإجراءات">
          <div class="action-icons">
            <button type="button" class="edit-icon" title="تعديل" data-action="editProduct" data-id="${escapeHtml(product.id)}"><i class="fas fa-pen"></i></button>
            <button type="button" class="delete-icon" title="حذف" data-action="deleteProduct" data-id="${escapeHtml(product.id)}"><i class="fas fa-trash"></i></button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

/* ==========================================================================
   Product modal / CRUD
   ========================================================================== */
function fillCategorySelect(selectedId = '') {
  const select = document.getElementById('prodCategory');
  if (!select) return;
  select.innerHTML = '<option value="">بدون تصنيف</option>' + state.categories.map((category) =>
    `<option value="${escapeHtml(category.id)}"${category.id === selectedId ? ' selected' : ''}>${escapeHtml(category.name)}</option>`
  ).join('');
}

function openProductModal(id = null) {
  const product = id ? productById(id) : null;
  state.pendingProductImage = undefined;

  document.getElementById('editProductId').value = product?.id || '';
  document.getElementById('productModalTitle').textContent = product ? 'تعديل منتج' : 'إضافة منتج';
  document.getElementById('prodName').value = product?.name || '';
  document.getElementById('prodCode').value = product?.code || '';
  document.getElementById('prodDescription').value = product?.description || '';
  document.getElementById('prodQuantity').value = product?.quantity ?? 0;
  const reservedHint = document.getElementById('prodReservedHint');
  if (reservedHint) {
    reservedHint.textContent = product && Number(product.reserved_quantity) > 0
      ? `محجوز لطلبات مقبولة: ${formatNumber(product.reserved_quantity)}`
      : '';
  }
  document.getElementById('prodLowStock').value = product?.low_stock_threshold ?? '';
  document.getElementById('prodPurchase').value = product?.purchase_price ?? 0;
  document.getElementById('prodSell').value = product?.sell_price ?? 0;
  document.getElementById('prodSalePrice').value = product?.sale_price ?? '';
  document.getElementById('prodSaleEnds').value = product?.sale_ends_at ? localDateKey(product.sale_ends_at) : '';
  document.getElementById('prodPublished').checked = product ? Boolean(product.is_published) : true;
  fillCategorySelect(product?.category_id || '');
  renderProductImagePreview(product?.image_path || '');
  openModal('productModal');
}

function renderProductImagePreview(pathOrFile) {
  const preview = document.getElementById('prodImagePreview');
  if (!preview) return;
  if (pathOrFile instanceof File) {
    const url = URL.createObjectURL(pathOrFile);
    preview.innerHTML = `<img src="${url}" alt="" style="width:100%;height:100%;object-fit:cover">`;
    return;
  }
  const url = publicImageUrl(pathOrFile);
  preview.innerHTML = url
    ? `<img src="${escapeHtml(url)}" alt="" style="width:100%;height:100%;object-fit:cover">`
    : '<i class="fas fa-image"></i>';
}

async function compressImage(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      try {
        const max = 1200;
        let width = image.naturalWidth;
        let height = image.naturalHeight;
        const scale = Math.min(1, max / Math.max(width, height));
        width = Math.round(width * scale);
        height = Math.round(height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(image, 0, 0, width, height);
        URL.revokeObjectURL(url);
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('compress failed'));
        }, 'image/jpeg', 0.84);
      } catch (error) {
        URL.revokeObjectURL(url);
        reject(error);
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('image load failed'));
    };
    image.src = url;
  });
}

async function uploadProductImage(productId, file) {
  const blob = await compressImage(file);
  const path = `${state.store.id}/${productId}/${Date.now()}.jpg`;
  const { error } = await sb.storage.from('product-images').upload(path, blob, {
    upsert: true,
    contentType: 'image/jpeg'
  });
  if (error) throw error;
  return path;
}

async function saveProduct() {
  const id = document.getElementById('editProductId').value;
  const name = document.getElementById('prodName').value.trim();
  if (!name) {
    notify('اسم المنتج مطلوب.', 'error');
    return;
  }

  const quantity = Number(document.getElementById('prodQuantity').value) || 0;
  const purchase = Number(document.getElementById('prodPurchase').value) || 0;
  const sell = Number(document.getElementById('prodSell').value) || 0;
  const salePriceRaw = document.getElementById('prodSalePrice').value;
  const salePrice = salePriceRaw === '' ? null : Number(salePriceRaw);
  const saleEnds = document.getElementById('prodSaleEnds').value;
  const lowStockRaw = document.getElementById('prodLowStock').value;

  if (quantity < 0 || purchase < 0 || sell < 0 || (salePrice != null && salePrice < 0)) {
    notify('الكمية والأسعار لا يمكن أن تكون سالبة.', 'error');
    return;
  }

  const productId = id || uuid();
  const existing = id ? productById(id) : null;
  let imagePath = existing?.image_path || null;

  try {
    if (state.pendingProductImage instanceof File) {
      imagePath = await uploadProductImage(productId, state.pendingProductImage);
    } else if (state.pendingProductImage === null) {
      imagePath = null;
    }

    const row = {
      id: productId,
      store_id: state.store.id,
      name,
      code: document.getElementById('prodCode').value.trim() || null,
      category_id: document.getElementById('prodCategory').value || null,
      description: document.getElementById('prodDescription').value.trim() || null,
      quantity,
      low_stock_threshold: lowStockRaw === '' ? null : Number(lowStockRaw),
      purchase_price: purchase,
      sell_price: sell,
      sale_price: salePrice,
      sale_starts_at: salePrice != null ? new Date().toISOString() : null,
      sale_ends_at: salePrice != null && saleEnds ? new Date(`${saleEnds}T23:59:59`).toISOString() : null,
      is_published: document.getElementById('prodPublished').checked,
      image_path: imagePath
    };

    const { error } = await sb.from('products').upsert(row);
    if (error) throw error;

    closeModal('productModal');
    await reloadData({ silent: true });
    notify(id ? 'تم تعديل المنتج.' : 'تمت إضافة المنتج.', 'success');
  } catch (error) {
    console.error('saveProduct failed:', error);
    notify(`تعذر حفظ المنتج: ${error.message || error}`, 'error', 5000);
  }
}

async function deleteProduct(id) {
  const product = productById(id);
  if (!product) return;
  const used = state.invoiceItems.filter((item) => item.product_id === id).length;
  const message = used
    ? `هذا المنتج موجود في ${formatNumber(used)} سطر فاتورة (ستبقى الفواتير). هل تريد حذفه؟`
    : `هل تريد حذف "${product.name}"؟`;
  if (!await appConfirm(message, { title: 'حذف منتج', okText: 'حذف' })) return;

  try {
    const { error } = await sb.from('products').delete().eq('id', id);
    if (error) throw error;
    state.cart = state.cart.filter((item) => item.productId !== id);
    saveCart();
    await reloadData({ silent: true });
    notify('تم حذف المنتج.', 'success');
  } catch (error) {
    notify(`تعذر حذف المنتج: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Customer CRUD / points
   ========================================================================== */
function renderCustomers() {
  const tbody = document.getElementById('customersTableBody');
  if (!tbody) return;
  const query = (document.getElementById('customerSearch')?.value || '').trim().toLowerCase();
  const filter = document.getElementById('customerFilter')?.value || 'all';

  const list = state.customers.filter((customer) => {
    const matches = !query || `${customer.name || ''} ${customer.phone || ''}`.toLowerCase().includes(query);
    if (!matches) return false;
    if (filter === 'debt') return Number(customer.debt) > 0;
    if (filter === 'points') return Number(customer.points_balance) > 0;
    return true;
  });

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted no-label" style="padding:26px">لا يوجد زبائن مطابقون.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((customer) => `
    <tr>
      <td data-label="الاسم" class="no-label">
        <strong>${escapeHtml(customer.name)}</strong>
        <span class="account-badge ${customer.account_enabled ? 'on' : 'off'}">
          <i class="fas ${customer.account_enabled ? 'fa-circle-check' : 'fa-user-slash'}"></i>
          ${customer.account_enabled ? 'حساب مفعل' : 'لا يوجد حساب'}
        </span>
      </td>
      <td data-label="الهاتف">${customer.phone ? `<a href="tel:${escapeHtml(customer.phone)}" style="color:var(--secondary);font-weight:700;text-decoration:none">${escapeHtml(customer.phone)}</a>` : '—'}</td>
      <td data-label="المشتريات">${formatNumber(customer.purchases || 0)}</td>
      <td data-label="الدين" style="color:${Number(customer.debt) > 0 ? 'var(--danger)' : 'var(--gray)'};font-weight:700">${Number(customer.debt) > 0 ? formatMoney(customer.debt) : '—'}</td>
      <td data-label="النقاط"><span class="customer-points"><i class="fas fa-star"></i> ${formatNumber(customer.points_balance || 0)}</span></td>
      <td data-label="بطاقة الولاء">${customer.loyalty_code ? `<span class="loyalty-code">${escapeHtml(customer.loyalty_code)}</span>` : '—'}</td>
      <td data-label="الإجراءات">
        <div class="action-icons">
          <button type="button" class="edit-icon" title="تعديل" data-action="editCustomer" data-id="${escapeHtml(customer.id)}"><i class="fas fa-pen"></i></button>
          <button type="button" class="note-icon" title="بطاقة الولاء" data-action="openLoyaltyCard" data-id="${escapeHtml(customer.id)}"><i class="fas fa-id-card"></i></button>
          <button type="button" class="note-icon" title="النقاط" data-action="openPoints" data-id="${escapeHtml(customer.id)}"><i class="fas fa-star"></i></button>
          ${customer.account_enabled ? `<button type="button" class="note-icon" title="إعادة تعيين رمز الدخول" data-action="resetCustomerPin" data-id="${escapeHtml(customer.id)}"><i class="fas fa-key"></i></button>` : ''}
          <button type="button" class="delete-icon" title="حذف" data-action="deleteCustomer" data-id="${escapeHtml(customer.id)}"><i class="fas fa-trash"></i></button>
        </div>
      </td>
    </tr>
  `).join('');
}

/* ==========================================================================
   Loyalty dashboard / rewards
   ========================================================================== */
function rewardStatusLabel(status) {
  if (status === 'fulfilled') return 'تم التسليم';
  if (status === 'cancelled') return 'ملغى';
  return 'قيد التسليم';
}

function renderLoyalty() {
  const stats = state.loyaltyStats || {};
  setText('loyaltyKpiMembers', formatNumber(stats.members || 0));
  setText('loyaltyKpiIssued', formatNumber(stats.points_issued || 0));
  setText('loyaltyKpiRedeemed', formatNumber(stats.points_redeemed || 0));
  setText('loyaltyKpiOutstanding', formatNumber(stats.outstanding_points || 0));
  setText('loyaltyKpiOutstandingValue', formatMoney(stats.outstanding_value || 0));
  setText('loyaltyKpiPending', formatNumber(stats.pending_redemptions || 0));
  renderLoyaltyAccounts();
  renderRewards();
  renderRedemptions();
}

function renderLoyaltyAccounts() {
  const container = document.getElementById('loyaltyAccountsList');
  if (!container) return;

  const accounts = (state.customers || [])
    .filter((customer) => customer.account_enabled)
    .sort((a, b) => (Number(b.points_balance) || 0) - (Number(a.points_balance) || 0)
      || String(a.name || '').localeCompare(String(b.name || ''), 'ar'));

  setText('loyaltyAccountsCount', `${formatNumber(accounts.length)} حساب`);

  if (!accounts.length) {
    container.innerHTML = `
      <div class="empty-state" style="padding:24px">
        <i class="fas fa-user-slash"></i>
        <h3>لا توجد حسابات ولاء مفعلة بعد</h3>
        <p>سيظهر هنا الزبائن الذين ينشئون حساباً من صفحة التسوق مع نقاطهم.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="table-wrapper">
      <table class="data-table" style="min-width:640px">
        <thead>
          <tr><th>الزبون</th><th>الهاتف</th><th>رمز البطاقة</th><th>النقاط</th><th>الإجراءات</th></tr>
        </thead>
        <tbody>
          ${accounts.map((customer) => `
            <tr>
              <td data-label="الزبون" class="no-label"><strong>${escapeHtml(customer.name || 'زبون')}</strong></td>
              <td data-label="الهاتف">${customer.phone ? `<a href="tel:${escapeHtml(customer.phone)}" style="color:var(--secondary);font-weight:700;text-decoration:none">${escapeHtml(customer.phone)}</a>` : '—'}</td>
              <td data-label="رمز البطاقة">${customer.loyalty_code ? `<span class="loyalty-code">${escapeHtml(customer.loyalty_code)}</span>` : '—'}</td>
              <td data-label="النقاط"><span class="customer-points"><i class="fas fa-star"></i> ${formatNumber(customer.points_balance || 0)}</span></td>
              <td data-label="الإجراءات">
                <div class="action-icons">
                  <button type="button" class="note-icon" title="النقاط" data-action="openPoints" data-id="${escapeHtml(customer.id)}"><i class="fas fa-star"></i></button>
                  <button type="button" class="note-icon" title="بطاقة الولاء" data-action="openLoyaltyCard" data-id="${escapeHtml(customer.id)}"><i class="fas fa-id-card"></i></button>
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderRewards() {
  const container = document.getElementById('rewardsList');
  if (!container) return;
  const rewards = state.rewards || [];

  if (!rewards.length) {
    container.innerHTML = `
      <div class="empty-state" style="padding:24px">
        <i class="fas fa-gift"></i>
        <h3>لا توجد مكافآت بعد</h3>
        <p>أضف مكافأة ليتمكن الزبائن من استبدال نقاطهم.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = rewards.map((reward) => `
    <article class="reward-admin-card${reward.is_active ? '' : ' is-off'}">
      <div class="reward-admin-icon"><i class="fas fa-gift"></i></div>
      <div class="reward-admin-main">
        <div class="reward-admin-head">
          <strong>${escapeHtml(reward.name)}</strong>
          ${reward.is_active ? '' : '<span class="reward-off">متوقفة</span>'}
        </div>
        <p>${escapeHtml(reward.description || 'بدون وصف')}</p>
        <div class="reward-admin-meta">
          <span><i class="fas fa-star"></i> ${formatNumber(reward.points_cost)} نقطة</span>
          <span><i class="fas fa-box"></i> ${reward.stock == null ? 'غير محدود' : `${formatNumber(reward.stock)} متاح`}</span>
          ${reward.category ? `<span><i class="fas fa-tag"></i> ${escapeHtml(reward.category)}</span>` : ''}
        </div>
      </div>
      <div class="reward-admin-actions">
        <button type="button" class="note-icon" title="تعديل المكافأة" data-action="editReward" data-id="${escapeHtml(reward.id)}"><i class="fas fa-pen"></i></button>
        <button type="button" class="delete-icon" title="حذف المكافأة" data-action="deleteReward" data-id="${escapeHtml(reward.id)}"><i class="fas fa-trash"></i></button>
      </div>
    </article>
  `).join('');
}

function renderRedemptions() {
  const container = document.getElementById('redemptionsList');
  if (!container) return;
  const rows = state.redemptions || [];

  if (!rows.length) {
    container.innerHTML = `
      <div class="empty-state" style="padding:24px">
        <i class="fas fa-clipboard-check"></i>
        <h3>لا توجد طلبات استبدال</h3>
        <p>ستظهر هنا طلبات الزبائن بعد استبدالهم نقاطهم بمكافأة.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="table-wrapper">
      <table class="data-table" style="min-width:680px">
        <thead>
          <tr><th>الزبون</th><th>المكافأة</th><th>النقاط</th><th>الحالة</th><th>التاريخ</th><th>الإجراءات</th></tr>
        </thead>
        <tbody>
          ${rows.map((row) => {
            const name = row.customer?.name || 'زبون';
            const rewardName = row.reward?.name || 'مكافأة';
            const actions = row.status === 'pending'
              ? `<div class="action-icons">
                   <button type="button" class="note-icon" title="تأكيد التسليم" data-action="fulfillRedemption" data-id="${escapeHtml(row.id)}"><i class="fas fa-check"></i></button>
                   <button type="button" class="delete-icon" title="إلغاء وإرجاع النقاط" data-action="cancelRedemption" data-id="${escapeHtml(row.id)}"><i class="fas fa-xmark"></i></button>
                 </div>`
              : '—';
            return `
              <tr>
                <td data-label="الزبون" class="no-label"><strong>${escapeHtml(name)}</strong></td>
                <td data-label="المكافأة">${escapeHtml(rewardName)}</td>
                <td data-label="النقاط"><span class="customer-points"><i class="fas fa-star"></i> ${formatNumber(row.points_spent)}</span></td>
                <td data-label="الحالة"><span class="redemption-status ${escapeHtml(row.status)}">${rewardStatusLabel(row.status)}</span></td>
                <td data-label="التاريخ">${escapeHtml(formatDate(row.created_at))}</td>
                <td data-label="الإجراءات">${actions}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function openRewardModal(id = null) {
  const reward = id ? (state.rewards || []).find((entry) => entry.id === id) : null;
  document.getElementById('rewardId').value = reward?.id || '';
  document.getElementById('rewardModalTitle').textContent = reward ? 'تعديل مكافأة' : 'مكافأة جديدة';
  document.getElementById('rewardName').value = reward?.name || '';
  document.getElementById('rewardDescription').value = reward?.description || '';
  document.getElementById('rewardCost').value = reward?.points_cost ?? '';
  document.getElementById('rewardStock').value = reward?.stock == null ? '' : reward.stock;
  document.getElementById('rewardCategory').value = reward?.category || '';
  document.getElementById('rewardActive').checked = reward ? Boolean(reward.is_active) : true;
  openModal('rewardModal');
}

async function saveReward() {
  const id = document.getElementById('rewardId').value || null;
  const name = document.getElementById('rewardName').value.trim();
  const description = document.getElementById('rewardDescription').value.trim();
  const cost = parseInt(document.getElementById('rewardCost').value || '0', 10) || 0;
  const stockValue = document.getElementById('rewardStock').value.trim();
  const category = document.getElementById('rewardCategory').value.trim();
  const isActive = document.getElementById('rewardActive').checked;

  if (!name) {
    notify('اسم المكافأة مطلوب.', 'warning');
    return;
  }
  if (cost <= 0) {
    notify('تكلفة المكافأة يجب أن تكون أكبر من صفر.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('seller_save_reward', {
      p_payload: {
        id,
        name,
        description,
        points_cost: cost,
        stock: stockValue === '' ? null : Math.max(0, parseInt(stockValue, 10) || 0),
        category,
        is_active: isActive
      }
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('rewardModal');
    await reloadData({ silent: true });
    notify(id ? 'تم تعديل المكافأة.' : 'تمت إضافة المكافأة.', 'success');
  } catch (error) {
    notify(`تعذر حفظ المكافأة: ${error.message || error}`, 'error');
  }
}

async function deleteReward(id) {
  const reward = (state.rewards || []).find((entry) => entry.id === id);
  if (!reward) return;
  if (!await appConfirm(`حذف مكافأة "${reward.name}"؟ ستبقى طلبات الاستبدال السابقة.`, { title: 'حذف مكافأة', okText: 'حذف' })) return;

  try {
    const { data, error } = await sb.rpc('seller_delete_reward', { p_reward_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    await reloadData({ silent: true });
    notify('تم حذف المكافأة.', 'success');
  } catch (error) {
    notify(`تعذر حذف المكافأة: ${error.message || error}`, 'error');
  }
}

async function fulfillRedemption(id) {
  if (!await appConfirm('تأكيد تسليم هذه المكافأة للزبون؟', { title: 'تأكيد التسليم', okText: 'تم التسليم', danger: false })) return;
  try {
    const { data, error } = await sb.rpc('seller_fulfill_redemption', { p_redemption_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    await reloadData({ silent: true });
    notify('تم تأكيد تسليم المكافأة.', 'success');
  } catch (error) {
    notify(`تعذر تأكيد التسليم: ${error.message || error}`, 'error');
  }
}

async function cancelRedemption(id) {
  if (!await appConfirm('إلغاء طلب الاستبدال وإرجاع النقاط للزبون؟', { title: 'إلغاء الاستبدال', okText: 'إلغاء وإرجاع' })) return;
  try {
    const { data, error } = await sb.rpc('seller_cancel_redemption', {
      p_redemption_id: id,
      p_note: 'إلغاء من لوحة البائع'
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    await reloadData({ silent: true });
    notify('تم إلغاء الاستبدال وإرجاع النقاط.', 'success');
  } catch (error) {
    notify(`تعذر إلغاء الاستبدال: ${error.message || error}`, 'error');
  }
}

async function refreshLoyaltyData() {
  const storeId = state.store?.id;
  if (!storeId) return;
  const seq = ++loyaltyRefreshSeq;
  try {
    const [statsRes, rewardsRes, redemptionsRes, customersRes] = await Promise.all([
      sb.rpc('seller_loyalty_dashboard'),
      sb.from('loyalty_rewards')
        .select('*')
        .eq('store_id', storeId)
        .is('deleted_at', null)
        .order('points_cost', { ascending: true })
        .limit(300),
      sb.from('loyalty_redemptions')
        .select('*, reward:loyalty_rewards!reward_id(name,points_cost), customer:customers!customer_id(name,phone)')
        .eq('store_id', storeId)
        .order('created_at', { ascending: false })
        .limit(200),
      sb.from('seller_customers')
        .select('*')
        .eq('store_id', storeId)
        .order('name', { ascending: true })
        .limit(2000)
    ]);
    if (statsRes.error) throw statsRes.error;
    if (rewardsRes.error) throw rewardsRes.error;
    if (redemptionsRes.error) throw redemptionsRes.error;
    if (customersRes.error) throw customersRes.error;
    if (seq !== loyaltyRefreshSeq) return;

    state.loyaltyStats = statsRes.data?.ok ? statsRes.data : null;
    state.rewards = rewardsRes.data || [];
    state.redemptions = redemptionsRes.data || [];
    state.customers = customersRes.data || [];
    renderLoyalty();
    renderCustomers();
    saveCache();
  } catch (error) {
    console.warn('refreshLoyaltyData failed:', error);
  }
}

async function refreshLoyalty() {
  await refreshLoyaltyData();
  notify('تم تحديث بيانات الولاء.', 'success');
}

function generateLoyaltyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let value = '';
  for (let i = 0; i < 8; i += 1) value += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}

function openCustomerModal(id = null, forSale = false) {
  const customer = id ? customerById(id) : null;
  state.newCustomerForSale = Boolean(forSale);
  document.getElementById('editCustomerId').value = customer?.id || '';
  document.getElementById('customerModalTitle').textContent = customer ? 'تعديل زبون' : 'إضافة زبون';
  document.getElementById('custName').value = customer?.name || '';
  document.getElementById('custPhone').value = customer?.phone || '';
  document.getElementById('custNotes').value = customer?.notes || '';
  openModal('customerModal');
}

async function saveCustomer() {
  const id = document.getElementById('editCustomerId').value;
  const name = document.getElementById('custName').value.trim();
  const phone = document.getElementById('custPhone').value.trim();
  const notes = document.getElementById('custNotes').value.trim();

  if (!name) {
    notify('اسم الزبون مطلوب.', 'error');
    return;
  }

  try {
    if (id) {
      const { error } = await sb.from('customers').update({ name, phone: phone || null, notes: notes || null }).eq('id', id);
      if (error) throw error;
    } else {
      const row = {
        store_id: state.store.id,
        name,
        phone: phone || null,
        notes: notes || null,
        loyalty_code: generateLoyaltyCode()
      };
      const { data, error } = await sb.from('customers').insert(row).select().single();
      if (error) throw error;
      if (state.newCustomerForSale && data) {
        state.selectedCustomerId = data.id;
      }
    }

    state.newCustomerForSale = false;
    closeModal('customerModal');
    await reloadData({ silent: true });
    notify(id ? 'تم تعديل الزبون.' : 'تمت إضافة الزبون.', 'success');
  } catch (error) {
    notify(`تعذر حفظ الزبون: ${error.message || error}`, 'error');
  }
}

async function deleteCustomer(id) {
  const customer = customerById(id);
  if (!customer) return;
  const invoices = state.invoices.filter((invoice) => invoice.customer_id === id);
  const debt = invoices.reduce((sum, invoice) => sum + (Number(invoice.remaining) || 0), 0);
  let message = `هل تريد حذف "${customer.name}"؟`;
  if (invoices.length) {
    message += `\nتنبيه: لديه ${formatNumber(invoices.length)} فاتورة${debt > 0 ? ` ودين ${formatMoney(debt)}` : ''}. ستبقى الفواتير وتظهر باسم "زبون عابر".`;
  }
  if (!await appConfirm(message, { title: 'حذف زبون', okText: 'حذف' })) return;

  try {
    const { error } = await sb.from('customers').delete().eq('id', id);
    if (error) throw error;
    if (state.selectedCustomerId === id) state.selectedCustomerId = null;
    await reloadData({ silent: true });
    notify('تم حذف الزبون.', 'success');
  } catch (error) {
    notify(`تعذر حذف الزبون: ${error.message || error}`, 'error');
  }
}

async function resetCustomerPin(id) {
  const customer = customerById(id);
  if (!customer) return;
  if (!customer.account_enabled) {
    notify('هذا الزبون لا يملك حساباً مفعّلاً.', 'warning');
    return;
  }
  const ok = await appConfirm(
    `إعادة تعيين رمز الدخول لـ "${customer.name}"؟\nسيتوقف الحساب الحالي، ويجب على الزبون إنشاء رمز جديد من صفحة التسوق باستخدام رمز البطاقة ورقم الهاتف.`,
    { title: 'إعادة تعيين رمز الدخول', okText: 'إعادة تعيين', danger: false }
  );
  if (!ok) return;

  try {
    const { data, error } = await sb.rpc('seller_reset_customer_pin', { p_customer_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    await reloadData({ silent: true });
    notify('تم إعادة تعيين رمز الدخول. يمكن للزبون إنشاء رمز جديد من صفحة التسوق.', 'success');
  } catch (error) {
    notify(`تعذر إعادة تعيين الرمز: ${error.message || error}`, 'error');
  }
}

async function openPoints(id) {
  const customer = customerById(id);
  if (!customer) return;
  state.pointsCustomerId = id;
  state.cardCustomerId = null;
  document.getElementById('pointsCustomerId').value = id;
  document.getElementById('pointsCustomerName').textContent = customer.name;
  await loadPointsHistory();
  openModal('pointsModal');
}

async function loadPointsHistory() {
  const id = state.pointsCustomerId;
  const customer = id ? customerById(id) : null;
  if (!id || !customer) return;

  document.getElementById('pointsHero').innerHTML = `
    <div class="ph-name">${escapeHtml(customer.name)}${customer.phone ? ` • ${escapeHtml(customer.phone)}` : ''}</div>
    <div class="ph-points">${formatNumber(customer.points_balance || 0)} <small>نقطة</small></div>
    <div class="ph-value">قيمتها ≈ ${formatMoney((Number(customer.points_balance) || 0) * (Number(state.loyalty?.point_value) || 0))}</div>
    <div class="ph-code">${escapeHtml(customer.loyalty_code || '—')}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">
      <button type="button" class="btn btn-outline btn-sm" data-action="openLoyaltyCard" data-id="${escapeHtml(customer.id)}"><i class="fas fa-id-card"></i> بطاقة الولاء</button>
      <button type="button" class="btn btn-outline btn-sm" data-action="regenerateLoyaltyCode"><i class="fas fa-rotate"></i> رمز جديد</button>
    </div>
  `;

  const historyEl = document.getElementById('pointsHistory');
  if (!historyEl) return;
  historyEl.innerHTML = '<li><span class="muted">جاري التحميل...</span></li>';

  try {
    const { data, error } = await sb
      .from('loyalty_ledger')
      .select('*')
      .eq('customer_id', id)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw error;

    const history = data || [];
    historyEl.innerHTML = history.length
      ? history.map((entry) => `
          <li>
            <div>
              <span>${escapeHtml(loyaltyKindLabel(entry.kind))}</span>
              <small>${escapeHtml(formatDate(entry.created_at))}${entry.note ? ` • ${escapeHtml(entry.note)}` : ''}${entry.balance_after != null ? ` • الرصيد: ${formatNumber(entry.balance_after)}` : ''}</small>
            </div>
            <span class="${Number(entry.points) >= 0 ? 'points-plus' : 'points-minus'}">${Number(entry.points) >= 0 ? '+' : ''}${formatNumber(entry.points)}</span>
          </li>
        `).join('')
      : '<li><span class="muted">لا توجد حركات بعد.</span></li>';
  } catch (error) {
    historyEl.innerHTML = `<li><span class="muted">تعذر تحميل السجل: ${escapeHtml(error.message || '')}</span></li>`;
  }
}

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

async function savePointsAdjust() {
  const id = state.pointsCustomerId;
  const points = parseInt(document.getElementById('pointsAdjust').value || '0', 10);
  const note = document.getElementById('pointsNote').value.trim();
  if (!id) return;
  if (!points) {
    notify('أدخل عدد نقاط (موجب أو سالب).', 'warning');
    return;
  }
  if (!state.online) {
    notify('تعديل النقاط يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('adjust_loyalty', {
      p_customer_id: id,
      p_points: points,
      p_note: note || null,
      p_idempotency_key: newIdempotencyKey()
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    document.getElementById('pointsAdjust').value = '';
    document.getElementById('pointsNote').value = '';
    await reloadData({ silent: true });
    await loadPointsHistory();
    notify('تم تعديل النقاط.', 'success');
  } catch (error) {
    notify(`تعذر تعديل النقاط: ${error.message || error}`, 'error');
  }
}

async function regenerateLoyaltyCode() {
  const cardOpen = document.getElementById('loyaltyCardModal')?.classList.contains('open');
  const id = cardOpen ? state.cardCustomerId : state.pointsCustomerId;
  const customer = id ? customerById(id) : null;
  if (!customer) return;
  if (!await appConfirm('إنشاء رمز ولاء جديد؟ الرمز القديم سيتوقف.', { title: 'بطاقة الولاء', okText: 'إنشاء', danger: false })) return;

  try {
    const code = generateLoyaltyCode();
    const { error } = await sb.from('customers').update({ loyalty_code: code }).eq('id', id);
    if (error) throw error;
    await reloadData({ silent: true });
    if (document.getElementById('loyaltyCardModal')?.classList.contains('open')) {
      openLoyaltyCard(id);
    } else {
      await loadPointsHistory();
    }
    notify('تم إنشاء رمز جديد.', 'success');
  } catch (error) {
    notify(`تعذر إنشاء الرمز: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Loyalty card
   ========================================================================== */
const CARD_CSS = `
  *{box-sizing:border-box}
  body{margin:0;background:#fff;font-family:"Cairo",sans-serif}
  .print-sheet{display:flex;flex-direction:column;align-items:center;gap:0}
  .print-card{margin:0 auto}
  .card-skin{position:relative;width:340px;max-width:100%;height:214px;border-radius:20px;color:#fff;border:1px solid rgba(255,255,255,.24);box-shadow:0 20px 50px rgba(49,46,129,.18);padding:16px 18px;display:flex;flex-direction:column;justify-content:space-between;overflow:hidden;font-family:"Cairo",sans-serif;direction:rtl;background:radial-gradient(300px 180px at 100% 0%,rgba(255,255,255,.22),transparent 60%),radial-gradient(260px 180px at 0% 100%,rgba(6,182,212,.3),transparent 60%),linear-gradient(135deg,#312e81 0%,#6d28d9 55%,#0e7490 100%)}
  .card-skin:before{content:"";position:absolute;inset:0;background-image:radial-gradient(rgba(255,255,255,.22) 1px,transparent 1px);background-size:16px 16px;opacity:.45;pointer-events:none}
  .card-skin:after{content:"";position:absolute;width:190px;height:190px;border-radius:50%;border:1px solid rgba(255,255,255,.18);left:-70px;bottom:-95px;pointer-events:none}
  .card-skin > *{position:relative;z-index:1}
  .lc-head{display:flex;align-items:center;justify-content:space-between;gap:10px;position:relative;z-index:1}
  .lc-brand{display:flex;align-items:center;gap:8px;min-width:0}
  .lc-mark{width:32px;height:32px;border-radius:10px;background:rgba(255,255,255,.16);color:#fff;display:flex;align-items:center;justify-content:center;font-size:13px;flex:none;border:1px solid rgba(255,255,255,.24);overflow:hidden}
  .lc-mark img{width:100%;height:100%;object-fit:cover}
  .lc-store{font-size:13px;font-weight:800;line-height:1.2}
  .lc-label{font-family:"Space Grotesk",ui-monospace,monospace;font-size:8px;letter-spacing:.18em;color:rgba(255,255,255,.65);text-transform:uppercase}
  .lc-name{font-size:22px;font-weight:800;line-height:1.2;position:relative;z-index:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .lc-code{font-family:"Space Grotesk",ui-monospace,monospace;font-size:14px;letter-spacing:.12em;color:rgba(255,255,255,.8);position:relative;z-index:1}
  .lc-bottom{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;position:relative;z-index:1}
  .lc-metrics{display:flex;flex-direction:column;gap:2px}
  .lc-card-tag{display:flex;flex-direction:column;gap:2px}
  .lc-card-tag strong{font-size:12px;font-weight:700;color:rgba(255,255,255,.85);line-height:1.4}
  .lc-metrics span{font-family:"Space Grotesk",ui-monospace,monospace;font-size:8px;letter-spacing:.14em;color:rgba(255,255,255,.62);text-transform:uppercase}
  .lc-metrics strong{font-family:"Space Grotesk",ui-monospace,monospace;font-size:21px;line-height:1.1;font-weight:600}
  .lc-metrics small{font-size:9px;color:rgba(255,255,255,.7)}
  .lc-qr{width:78px;height:78px;background:#fff;border-radius:10px;padding:6px;box-shadow:0 8px 18px rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center}
  .lc-qr img,.lc-qr canvas{width:100%!important;height:100%!important;display:block}
  .lc-foot{display:flex;justify-content:space-between;gap:8px;font-size:8px;color:rgba(255,255,255,.68);position:relative;z-index:1}
  .lc-back-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .lc-barcode{background:#fff;border-radius:9px;padding:5px 9px 4px;display:flex;flex-direction:column;align-items:center;gap:1px;box-shadow:0 8px 18px rgba(0,0,0,.18)}
  .lc-barcode canvas,.lc-barcode img{width:100%;height:42px;display:block;object-fit:contain}
  .lc-back-code{font-family:"Space Grotesk",ui-monospace,monospace;font-size:10px;letter-spacing:.28em;color:#0f172a;font-weight:700;direction:ltr}
  .lc-rules{display:flex;flex-direction:column;gap:1px;font-size:9.5px;line-height:1.65;color:rgba(255,255,255,.82)}
  .lc-rules strong{color:#fff}
  .card-back{padding:14px 16px}
  .print-card{width:85mm;height:54mm;border-radius:0;border:0;box-shadow:none;padding:4mm;break-after:page;max-width:none}
  .print-card:last-child{break-after:auto}
  @page{size:85mm 54mm;margin:0}
  @media print{body{margin:0;background:#fff}.print-sheet{display:block}.print-card{margin:0}}
`;

function loyaltyShopBase() {
  return String(state.store?.shop_url || 'http://localhost:4175').replace(/\/+$/, '');
}

function loyaltyCardLink(code) {
  return `${loyaltyShopBase()}/?loyalty=${encodeURIComponent(code || '')}`;
}

function loyaltyCardModel(customer) {
  const settings = state.loyalty || {};
  return {
    storeName: state.store?.name || 'متجر البائع',
    storePhone: state.store?.phone || '',
    storeAddress: state.store?.address || '',
    storeHours: state.store?.opening_hours || '',
    logo: state.store?.logo_path ? imageUrl(state.store.logo_path) : '',
    name: customer.name || '',
    code: customer.loyalty_code || '',
    phone: customer.phone || '',
    points: Number(customer.points_balance) || 0,
    pointValue: Number(settings.point_value) || 0,
    pointsPer100: Number(settings.points_per_100) || 0,
    minRedeem: Number(settings.min_redeem_points) || 0,
    expiryDays: settings.expiry_days || null,
    memberSince: customer.created_at || null,
    link: loyaltyCardLink(customer.loyalty_code)
  };
}

function loyaltyCardDate(value) {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleDateString('ar-DZ-u-nu-latn', { dateStyle: 'medium' });
  } catch {
    return '—';
  }
}

function loyaltyCardFrontInner(model, opts = {}) {
  const qrHtml = opts.qrUrl ? `<img src="${escapeHtml(opts.qrUrl)}" alt="QR">` : '';
  const qrRole = opts.qrUrl ? '' : ' data-role="qr"';
  return `
    <div class="lc-head">
      <div class="lc-brand">
        <span class="lc-mark">${model.logo ? `<img src="${escapeHtml(model.logo)}" alt="">` : '<i class="fas fa-store"></i>'}</span>
        <div>
          <div class="lc-store">${escapeHtml(model.storeName)}</div>
          <div class="lc-label">Loyalty Card</div>
        </div>
      </div>
      <div class="lc-label">${escapeHtml(model.code)}</div>
    </div>
    <div class="lc-name" dir="auto">${escapeHtml(model.name)}</div>
    <div class="lc-code">${escapeHtml(model.code)}</div>
    <div class="lc-bottom">
      <div class="lc-card-tag">
        <span class="lc-label">QR</span>
        <strong>امسح الرمز لعرض البطاقة</strong>
      </div>
      <div class="lc-qr"${qrRole}>${qrHtml}</div>
    </div>
    <div class="lc-foot">
      <span>عضو منذ ${escapeHtml(loyaltyCardDate(model.memberSince))}</span>
      <span>${escapeHtml(model.storePhone)}</span>
    </div>
  `;
}

function loyaltyCardBackInner(model, opts = {}) {
  const barcodeHtml = opts.barcodeUrl
    ? `<img src="${escapeHtml(opts.barcodeUrl)}" alt="Barcode">`
    : '<canvas data-role="barcode"></canvas>';
  const info = [model.storePhone, model.storeHours, model.storeAddress].filter(Boolean).join(' • ');
  return `
    <div class="lc-back-head">
      <div>
        <div class="lc-store">${escapeHtml(model.storeName)}</div>
        <div class="lc-label">Loyalty Card</div>
      </div>
      <span class="lc-mark"><i class="fas fa-barcode"></i></span>
    </div>
    <div class="lc-barcode">
      ${barcodeHtml}
      <span class="lc-back-code">${escapeHtml(model.code)}</span>
    </div>
    <div class="lc-rules">
      <span>كل ${formatNumber(100)} دج = ${formatNumber(model.pointsPer100)} نقطة • كل نقطة = ${formatMoney(model.pointValue)}</span>
      <span>الحد الأدنى للاستبدال ${formatNumber(model.minRedeem)} نقطة${model.expiryDays ? ` • الصلاحية ${formatNumber(model.expiryDays)} يوم` : ''}</span>
      ${info ? `<span>${escapeHtml(info)}</span>` : ''}
    </div>
    <div class="lc-foot">
      <span>عضو منذ ${escapeHtml(loyaltyCardDate(model.memberSince))}</span>
      <span>${escapeHtml(model.phone)}</span>
    </div>
  `;
}

function loyaltyCardStageHtml(model, opts = {}) {
  return `
    <div class="card-stage" data-action="flipLoyaltyCard" role="button" tabindex="0" aria-label="اقلب بطاقة الولاء">
      <div class="card-flip">
        <div class="card-face card-skin card-front">${loyaltyCardFrontInner(model, opts)}</div>
        <div class="card-face card-skin card-back">${loyaltyCardBackInner(model, opts)}</div>
      </div>
      <span class="card-flip-hint"><i class="fas fa-arrows-rotate"></i> اضغط البطاقة لعرض الوجه الآخر</span>
    </div>
  `;
}

function mountLoyaltyCardCodes(root, model) {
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
        qr.textContent = model.link;
      }
    } else {
      qr.textContent = model.link;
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

// Renders hidden cards so QR/barcode canvases can be exported as data URLs
// (canvas pixels do not survive outerHTML serialization).
function loyaltyCardCodeImages(model) {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-99999px;top:0;width:340px;';
  host.innerHTML = `
    <div class="card-skin card-front">${loyaltyCardFrontInner(model)}</div>
    <div class="card-skin card-back">${loyaltyCardBackInner(model)}</div>
  `;
  document.body.appendChild(host);
  mountLoyaltyCardCodes(host, model);

  const qrNode = host.querySelector('[data-role="qr"] canvas, [data-role="qr"] img');
  let qrUrl = '';
  if (qrNode) qrUrl = qrNode.tagName === 'CANVAS' ? qrNode.toDataURL('image/png') : qrNode.src;

  const barcodeNode = host.querySelector('canvas[data-role="barcode"]');
  const barcodeUrl = barcodeNode ? barcodeNode.toDataURL('image/png') : '';

  host.remove();
  return { qrUrl, barcodeUrl };
}

function openLoyaltyCard(customerId) {
  const customer = customerById(customerId);
  if (!customer) return;
  if (!customer.loyalty_code) {
    notify('هذا الزبون لا يملك رمز ولاء بعد.', 'warning');
    return;
  }

  state.cardCustomerId = customerId;
  state.pointsCustomerId = customerId;
  const model = loyaltyCardModel(customer);

  const preview = document.getElementById('cardPreview');
  if (!preview) return;
  preview.innerHTML = loyaltyCardStageHtml(model);
  mountLoyaltyCardCodes(preview, model);

  const hint = document.getElementById('cardShopUrlHint');
  if (hint) {
    hint.hidden = Boolean(state.store?.shop_url);
    hint.textContent = 'أضف «رابط صفحة التسوق» في الإعدادات حتى يعمل رمز QR ورابط المشاركة على النطاق الصحيح.';
  }

  openModal('loyaltyCardModal');
}

async function cardToBlob() {
  const customer = customerById(state.cardCustomerId);
  if (!customer) throw new Error('customer missing');
  if (typeof html2canvas === 'undefined') throw new Error('html2canvas missing');

  const model = loyaltyCardModel(customer);
  const { qrUrl, barcodeUrl } = loyaltyCardCodeImages(model);

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-99999px;top:0;width:340px;background:#fff;padding:10px;display:flex;flex-direction:column;gap:10px;';
  host.innerHTML = `
    <div class="card-skin card-front">${loyaltyCardFrontInner(model, { qrUrl })}</div>
    <div class="card-skin card-back">${loyaltyCardBackInner(model, { barcodeUrl })}</div>
  `;
  document.body.appendChild(host);
  try {
    const canvas = await html2canvas(host, { scale: 3, backgroundColor: '#ffffff', useCORS: true });
    return await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNG failed')), 'image/png');
    });
  } finally {
    host.remove();
  }
}

function printLoyaltyCard() {
  const customer = customerById(state.cardCustomerId);
  if (!customer) return;

  const model = loyaltyCardModel(customer);
  const { qrUrl, barcodeUrl } = loyaltyCardCodeImages(model);

  const printWindow = window.open('', '_blank', 'width=560,height=420');
  if (!printWindow) {
    notify('اسمح بالنوافذ المنبثقة للطباعة.', 'warning');
    return;
  }
  printWindow.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800;900&family=Space+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet"><style>${CARD_CSS}</style></head><body><div class="print-sheet"><div class="print-card card-skin card-front">${loyaltyCardFrontInner(model, { qrUrl })}</div><div class="print-card card-skin card-back">${loyaltyCardBackInner(model, { barcodeUrl })}</div></div></body></html>`);
  printWindow.document.close();
  printWindow.focus();
  window.setTimeout(() => printWindow.print(), 400);
}

async function downloadLoyaltyCard() {
  try {
    const blob = await cardToBlob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `loyalty-card-${state.cardCustomerId || 'card'}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    notify('تم تحميل البطاقة (الوجهان).', 'success');
  } catch (error) {
    notify(`تعذر تحميل البطاقة: ${error.message || error}`, 'error');
  }
}

async function shareLoyaltyCard() {
  const customer = customerById(state.cardCustomerId);
  if (!customer) return;
  const link = loyaltyCardLink(customer.loyalty_code);
  const text = `بطاقة الولاء الخاصة بك من ${state.store?.name || ''}\n${customer.name}\nالرمز: ${customer.loyalty_code}\n${link}`;

  try {
    const blob = await cardToBlob();
    const file = new File([blob], 'loyalty-card.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'بطاقة الولاء', text });
      return;
    }
  } catch (error) {
    // Fall back to a WhatsApp link below.
  }

  const phone = customer.phone || '';
  const url = phone ? whatsappUrl(phone, text) : `https://wa.me/?text=${encodeURIComponent(text)}`;
  window.open(url, '_blank');
}

async function copyLoyaltyLink() {
  const customer = customerById(state.cardCustomerId);
  if (!customer) return;
  const link = loyaltyCardLink(customer.loyalty_code);
  try {
    await navigator.clipboard.writeText(link);
    notify('تم نسخ رابط البطاقة.', 'success');
  } catch {
    notify(link, 'info', 6000);
  }
}

/* ==========================================================================
   Promotions
   ========================================================================== */
function promotionValueLabel(promotion) {
  return promotion.kind === 'percent'
    ? `${formatNumber(promotion.value)}%`
    : formatMoney(promotion.value);
}

function promotionScopeLabel(promotion) {
  if (promotion.scope === 'store') return 'كل المنتجات';
  const targets = state.promotionTargets.filter((target) => target.promotion_id === promotion.id);
  if (promotion.scope === 'category') {
    const names = targets.map((target) => state.categories.find((category) => category.id === target.category_id)?.name).filter(Boolean);
    return names.length ? `تصنيف: ${names.join('، ')}` : 'تصنيف محدد';
  }
  const names = targets.map((target) => state.products.find((product) => product.id === target.product_id)?.name).filter(Boolean);
  return names.length ? `منتج: ${names.join('، ')}` : 'منتج محدد';
}

function renderPromotions() {
  const container = document.getElementById('promotionsList');
  if (!container) return;

  if (!state.promotions.length) {
    container.innerHTML = '<div class="empty-panel"><i class="fas fa-tags"></i><p>لا توجد عروض. أضف عرضاً ليظهر في صفحة التسوق.</p></div>';
    return;
  }

  container.innerHTML = state.promotions.map((promotion) => {
    const active = promotionIsActive(promotion);
    const dates = [
      promotion.starts_at ? `من ${formatDate(promotion.starts_at)}` : 'يبدأ فوراً',
      promotion.ends_at ? `إلى ${formatDate(promotion.ends_at)}` : 'بدون نهاية'
    ].join(' • ');
    return `
      <div class="promo-card">
        <div class="promo-title">
          <strong>${escapeHtml(promotion.name)}</strong>
          <span class="promo-value">${escapeHtml(promotionValueLabel(promotion))}</span>
        </div>
        <div class="promo-meta">
          <span><i class="fas fa-bullseye"></i> ${escapeHtml(promotionScopeLabel(promotion))}</span>
          <span><i class="fas fa-calendar"></i> ${escapeHtml(dates)}</span>
          <span class="status-pill ${active ? 'status-completed' : 'status-pending'}">${active ? 'نشط' : 'متوقف'}</span>
        </div>
        <div class="promo-actions">
          <button type="button" class="btn btn-outline btn-sm" data-action="editPromotion" data-id="${escapeHtml(promotion.id)}"><i class="fas fa-pen"></i> تعديل</button>
          <button type="button" class="btn btn-outline btn-sm" style="color:var(--danger)" data-action="deletePromotion" data-id="${escapeHtml(promotion.id)}"><i class="fas fa-trash"></i> حذف</button>
        </div>
      </div>
    `;
  }).join('');
}

function updatePromoScopeUI(selectedTarget = '') {
  const scope = document.getElementById('promoScope')?.value || 'store';
  const wrap = document.getElementById('promoTargetWrap');
  const select = document.getElementById('promoTarget');
  if (!wrap || !select) return;

  if (scope === 'store') {
    wrap.hidden = true;
    select.innerHTML = '';
    return;
  }

  wrap.hidden = false;
  if (scope === 'category') {
    select.innerHTML = state.categories.map((category) =>
      `<option value="${escapeHtml(category.id)}"${category.id === selectedTarget ? ' selected' : ''}>${escapeHtml(category.name)}</option>`
    ).join('');
  } else {
    select.innerHTML = state.products.map((product) =>
      `<option value="${escapeHtml(product.id)}"${product.id === selectedTarget ? ' selected' : ''}>${escapeHtml(product.name)}</option>`
    ).join('');
  }
}

function openPromotionModal(id = null) {
  const promotion = id ? state.promotions.find((row) => row.id === id) : null;
  const target = promotion
    ? state.promotionTargets.find((row) => row.promotion_id === promotion.id)
    : null;

  document.getElementById('editPromotionId').value = promotion?.id || '';
  document.getElementById('promotionModalTitle').textContent = promotion ? 'تعديل عرض' : 'عرض جديد';
  document.getElementById('promoName').value = promotion?.name || '';
  document.getElementById('promoKind').value = promotion?.kind || 'percent';
  document.getElementById('promoValue').value = promotion?.value ?? '';
  document.getElementById('promoScope').value = promotion?.scope || 'store';
  document.getElementById('promoStarts').value = toLocalInput(promotion?.starts_at);
  document.getElementById('promoEnds').value = toLocalInput(promotion?.ends_at);
  document.getElementById('promoActive').checked = promotion ? Boolean(promotion.is_active) : true;
  updatePromoScopeUI(target?.category_id || target?.product_id || '');
  openModal('promotionModal');
}

async function savePromotion() {
  const id = document.getElementById('editPromotionId').value;
  const name = document.getElementById('promoName').value.trim();
  const kind = document.getElementById('promoKind').value;
  const value = Number(document.getElementById('promoValue').value) || 0;
  const scope = document.getElementById('promoScope').value;
  const startsAt = toIso(document.getElementById('promoStarts').value);
  const endsAt = toIso(document.getElementById('promoEnds').value);
  const targetId = document.getElementById('promoTarget').value;
  const isActive = document.getElementById('promoActive').checked;

  if (!name) {
    notify('اسم العرض مطلوب.', 'error');
    return;
  }
  if (value <= 0) {
    notify('قيمة العرض يجب أن تكون أكبر من صفر.', 'error');
    return;
  }
  if (scope !== 'store' && !targetId) {
    notify('اختر التصنيف أو المنتج المستهدف.', 'error');
    return;
  }
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
    notify('تاريخ النهاية يجب أن يكون بعد البداية.', 'error');
    return;
  }

  const promotionId = id || uuid();

  try {
    const { error } = await sb.from('promotions').upsert({
      id: promotionId,
      store_id: state.store.id,
      name,
      kind,
      value,
      scope,
      starts_at: startsAt,
      ends_at: endsAt,
      is_active: isActive
    });
    if (error) throw error;

    await sb.from('promotion_targets').delete().eq('promotion_id', promotionId);
    if (scope !== 'store') {
      const targetRow = {
        promotion_id: promotionId,
        category_id: scope === 'category' ? targetId : null,
        product_id: scope === 'product' ? targetId : null
      };
      const { error: targetError } = await sb.from('promotion_targets').insert(targetRow);
      if (targetError) throw targetError;
    }

    closeModal('promotionModal');
    await reloadData({ silent: true });
    notify(id ? 'تم تعديل العرض.' : 'تمت إضافة العرض.', 'success');
  } catch (error) {
    notify(`تعذر حفظ العرض: ${error.message || error}`, 'error', 5000);
  }
}

async function deletePromotion(id) {
  const promotion = state.promotions.find((row) => row.id === id);
  if (!promotion) return;
  if (!await appConfirm(`حذف العرض "${promotion.name}"؟`, { title: 'حذف عرض', okText: 'حذف' })) return;

  try {
    const { error } = await sb.from('promotions').delete().eq('id', id);
    if (error) throw error;
    await reloadData({ silent: true });
    notify('تم حذف العرض.', 'success');
  } catch (error) {
    notify(`تعذر حذف العرض: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Invoices
   ========================================================================== */
function invoiceCustomerName(invoice) {
  if (!invoice.customer_id) return 'زبون عابر';
  return customerById(invoice.customer_id)?.name || 'زبون عابر';
}

function invoiceItems(invoiceId) {
  return state.invoiceItems.filter((item) => item.invoice_id === invoiceId);
}

function invoiceStatusPill(status) {
  if (status === 'paid') return '<span class="status-pill status-completed">مدفوعة</span>';
  if (status === 'partial') return '<span class="status-pill status-pending">جزئية</span>';
  return '<span class="status-pill status-rejected">دين</span>';
}

function renderInvoices() {
  const tbody = document.getElementById('invoicesTableBody');
  if (!tbody) return;
  const date = document.getElementById('invoiceDate')?.value || '';
  const query = (document.getElementById('invoiceSearch')?.value || '').trim().toLowerCase();
  const status = document.getElementById('invoiceStatus')?.value || 'all';

  const list = state.invoices.filter((invoice) => {
    if (date && localDateKey(invoice.created_at) !== date) return false;
    if (status !== 'all' && invoice.status !== status) return false;
    if (query) {
      const customer = invoiceCustomerName(invoice).toLowerCase();
      if (!String(invoice.invoice_number).includes(query) && !customer.includes(query)) return false;
    }
    return true;
  });

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted no-label" style="padding:26px">لا توجد فواتير مطابقة.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((invoice) => `
    <tr>
      <td data-label="رقم الفاتورة" class="no-label"><strong>#${escapeHtml(invoice.invoice_number)}</strong></td>
      <td data-label="التاريخ">${escapeHtml(formatDate(invoice.created_at))}</td>
      <td data-label="الزبون">${escapeHtml(invoiceCustomerName(invoice))}</td>
      <td data-label="المنتجات">${formatNumber(invoiceItems(invoice.id).length)}</td>
      <td data-label="الإجمالي">${formatMoney(invoice.total)}</td>
      <td data-label="المتبقي" style="color:${Number(invoice.remaining) > 0 ? 'var(--danger)' : 'var(--gray)'};font-weight:700">${Number(invoice.remaining) > 0 ? formatMoney(invoice.remaining) : '—'}</td>
      <td data-label="الحالة">${invoiceStatusPill(invoice.status)}</td>
      <td data-label="التفاصيل"><button type="button" class="btn btn-outline btn-sm" data-action="openInvoice" data-id="${escapeHtml(invoice.id)}"><i class="fas fa-eye"></i> عرض</button></td>
    </tr>
  `).join('');
}

function openInvoice(id) {
  const invoice = state.invoices.find((row) => row.id === id);
  if (!invoice) return;
  state.currentInvoiceId = id;
  const items = invoiceItems(id);
  const customer = invoice.customer_id ? customerById(invoice.customer_id) : null;

  document.getElementById('invoiceModalNumber').textContent = `#${invoice.invoice_number}`;
  document.getElementById('invoiceModalBody').innerHTML = `
    <div class="confirm-summary">
      <div class="row"><span>التاريخ</span><strong>${escapeHtml(formatDate(invoice.created_at))}</strong></div>
      <div class="row"><span>الزبون</span><strong>${escapeHtml(customer?.name || 'زبون عابر')}${customer?.phone ? ` — ${escapeHtml(customer.phone)}` : ''}</strong></div>
      <div class="row"><span>الحالة</span>${invoiceStatusPill(invoice.status)}</div>
      <div class="row"><span>طريقة الدفع</span><strong>${escapeHtml(payMethodLabel(invoice.pay_method))}</strong></div>
    </div>
    <div class="table-wrapper" style="margin-bottom:12px">
      <table class="data-table" style="min-width:420px">
        <thead><tr><th>المنتج</th><th>الكمية</th><th>السعر</th><th>المجموع</th></tr></thead>
        <tbody>
          ${items.map((item) => `
            <tr>
              <td data-label="المنتج" class="no-label">${escapeHtml(item.name_snapshot)}</td>
              <td data-label="الكمية">${formatNumber(item.quantity)}</td>
              <td data-label="السعر">${formatMoney(item.unit_price)}</td>
              <td data-label="المجموع">${formatMoney(item.line_total)}</td>
            </tr>
          `).join('') || '<tr><td colspan="4" class="text-center text-muted no-label">لا توجد منتجات</td></tr>'}
        </tbody>
      </table>
    </div>
    <div class="confirm-summary">
      <div class="row"><span>المجموع قبل الخصم</span><strong>${formatMoney(invoice.subtotal)}</strong></div>
      <div class="row"><span>خصم</span><strong>${formatMoney(invoice.discount)}</strong></div>
      ${Number(invoice.points_discount) > 0 ? `<div class="row"><span>خصم النقاط</span><strong>${formatMoney(invoice.points_discount)}</strong></div>` : ''}
      <div class="row total"><span>الإجمالي</span><strong>${formatMoney(invoice.total)}</strong></div>
      <div class="row"><span>المدفوع</span><strong>${formatMoney(invoice.paid)}</strong></div>
      <div class="row"><span>المتبقي</span><strong style="color:${Number(invoice.remaining) > 0 ? 'var(--danger)' : 'var(--accent)'}">${formatMoney(invoice.remaining)}</strong></div>
      ${Number(invoice.points_earned) > 0 ? `<div class="row"><span>نقاط مكتسبة</span><strong>+${formatNumber(invoice.points_earned)}</strong></div>` : ''}
      ${Number(invoice.points_redeemed) > 0 ? `<div class="row"><span>نقاط مستبدلة</span><strong>−${formatNumber(invoice.points_redeemed)}</strong></div>` : ''}
    </div>
    <div class="form-actions" style="justify-content:flex-end;flex-wrap:wrap;gap:6px">
      ${Number(invoice.remaining) > 0 ? `<button type="button" class="btn btn-primary" data-action="payDebt" data-id="${escapeHtml(invoice.id)}"><i class="fas fa-hand-holding-dollar"></i> تسديد دين</button>` : ''}
      <button type="button" class="btn btn-outline" data-action="editInvoice" data-id="${escapeHtml(invoice.id)}"><i class="fas fa-pen"></i> تعديل</button>
      <button type="button" class="btn btn-outline" data-action="shareInvoice" data-id="${escapeHtml(invoice.id)}"><i class="fab fa-whatsapp"></i> مشاركة</button>
      <button type="button" class="btn btn-danger" data-action="deleteInvoice" data-id="${escapeHtml(invoice.id)}"><i class="fas fa-trash"></i> حذف</button>
    </div>
  `;
  openModal('invoiceModal');
}

function payMethodLabel(method) {
  if (method === 'baridimob') return 'BaridiMob';
  if (method === 'debt') return 'دين';
  return 'نقدا';
}

function openPayDebt(id) {
  const invoice = state.invoices.find((row) => row.id === id);
  if (!invoice || Number(invoice.remaining) <= 0) {
    notify('لا يوجد دين متبقٍ.', 'info');
    return;
  }
  document.getElementById('payDebtInvoiceId').value = id;
  document.getElementById('payDebtSummary').textContent = `الفاتورة #${invoice.invoice_number} — المتبقي: ${formatMoney(invoice.remaining)}`;
  const amount = document.getElementById('payDebtAmount');
  amount.value = invoice.remaining;
  amount.max = invoice.remaining;
  document.getElementById('payDebtMethod').value = 'cash';
  closeModal('invoiceModal');
  openModal('payDebtModal');
}

async function saveDebtPayment() {
  const id = document.getElementById('payDebtInvoiceId').value;
  const amount = Number(document.getElementById('payDebtAmount').value) || 0;
  const method = document.getElementById('payDebtMethod').value || 'cash';
  if (!id || amount <= 0) {
    notify('أدخل مبلغاً صالحاً.', 'warning');
    return;
  }
  if (!state.online) {
    notify('تسديد الدين يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('pay_invoice', {
      p_payload: {
        invoice_id: id,
        amount,
        method,
        client_id: uuid()
      }
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('payDebtModal');
    await reloadData({ silent: true });
    notify(data.remaining === 0 ? 'تم تسديد الفاتورة بالكامل.' : `تم تسجيل دفعة. المتبقي: ${formatMoney(data.remaining)}`, 'success');
  } catch (error) {
    notify(`تعذر تسجيل الدفعة: ${error.message || error}`, 'error');
  }
}

async function deleteInvoice(id) {
  if (!await appConfirm('حذف الفاتورة؟ سيتم إرجاع الكميات إلى المخزون وعكس النقاط.', { title: 'حذف فاتورة', okText: 'حذف' })) return;
  if (!state.online) {
    notify('حذف الفاتورة يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('delete_sale', { p_invoice_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('invoiceModal');
    await reloadData({ silent: true });
    notify('تم حذف الفاتورة وإرجاع المخزون.', 'success');
  } catch (error) {
    notify(`تعذر حذف الفاتورة: ${error.message || error}`, 'error');
  }
}

function shareInvoice(id) {
  const invoice = state.invoices.find((row) => row.id === id);
  if (!invoice) return;
  const items = invoiceItems(id);
  const lines = items.map((item) => `${item.name_snapshot} × ${formatNumber(item.quantity)} = ${formatMoney(item.line_total)}`).join('\n');
  const text = `فاتورة #${invoice.invoice_number} — ${state.store?.name || ''}\n${formatDate(invoice.created_at)}\n${lines}\nالإجمالي: ${formatMoney(invoice.total)}\nالمدفوع: ${formatMoney(invoice.paid)}\nالمتبقي: ${formatMoney(invoice.remaining)}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
}

/* ==========================================================================
   Edit invoice
   ========================================================================== */
function editItemAvailable(productId) {
  const product = productById(productId);
  if (!product) return 0;
  const oldQty = state.editingOriginalItems
    .filter((item) => item.product_id === productId)
    .reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  return Number(product.quantity || 0) + oldQty;
}

function editInvoiceCustomerPoints() {
  const customer = customerById(state.editingCustomerId);
  if (!customer) return 0;
  const invoice = state.editingInvoice;
  if (invoice && invoice.customer_id === state.editingCustomerId) {
    return Math.max(0, Number(customer.points_balance || 0) - Number(invoice.points_earned || 0) + Number(invoice.points_redeemed || 0));
  }
  return Math.max(0, Number(customer.points_balance || 0));
}

function openEditInvoice(id) {
  const invoice = invoiceById(id);
  if (!invoice) return;

  state.editingInvoiceId = id;
  state.editingInvoice = invoice;
  state.editingOriginalItems = invoiceItems(id).map((item) => Object.assign({}, item));
  state.editingCustomerId = invoice.customer_id || null;
  state.editingItems = state.editingOriginalItems.map((item) => {
    const product = productById(item.product_id);
    const price = product ? effectivePrice(product) : {
      finalPrice: Number(item.unit_price) || 0,
      originalPrice: Number(item.original_price) || 0
    };
    return {
      productId: item.product_id,
      name: product?.name || item.name_snapshot,
      quantity: Number(item.quantity) || 1,
      unitPrice: Number(price.finalPrice) || 0,
      originalPrice: Number(price.originalPrice) || 0,
      purchasePrice: Number(product?.purchase_price ?? item.purchase_price_snapshot ?? 0)
    };
  });

  document.getElementById('editInvoiceId').value = id;
  document.getElementById('editInvoiceTitle').textContent = `#${invoice.invoice_number}`;

  const customerSelect = document.getElementById('editInvoiceCustomer');
  customerSelect.innerHTML = '<option value="">زبون عابر</option>' + state.customers.map((customer) =>
    `<option value="${escapeHtml(customer.id)}"${customer.id === state.editingCustomerId ? ' selected' : ''}>${escapeHtml(customer.name)} — ${escapeHtml(customer.phone || '')}</option>`
  ).join('');

  document.getElementById('editInvoiceDiscount').value = Number(invoice.discount) || 0;
  document.getElementById('editInvoiceDue').value = invoice.due_date ? localDateKey(invoice.due_date) : '';
  document.getElementById('editInvoiceNote').value = invoice.note || '';
  document.getElementById('editInvoiceRedeem').value = Number(invoice.points_redeemed) || 0;

  renderEditInvoiceItems();
  refreshEditInvoiceAddSelect();
  updateEditInvoiceSummary();
  openModal('editInvoiceModal');
}

function renderEditInvoiceItems() {
  const container = document.getElementById('editInvoiceItems');
  if (!container) return;

  if (!state.editingItems.length) {
    container.innerHTML = '<div class="empty-panel" style="padding:16px"><i class="fas fa-box-open"></i><p>لا توجد منتجات في الفاتورة.</p></div>';
    return;
  }

  container.innerHTML = state.editingItems.map((item, index) => {
    const available = editItemAvailable(item.productId);
    return `
      <div class="edit-item-row">
        <div class="edit-item-main">
          <strong>${escapeHtml(item.name)}${item.productId ? '' : ' <span class="tiny" style="color:var(--danger)">(منتج محذوف)</span>'}</strong>
          <span class="tiny muted">${formatMoney(item.unitPrice)} • متاح ${formatNumber(available)}</span>
        </div>
        <div class="edit-item-controls">
          <button type="button" class="btn btn-outline btn-sm" data-action="editInvoiceDec" data-index="${index}" ${item.quantity <= 1 ? 'disabled' : ''}>−</button>
          <span>${formatNumber(item.quantity)}</span>
          <button type="button" class="btn btn-outline btn-sm" data-action="editInvoiceInc" data-index="${index}">+</button>
          <button type="button" class="btn btn-outline btn-sm" style="color:var(--danger)" data-action="editInvoiceRemove" data-index="${index}"><i class="fas fa-trash"></i></button>
        </div>
        <strong class="edit-item-total">${formatMoney(item.unitPrice * item.quantity)}</strong>
      </div>
    `;
  }).join('');
}

function refreshEditInvoiceAddSelect() {
  const select = document.getElementById('editInvoiceAddSelect');
  if (!select) return;
  const selectedIds = new Set(state.editingItems.map((item) => item.productId));
  const available = state.products.filter((product) => {
    if (selectedIds.has(product.id)) return false;
    return editItemAvailable(product.id) > 0;
  });
  select.innerHTML = available.length
    ? available.map((product) => {
        const price = effectivePrice(product);
        return `<option value="${escapeHtml(product.id)}">${escapeHtml(product.name)} — ${formatMoney(price.finalPrice)}</option>`;
      }).join('')
    : '<option value="">لا توجد منتجات إضافية</option>';
}

function editInvoiceAddProduct() {
  const select = document.getElementById('editInvoiceAddSelect');
  if (!select || !select.value) return;
  const product = productById(select.value);
  if (!product) return;
  const price = effectivePrice(product);
  state.editingItems.push({
    productId: product.id,
    name: product.name,
    quantity: 1,
    unitPrice: price.finalPrice,
    originalPrice: price.originalPrice,
    purchasePrice: Number(product.purchase_price) || 0
  });
  renderEditInvoiceItems();
  refreshEditInvoiceAddSelect();
  updateEditInvoiceSummary();
}

function editInvoiceInc(index) {
  const item = state.editingItems[index];
  if (!item) return;
  const available = editItemAvailable(item.productId);
  if (item.quantity >= available) {
    notify('الكمية المتاحة غير كافية.', 'warning');
    return;
  }
  item.quantity += 1;
  renderEditInvoiceItems();
  updateEditInvoiceSummary();
}

function editInvoiceDec(index) {
  const item = state.editingItems[index];
  if (!item) return;
  if (item.quantity <= 1) {
    editInvoiceRemove(index);
    return;
  }
  item.quantity -= 1;
  renderEditInvoiceItems();
  updateEditInvoiceSummary();
}

function editInvoiceRemove(index) {
  state.editingItems.splice(index, 1);
  renderEditInvoiceItems();
  refreshEditInvoiceAddSelect();
  updateEditInvoiceSummary();
}

function updateEditInvoiceSummary() {
  const summary = document.getElementById('editInvoiceSummary');
  const invoice = state.editingInvoice;
  if (!summary || !invoice) return;

  const subtotal = state.editingItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const discountInput = document.getElementById('editInvoiceDiscount');
  const discount = Math.min(subtotal, Math.max(0, Number(discountInput?.value || 0) || 0));
  const customer = customerById(state.editingCustomerId);
  const availablePoints = editInvoiceCustomerPoints();
  const redeemInput = document.getElementById('editInvoiceRedeem');
  const redeem = Math.max(0, parseInt(redeemInput?.value || '0', 10) || 0);
  const minRedeem = Number(state.loyalty?.min_redeem_points) || 0;
  const pointValue = Number(state.loyalty?.point_value) || 0;
  const redeemEligible = Boolean(customer) && redeem > 0 && redeem >= minRedeem && redeem <= availablePoints;
  const pointsDiscount = redeemEligible
    ? Math.min(Math.max(0, subtotal - discount), Math.round(redeem * pointValue * 100) / 100)
    : 0;
  const total = Math.max(0, Math.round((subtotal - discount - pointsDiscount) * 100) / 100);
  const paid = Number(invoice.paid) || 0;
  const remaining = Math.max(0, Math.round((total - paid) * 100) / 100);
  const overpaid = Math.max(0, Math.round((paid - total) * 100) / 100);

  if (redeemInput) redeemInput.max = String(availablePoints);

  summary.innerHTML = `
    <div class="row"><span>المجموع</span><strong>${formatMoney(subtotal)}</strong></div>
    <div class="row"><span>خصم إضافي</span><strong>${formatMoney(discount)}</strong></div>
    ${pointsDiscount ? `<div class="row"><span>خصم النقاط</span><strong>${formatMoney(pointsDiscount)}</strong></div>` : ''}
    <div class="row total"><span>الإجمالي الجديد</span><strong>${formatMoney(total)}</strong></div>
    <div class="row"><span>المدفوع المحفوظ</span><strong>${formatMoney(paid)}</strong></div>
    <div class="row"><span>المتبقي</span><strong style="color:${remaining > 0 ? 'var(--danger)' : 'var(--accent)'}">${formatMoney(remaining)}</strong></div>
    ${overpaid > 0 ? `<div class="row" style="color:var(--warning)"><span>مدفوع بالزيادة</span><strong>${formatMoney(overpaid)}</strong></div>` : ''}
    ${customer ? `<div class="row"><span>نقاط متاحة بعد التعديل</span><strong>${formatNumber(availablePoints)}</strong></div>` : ''}
    ${redeem > 0 && !redeemEligible ? '<div class="row" style="color:var(--danger)"><span>النقاط المدخلة غير صالحة</span><strong>—</strong></div>' : ''}
  `;
}

async function saveEditInvoice() {
  const invoiceId = state.editingInvoiceId;
  const invoice = state.editingInvoice;
  if (!invoiceId || !invoice) return;
  if (!state.editingItems.length) {
    notify('الفاتورة يجب أن تحتوي على منتج واحد على الأقل.', 'error');
    return;
  }

  const customerId = document.getElementById('editInvoiceCustomer').value || null;
  const discount = Number(document.getElementById('editInvoiceDiscount').value) || 0;
  const dueDate = document.getElementById('editInvoiceDue').value || null;
  const note = document.getElementById('editInvoiceNote').value.trim() || null;
  const redeem = parseInt(document.getElementById('editInvoiceRedeem').value || '0', 10) || 0;

  try {
    const { data, error } = await sb.rpc('update_sale', {
      p_payload: {
        invoice_id: invoiceId,
        customer_id: customerId,
        items: state.editingItems.map((item) => ({
          product_id: item.productId,
          quantity: item.quantity
        })),
        discount,
        pay_method: invoice.pay_method,
        due_date: dueDate,
        redeem_points: redeem,
        note
      }
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }

    closeModal('editInvoiceModal');
    await reloadData({ silent: true });
    notify(
      data.overpaid > 0
        ? `تم تعديل الفاتورة #${data.invoice_number}. ملاحظة: المدفوع أكبر من الإجمالي بـ ${formatMoney(data.overpaid)}.`
        : `تم تعديل الفاتورة #${data.invoice_number}.`,
      'success',
      6000
    );
  } catch (error) {
    notify(`تعذر تعديل الفاتورة: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Orders
   ========================================================================== */
function orderStatusPill(status) {
  const map = {
    pending: ['قيد المراجعة', 'status-pending'],
    confirmed: ['بانتظار التسليم', 'status-confirmed'],
    completed: ['تم التسليم', 'status-completed'],
    rejected: ['مرفوض', 'status-rejected'],
    cancelled: ['ملغى', 'status-cancelled'],
    expired: ['منتهي', 'status-expired']
  };
  const [label, className] = map[status] || [status, 'status-pending'];
  return `<span class="status-pill ${className}">${escapeHtml(label)}</span>`;
}

function orderItemsFor(orderId) {
  return state.orderItems.filter((item) => item.order_id === orderId);
}

function renderOrders() {
  const container = document.getElementById('ordersList');
  if (!container) return;

  const orders = [...state.orders].sort((a, b) => {
    const rank = (order) => {
      if (order.status === 'pending') return 0;
      if (order.status === 'confirmed') return 1;
      return 2;
    };
    return rank(a) - rank(b) || new Date(b.created_at) - new Date(a.created_at);
  });

  if (!orders.length) {
    container.innerHTML = '<div class="empty-panel"><i class="fas fa-bell-slash"></i><p>لا توجد طلبات بعد. ستظهر هنا طلبات صفحة التسوق.</p></div>';
    updateOrdersBadge();
    return;
  }

  container.innerHTML = orders.map((order) => {
    const items = orderItemsFor(order.id);
    const count = items.reduce((sum, item) => sum + Number(item.quantity), 0);
    return `
      <div class="order-card">
        <div class="order-top">
          <span class="order-code">${escapeHtml(order.order_code)}</span>
          ${orderStatusPill(order.status)}
        </div>
        <div class="order-meta">
          <span><i class="fas fa-user"></i> ${escapeHtml(order.customer_name)}</span>
          <span><i class="fas fa-phone"></i> <a href="tel:${escapeHtml(order.customer_phone)}" style="color:inherit">${escapeHtml(order.customer_phone)}</a></span>
          <span><i class="fas fa-box"></i> ${formatNumber(count)} قطعة</span>
          <span><i class="fas fa-${order.fulfillment === 'delivery' ? 'truck-fast' : 'store'}"></i> ${order.fulfillment === 'delivery' ? 'توصيل' : 'استلام'}</span>
          <span><i class="fas fa-clock"></i> ${escapeHtml(formatDate(order.created_at))}</span>
          ${order.status === 'confirmed' && order.stock_reserved ? '<span class="reserved-pill"><i class="fas fa-lock"></i> الكمية محجوزة</span>' : ''}
        </div>
        <div class="order-total-line"><span>الإجمالي</span><strong>${formatMoney(order.total)}</strong></div>
        <div class="order-actions">
          <button type="button" class="btn btn-outline btn-sm" data-action="openOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-eye"></i> تفاصيل</button>
          ${order.status === 'pending' ? `
            <button type="button" class="btn btn-success btn-sm" data-action="acceptOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-check"></i> قبول</button>
            <button type="button" class="btn btn-outline btn-sm" style="color:var(--danger)" data-action="rejectOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-xmark"></i> رفض</button>
          ` : order.status === 'confirmed' ? `
            <button type="button" class="btn btn-success btn-sm" data-action="openOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-truck-fast"></i> تسليم</button>
            <button type="button" class="btn btn-outline btn-sm" style="color:var(--danger)" data-action="cancelOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-ban"></i> إلغاء</button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');

  updateOrdersBadge();
}

async function openOrder(id) {
  const order = state.orders.find((row) => row.id === id);
  if (!order) return;
  state.currentOrderId = id;

  let items = orderItemsFor(id);
  if (!items.length) {
    try {
      const { data } = await sb.from('order_items').select('*').eq('order_id', id);
      items = data || [];
      state.orderItems = [...state.orderItems.filter((item) => item.order_id !== id), ...items];
    } catch { /* ignore */ }
  }

  const customer = order.customer_id ? customerById(order.customer_id) : null;
  const points = Number(customer?.points_balance) || 0;

  document.getElementById('orderModalCode').textContent = order.order_code;
  document.getElementById('orderModalBody').innerHTML = `
    <div class="confirm-summary">
      <div class="row"><span>الزبون</span><strong>${escapeHtml(order.customer_name)}</strong></div>
      <div class="row"><span>الهاتف</span><strong><a href="tel:${escapeHtml(order.customer_phone)}" style="color:var(--secondary)">${escapeHtml(order.customer_phone)}</a></strong></div>
      <div class="row"><span>الاستلام</span><strong>${order.fulfillment === 'delivery' ? 'توصيل' : 'استلام من المتجر'}</strong></div>
      ${order.address ? `<div class="row"><span>العنوان</span><strong>${escapeHtml(order.address)}</strong></div>` : ''}
      ${order.note ? `<div class="row"><span>ملاحظات</span><strong>${escapeHtml(order.note)}</strong></div>` : ''}
      <div class="row"><span>الحالة</span>${orderStatusPill(order.status)}</div>
      <div class="row"><span>التاريخ</span><strong>${escapeHtml(formatDate(order.created_at))}</strong></div>
    </div>

    <div class="order-items-list">
      ${items.map((item) => `
        <div><span>${escapeHtml(item.name_snapshot)} × ${formatNumber(item.quantity)}</span><span>${formatMoney(item.line_total)}</span></div>
      `).join('') || '<div><span>لا توجد تفاصيل</span><span>—</span></div>'}
    </div>
    <div class="order-total-line" style="margin-bottom:12px"><span>الإجمالي</span><strong>${formatMoney(order.total)}</strong></div>

    ${order.status === 'pending' ? `
      <p class="form-hint" style="margin-bottom:10px">قبول الطلب يحجز الكمية للطلب، ولا ينشئ فاتورة ولا يحتسب بيعاً. يتم البيع عند التسليم.</p>
      <div class="form-actions" style="justify-content:flex-end;flex-wrap:wrap;gap:6px">
        <button type="button" class="btn btn-outline" data-action="closeModal" data-modal="orderModal">إغلاق</button>
        <button type="button" class="btn btn-danger" data-action="rejectOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-xmark"></i> رفض</button>
        <button type="button" class="btn btn-success" data-action="acceptOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-check"></i> قبول الطلب</button>
      </div>
    ` : order.status === 'confirmed' ? `
      <p class="form-hint" style="margin-bottom:10px">الطلب مقبول والكمية محجوزة. عند التسليم يتم إنشاء الفاتورة وخصم المخزون وإضافة النقاط.</p>
      <div class="pay-grid">
        <div class="form-group"><label for="orderPaid">المبلغ المدفوع</label><input type="number" id="orderPaid" min="0" step="0.01" class="filter-input" placeholder="فارغ = كامل" style="width:100%"></div>
        <div class="form-group"><label for="orderPayMethod">طريقة الدفع</label><select id="orderPayMethod" class="filter-select" style="width:100%"><option value="cash">نقدا</option><option value="baridimob">BaridiMob</option><option value="debt">دين</option></select></div>
      </div>
      <div class="pay-grid">
        <div class="form-group"><label for="orderRedeem">استخدام نقاط ${customer ? `(متاح ${formatNumber(points)})` : ''}</label><input type="number" id="orderRedeem" min="0" step="1" value="0" class="filter-input" style="width:100%"></div>
        <div class="form-group"><label for="orderDueDate">تاريخ السداد (للدين)</label><input type="date" id="orderDueDate" class="filter-input" style="width:100%"></div>
      </div>
      <div class="pay-grid">
        <div class="form-group"><label for="orderDiscount">خصم إضافي (دج)</label><input type="number" id="orderDiscount" min="0" step="0.01" value="0" class="filter-input" style="width:100%"></div>
      </div>
      <div class="form-actions" style="justify-content:flex-end;flex-wrap:wrap;gap:6px">
        <button type="button" class="btn btn-outline" data-action="closeModal" data-modal="orderModal">إغلاق</button>
        <button type="button" class="btn btn-outline" style="color:var(--danger)" data-action="cancelOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-ban"></i> إلغاء الطلب</button>
        <button type="button" class="btn btn-success" data-action="completeOrder" data-id="${escapeHtml(order.id)}"><i class="fas fa-truck-fast"></i> تسليم وإتمام البيع</button>
      </div>
    ` : `
      <div class="form-actions" style="justify-content:flex-end">
        <button type="button" class="btn btn-outline" data-action="closeModal" data-modal="orderModal">إغلاق</button>
      </div>
    `}
  `;
  openModal('orderModal');

  const methodSelect = document.getElementById('orderPayMethod');
  if (methodSelect) {
    methodSelect.addEventListener('change', () => {
      const paidInput = document.getElementById('orderPaid');
      if (paidInput) {
        paidInput.placeholder = methodSelect.value === 'debt' ? 'فارغ = دين كامل' : 'فارغ = كامل';
      }
    });
  }
}

async function acceptOrder(id) {
  if (!await appConfirm(
    'قبول الطلب؟ سيتم حجز الكمية للطلب. لا يتم إنشاء فاتورة أو احتساب بيع الآن، ويتم البيع عند التسليم.',
    { title: 'قبول الطلب', okText: 'قبول', danger: false }
  )) return;

  if (!state.online) {
    notify('قبول الطلب يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('confirm_order', { p_order_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('orderModal');
    await reloadData({ silent: true });
    notify(`تم قبول الطلب ${data.order_code || ''}. سيتم البيع عند التسليم.`, 'success');
  } catch (error) {
    notify(`تعذر قبول الطلب: ${error.message || error}`, 'error');
  }
}

async function completeOrder(id) {
  const paidRaw = document.getElementById('orderPaid')?.value;
  const method = document.getElementById('orderPayMethod')?.value || 'cash';
  const redeem = parseInt(document.getElementById('orderRedeem')?.value || '0', 10) || 0;
  const dueDate = document.getElementById('orderDueDate')?.value || null;
  const discount = Math.max(0, Number(document.getElementById('orderDiscount')?.value || 0) || 0);

  if (!state.online) {
    notify('تسليم الطلب يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('complete_order', {
      p_order_id: id,
      p_paid: paidRaw === '' ? null : Number(paidRaw),
      p_pay_method: method,
      p_redeem_points: redeem,
      p_due_date: dueDate,
      p_items: null,
      p_discount: discount
    });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('orderModal');
    await reloadData({ silent: true });
    const invoiceLabel = data.invoice_number ? ` #${data.invoice_number}` : '';
    notify(
      data.duplicate
        ? `هذا الطلب تم تسليمه مسبقاً${invoiceLabel}.`
        : `تم تسليم الطلب وإنشاء الفاتورة${invoiceLabel}.`,
      'success'
    );
  } catch (error) {
    notify(`تعذر تسليم الطلب: ${error.message || error}`, 'error');
  }
}

async function cancelOrder(id) {
  if (!await appConfirm(
    'إلغاء هذا الطلب؟ لن يتم إنشاء فاتورة ولن يتغير المخزون.',
    { title: 'إلغاء الطلب', okText: 'إلغاء الطلب' }
  )) return;

  if (!state.online) {
    notify('إلغاء الطلب يتطلب اتصالاً.', 'warning');
    return;
  }

  try {
    const { data, error } = await sb.rpc('cancel_order', { p_order_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('orderModal');
    await reloadData({ silent: true });
    notify('تم إلغاء الطلب.', 'info');
  } catch (error) {
    notify(`تعذر إلغاء الطلب: ${error.message || error}`, 'error');
  }
}

async function rejectOrder(id) {
  if (!await appConfirm('رفض هذا الطلب؟', { title: 'رفض طلب', okText: 'رفض' })) return;
  if (!state.online) {
    notify('رفض الطلب يتطلب اتصالاً.', 'warning');
    return;
  }
  try {
    const { data, error } = await sb.rpc('reject_order', { p_order_id: id });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error');
      return;
    }
    closeModal('orderModal');
    await reloadData({ silent: true });
    notify('تم رفض الطلب.', 'info');
  } catch (error) {
    notify(`تعذر رفض الطلب: ${error.message || error}`, 'error');
  }
}

async function refreshOrders() {
  if (!state.online || !state.store) return;
  try {
    const previousPending = new Set(
      state.orders.filter((order) => order.status === 'pending').map((order) => order.id)
    );

    const { data: orders, error } = await sb
      .from('orders')
      .select('*')
      .eq('store_id', state.store.id)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    const ids = (orders || []).map((order) => order.id);
    const { data: items, error: itemsError } = ids.length
      ? await sb.from('order_items').select('*').in('order_id', ids)
      : { data: [], error: null };
    if (itemsError) throw itemsError;

    const freshPending = (orders || []).filter(
      (order) => order.status === 'pending' && !previousPending.has(order.id)
    );

    state.orders = orders || [];
    state.orderItems = items || [];
    renderOrders();
    renderFinancial();
    saveCache();

    if (state.bootstrapped && freshPending.length) {
      const first = freshPending[0];
      notify(
        `طلب جديد من ${first.customer_name} — ${formatMoney(first.total)}`,
        'success',
        7000
      );
    }
  } catch (error) {
    console.error('refreshOrders failed:', error);
  }
}

function updateOrdersBadge() {
  const openOrders = state.orders.filter(
    (order) => order.status === 'pending' || order.status === 'confirmed'
  ).length;
  const badge = document.getElementById('ordersBadge');
  if (badge) {
    badge.textContent = formatNumber(openOrders);
    badge.classList.toggle('show', openOrders > 0);
  }
  const financialCount = document.getElementById('finPendingOrders');
  if (financialCount) financialCount.textContent = formatNumber(openOrders);
  const storeName = state.store?.name || 'متجر البائع';
  document.title = openOrders
    ? `(${formatNumber(openOrders)}) طلبات تحتاج إجراء — ${storeName}`
    : `${storeName} — لوحة التحكم`;
}

/* ==========================================================================
   Financial
   ========================================================================== */
function renderFinancial() {
  const revenue = state.invoices.reduce((sum, invoice) => sum + (Number(invoice.total) || 0), 0);
  const debt = state.invoices.reduce((sum, invoice) => sum + (Number(invoice.remaining) || 0), 0);
  const discounts = state.invoices.reduce(
    (sum, invoice) => sum + (Number(invoice.discount) || 0) + (Number(invoice.points_discount) || 0),
    0
  );
  const stockCost = state.products.reduce(
    (sum, product) => sum
      + ((Number(product.quantity) || 0) + (Number(product.reserved_quantity) || 0))
      * (Number(product.purchase_price) || 0),
    0
  );

  let soldCost = 0;
  for (const item of state.invoiceItems) {
    soldCost += (Number(item.quantity) || 0) * (Number(item.purchase_price_snapshot) || 0);
  }

  const profit = revenue - soldCost;
  const pointsLiability = state.customers.reduce(
    (sum, customer) => sum + (Number(customer.points_balance) || 0),
    0
  ) * (Number(state.loyalty?.point_value) || 0);

  document.getElementById('finRevenue').textContent = formatMoney(revenue);
  document.getElementById('finSoldCost').textContent = formatMoney(soldCost);
  document.getElementById('finProfit').textContent = formatMoney(profit);
  document.getElementById('finDebt').textContent = formatMoney(debt);
  document.getElementById('finStockCost').textContent = formatMoney(stockCost);
  document.getElementById('finDiscounts').textContent = formatMoney(discounts);
  document.getElementById('finPointsLiability').textContent = formatMoney(pointsLiability);
  document.getElementById('finPendingOrders').textContent = formatNumber(
    state.orders.filter((order) => order.status === 'pending').length
  );

  // Last 7 days bars
  const bars = document.getElementById('salesBars');
  if (bars) {
    const days = [];
    for (let i = 6; i >= 0; i -= 1) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const key = localDateKey(date);
      const total = state.invoices
        .filter((invoice) => localDateKey(invoice.created_at) === key)
        .reduce((sum, invoice) => sum + (Number(invoice.total) || 0), 0);
      days.push({
        key,
        label: date.toLocaleDateString('ar-DZ-u-nu-latn', { weekday: 'short' }),
        total
      });
    }
    const max = Math.max(...days.map((day) => day.total), 1);
    bars.innerHTML = days.map((day) => `
      <div class="bar-row">
        <span>${escapeHtml(day.label)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, (day.total / max) * 100)}%"></div></div>
        <strong>${formatMoney(day.total)}</strong>
      </div>
    `).join('');
  }

  // Recent sales
  const recentBody = document.getElementById('recentSalesBody');
  if (recentBody) {
    const recent = [...state.invoices].slice(0, 5);
    if (!recent.length) {
      recentBody.innerHTML = '<tr><td colspan="5" class="text-center text-muted no-label" style="padding:18px">لا توجد مبيعات</td></tr>';
    } else {
      recentBody.innerHTML = recent.map((invoice) => {
        const items = invoiceItems(invoice.id);
        const cost = items.reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.purchase_price_snapshot) || 0), 0);
        const invoiceProfit = (Number(invoice.total) || 0) - cost;
        return `
          <tr>
            <td data-label="الفاتورة" class="no-label">#${escapeHtml(invoice.invoice_number)}</td>
            <td data-label="التاريخ">${escapeHtml(localDateKey(invoice.created_at))}</td>
            <td data-label="الإيراد">${formatMoney(invoice.total)}</td>
            <td data-label="التكلفة">${formatMoney(cost)}</td>
            <td data-label="الربح" style="color:${invoiceProfit >= 0 ? 'var(--accent)' : 'var(--danger)'};font-weight:700">${formatMoney(invoiceProfit)}</td>
          </tr>
        `;
      }).join('');
    }
  }
}

/* ==========================================================================
   Debts
   ========================================================================== */
function invoiceById(id) {
  return state.invoices.find((invoice) => invoice.id === id) || null;
}

function debtStatePill(debtState) {
  const map = {
    overdue: ['متأخرة', 'status-rejected'],
    due_soon: ['تستحق قريباً', 'status-pending'],
    upcoming: ['قادمة', 'status-confirmed'],
    no_date: ['بدون تاريخ', 'status-pending']
  };
  const [label, className] = map[debtState] || [debtState || '—', 'status-pending'];
  return `<span class="status-pill ${className}">${escapeHtml(label)}</span>`;
}

function debtDaysLabel(debt) {
  if (debt.due_date == null) return 'بدون تاريخ سداد';
  const days = Number(debt.days_overdue) || 0;
  if (days > 0) return `متأخر ${formatNumber(days)} يوم`;
  if (days === 0) return 'يستحق اليوم';
  return `بعد ${formatNumber(Math.abs(days))} يوم`;
}

function debtDueLabel(debt) {
  if (!debt.due_date) return '—';
  return localDateKey(debt.due_date);
}

function renderDebts() {
  const list = document.getElementById('debtsList');
  if (!list) return;

  const debts = state.debts || [];
  const total = debts.reduce((sum, debt) => sum + (Number(debt.remaining) || 0), 0);
  const overdue = debts.filter((debt) => debt.debt_state === 'overdue');
  const dueSoon = debts.filter((debt) => debt.debt_state === 'due_soon');
  const overdueTotal = overdue.reduce((sum, debt) => sum + (Number(debt.remaining) || 0), 0);
  const dueSoonTotal = dueSoon.reduce((sum, debt) => sum + (Number(debt.remaining) || 0), 0);
  const customers = new Set(debts.map((debt) => debt.customer_id).filter(Boolean));
  const oldest = overdue.reduce((max, debt) => Math.max(max, Number(debt.days_overdue) || 0), 0);

  setText('debtTotal', formatMoney(total));
  setText('debtOverdue', formatMoney(overdueTotal));
  setText('debtDueSoon', formatMoney(dueSoonTotal));
  setText('debtCustomers', formatNumber(customers.size));
  setText('debtOldest', oldest > 0 ? `${formatNumber(oldest)} يوم` : '—');
  setText('debtCount', debts.length ? `${formatNumber(debts.length)} فاتورة مفتوحة` : '');

  const aging = document.getElementById('debtAging');
  if (aging) {
    const buckets = [
      { label: '1–7 أيام', min: 1, max: 7, amount: 0 },
      { label: '8–30 يوم', min: 8, max: 30, amount: 0 },
      { label: '31–60 يوم', min: 31, max: 60, amount: 0 },
      { label: '60+ يوم', min: 61, max: Infinity, amount: 0 }
    ];
    for (const debt of overdue) {
      const days = Number(debt.days_overdue) || 0;
      const bucket = buckets.find((item) => days >= item.min && days <= item.max);
      if (bucket) bucket.amount += Number(debt.remaining) || 0;
    }
    const max = Math.max(...buckets.map((bucket) => bucket.amount), 1);
    aging.innerHTML = buckets.map((bucket) => `
      <div class="aging-row">
        <span>${bucket.label}</span>
        <div class="aging-track"><div class="aging-fill" style="width:${Math.max(2, (bucket.amount / max) * 100)}%"></div></div>
        <strong>${formatMoney(bucket.amount)}</strong>
      </div>
    `).join('');
  }

  const query = (document.getElementById('debtSearch')?.value || '').trim().toLowerCase();
  const filter = document.getElementById('debtFilter')?.value || 'all';
  const filtered = debts.filter((debt) => {
    if (filter !== 'all' && debt.debt_state !== filter) return false;
    if (!query) return true;
    return `${debt.customer_name || ''} ${debt.customer_phone || ''} ${debt.invoice_number || ''}`.toLowerCase().includes(query);
  });

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-panel"><i class="fas fa-hand-holding-dollar"></i><p>لا توجد ديون مطابقة.</p></div>';
  } else {
    list.innerHTML = filtered.map((debt) => {
      const remaining = Number(debt.remaining) || 0;
      const totalInv = Number(debt.total) || 0;
      const paid = Number(debt.paid) || 0;
      const progress = totalInv > 0 ? Math.min(100, Math.max(0, (paid / totalInv) * 100)) : 0;
      return `
        <div class="debt-card ${debt.debt_state === 'overdue' ? 'is-overdue' : ''}">
          <div class="debt-card-head">
            <div>
              <strong>${escapeHtml(debt.customer_name || 'زبون عابر')}</strong>
              <span class="tiny muted">#${escapeHtml(debt.invoice_number)} ${debt.customer_phone ? `• ${escapeHtml(debt.customer_phone)}` : ''}</span>
            </div>
            ${debtStatePill(debt.debt_state)}
          </div>
          <div class="debt-amounts">
            <div><span>الإجمالي</span><strong>${formatMoney(totalInv)}</strong></div>
            <div><span>المدفوع</span><strong>${formatMoney(paid)}</strong></div>
            <div class="remaining"><span>المتبقي</span><strong>${formatMoney(remaining)}</strong></div>
          </div>
          <div class="debt-progress"><div style="width:${progress}%"></div></div>
          <div class="debt-meta">
            <span><i class="fas fa-calendar"></i> ${escapeHtml(debtDueLabel(debt))}</span>
            <span><i class="fas fa-clock"></i> ${escapeHtml(debtDaysLabel(debt))}</span>
            <span><i class="fas fa-phone"></i> ${escapeHtml(debt.customer_phone || 'بدون هاتف')}</span>
          </div>
          <div class="debt-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="payDebt" data-id="${escapeHtml(debt.invoice_id)}"><i class="fas fa-hand-holding-dollar"></i> تسديد</button>
            ${debt.customer_phone ? `<button type="button" class="btn btn-success btn-sm" data-action="remindDebt" data-id="${escapeHtml(debt.invoice_id)}"><i class="fab fa-whatsapp"></i> تذكير</button>` : ''}
            <button type="button" class="btn btn-outline btn-sm" data-action="openFollowup" data-id="${escapeHtml(debt.invoice_id)}"><i class="fas fa-calendar-check"></i> متابعة</button>
            <button type="button" class="btn btn-outline btn-sm" data-action="editInvoice" data-id="${escapeHtml(debt.invoice_id)}"><i class="fas fa-pen"></i> تعديل</button>
            <button type="button" class="btn btn-outline btn-sm" data-action="openInvoice" data-id="${escapeHtml(debt.invoice_id)}"><i class="fas fa-eye"></i> تفاصيل</button>
          </div>
        </div>
      `;
    }).join('');
  }

  renderFollowups();
  updateDebtsBadge();
}

function renderFollowups() {
  const container = document.getElementById('followupsList');
  if (!container) return;

  const open = (state.followups || [])
    .filter((followup) => followup.status === 'open')
    .sort((a, b) => String(a.follow_up_at).localeCompare(String(b.follow_up_at)));

  if (!open.length) {
    container.innerHTML = '<div class="empty-panel"><i class="fas fa-calendar-check"></i><p>لا توجد متابعات مفتوحة.</p></div>';
    return;
  }

  const today = localDateKey(new Date());
  container.innerHTML = open.map((followup) => {
    const invoice = invoiceById(followup.invoice_id);
    const customer = followup.customer_id ? customerById(followup.customer_id) : null;
    const due = String(followup.follow_up_at || '').slice(0, 10);
    const isDue = due && due <= today;
    return `
      <div class="followup-item ${isDue ? 'is-due' : ''}">
        <div>
          <strong>${invoice ? `#${escapeHtml(invoice.invoice_number)}` : 'فاتورة'} ${escapeHtml(customer?.name || 'زبون')}</strong>
          <div class="tiny muted">${escapeHtml(followup.note || 'بدون ملاحظة')} • ${escapeHtml(due || '')}</div>
        </div>
        <button type="button" class="btn btn-outline btn-sm" data-action="completeFollowup" data-id="${escapeHtml(followup.id)}">تم</button>
      </div>
    `;
  }).join('');
}

function updateDebtsBadge() {
  const overdueCount = (state.debts || []).filter((debt) => debt.debt_state === 'overdue').length;
  const badge = document.getElementById('debtsBadge');
  if (badge) {
    badge.textContent = formatNumber(overdueCount);
    badge.classList.toggle('show', overdueCount > 0);
  }
}

async function refreshDebts() {
  if (!state.online || !state.store) return;
  try {
    const { data, error } = await sb
      .from('seller_debts')
      .select('*')
      .eq('store_id', state.store.id)
      .order('due_date', { ascending: true, nullsFirst: false });
    if (error) throw error;

    const { data: followups, error: followupsError } = await sb
      .from('debt_followups')
      .select('*')
      .eq('store_id', state.store.id)
      .order('follow_up_at', { ascending: true });
    if (followupsError) throw followupsError;

    state.debts = data || [];
    state.followups = followups || [];
    renderDebts();
    saveCache();
  } catch (error) {
    console.error('refreshDebts failed:', error);
    notify(`تعذر تحميل الديون: ${error.message || error}`, 'error');
  }
}

function whatsappUrl(phone, text) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `213${digits.slice(1)}`;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

function sendDebtReminder(invoiceId) {
  const debt = state.debts.find((row) => row.invoice_id === invoiceId);
  if (!debt) return;
  if (!debt.customer_phone) {
    notify('لا يوجد رقم هاتف لهذا الزبون.', 'warning');
    return;
  }

  const link = whatsappUrl(
    debt.customer_phone,
    `مرحباً ${debt.customer_name || ''}،\nتذكير بفاتورة #${debt.invoice_number} من ${state.store?.name || ''}.\nالمتبقي: ${formatMoney(debt.remaining)}${debt.due_date ? `\nتاريخ السداد: ${debtDueLabel(debt)}` : ''}\nشكراً لتعاونكم.`
  );
  if (link) window.open(link, '_blank');
}

function openFollowup(invoiceId) {
  const debt = state.debts.find((row) => row.invoice_id === invoiceId);
  const invoice = invoiceById(invoiceId);
  document.getElementById('followupInvoiceId').value = invoiceId;
  document.getElementById('followupInvoiceLabel').textContent = invoice ? `#${invoice.invoice_number}` : '';
  const dateInput = document.getElementById('followupDate');
  if (dateInput) dateInput.value = localDateKey(new Date());
  const noteInput = document.getElementById('followupNote');
  if (noteInput) noteInput.value = debt?.customer_name ? `متابعة دين ${debt.customer_name}` : '';
  openModal('followupModal');
}

async function saveFollowup() {
  const invoiceId = document.getElementById('followupInvoiceId').value;
  const followUpAt = document.getElementById('followupDate').value;
  const note = document.getElementById('followupNote').value.trim();
  if (!invoiceId || !followUpAt) {
    notify('اختر تاريخ المتابعة.', 'warning');
    return;
  }
  const invoice = invoiceById(invoiceId);
  try {
    const { error } = await sb.from('debt_followups').insert({
      store_id: state.store.id,
      invoice_id: invoiceId,
      customer_id: invoice?.customer_id || null,
      note: note || null,
      follow_up_at: followUpAt
    });
    if (error) throw error;
    closeModal('followupModal');
    await refreshDebts();
    notify('تم حفظ المتابعة.', 'success');
  } catch (error) {
    notify(`تعذر حفظ المتابعة: ${error.message || error}`, 'error');
  }
}

async function completeFollowup(id) {
  try {
    const { error } = await sb
      .from('debt_followups')
      .update({ status: 'done', completed_at: new Date().toISOString() })
      .eq('id', id);
    if (error) throw error;
    await refreshDebts();
    notify('تم إغلاق المتابعة.', 'success');
  } catch (error) {
    notify(`تعذر إغلاق المتابعة: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Settings / chrome
   ========================================================================== */
function applyStoreChrome() {
  const store = state.store;
  if (!store) return;
  document.title = `${store.name || 'متجر البائع'} — لوحة التحكم`;
  document.getElementById('headerStoreName').textContent = store.name || 'متجر البائع';
  document.getElementById('userEmail').textContent = state.session?.user?.email || '';
  document.querySelectorAll('.currency-label').forEach((label) => {
    label.textContent = store.currency || 'دج';
  });
  renderSettings();
}

function renderSettings() {
  if (!state.store) return;
  document.getElementById('setStoreName').value = state.store.name || '';
  document.getElementById('setCurrency').value = state.store.currency || 'دج';
  document.getElementById('setLowStock').value = state.store.low_stock_threshold ?? 5;
  document.getElementById('setPhone').value = state.store.phone || '';
  document.getElementById('setWhatsapp').value = state.store.whatsapp || '';
  document.getElementById('setOpeningHours').value = state.store.opening_hours || '';
  document.getElementById('setAddress').value = state.store.address || '';
  const shopUrlInput = document.getElementById('setShopUrl');
  if (shopUrlInput) shopUrlInput.value = state.store.shop_url || '';

  const loyalty = state.loyalty || {};
  document.getElementById('setLoyaltyEnabled').checked = Boolean(loyalty.is_active);
  document.getElementById('setPointsPer100').value = loyalty.points_per_100 ?? 1;
  document.getElementById('setPointValue').value = loyalty.point_value ?? 1;
  document.getElementById('setMinRedeem').value = loyalty.min_redeem_points ?? 100;
  document.getElementById('setMaxAdjustTx').value = loyalty.max_adjust_per_tx ?? 10000;
  document.getElementById('setMaxAdjustDay').value = loyalty.max_adjust_per_day ?? 50000;
}

async function saveStoreSettings() {
  if (!state.online) {
    notify('حفظ الإعدادات يتطلب اتصالاً.', 'warning');
    return;
  }
  const name = document.getElementById('setStoreName').value.trim() || 'متجر البائع';
  const currency = document.getElementById('setCurrency').value.trim() || 'دج';
  const lowStock = Math.max(0, parseInt(document.getElementById('setLowStock').value || '5', 10) || 0);
  const phone = document.getElementById('setPhone').value.trim() || null;
  const whatsapp = document.getElementById('setWhatsapp').value.trim() || null;
  const hours = document.getElementById('setOpeningHours').value.trim() || null;
  const address = document.getElementById('setAddress').value.trim() || null;
  const shopUrl = document.getElementById('setShopUrl')?.value.trim() || null;

  try {
    const { data, error } = await sb.from('stores').update({
      name,
      currency,
      low_stock_threshold: lowStock,
      phone,
      whatsapp,
      opening_hours: hours,
      address,
      shop_url: shopUrl
    }).eq('id', state.store.id).select().single();
    if (error) throw error;
    state.store = data;
    applyStoreChrome();
    renderAll();
    saveCache();
    notify('تم حفظ بيانات المتجر.', 'success');
  } catch (error) {
    notify(`تعذر حفظ الإعدادات: ${error.message || error}`, 'error');
  }
}

async function saveLoyaltySettings() {
  if (!state.online) {
    notify('حفظ الإعدادات يتطلب اتصالاً.', 'warning');
    return;
  }
  const row = {
    store_id: state.store.id,
    is_active: document.getElementById('setLoyaltyEnabled').checked,
    points_per_100: Math.max(0, Number(document.getElementById('setPointsPer100').value) || 0),
    point_value: Math.max(0, Number(document.getElementById('setPointValue').value) || 0),
    min_redeem_points: Math.max(0, parseInt(document.getElementById('setMinRedeem').value || '0', 10) || 0),
    max_adjust_per_tx: Math.max(0, parseInt(document.getElementById('setMaxAdjustTx').value || '10000', 10) || 0),
    max_adjust_per_day: Math.max(0, parseInt(document.getElementById('setMaxAdjustDay').value || '50000', 10) || 0),
    expiry_days: null
  };

  try {
    const { data, error } = await sb.from('loyalty_settings').upsert(row).select().single();
    if (error) throw error;
    state.loyalty = data;
    renderSettings();
    renderCartTotals();
    saveCache();
    notify('تم حفظ إعدادات النقاط.', 'success');
  } catch (error) {
    notify(`تعذر حفظ إعدادات النقاط: ${error.message || error}`, 'error');
  }
}

/* ==========================================================================
   Tabs / render all
   ========================================================================== */
function renderAll() {
  renderProductsGrid();
  renderCart();
  renderInventory();
  renderPromotions();
  renderCustomers();
  renderLoyalty();
  renderInvoices();
  renderOrders();
  renderDebts();
  renderFinancial();
  renderSettings();
  updateOrdersBadge();
  updateConnectionPill();
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-content').forEach((section) => {
    section.classList.toggle('active', section.id === tabId);
  });
  document.querySelectorAll('.app-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === tabId);
  });

  if (tabId === 'ordersTab') refreshOrders();
  if (tabId === 'loyaltyTab') {
    renderLoyalty();
    refreshLoyaltyData();
  }
  if (tabId === 'debtsTab') {
    renderDebts();
    refreshDebts();
  }
  if (tabId === 'invoicesTab') renderInvoices();
  if (tabId === 'financialTab') renderFinancial();
  if (tabId === 'saleTab') {
    renderProductsGrid();
    renderCart();
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ==========================================================================
   Sale submission
   ========================================================================== */
function buildSalePayload({ guest = false } = {}) {
  if (!state.cart.length) {
    notify('السلة فارغة.', 'warning');
    return null;
  }

  const totals = saleTotals();
  const customer = guest ? null : selectedCustomer();
  const method = guest ? 'cash' : (document.getElementById('payMethod')?.value || 'cash');
  const redeem = guest ? 0 : redeemPointsValue();
  const dueDate = document.getElementById('payDueDate')?.value || null;
  const paidRaw = document.getElementById('payAmount')?.value ?? '';

  if (method === 'debt' && !customer) {
    notify('البيع بالدين يتطلب اختيار زبون مسجل.', 'warning');
    return null;
  }
  if (redeem > 0 && !customer) {
    notify('استبدال النقاط يتطلب اختيار زبون.', 'warning');
    return null;
  }
  if (redeem > 0 && !state.online) {
    notify('استبدال النقاط يتطلب اتصالاً.', 'warning');
    return null;
  }
  const minRedeem = Number(state.loyalty?.min_redeem_points) || 0;
  if (redeem > 0 && redeem < minRedeem) {
    notify(`الحد الأدنى لاستبدال النقاط هو ${formatNumber(minRedeem)} نقطة.`, 'warning');
    return null;
  }
  if (customer && redeem > Number(customer.points_balance || 0)) {
    notify('نقاط الزبون غير كافية.', 'warning');
    return null;
  }

  const discount = Math.min(totals.subtotal, cartDiscountValue());
  let paidValue;
  if (guest) {
    paidValue = null;
  } else if (paidRaw === '') {
    paidValue = method === 'debt' ? 0 : null;
  } else {
    paidValue = Number(paidRaw);
  }

  return {
    store_id: state.store.id,
    client_id: uuid(),
    customer_id: customer?.id || null,
    items: state.cart.map((item) => ({
      product_id: item.productId,
      quantity: item.quantity
    })),
    discount,
    paid: paidValue,
    pay_method: method,
    due_date: method === 'debt' ? dueDate : null,
    redeem_points: redeem,
    source: 'seller'
  };
}

async function submitSale({ guest = false } = {}) {
  if (state.submittingSale) return;
  const payload = buildSalePayload({ guest });
  if (!payload) return;

  if (!state.online) {
    queueSale(payload);
    return;
  }

  state.submittingSale = true;
  renderCartTotals();
  const button = document.getElementById('confirmSaleBtn');
  const previous = button?.innerHTML;
  if (button) {
    button.disabled = true;
    button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> جاري الحفظ...';
  }

  try {
    const { data, error } = await sb.rpc('create_sale', { p_payload: payload });
    if (error) throw error;
    if (!data?.ok) {
      notify(rpcErrorText(data), 'error', 5000);
      if (['insufficient_stock', 'product_not_found', 'out_of_stock'].includes(data?.error)) {
        await reloadData({ silent: true });
      }
      return;
    }

    notify(`فاتورة #${data.invoice_number} — ${formatMoney(data.total)}`, 'success');
    resetSale();
    await reloadData({ silent: true });
  } catch (error) {
    if (isNetworkError(error)) {
      queueSale(payload);
    } else {
      notify(`تعذر إتمام البيع: ${error.message || error}`, 'error', 5000);
    }
  } finally {
    state.submittingSale = false;
    if (button && previous) button.innerHTML = previous;
    renderCartTotals();
  }
}

/* ==========================================================================
   Events
   ========================================================================== */
function bindEvents() {
  document.getElementById('loginForm')?.addEventListener('submit', handleLogin);
  document.getElementById('signOutBtn')?.addEventListener('click', signOut);
  document.getElementById('themeToggle')?.addEventListener('click', toggleTheme);

  document.getElementById('appTabs')?.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) switchTab(tab.dataset.tab);
  });

  document.getElementById('productSearch')?.addEventListener('input', renderProductsGrid);
  document.getElementById('inventorySearch')?.addEventListener('input', renderInventory);
  document.getElementById('inventoryFilter')?.addEventListener('change', renderInventory);
  document.getElementById('customerSearch')?.addEventListener('input', renderCustomers);
  document.getElementById('customerFilter')?.addEventListener('change', renderCustomers);
  document.getElementById('debtSearch')?.addEventListener('input', renderDebts);
  document.getElementById('debtFilter')?.addEventListener('change', renderDebts);
  document.getElementById('customerSelectSearch')?.addEventListener('input', renderCustomerSelect);
  document.getElementById('invoiceDate')?.addEventListener('change', renderInvoices);
  document.getElementById('invoiceSearch')?.addEventListener('input', renderInvoices);
  document.getElementById('invoiceStatus')?.addEventListener('change', renderInvoices);

  document.getElementById('cartDiscount')?.addEventListener('input', renderCartTotals);
  document.getElementById('payAmount')?.addEventListener('input', renderCartTotals);
  document.getElementById('redeemPoints')?.addEventListener('input', renderCartTotals);
  document.getElementById('payMethod')?.addEventListener('change', renderCartTotals);

  document.getElementById('clearCartBtn')?.addEventListener('click', async () => {
    if (!state.cart.length) return;
    if (!await appConfirm('إفراغ السلة؟', { title: 'إفراغ السلة', okText: 'إفراغ' })) return;
    resetSale({ keepCustomer: true });
    notify('تم إفراغ السلة.', 'info');
  });
  document.getElementById('confirmSaleBtn')?.addEventListener('click', () => submitSale({ guest: false }));
  document.getElementById('quickSaleBtn')?.addEventListener('click', () => submitSale({ guest: true }));

  document.getElementById('confirmOkBtn')?.addEventListener('click', () => finishConfirm(true));
  document.getElementById('confirmCancelBtn')?.addEventListener('click', () => finishConfirm(false));

  document.getElementById('promoScope')?.addEventListener('change', () => updatePromoScopeUI());

  document.getElementById('editInvoiceCustomer')?.addEventListener('change', (event) => {
    state.editingCustomerId = event.target.value || null;
    updateEditInvoiceSummary();
  });
  document.getElementById('editInvoiceDiscount')?.addEventListener('input', updateEditInvoiceSummary);
  document.getElementById('editInvoiceRedeem')?.addEventListener('input', updateEditInvoiceSummary);

  const imageInput = document.getElementById('productImageInput');
  imageInput?.addEventListener('change', () => {
    const file = imageInput.files?.[0];
    if (!file) return;
    state.pendingProductImage = file;
    renderProductImagePreview(file);
    imageInput.value = '';
  });

  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeModal(overlay.id);
    });
  });

  document.addEventListener('click', handleDelegatedClick);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const open = document.querySelectorAll('.modal-overlay.open');
      if (open.length) {
        const last = open[open.length - 1];
        closeModal(last.id);
      }
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('product-card')) {
      event.preventDefault();
      addToCart(event.target.dataset.id);
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('card-stage')) {
      event.preventDefault();
      event.target.classList.toggle('flipped');
    }
  });

  window.addEventListener('online', () => {
    state.online = true;
    updateConnectionPill();
    flushOutbox();
    reloadData({ silent: true });
  });

  window.addEventListener('offline', () => {
    state.online = false;
    updateConnectionPill();
    renderCartTotals();
  });

  window.addEventListener('focus', () => {
    if (state.online && state.bootstrapped) refreshOrders();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.online && state.bootstrapped) {
      refreshOrders();
      flushOutbox();
    }
  });

  applySavedTheme();
}

function handleDelegatedClick(event) {
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  const id = actionEl.dataset.id;

  switch (action) {
    case 'addToCart':
      event.preventDefault();
      addToCart(id);
      break;
    case 'cartInc':
      event.preventDefault();
      cartInc(id);
      break;
    case 'cartDec':
      event.preventDefault();
      cartDec(id);
      break;
    case 'cartRemove':
      event.preventDefault();
      cartRemove(id);
      break;
    case 'addProduct':
      event.preventDefault();
      openProductModal();
      break;
    case 'editProduct':
      event.preventDefault();
      openProductModal(id);
      break;
    case 'deleteProduct':
      event.preventDefault();
      deleteProduct(id);
      break;
    case 'saveProduct':
      event.preventDefault();
      saveProduct();
      break;
    case 'pickProductImage':
      event.preventDefault();
      document.getElementById('productImageInput')?.click();
      break;
    case 'removeProductImage':
      event.preventDefault();
      state.pendingProductImage = null;
      renderProductImagePreview('');
      break;
    case 'selectCustomer':
      event.preventDefault();
      openCustomerSelect();
      break;
    case 'selectCustomerOption':
      event.preventDefault();
      chooseCustomer(id);
      break;
    case 'newCustomerFromSale':
      event.preventDefault();
      closeModal('customerSelectModal');
      openCustomerModal(null, true);
      break;
    case 'addCustomer':
      event.preventDefault();
      openCustomerModal();
      break;
    case 'editCustomer':
      event.preventDefault();
      openCustomerModal(id);
      break;
    case 'saveCustomer':
      event.preventDefault();
      saveCustomer();
      break;
    case 'deleteCustomer':
      event.preventDefault();
      deleteCustomer(id);
      break;
    case 'resetCustomerPin':
      event.preventDefault();
      resetCustomerPin(id);
      break;
    case 'openPoints':
      event.preventDefault();
      openPoints(id);
      break;
    case 'openLoyaltyCard':
      event.preventDefault();
      closeModal('pointsModal');
      openLoyaltyCard(id);
      break;
    case 'flipLoyaltyCard':
      event.preventDefault();
      actionEl.closest('.card-stage')?.classList.toggle('flipped');
      break;
    case 'printLoyaltyCard':
      event.preventDefault();
      printLoyaltyCard();
      break;
    case 'downloadLoyaltyCard':
      event.preventDefault();
      downloadLoyaltyCard();
      break;
    case 'shareLoyaltyCard':
      event.preventDefault();
      shareLoyaltyCard();
      break;
    case 'copyLoyaltyLink':
      event.preventDefault();
      copyLoyaltyLink();
      break;
    case 'savePointsAdjust':
      event.preventDefault();
      savePointsAdjust();
      break;
    case 'regenerateLoyaltyCode':
      event.preventDefault();
      regenerateLoyaltyCode();
      break;
    case 'addPromotion':
      event.preventDefault();
      openPromotionModal();
      break;
    case 'editPromotion':
      event.preventDefault();
      openPromotionModal(id);
      break;
    case 'savePromotion':
      event.preventDefault();
      savePromotion();
      break;
    case 'deletePromotion':
      event.preventDefault();
      deletePromotion(id);
      break;
    case 'refreshOrders':
      event.preventDefault();
      refreshOrders();
      break;
    case 'openOrder':
      event.preventDefault();
      openOrder(id);
      break;
    case 'acceptOrder':
      event.preventDefault();
      acceptOrder(id);
      break;
    case 'completeOrder':
      event.preventDefault();
      completeOrder(id);
      break;
    case 'cancelOrder':
      event.preventDefault();
      cancelOrder(id);
      break;
    case 'rejectOrder':
      event.preventDefault();
      rejectOrder(id);
      break;
    case 'refreshInvoices':
      event.preventDefault();
      reloadData();
      break;
    case 'refreshDebts':
      event.preventDefault();
      refreshDebts();
      break;
    case 'refreshLoyalty':
      event.preventDefault();
      refreshLoyalty();
      break;
    case 'addReward':
      event.preventDefault();
      openRewardModal();
      break;
    case 'editReward':
      event.preventDefault();
      openRewardModal(id);
      break;
    case 'saveReward':
      event.preventDefault();
      saveReward();
      break;
    case 'deleteReward':
      event.preventDefault();
      deleteReward(id);
      break;
    case 'fulfillRedemption':
      event.preventDefault();
      fulfillRedemption(id);
      break;
    case 'cancelRedemption':
      event.preventDefault();
      cancelRedemption(id);
      break;
    case 'remindDebt':
      event.preventDefault();
      sendDebtReminder(id);
      break;
    case 'openFollowup':
      event.preventDefault();
      openFollowup(id);
      break;
    case 'saveFollowup':
      event.preventDefault();
      saveFollowup();
      break;
    case 'completeFollowup':
      event.preventDefault();
      completeFollowup(id);
      break;
    case 'openInvoice':
      event.preventDefault();
      openInvoice(id);
      break;
    case 'editInvoice':
      event.preventDefault();
      closeModal('invoiceModal');
      openEditInvoice(id);
      break;
    case 'editInvoiceAddProduct':
      event.preventDefault();
      editInvoiceAddProduct();
      break;
    case 'editInvoiceInc':
      event.preventDefault();
      editInvoiceInc(Number(actionEl.dataset.index));
      break;
    case 'editInvoiceDec':
      event.preventDefault();
      editInvoiceDec(Number(actionEl.dataset.index));
      break;
    case 'editInvoiceRemove':
      event.preventDefault();
      editInvoiceRemove(Number(actionEl.dataset.index));
      break;
    case 'editInvoiceSave':
      event.preventDefault();
      saveEditInvoice();
      break;
    case 'payDebt':
      event.preventDefault();
      openPayDebt(id);
      break;
    case 'saveDebtPayment':
      event.preventDefault();
      saveDebtPayment();
      break;
    case 'deleteInvoice':
      event.preventDefault();
      deleteInvoice(id);
      break;
    case 'shareInvoice':
      event.preventDefault();
      shareInvoice(id);
      break;
    case 'saveStoreSettings':
      event.preventDefault();
      saveStoreSettings();
      break;
    case 'saveLoyaltySettings':
      event.preventDefault();
      saveLoyaltySettings();
      break;
    case 'installApp':
      event.preventDefault();
      installApp();
      break;
    case 'signOut':
      event.preventDefault();
      signOut();
      break;
    case 'closeModal':
      event.preventDefault();
      closeModal(actionEl.dataset.modal);
      break;
    default:
      break;
  }
}

/* ==========================================================================
   Timers
   ========================================================================== */
function startTimers() {
  stopTimers();
  state.pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && state.online && state.bootstrapped) {
      refreshOrders();
    }
  }, 20000);
  state.outboxTimer = window.setInterval(() => {
    if (state.online && state.session) flushOutbox();
  }, 20000);
}

function stopTimers() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  if (state.outboxTimer) window.clearInterval(state.outboxTimer);
  state.pollTimer = null;
  state.outboxTimer = null;
}

/* ==========================================================================
   Boot
   ========================================================================== */
// Local-only debug hook so the UI can be previewed without a live Supabase project.
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  window.__tosell = {
    state,
    renderAll,
    applyStoreChrome,
    renderCart,
    renderProductsGrid,
    switchTab,
    effectivePrice,
    openModal,
    closeModal,
    openLoyaltyCard,
    renderInventory,
    renderLoyaltyAccounts
  };
}

async function boot() {
  bindEvents();
  setupPwa();
  applySavedTheme();

  if (!configured || !sb) {
    showAuth('أضف رابط Supabase والمفتاح العام في config.js ثم أعد تحميل الصفحة.');
    const button = document.getElementById('loginBtn');
    if (button) button.disabled = true;
    return;
  }

  try {
    const { data } = await sb.auth.getSession();
    if (data?.session) {
      state.session = data.session;
      await startApp();
    } else {
      showAuth();
    }
  } catch (error) {
    showAuth(`تعذر بدء الجلسة: ${error.message || error}`);
  }

  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT') {
      state.session = null;
      state.bootstrapped = false;
      showAuth();
      return;
    }
    if (session) {
      state.session = session;
      if (!state.bootstrapped) startApp();
    }
  });
}

boot();
