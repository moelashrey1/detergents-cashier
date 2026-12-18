/* ═══════════════════════════════════════════════════════════
   app.js | محل المنظفات | v4.0 — طبقة بيانات صارمة
   ─────────────────────────────────────────────────────────
   عقود أساسية:
   • كل كتابة تنتظر tx.oncomplete (لا نجاح عند نجاح طلب منفرد).
   • sanitize = allowlist فقط؛ أي حقل غريب يُحذف.
   • أسعار البيع/التكلفة في الفاتورة من قاعدة البيانات لا العميل.
   • التواريخ المحلية بتوقيت Africa/Cairo.
   • Calc دوال نقية قابلة للاختبار بدون DOM/DB.
   ═══════════════════════════════════════════════════════════ */

const STORE_NAME = 'محل منظفات كايا';
const STORE_SUB  = 'نظام إدارة المبيعات';
const DB_NAME    = 'CleanStoreDB';
const DB_VERSION = 4;
const TIME_ZONE  = 'Africa/Cairo';
const ALL_STORES = ['products', 'sales', 'sale_items', 'expenses', 'purchases', 'returns'];
const UNITS = ['piece', 'weight', 'liter'];

// ── الثيم (localStorage قد يرمي في وضع خاص/حظر) ─────────────
(function applyTheme() {
  let t = 'light';
  try { t = localStorage.getItem('theme') || 'light'; } catch (e) { /* تجاهل */ }
  if (t !== 'dark' && t !== 'light') t = 'light';
  try { document.documentElement.setAttribute('data-theme', t); } catch (e) { /* بيئة اختبار */ }
})();

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('theme', next); } catch (e) { console.warn('تعذر حفظ الثيم', e); }
  const btnText = document.getElementById('themeBtnText');
  if (btnText) btnText.innerText = next === 'dark' ? 'وضع النهار ☀️' : 'وضع الليل 🌙';
  toast(next === 'dark' ? 'تم تفعيل الوضع المظلم 🌙' : 'تم تفعيل الوضع المضيء ☀️');
}

// ══════════════════════════════════════════════════════════
// تواريخ محلية Africa/Cairo
// ══════════════════════════════════════════════════════════
const _cairoFmt = (typeof Intl !== 'undefined')
  ? new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
  : null;

function _cairoParts(date) {
  if (_cairoFmt) {
    const p = {};
    for (const part of _cairoFmt.formatToParts(date)) p[part.type] = part.value;
    return p;
  }
  const pad = n => String(n).padStart(2, '0');
  return {
    year: String(date.getFullYear()), month: pad(date.getMonth() + 1), day: pad(date.getDate()),
    hour: pad(date.getHours()), minute: pad(date.getMinutes()), second: pad(date.getSeconds()),
  };
}

function _toDate(d) {
  if (d instanceof Date) return d;
  if (typeof d === 'number') return new Date(d);
  if (typeof d === 'string') {
    // تاريخ مجرد YYYY-MM-DD يُعامل كما هو (لا إزاحة منطقة زمنية)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d.trim())) return null;
    return new Date(d);
  }
  return new Date();
}

/** YYYY-MM-DD بتوقيت القاهرة. يقبل Date/رقم/نص ISO؛ النص المجرد يرجع كما هو. */
function localDateStr(d) {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.trim())) return d.trim();
  const date = _toDate(d === undefined ? new Date() : d);
  if (!date || isNaN(date.getTime())) throw new Error('تاريخ غير صالح');
  const p = _cairoParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

function todayStr() { return localDateStr(new Date()); }

/** YYYY-MM-DDTHH:mm:ss بتوقيت القاهرة (بدون لاحقة منطقة زمنية). */
function nowLocalISO() {
  const p = _cairoParts(new Date());
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** ISO عالمي كما هو (توافق) — لتواريخ البيع الجديدة استخدم nowLocalISO(). */
function nowISO() { return new Date().toISOString(); }

/** monthRange(2026, 12) => {start:'2026-12-01', end:'2026-12-31'} (شهر 1-12، محلي). */
function monthRange(year, month) {
  const y = Number(year), m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12)
    throw new Error('سنة/شهر غير صالح');
  const pad = n => String(n).padStart(2, '0');
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-${pad(lastDay)}` };
}

/** تحقق صارم: YYYY-MM-DD حقيقي، أو datetime يبدأ به. يرجع جزء التاريخ أو null. */
function validDatePart(s) {
  if (typeof s !== 'string') return null;
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// ══════════════════════════════════════════════════════════
// أدوات نقية: تقريب / هروب HTML / تعقيم allowlist
// ══════════════════════════════════════════════════════════
function round2(n) {
  const v = Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

/** يحوّل أي قيمة لنص مهروب (null/undefined => ''). */
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeUnit(u) {
  const v = String(u === null || u === undefined ? '' : u).trim().toLowerCase();
  if (v === 'packaged' || v === 'unit' || v === 'piece' || v === '') return 'piece';
  if (v === 'weight' || v === 'liter') return v;
  return null; // وحدة غير معروفة
}

function sanitizeTags(tags) {
  let arr = [];
  if (Array.isArray(tags)) arr = tags;
  else if (typeof tags === 'string') arr = tags.split(/[,،]/);
  const seen = new Set(), out = [];
  for (const t of arr) {
    if (t === null || t === undefined || typeof t === 'object') continue;
    const s = String(t).trim().slice(0, 100);
    const key = s.toLowerCase();
    if (s && !seen.has(key)) { seen.add(key); out.push(s); }
    if (out.length >= 50) break;
  }
  return out;
}

// مخططات allowlist فقط — أي حقل خارجها يُحذف نهائياً
const PRODUCT_FIELDS = {
  id: 'id', name: 'string', category: 'string', brand: 'string',
  supplier_main: 'string', barcode: 'string', sku: 'string',
  unit_type: 'unit', unit_label: 'string', volume: 'string',
  pack_type: 'string', storage_location: 'string',
  edit_permission: 'string', status: 'string',
  stock_quantity: 'number', min_stock_level: 'number',
  purchase_price: 'number', selling_price: 'number', weight: 'number',
  is_composite: 'boolean', quick_access: 'boolean',
  is_active: 'boolean', allow_oversell: 'boolean',
  tags: 'tags', created_at: 'string', updated_at: 'string',
};
const EXPENSE_FIELDS = {
  id: 'id', category: 'string', notes: 'string', date: 'string', amount: 'number',
};
const PURCHASE_FIELDS = {
  id: 'id', product_id: 'id', product_name: 'string', quantity: 'number',
  unit_price: 'number', total: 'number', supplier_name: 'string',
  date: 'string', notes: 'string', upd_price: 'boolean',
};
const SALE_FIELDS = {
  id: 'id', invoice_number: 'string', date: 'string',
  total_amount: 'number', discount: 'number', net_amount: 'number',
  final_amount: 'number', // مرادف قديم لـ net_amount (الصفحات الحالية تقرأه)
  total_cost: 'number', total_profit: 'number',
  returned_amount: 'number', returned_profit: 'number',
  status: 'string', customer_name: 'string', payment_method: 'string', notes: 'string',
};
const SALE_ITEM_FIELDS = {
  id: 'id', sale_id: 'id', product_id: 'id', product_name: 'string',
  qty: 'number', unit_type: 'unit', price: 'number', cost: 'number',
  total: 'number', returned_qty: 'number',
};
const RETURN_FIELDS = {
  id: 'id', sale_id: 'id', invoice_number: 'string', date: 'string',
  amount: 'number', profit_adjustment: 'number', reason: 'string', items: 'return_items',
};
const RETURN_ITEM_FIELDS = {
  item_id: 'id', product_id: 'id', product_name: 'string', qty: 'number',
  price: 'number', cost: 'number', amount: 'number', profit_adjustment: 'number',
};

/**
 * تعقيم allowlist: يرجع كائناً جديداً بالحقول المعروفة فقط، بأنواع مضبوطة.
 * القيم الرقمية غير الصالحة تصبح NaN (لا 0) حتى يكشفها التحقق ولا تمر صامتة.
 */
function sanitize(obj, schema) {
  const clean = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return clean;
  for (const [key, type] of Object.entries(schema)) {
    const v = obj[key];
    if (v === undefined || v === null) continue;
    if (type === 'string') clean[key] = String(v).trim().slice(0, 500);
    else if (type === 'number') clean[key] = (v === '' || typeof v === 'boolean') ? NaN : Number(v);
    else if (type === 'id') clean[key] = Number(v);
    else if (type === 'boolean') clean[key] = (v === 'false' || v === '0' || v === 0) ? false : Boolean(v);
    else if (type === 'unit') { const u = normalizeUnit(v); clean[key] = u === null ? String(v) : u; }
    else if (type === 'tags') clean[key] = sanitizeTags(v);
    else if (type === 'return_items') {
      clean[key] = Array.isArray(v) ? v.map(it => sanitize(it, RETURN_ITEM_FIELDS)) : [];
    }
  }
  return clean;
}

function _isPosInt(v) { return Number.isInteger(v) && v > 0; }
function _finite(v) { return typeof v === 'number' && Number.isFinite(v); }

// ══════════════════════════════════════════════════════════
// Calc — حسابات نقية قابلة للاختبار
// ══════════════════════════════════════════════════════════
const Calc = {
  /** خصم مقيد بين 0 والإجمالي، مقرب لقرشين. */
  clampDiscount(total, discount) {
    const t = _finite(Number(total)) ? Math.max(0, Number(total)) : 0;
    const d = _finite(Number(discount)) ? Number(discount) : 0;
    return round2(Math.min(Math.max(d, 0), t));
  },
  /**
   * items: [{price, cost, qty}] =>
   * {total_amount, discount, net_amount, total_cost, total_profit=net-cost} — الكل مقرب 2.
   */
  saleTotals(items, discount) {
    let total = 0, cost = 0;
    for (const it of (items || [])) {
      const qty = Number(it && it.qty) || 0;
      total += (Number(it && it.price) || 0) * qty;
      cost  += (Number(it && it.cost) || 0) * qty;
    }
    const total_amount = round2(total);
    const total_cost = round2(cost);
    const disc = Calc.clampDiscount(total_amount, discount);
    const net_amount = round2(total_amount - disc);
    return {
      total_amount, discount: disc, net_amount, total_cost,
      total_profit: round2(net_amount - total_cost),
    };
  },
  /**
   * تحقق كمية حسب الوحدة والمخزون. يرجع الكمية المضبوطة أو يرمي Error.
   * piece: صحيح موجب. weight/liter: حد أدنى 0.01 وبدقة 0.01.
   * allow_oversell يسمح بتجاوز المخزون لأي وحدة، وإلا التجاوز مرفوض.
   */
  validateQty(product, qty) {
    const unit = normalizeUnit(product && product.unit_type) || 'piece';
    const q = Calc._qtyFormat(unit, qty);
    const stock = Number(product && product.stock_quantity) || 0;
    if (q > stock + 1e-9 && !(product && product.allow_oversell))
      throw new Error(`الكمية (${q}) أكبر من المخزون المتاح (${stock})`);
    return q;
  },
  /** شكل الكمية فقط بدون مخزون (للمشتريات والمرتجعات). */
  _qtyFormat(unit, qty) {
    const q = Number(qty);
    if (!_finite(q) || q <= 0) throw new Error('الكمية يجب أن تكون أكبر من صفر');
    if (unit === 'piece') {
      if (!Number.isInteger(q)) throw new Error('كمية القطعة يجب أن تكون عدداً صحيحاً');
      return q;
    }
    if (q < 0.01) throw new Error('أقل كمية للوزن/اللتر هي 0.01');
    if (Math.abs(q * 100 - Math.round(q * 100)) > 1e-6)
      throw new Error('كمية الوزن/اللتر بدقة 0.01 كحد أقصى');
    return round2(q);
  },
};
// أسماء مباشرة للاختبار/الاستخدام المختصر
const clampDiscount = Calc.clampDiscount;
const saleTotals = Calc.saleTotals;
const validateQty = Calc.validateQty;

// ══════════════════════════════════════════════════════════
// Categories — افتراضية موحدة + محفوظة في localStorage 'categories'
// ══════════════════════════════════════════════════════════
const DEFAULT_CATEGORIES = [
  'كلور ومبيضات', 'صابون سائل', 'ديتول ومعقمات', 'منظفات أرضيات',
  'مساحيق غسيل', 'أدوات نظافة', 'أكياس وأدوات مائدة', 'عطور ومزيلات عرق',
  'شامبو وبلسم', 'كريمات وعناية', 'منتجات أطفال', 'حفاضات',
  'مناديل ومطبخ', 'إسفنج وليفة', 'معقمات يدين', 'مبيدات حشرات', 'متنوعات',
];

const Categories = {
  _stored() {
    try {
      const raw = localStorage.getItem('categories');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  },
  /** الافتراضية + المحفوظة، بدون تكرار (تجاهل حالة/مسافات). */
  get() {
    const seen = new Set(), out = [];
    for (const c of [...DEFAULT_CATEGORIES, ...this._stored()]) {
      if (typeof c !== 'string') continue;
      const s = c.trim().slice(0, 100);
      const key = s.toLowerCase().replace(/\s+/g, ' ');
      if (s && !seen.has(key)) { seen.add(key); out.push(s); }
    }
    return out;
  },
  /** يضيف قسماً جديداً للمحفوظة ويرجع القائمة الكاملة. الموجود لا يتكرر. */
  add(name) {
    const s = String(name === null || name === undefined ? '' : name).trim().slice(0, 100);
    if (!s) throw new Error('اسم القسم مطلوب');
    const key = s.toLowerCase().replace(/\s+/g, ' ');
    if (this.get().some(c => c.toLowerCase().replace(/\s+/g, ' ') === key)) return this.get();
    const stored = this._stored().filter(c => typeof c === 'string');
    stored.push(s);
    try { localStorage.setItem('categories', JSON.stringify(stored)); }
    catch (e) { console.warn('تعذر حفظ القسم', e); throw new Error('تعذر حفظ القسم محلياً'); }
    return this.get();
  },
};

// ══════════════════════════════════════════════════════════
// DB — Singleton، ترقية v4، كل كتابة تنتظر tx.oncomplete
// ══════════════════════════════════════════════════════════
const DB = (() => {
  let _conn = null;
  let _connecting = null;

  function connect() {
    if (_conn) return Promise.resolve(_conn);
    if (_connecting) return _connecting;
    _connecting = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        const tx = e.target.transaction;
        for (const s of ALL_STORES) {
          if (!db.objectStoreNames.contains(s))
            db.createObjectStore(s, { keyPath: 'id', autoIncrement: true });
        }
        // فهارس غير فريدة عمداً: بيانات قديمة مكررة لا تكسر الترقية
        const idx = (store, name, keyPath) => {
          const st = tx.objectStore(store);
          if (!st.indexNames.contains(name)) st.createIndex(name, keyPath, { unique: false });
        };
        idx('sales', 'by_date', 'date');
        idx('sales', 'by_invoice_number', 'invoice_number');
        idx('sale_items', 'by_sale', 'sale_id');
        idx('expenses', 'by_date', 'date');
        idx('purchases', 'by_date', 'date');
        idx('returns', 'by_date', 'date');
        idx('returns', 'by_sale', 'sale_id');
      };
      req.onsuccess = e => {
        _conn = e.target.result;
        _conn.onclose = () => { _conn = null; _connecting = null; };
        _conn.onversionchange = () => { try { _conn.close(); } catch (err) { /* تجاهل */ } _conn = null; };
        _connecting = null;
        resolve(_conn);
      };
      req.onerror = e => {
        _connecting = null;
        reject(new Error('فشل فتح قاعدة البيانات: ' + (e.target.error && e.target.error.message)));
      };
      req.onblocked = () => console.warn('فتح قاعدة البيانات محظور: أغلق تبويبات النظام الأخرى');
    });
    return _connecting;
  }

  function reqP(req) {
    return new Promise((res, rej) => {
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error || new Error('خطأ في قاعدة البيانات'));
    });
  }

  /**
   * معاملة ذرية: fn(tx) تنفذ طلبات متزامنة الربط، والنجاح لا يرجع
   * إلا بعد tx.oncomplete. أي خطأ => abort ورفض.
   */
  async function runTx(stores, mode, fn) {
    const db = await connect();
    const tx = db.transaction(stores, mode);
    const done = new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error || new Error('فشلت المعاملة'));
      tx.onabort = () => rej(tx.error || new Error('أُلغيت المعاملة'));
    });
    done.catch(() => {}); // الرفض يُعالج أسفل؛ منع unhandled قبل الوصول إليه
    try {
      const result = await fn(tx);
      await done;
      return result;
    } catch (e) {
      try { tx.abort(); } catch (err) { /* منتهية أصلاً */ }
      await done.catch(() => {});
      throw e;
    }
  }

  const read = (store, makeReq) =>
    runTx([store], 'readonly', tx => reqP(makeReq(tx.objectStore(store))));
  const write = (store, makeReq) =>
    runTx([store], 'readwrite', tx => reqP(makeReq(tx.objectStore(store))));

  return {
    connect, runTx, reqP,
    getAll: store => read(store, st => st.getAll()),
    get: (store, id) => read(store, st => st.get(id)),
    add: (store, obj) => write(store, st => st.add(obj)),
    put: (store, obj) => write(store, st => st.put(obj)),
    del: (store, id) => write(store, st => st.delete(id)),
    clr: store => write(store, st => st.clear()),
    cnt: store => read(store, st => st.count()),
    /** استعلام بفهرس: indexGetAll('sales','by_date', IDBKeyRange...) */
    indexGetAll: (store, index, range) =>
      read(store, st => st.index(index).getAll(range)),
  };
})();

// توافق: الصفحات الحالية تستخدم openDB() فقط (تم التحقق بالبحث).
// دوال _tx/_getAll/... القديمة حُذفت لأنها غير مستخدمة وكانت تتجاوز التحقق والكاش.
function openDB() { return DB.connect(); }

// ══════════════════════════════════════════════════════════
// Cache — نسخ عميقة دخولاً وخروجاً (لا تسرب مراجع)
// ══════════════════════════════════════════════════════════
function _deepCopy(v) {
  if (v === null || typeof v !== 'object') return v;
  if (typeof structuredClone === 'function') return structuredClone(v);
  return JSON.parse(JSON.stringify(v));
}

const Cache = (() => {
  const _store = {};
  const TTL = 30_000;
  return {
    set(key, data) { _store[key] = { data: _deepCopy(data), ts: Date.now() }; },
    get(key) {
      const entry = _store[key];
      if (!entry) return null;
      if (Date.now() - entry.ts > TTL) { delete _store[key]; return null; }
      return _deepCopy(entry.data);
    },
    invalidate(...keys) { keys.forEach(k => delete _store[k]); },
    invalidateAll() { Object.keys(_store).forEach(k => delete _store[k]); },
  };
})();

// نطاق فهرس by_date ليوم واحد (يشمل datetime في نفس اليوم) أو مدى أيام
function _dateRange(start, end) {
  return IDBKeyRange.bound(start, (end || start) + '\uffff');
}

// ══════════════════════════════════════════════════════════
// Products — تحقق كامل في طبقة البيانات
// المرفوض: أسعار سالبة، بيع صفر أو أقل من الشراء، مخزون سالب، اسم/قسم فارغ، اسم مكرر.
// ══════════════════════════════════════════════════════════
function _normName(n) { return String(n || '').trim().replace(/\s+/g, ' ').toLowerCase(); }

function _validateProduct(p) {
  if (!p.name) throw new Error('اسم المنتج مطلوب');
  if (!p.category) throw new Error('قسم المنتج مطلوب');
  if (!UNITS.includes(p.unit_type)) throw new Error('وحدة المنتج غير صالحة');
  if (!_finite(p.selling_price) || p.selling_price <= 0)
    throw new Error('سعر البيع يجب أن يكون أكبر من صفر');
  if (!_finite(p.purchase_price) || p.purchase_price < 0)
    throw new Error('سعر الشراء لا يمكن أن يكون سالباً');
  if (p.selling_price < p.purchase_price)
    throw new Error('سعر البيع لا يمكن أن يكون أقل من سعر الشراء');
  if (!_finite(p.stock_quantity) || p.stock_quantity < 0)
    throw new Error('المخزون لا يمكن أن يكون سالباً');
  if (!_finite(p.min_stock_level) || p.min_stock_level < 0)
    throw new Error('حد الأمان لا يمكن أن يكون سالباً');
  if (p.weight !== undefined && (!_finite(p.weight) || p.weight < 0))
    throw new Error('الوزن لا يمكن أن يكون سالباً');
  p.selling_price = round2(p.selling_price);
  p.purchase_price = round2(p.purchase_price);
  p.stock_quantity = round2(p.stock_quantity);
  p.min_stock_level = round2(p.min_stock_level);
  return p;
}

function _productDefaults(p) {
  if (p.unit_type === undefined) p.unit_type = 'piece';
  if (p.stock_quantity === undefined) p.stock_quantity = 0;
  if (p.min_stock_level === undefined) p.min_stock_level = 0;
  if (p.purchase_price === undefined) p.purchase_price = 0;
  if (p.is_active === undefined) p.is_active = true;
  if (p.allow_oversell === undefined) p.allow_oversell = false;
  if (p.tags === undefined) p.tags = [];
  return p;
}

const Products = {
  async getAll() {
    const cached = Cache.get('products');
    if (cached) return cached;
    const data = await DB.getAll('products');
    Cache.set('products', data);
    return _deepCopy(data);
  },
  async getById(id) {
    const p = await DB.get('products', Number(id));
    return p ? _deepCopy(p) : p;
  },
  async add(obj) {
    const p = _validateProduct(_productDefaults(sanitize(obj, PRODUCT_FIELDS)));
    delete p.id; // الإضافة تولّد id جديداً دائماً
    if (!p.created_at) p.created_at = nowLocalISO();
    p.updated_at = nowLocalISO();
    const id = await DB.runTx(['products'], 'readwrite', async tx => {
      const st = tx.objectStore('products');
      const all = await DB.reqP(st.getAll());
      if (all.some(x => _normName(x.name) === _normName(p.name)))
        throw new Error(`يوجد منتج بنفس الاسم: ${p.name}`);
      return DB.reqP(st.add(p));
    });
    Cache.invalidate('products');
    return id;
  },
  /** تحديث منتج موجود فقط؛ غير الموجود يرمي خطأ ولا يُنشأ. يقبل تحديثاً جزئياً. */
  async update(obj) {
    const clean = sanitize(obj, PRODUCT_FIELDS);
    if (!_isPosInt(clean.id)) throw new Error('رقم المنتج مطلوب للتحديث');
    const updated = await DB.runTx(['products'], 'readwrite', async tx => {
      const st = tx.objectStore('products');
      const existing = await DB.reqP(st.get(clean.id));
      if (!existing) throw new Error('المنتج غير موجود');
      const merged = _validateProduct(_productDefaults({ ...sanitize(existing, PRODUCT_FIELDS), ...clean }));
      merged.id = clean.id;
      merged.created_at = existing.created_at || merged.created_at || nowLocalISO();
      merged.updated_at = nowLocalISO();
      const all = await DB.reqP(st.getAll());
      if (all.some(x => x.id !== clean.id && _normName(x.name) === _normName(merged.name)))
        throw new Error(`يوجد منتج آخر بنفس الاسم: ${merged.name}`);
      await DB.reqP(st.put(merged));
      return merged;
    });
    Cache.invalidate('products');
    return _deepCopy(updated);
  },
  async delete(id) {
    await DB.del('products', Number(id));
    Cache.invalidate('products');
  },
  /** منخفض المخزون، مستبعداً غير النشط. */
  async getLow() {
    const list = await this.getAll();
    return list.filter(p => p.is_active !== false &&
      (Number(p.stock_quantity) || 0) <= (Number(p.min_stock_level) || 0));
  },
};

// ══════════════════════════════════════════════════════════
// Sales — بيع ذري بأسعار قاعدة البيانات + مرتجعات جزئية/كلية
// ══════════════════════════════════════════════════════════
const Sales = {
  async getAll() {
    const cached = Cache.get('sales');
    if (cached) return cached;
    const data = await DB.getAll('sales');
    Cache.set('sales', data);
    return _deepCopy(data);
  },
  async getById(id) {
    const s = await DB.get('sales', Number(id));
    return s ? _deepCopy(s) : s;
  },
  /** بفهرس by_date (لا getAll+filter). */
  async byDate(dateStr) {
    const day = validDatePart(String(dateStr || ''));
    if (!day) throw new Error('تاريخ غير صالح');
    return DB.indexGetAll('sales', 'by_date', _dateRange(day));
  },
  async byRange(start, end) {
    const s = validDatePart(String(start || '')), e = validDatePart(String(end || ''));
    if (!s || !e || s > e) throw new Error('مدى تاريخ غير صالح');
    return DB.indexGetAll('sales', 'by_date', _dateRange(s, e));
  },
  /** الرقم المتوقع التالي لليوم (عرض فقط؛ الحجز الفعلي داخل Sales.add). */
  async genNum() {
    const today = todayStr();
    const prefix = 'INV-' + today.replace(/-/g, '') + '-';
    const rows = await DB.indexGetAll('sales', 'by_invoice_number',
      IDBKeyRange.bound(prefix, prefix + '\uffff'));
    return prefix + String(_nextInvoiceSeq(rows, prefix)).padStart(3, '0');
  },

  /**
   * Sales.add(saleObj, items) — معاملة واحدة:
   * منتج موجود ونشط، السعر/التكلفة من قاعدة البيانات (تجاهل أسعار العميل)،
   * تحقق كمية/oversell، خصم مقيد، حسابات Calc، رقم INV-YYYYMMDD-NNN
   * متسلسل فريد يتحقق داخل المعاملة، خصم مخزون.
   * saleObj: {date?, discount?, customer_name?, payment_method?, notes?}
   * items: [{product_id, qty}] (بقية الحقول تُبنى من قاعدة البيانات)
   * يرجع {id, invoice_number, total_amount, discount, net_amount, total_profit}
   */
  async add(saleObj, items) {
    if (!Array.isArray(items) || !items.length) throw new Error('الفاتورة بدون بنود');
    const input = sanitize(saleObj || {}, SALE_FIELDS);
    const date = input.date && validDatePart(input.date) ? input.date.trim() : nowLocalISO();
    const day = validDatePart(date);
    const prefix = 'INV-' + day.replace(/-/g, '') + '-';

    // دمج بنود نفس المنتج حتى يُفحص المخزون على الإجمالي
    const mergedQty = new Map();
    for (const it of items) {
      const pid = Number(it && it.product_id);
      if (!_isPosInt(pid)) throw new Error('بند بيع بدون منتج صالح');
      mergedQty.set(pid, (mergedQty.get(pid) || 0) + Number(it.qty));
    }

    const result = await DB.runTx(['sales', 'sale_items', 'products'], 'readwrite', async tx => {
      const pStore = tx.objectStore('products');
      const sStore = tx.objectStore('sales');
      const siStore = tx.objectStore('sale_items');

      const lines = [];
      for (const [pid, qty] of mergedQty) {
        const prod = await DB.reqP(pStore.get(pid));
        if (!prod) throw new Error('منتج غير موجود في الفاتورة');
        if (prod.is_active === false) throw new Error(`المنتج غير نشط: ${prod.name}`);
        const q = Calc.validateQty(prod, qty);
        lines.push({
          prod, qty: q,
          price: round2(Number(prod.selling_price) || 0),
          cost: round2(Number(prod.purchase_price) || 0),
        });
      }
      if (lines.some(l => l.price <= 0)) throw new Error('سعر بيع غير صالح في قاعدة البيانات');

      const totals = Calc.saleTotals(lines, input.discount || 0);

      // رقم متسلسل فريد: فحص داخل نفس المعاملة
      const sameDay = await DB.reqP(
        sStore.index('by_invoice_number').getAll(IDBKeyRange.bound(prefix, prefix + '\uffff')));
      const taken = new Set(sameDay.map(s => s.invoice_number));
      let seq = _nextInvoiceSeq(sameDay, prefix);
      let invoice_number = prefix + String(seq).padStart(3, '0');
      while (taken.has(invoice_number)) {
        seq += 1;
        invoice_number = prefix + String(seq).padStart(3, '0');
      }

      const sale = sanitize({
        invoice_number, date,
        total_amount: totals.total_amount, discount: totals.discount,
        net_amount: totals.net_amount, final_amount: totals.net_amount,
        total_cost: totals.total_cost, total_profit: totals.total_profit,
        returned_amount: 0, returned_profit: 0, status: 'completed',
        customer_name: input.customer_name, payment_method: input.payment_method,
        notes: input.notes,
      }, SALE_FIELDS);

      const saleId = await DB.reqP(sStore.add(sale));
      for (const l of lines) {
        await DB.reqP(siStore.add(sanitize({
          sale_id: saleId, product_id: l.prod.id, product_name: l.prod.name,
          qty: l.qty, unit_type: normalizeUnit(l.prod.unit_type) || 'piece',
          price: l.price, cost: l.cost,
          total: round2(l.price * l.qty), returned_qty: 0,
        }, SALE_ITEM_FIELDS)));
        const updated = { ...l.prod, stock_quantity: round2((Number(l.prod.stock_quantity) || 0) - l.qty) };
        await DB.reqP(pStore.put(sanitize(updated, PRODUCT_FIELDS)));
      }
      return {
        id: saleId, invoice_number,
        total_amount: totals.total_amount, discount: totals.discount,
        net_amount: totals.net_amount, total_profit: totals.total_profit,
      };
    });
    Cache.invalidate('sales', 'products');
    return result;
  },

  /**
   * حذف صلب موثق: يعيد للمخزون الكمية غير المرتجعة فقط، ويحذف
   * البنود والمرتجعات والفاتورة في معاملة واحدة. للمرتجع استخدم returnItems.
   */
  async delete(saleId) {
    const id = Number(saleId);
    if (!_isPosInt(id)) throw new Error('رقم فاتورة غير صالح');
    await DB.runTx(['sales', 'sale_items', 'products', 'returns'], 'readwrite', async tx => {
      const sStore = tx.objectStore('sales');
      const siStore = tx.objectStore('sale_items');
      const pStore = tx.objectStore('products');
      const rStore = tx.objectStore('returns');
      const sale = await DB.reqP(sStore.get(id));
      if (!sale) throw new Error('الفاتورة غير موجودة');
      const items = await DB.reqP(siStore.index('by_sale').getAll(IDBKeyRange.only(id)));
      for (const item of items) {
        const remaining = round2((Number(item.qty) || 0) - (Number(item.returned_qty) || 0));
        if (remaining > 0) {
          const prod = await DB.reqP(pStore.get(item.product_id));
          if (prod) {
            prod.stock_quantity = round2((Number(prod.stock_quantity) || 0) + remaining);
            await DB.reqP(pStore.put(sanitize(prod, PRODUCT_FIELDS)));
          }
        }
        await DB.reqP(siStore.delete(item.id));
      }
      const rets = await DB.reqP(rStore.index('by_sale').getAll(IDBKeyRange.only(id)));
      for (const r of rets) await DB.reqP(rStore.delete(r.id));
      await DB.reqP(sStore.delete(id));
    });
    Cache.invalidate('sales', 'products');
  },

  /**
   * مرتجع جزئي/كلي: Sales.returnItems(saleId, [{item_id, qty}], reason)
   * • لا يتجاوز الكمية المتبقية (qty - returned_qty) لكل بند.
   * • يعيد المخزون إن وجد المنتج، وينشئ سجل returns، ويحدّث الفاتورة:
   *   returned_amount / returned_profit / status.
   * • مبلغ المرتجع بنسبة net/total (الخصم موزع)، وreturned_profit يشمل
   *   نسبة الخصم: الربح الفعلي = total_profit - returned_profit.
   * يرجع سجل المرتجع {id, sale_id, invoice_number, items, amount,
   *                    profit_adjustment, reason, date}.
   */
  async returnItems(saleId, lines, reason) {
    const id = Number(saleId);
    if (!_isPosInt(id)) throw new Error('رقم فاتورة غير صالح');
    if (!Array.isArray(lines) || !lines.length) throw new Error('لا بنود للمرتجع');
    const merged = new Map();
    for (const l of lines) {
      const itemId = Number(l && l.item_id);
      if (!_isPosInt(itemId)) throw new Error('بند مرتجع غير صالح');
      merged.set(itemId, (merged.get(itemId) || 0) + Number(l.qty));
    }

    const record = await DB.runTx(
      ['sales', 'sale_items', 'products', 'returns'], 'readwrite', async tx => {
        const sStore = tx.objectStore('sales');
        const siStore = tx.objectStore('sale_items');
        const pStore = tx.objectStore('products');
        const rStore = tx.objectStore('returns');

        const sale = await DB.reqP(sStore.get(id));
        if (!sale) throw new Error('الفاتورة غير موجودة');
        const items = await DB.reqP(siStore.index('by_sale').getAll(IDBKeyRange.only(id)));
        const byId = new Map(items.map(it => [it.id, it]));

        const total = Number(sale.total_amount) || 0;
        const net = _finite(Number(sale.net_amount)) ? Number(sale.net_amount)
          : _finite(Number(sale.final_amount)) ? Number(sale.final_amount)
          : round2(total - (Number(sale.discount) || 0));
        const ratio = total > 0 ? net / total : 1;

        const detail = [];
        let amount = 0, profitAdj = 0;
        for (const [itemId, qty] of merged) {
          const item = byId.get(itemId);
          if (!item) throw new Error('بند لا ينتمي لهذه الفاتورة');
          const unit = normalizeUnit(item.unit_type) || 'piece';
          const q = Calc._qtyFormat(unit, qty);
          const remaining = round2((Number(item.qty) || 0) - (Number(item.returned_qty) || 0));
          if (q > remaining + 1e-9)
            throw new Error(`كمية المرتجع أكبر من المتبقي (${remaining}) لـ ${item.product_name || ''}`);
          const lineAmount = round2((Number(item.price) || 0) * q * ratio);
          const lineProfit = round2(lineAmount - (Number(item.cost) || 0) * q);
          amount = round2(amount + lineAmount);
          profitAdj = round2(profitAdj + lineProfit);
          detail.push({ item, qty: q, amount: lineAmount, profit_adjustment: lineProfit });
        }

        // تطبيق: بنود + مخزون
        for (const d of detail) {
          d.item.returned_qty = round2((Number(d.item.returned_qty) || 0) + d.qty);
          await DB.reqP(siStore.put(sanitize(d.item, SALE_ITEM_FIELDS)));
          const prod = await DB.reqP(pStore.get(d.item.product_id));
          if (prod) {
            prod.stock_quantity = round2((Number(prod.stock_quantity) || 0) + d.qty);
            await DB.reqP(pStore.put(sanitize(prod, PRODUCT_FIELDS)));
          }
        }

        const rec = sanitize({
          sale_id: id, invoice_number: sale.invoice_number,
          items: detail.map(d => ({
            item_id: d.item.id, product_id: d.item.product_id,
            product_name: d.item.product_name, qty: d.qty,
            price: d.item.price, cost: d.item.cost,
            amount: d.amount, profit_adjustment: d.profit_adjustment,
          })),
          amount, profit_adjustment: profitAdj,
          reason: String(reason || '').trim().slice(0, 500),
          date: nowLocalISO(),
        }, RETURN_FIELDS);
        rec.id = await DB.reqP(rStore.add(rec));

        const allReturned = items.every(it =>
          round2((Number(it.qty) || 0) - (Number(it.returned_qty) || 0)) <= 0);
        const anyReturned = items.some(it => (Number(it.returned_qty) || 0) > 0);
        sale.returned_amount = round2((Number(sale.returned_amount) || 0) + amount);
        sale.returned_profit = round2((Number(sale.returned_profit) || 0) + profitAdj);
        sale.status = allReturned ? 'returned' : anyReturned ? 'partially_returned' : 'completed';
        await DB.reqP(sStore.put(sanitize(sale, SALE_FIELDS)));
        return rec;
      });
    Cache.invalidate('sales', 'products');
    return _deepCopy(record);
  },
};

function _nextInvoiceSeq(rows, prefix) {
  let max = 0;
  for (const r of rows || []) {
    const inv = String((r && r.invoice_number) || '');
    if (!inv.startsWith(prefix)) continue;
    const suffix = inv.slice(prefix.length);
    if (/^\d+$/.test(suffix)) max = Math.max(max, parseInt(suffix, 10));
  }
  return max + 1;
}

const SaleItems = {
  async bySale(saleId) {
    return DB.indexGetAll('sale_items', 'by_sale', IDBKeyRange.only(Number(saleId)));
  },
  async bySaleIds(ids) {
    if (!Array.isArray(ids) || !ids.length) return [];
    return DB.runTx(['sale_items'], 'readonly', async tx => {
      const idx = tx.objectStore('sale_items').index('by_sale');
      const out = [];
      for (const id of [...new Set(ids.map(Number))]) {
        out.push(...await DB.reqP(idx.getAll(IDBKeyRange.only(id))));
      }
      return out;
    });
  },
};

const Returns = {
  async getAll() { return DB.getAll('returns'); },
  async bySale(saleId) {
    return DB.indexGetAll('returns', 'by_sale', IDBKeyRange.only(Number(saleId)));
  },
  async byDate(dateStr) {
    const day = validDatePart(String(dateStr || ''));
    if (!day) throw new Error('تاريخ غير صالح');
    return DB.indexGetAll('returns', 'by_date', _dateRange(day));
  },
};

// ══════════════════════════════════════════════════════════
// Expenses / Purchases — تحقق + معاملات ذرية
// ══════════════════════════════════════════════════════════
function _requireDate(value, label) {
  const day = validDatePart(typeof value === 'string' ? value.trim() : '');
  if (!day) throw new Error(`${label || 'التاريخ'} إلزامي ويجب أن يكون صالحاً`);
  return day; // تطبيع YYYY-MM-DD
}

const Expenses = {
  async getAll() {
    const cached = Cache.get('expenses');
    if (cached) return cached;
    const data = await DB.getAll('expenses');
    Cache.set('expenses', data);
    return _deepCopy(data);
  },
  async byDate(dateStr) {
    return DB.indexGetAll('expenses', 'by_date', _dateRange(_requireDate(dateStr)));
  },
  async byRange(start, end) {
    const s = _requireDate(start, 'تاريخ البداية'), e = _requireDate(end, 'تاريخ النهاية');
    if (s > e) throw new Error('مدى تاريخ غير صالح');
    return DB.indexGetAll('expenses', 'by_date', _dateRange(s, e));
  },
  /** {category, amount>0, date إلزامي صالح, notes?} => id */
  async add(obj) {
    const e = sanitize(obj, EXPENSE_FIELDS);
    delete e.id;
    if (!e.category) throw new Error('بند المصروف مطلوب');
    if (!_finite(e.amount) || e.amount <= 0) throw new Error('مبلغ المصروف يجب أن يكون أكبر من صفر');
    e.amount = round2(e.amount);
    e.date = _requireDate(e.date, 'تاريخ المصروف');
    const id = await DB.add('expenses', e);
    Cache.invalidate('expenses');
    return id;
  },
  async delete(id) {
    await DB.del('expenses', Number(id));
    Cache.invalidate('expenses');
  },
};

const Purchases = {
  async getAll() { return DB.getAll('purchases'); },
  async byRange(start, end) {
    const s = _requireDate(start, 'تاريخ البداية'), e = _requireDate(end, 'تاريخ النهاية');
    if (s > e) throw new Error('مدى تاريخ غير صالح');
    return DB.indexGetAll('purchases', 'by_date', _dateRange(s, e));
  },
  /**
   * {product_id, quantity, unit_price>=0, date إلزامي, supplier_name?,
   *  upd_price?, notes?} — منتج موجود، كمية حسب وحدته، معاملة ذرية.
   * سعر وارد صفر لا يحدّث سعر شراء المنتج أبداً (حتى مع upd_price).
   * يرجع id الوارد.
   */
  async add(obj) {
    const p = sanitize(obj, PURCHASE_FIELDS);
    delete p.id;
    if (!_isPosInt(p.product_id)) throw new Error('اختر منتجاً للوارد');
    if (!_finite(p.unit_price) || p.unit_price < 0)
      throw new Error('سعر الوحدة لا يمكن أن يكون سالباً');
    p.unit_price = round2(p.unit_price);
    p.date = _requireDate(p.date, 'تاريخ الوارد');
    const id = await DB.runTx(['purchases', 'products'], 'readwrite', async tx => {
      const prodStore = tx.objectStore('products');
      const prod = await DB.reqP(prodStore.get(p.product_id));
      if (!prod) throw new Error('المنتج غير موجود');
      const unit = normalizeUnit(prod.unit_type) || 'piece';
      p.quantity = Calc._qtyFormat(unit, p.quantity);
      p.product_name = prod.name;
      p.total = round2(p.quantity * p.unit_price);
      const purId = await DB.reqP(tx.objectStore('purchases').add(p));
      prod.stock_quantity = round2((Number(prod.stock_quantity) || 0) + p.quantity);
      if (p.upd_price && p.unit_price > 0) prod.purchase_price = p.unit_price;
      prod.updated_at = nowLocalISO();
      await DB.reqP(prodStore.put(sanitize(prod, PRODUCT_FIELDS)));
      return purId;
    });
    Cache.invalidate('products');
    return id;
  },
  /** حذف وارد: خصم كميته من المخزون ذرياً (قد يصبح المخزون سالباً إن بيع منه). */
  async delete(id) {
    const pid = Number(id);
    if (!_isPosInt(pid)) throw new Error('رقم وارد غير صالح');
    await DB.runTx(['purchases', 'products'], 'readwrite', async tx => {
      const purStore = tx.objectStore('purchases');
      const prodStore = tx.objectStore('products');
      const pur = await DB.reqP(purStore.get(pid));
      if (!pur) throw new Error('الوارد غير موجود');
      const prod = await DB.reqP(prodStore.get(pur.product_id));
      if (prod) {
        prod.stock_quantity = round2((Number(prod.stock_quantity) || 0) - (Number(pur.quantity) || 0));
        await DB.reqP(prodStore.put(sanitize(prod, PRODUCT_FIELDS)));
      }
      await DB.reqP(purStore.delete(pid));
    });
    Cache.invalidate('products');
  },
};

// ══════════════════════════════════════════════════════════
// DataAdmin — حذف جماعي متسق (التصدير الإجباري قبله مسؤولية الواجهة)
// ══════════════════════════════════════════════════════════
const DataAdmin = {
  /** مسح مبيعات+بنود+مرتجعات مع إعادة الكمية غير المرتجعة للمخزون، معاملة واحدة. */
  async clearSales() {
    const counts = await DB.runTx(
      ['sales', 'sale_items', 'returns', 'products'], 'readwrite', async tx => {
        const items = await DB.reqP(tx.objectStore('sale_items').getAll());
        const restore = new Map();
        for (const it of items) {
          const remaining = round2((Number(it.qty) || 0) - (Number(it.returned_qty) || 0));
          if (remaining > 0 && _isPosInt(Number(it.product_id)))
            restore.set(it.product_id, round2((restore.get(it.product_id) || 0) + remaining));
        }
        const pStore = tx.objectStore('products');
        for (const [pid, qty] of restore) {
          const prod = await DB.reqP(pStore.get(pid));
          if (prod) {
            prod.stock_quantity = round2((Number(prod.stock_quantity) || 0) + qty);
            await DB.reqP(pStore.put(sanitize(prod, PRODUCT_FIELDS)));
          }
        }
        const n = {
          sales: await DB.reqP(tx.objectStore('sales').count()),
          sale_items: items.length,
          returns: await DB.reqP(tx.objectStore('returns').count()),
        };
        await DB.reqP(tx.objectStore('sale_items').clear());
        await DB.reqP(tx.objectStore('returns').clear());
        await DB.reqP(tx.objectStore('sales').clear());
        return n;
      });
    Cache.invalidateAll();
    return counts;
  },
  /** مسح المنتجات فقط (المبيعات/الواردات التاريخية تبقى كما هي). */
  async clearProducts() {
    const n = await DB.cnt('products');
    await DB.clr('products');
    Cache.invalidateAll();
    return { products: n };
  },
  /** تهيئة كاملة: كل المخازن الستة في معاملة واحدة. */
  async clearAll() {
    const counts = await DB.runTx(ALL_STORES, 'readwrite', async tx => {
      const n = {};
      for (const s of ALL_STORES) {
        n[s] = await DB.reqP(tx.objectStore(s).count());
        await DB.reqP(tx.objectStore(s).clear());
      }
      return n;
    });
    Cache.invalidateAll();
    return counts;
  },
};

// ══════════════════════════════════════════════════════════
// Backup — validateBackup نقية، تصدير v3، استيراد ذري
// ══════════════════════════════════════════════════════════
const BACKUP_SCHEMAS = {
  products: PRODUCT_FIELDS, sales: SALE_FIELDS, sale_items: SALE_ITEM_FIELDS,
  expenses: EXPENSE_FIELDS, purchases: PURCHASE_FIELDS, returns: RETURN_FIELDS,
};

/**
 * نقية: ترجع بيانات معقمة allowlist أو ترمي Error.
 * المخازن الخمسة الأساسية مصفوفات مطلوبة؛ returns اختيارية (نسخ قديمة).
 * كل سجل كائن بـ id رقمي صحيح موجب فريد داخل مخزنه، وحقول أساسية صالحة.
 * أرقام فواتير مكررة مسموحة (بيانات قديمة) — الفهرس غير فريد عمداً.
 */
function validateBackup(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('ملف غير صالح: ليس كائن نسخة احتياطية');
  if (data.version !== undefined && Number(data.version) > 3)
    throw new Error('إصدار الملف أحدث من النظام الحالي');
  const required = ['products', 'sales', 'sale_items', 'expenses', 'purchases'];
  for (const s of required)
    if (!Array.isArray(data[s])) throw new Error(`ملف غير صالح: مخزن ${s} مفقود أو ليس مصفوفة`);
  if (data.returns !== undefined && !Array.isArray(data.returns))
    throw new Error('ملف غير صالح: مخزن returns ليس مصفوفة');

  const out = { version: 3 };
  if (typeof data.exported_at === 'string') out.exported_at = data.exported_at.slice(0, 64);

  for (const store of ALL_STORES) {
    const rows = data[store] || [];
    const seen = new Set();
    out[store] = rows.map((row, i) => {
      const at = `${store}[${i}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row))
        throw new Error(`ملف غير صالح: ${at} ليس كائناً`);
      const clean = sanitize(row, BACKUP_SCHEMAS[store]);
      if (!_isPosInt(clean.id)) throw new Error(`ملف غير صالح: ${at} بدون id رقمي صالح`);
      if (seen.has(clean.id)) throw new Error(`ملف غير صالح: id مكرر في ${store}: ${clean.id}`);
      seen.add(clean.id);
      _validateBackupRow(store, clean, at);
      return clean;
    });
  }
  return out;
}

function _validateBackupRow(store, r, at) {
  const bad = msg => { throw new Error(`ملف غير صالح: ${at} ${msg}`); };
  if (store === 'products') {
    _productDefaults(r);
    try { _validateProduct(r); } catch (e) { bad(e.message); }
  } else if (store === 'sales') {
    if (!r.invoice_number) bad('بدون رقم فاتورة');
    if (!validDatePart(r.date || '')) bad('بتاريخ غير صالح');
    for (const k of ['total_amount', 'discount']) {
      if (!_finite(r[k]) || r[k] < 0) bad(`بقيمة ${k} غير صالحة`);
      r[k] = round2(r[k]);
    }
    if (r.discount > r.total_amount) bad('بخصم أكبر من الإجمالي');
    if (!_finite(r.net_amount)) r.net_amount = _finite(r.final_amount)
      ? round2(r.final_amount) : round2(r.total_amount - r.discount);
    if (r.net_amount < 0) bad('بصافي سالب');
    r.net_amount = round2(r.net_amount);
    r.final_amount = r.net_amount;
    if (!_finite(r.total_cost)) r.total_cost = 0;
    if (!_finite(r.total_profit)) r.total_profit = round2(r.net_amount - r.total_cost);
    r.total_cost = round2(r.total_cost);
    r.total_profit = round2(r.total_profit);
    for (const k of ['returned_amount', 'returned_profit']) {
      if (!_finite(r[k])) r[k] = 0;
      if (r[k] < 0 && k === 'returned_amount') bad('بمبلغ مرتجع سالب');
      r[k] = round2(r[k]);
    }
    if (!['completed', 'partially_returned', 'returned'].includes(r.status)) r.status = 'completed';
  } else if (store === 'sale_items') {
    if (!_isPosInt(r.sale_id) || !_isPosInt(r.product_id)) bad('بدون ربط فاتورة/منتج صالح');
    if (!_finite(r.qty) || r.qty <= 0) bad('بكمية غير صالحة');
    for (const k of ['price', 'cost']) {
      if (!_finite(r[k]) || r[k] < 0) bad(`بقيمة ${k} غير صالحة`);
      r[k] = round2(r[k]);
    }
    if (r.unit_type === undefined) r.unit_type = 'piece';
    if (!UNITS.includes(r.unit_type)) bad('بوحدة غير صالحة');
    if (!_finite(r.returned_qty)) r.returned_qty = 0;
    if (r.returned_qty < 0 || r.returned_qty > r.qty) bad('بكمية مرتجعة غير صالحة');
    r.qty = round2(r.qty); r.returned_qty = round2(r.returned_qty);
    r.total = round2(r.price * r.qty);
  } else if (store === 'expenses') {
    if (!r.category) bad('بدون بند');
    if (!_finite(r.amount) || r.amount <= 0) bad('بمبلغ غير صالح');
    r.amount = round2(r.amount);
    r.date = validDatePart(r.date || '') || bad('بتاريخ غير صالح');
  } else if (store === 'purchases') {
    if (!_isPosInt(r.product_id)) bad('بدون منتج صالح');
    if (!_finite(r.quantity) || r.quantity <= 0) bad('بكمية غير صالحة');
    if (!_finite(r.unit_price) || r.unit_price < 0) bad('بسعر وحدة غير صالح');
    r.quantity = round2(r.quantity); r.unit_price = round2(r.unit_price);
    r.total = round2(r.quantity * r.unit_price);
    r.date = validDatePart(r.date || '') || bad('بتاريخ غير صالح');
  } else if (store === 'returns') {
    if (!_isPosInt(r.sale_id)) bad('بدون ربط فاتورة صالح');
    if (!validDatePart(r.date || '')) bad('بتاريخ غير صالح');
    if (!_finite(r.amount) || r.amount < 0) bad('بمبلغ غير صالح');
    r.amount = round2(r.amount);
    if (!_finite(r.profit_adjustment)) r.profit_adjustment = 0;
    r.profit_adjustment = round2(r.profit_adjustment);
    if (!Array.isArray(r.items)) r.items = [];
  }
}

const Backup = {
  validateBackup,
  /** تصدير v3 شامل returns؛ يسجل آخر تصدير لتنبيه النسخ الدوري. يرجع البيانات. */
  async export() {
    const data = { version: 3, exported_at: nowLocalISO() };
    for (const s of ALL_STORES) data[s] = await DB.getAll(s);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `CleanStore_Backup_${todayStr()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    try { localStorage.setItem('last_backup_export', nowLocalISO()); }
    catch (e) { console.warn('تعذر تسجيل وقت النسخ الاحتياطي', e); }
    return data;
  },
  /**
   * استيراد: تحقق كامل أولاً، ثم تصدير أمان للبيانات الحالية (تنزيل)،
   * ثم معاملة واحدة لكل المخازن: مسح + إدخال. فشل أي خطوة = لا استبدال.
   */
  async import(file) {
    const text = await new Promise((res, rej) => {
      const reader = new FileReader();
      reader.onload = e => res(e.target.result);
      reader.onerror = () => rej(new Error('خطأ في قراءة الملف'));
      reader.readAsText(file);
    });
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (e) { throw new Error('ملف غير صالح: ليس JSON'); }
    const data = validateBackup(parsed); // قبل لمس أي بيانات
    await Backup.export();               // نسخة أمان إجبارية قبل الاستبدال
    await DB.runTx(ALL_STORES, 'readwrite', async tx => {
      for (const s of ALL_STORES) {
        const st = tx.objectStore(s);
        await DB.reqP(st.clear());
        for (const row of data[s]) await DB.reqP(st.put(row));
      }
    });
    Cache.invalidateAll();
    return `تم الاستيراد بنجاح ✓ (${data.products.length} منتج، ${data.sales.length} فاتورة، ${data.returns.length} مرتجع)`;
  },
};

// ══════════════════════════════════════════════════════════
// UI UTILITIES
// ══════════════════════════════════════════════════════════
function fCurrency(v) { return (parseFloat(v) || 0).toFixed(2) + ' ج'; }
function fNum(v) { return round2(parseFloat(v) || 0); }

/** محور مبالغ للرسوم: خطوة صحيحة لا تكرر التسميات عند القيم الصغيرة/الصفرية. */
function moneyAxis(values, color) {
  const max = Math.max(0, ...(values || []).map(v => Number(v) || 0));
  const rawStep = Math.max(1, max / 5);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(v => v >= rawStep) || 10 * mag;
  return {
    beginAtZero: true,
    suggestedMax: Math.max(step * 5, Math.ceil(max / step) * step),
    ticks: { color, stepSize: step, precision: 0, maxTicksLimit: 6,
             callback: v => Math.round(v).toLocaleString('ar-EG') + ' ج' },
  };
}
function unitLabel(p) {
  const u = normalizeUnit(p && p.unit_type);
  return u === 'weight' ? 'كجم' : u === 'liter' ? 'لتر' : 'قطعة';
}
function fD(s) {
  const day = validDatePart(typeof s === 'string' ? s : '');
  if (!day) return '—';
  const p = day.split('-');
  return `${p[2]} / ${p[1]} / ${p[0]}`;
}
function fDT(s) {
  if (!s) return '—';
  const d = new Date(s);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('ar-EG') + ' ' + d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
}
function fDLong(s) {
  const day = validDatePart(typeof s === 'string' ? s : '');
  if (!day) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('ar-EG',
    { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}
function fDShort(s) {
  if (!s) return '—';
  const d = new Date(s);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString('ar-EG', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fDWeek(s) {
  const day = validDatePart(typeof s === 'string' ? s : '');
  if (!day) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('ar-EG', { weekday: 'short', day: 'numeric' });
}
function fNow() { return new Date().toLocaleString('ar-EG'); }

function skeletonCard(lines = 3) {
  return `<div class="sk-card"><div class="skeleton sk-line sk-title"></div>${
    Array(Math.max(0, lines - 1)).fill('<div class="skeleton sk-line sk-full"></div>').join('')}</div>`;
}
function skeletonGrid(count = 4, lines = 3) { return Array(count).fill(skeletonCard(lines)).join(''); }
function skeletonTable(rows = 5, cols = 5) {
  const row = `<tr>${Array(cols).fill('<td><div class="skeleton sk-line" style="height:12px"></div></td>').join('')}</tr>`;
  return `<div class="tw"><table><tbody>${Array(rows).fill(row).join('')}</tbody></table></div>`;
}

// ── Toast (aria-live) ─────────────────────────────────────
function toast(msg, type = 'success') {
  let g = document.getElementById('tg-host');
  if (!g) {
    g = document.createElement('div');
    g.id = 'tg-host'; g.className = 'toast-g';
    g.setAttribute('aria-live', 'polite');
    g.setAttribute('aria-atomic', 'false');
    document.body.appendChild(g);
  }
  const d = document.createElement('div');
  const colors = { success: '#059669', warning: '#d97706', error: '#dc2626', info: '#2563eb' };
  d.className = 'toast';
  d.style.background = colors[type] || colors.success;
  d.setAttribute('role', type === 'error' ? 'alert' : 'status');
  d.textContent = String(msg === null || msg === undefined ? '' : msg);
  g.appendChild(d);
  setTimeout(() => { d.style.opacity = '0'; }, 2700);
  setTimeout(() => d.remove(), 3000);
}

// ── حبس تركيز بسيط + Escape للمودالات ─────────────────────
function _trapFocus(container, onEscape) {
  const prevFocus = document.activeElement;
  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); onEscape(); return; }
    if (e.key !== 'Tab') return;
    const focusable = [...container.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
      'textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
      .filter(el => el.offsetParent !== null || el === document.activeElement);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  container.addEventListener('keydown', onKey);
  return function release() {
    container.removeEventListener('keydown', onKey);
    if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus))
      prevFocus.focus();
  };
}

// ── Confirm dialog: الرسالة تُهرَّب دائماً (لا HTML من المستدعي) ──
function confirmDlg(msg) {
  return new Promise(res => {
    const m = document.createElement('div');
    m.className = 'ov';
    m.innerHTML = `<div class="ov-c" role="alertdialog" aria-modal="true"
        aria-label="تأكيد" style="max-width:400px">
      <div class="ov-b" style="text-align:center;padding:30px 24px">
        <div style="font-size:32px;margin-bottom:12px" aria-hidden="true">⚠️</div>
        <p style="margin-bottom:22px;font-size:14px;line-height:1.7;white-space:pre-line">${escapeHtml(msg)}</p>
        <div style="display:flex;gap:10px;justify-content:center">
          <button type="button" class="btn bg-rd" data-act="yes">تأكيد</button>
          <button type="button" class="btn bgh" data-act="no">إلغاء</button>
        </div>
      </div></div>`;
    document.body.appendChild(m);
    let done = false;
    const release = _trapFocus(m, () => finish(false));
    function finish(v) {
      if (done) return;
      done = true;
      release();
      m.remove();
      res(v);
    }
    m.querySelector('[data-act="yes"]').addEventListener('click', () => finish(true));
    m.querySelector('[data-act="no"]').addEventListener('click', () => finish(false));
    m.addEventListener('click', e => { if (e.target === m) finish(false); });
    m.querySelector('[data-act="no"]').focus();
  });
}

// ── Modal: role=dialog, focus trap, Escape, finally يعيد الزر ──
function openModal(title, bodyHtml, onSave = null, isXl = false) {
  const m = document.createElement('div');
  m.className = 'ov';
  m.innerHTML = `<div class="ov-c ${isXl ? 'ov-xl' : ''}" role="dialog" aria-modal="true"
      aria-label="${escapeHtml(title)}">
    <div class="ov-h">
      <h3>${escapeHtml(title)}</h3>
      <button type="button" class="btn bgh bsm" data-act="close" aria-label="إغلاق">✕</button>
    </div>
    <div class="ov-b">${bodyHtml}</div>
    ${onSave ? `<div style="padding:14px 24px;border-top:1px solid var(--bdr);display:flex;gap:10px;justify-content:flex-end">
      <button type="button" class="btn bg-tl" data-act="save">💾 حفظ</button>
      <button type="button" class="btn bgh" data-act="cancel">إلغاء</button>
    </div>` : ''}
  </div>`;
  document.body.appendChild(m);
  const release = _trapFocus(m, () => close());
  function close() { release(); m.remove(); }
  window.closeModal = close;
  m.querySelector('[data-act="close"]').addEventListener('click', close);
  if (onSave) {
    m.querySelector('[data-act="cancel"]').addEventListener('click', close);
    m.querySelector('[data-act="save"]').addEventListener('click', async () => {
      const btn = m.querySelector('[data-act="save"]');
      btn.disabled = true;
      btn.textContent = '⏳ جارٍ الحفظ...';
      try { await onSave(m); }
      catch (e) { toast((e && e.message) || 'حدث خطأ', 'error'); }
      finally {
        // إن بقي المودال مفتوحاً أعد تفعيل الزر (نجاحاً أو فشلاً)
        if (m.isConnected && btn.isConnected) {
          btn.disabled = false;
          btn.textContent = '💾 حفظ';
        }
      }
    });
  }
  m.addEventListener('click', e => { if (e.target === m) close(); });
  const firstField = m.querySelector('.ov-b input, .ov-b select, .ov-b textarea, .ov-b button');
  if (firstField) firstField.focus();
  return m;
}

function initTabs(wrap) {
  const tabs = wrap.querySelectorAll('.tab');
  const panes = wrap.querySelectorAll('.tab-pane');
  function activate(t) {
    tabs.forEach(x => { x.classList.remove('active'); x.setAttribute('aria-selected', 'false'); });
    panes.forEach(x => { x.style.display = 'none'; });
    t.classList.add('active');
    t.setAttribute('aria-selected', 'true');
    const pane = wrap.querySelector('#' + t.dataset.tab);
    if (pane) pane.style.display = 'block';
  }
  tabs.forEach(t => t.addEventListener('click', () => activate(t)));
  if (tabs[0]) activate(tabs[0]);
}

function withErrorBoundary(fn, fallbackMsg = 'حدث خطأ غير متوقع') {
  return async (...args) => {
    try { return await fn(...args); }
    catch (e) {
      console.error('[CleanStore Error]', e);
      toast((e && e.message) || fallbackMsg, 'error');
    }
  };
}

// ══════════════════════════════════════════════════════════
// XL EXPORT — الأرقام تبقى رقمية في الخلايا
// ══════════════════════════════════════════════════════════
const XL = {
  _cell(value, key) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : '';
    if (value === null || value === undefined) return '';
    // نص رقمي صرف => رقم، عدا المعرفات/التواريخ حتى لا تفقد أصفارها
    if (typeof value === 'string' &&
        !['invoice_number', 'barcode', 'sku', 'date', 'name', 'category'].includes(key) &&
        /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
    return value;
  },
  export(rows, headers, keys, sheetName, fileName, extraSheets = []) {
    if (typeof XLSX === 'undefined') { toast('مكتبة Excel غير محمّلة', 'error'); return; }
    const wb = XLSX.utils.book_new();
    const build = (rws, hdrs, kys) =>
      [hdrs, ...rws.map(r => kys.map(k => XL._cell(r[k], k)))];
    const ws = XLSX.utils.aoa_to_sheet(build(rows, headers, keys));
    XL._styleSheet(ws, headers.length);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    extraSheets.forEach(s => {
      const ws2 = XLSX.utils.aoa_to_sheet(build(s.rows, s.headers, s.keys));
      XL._styleSheet(ws2, s.headers.length);
      XLSX.utils.book_append_sheet(wb, ws2, s.name);
    });
    XLSX.writeFile(wb, `${fileName}_${todayStr()}.xlsx`);
    toast('✅ تم تصدير ملف Excel بنجاح');
  },
  _styleSheet(ws, colCount) {
    ws['!cols'] = Array.from({ length: colCount }, () => ({ wch: 22 }));
  },
};

async function seedData() { /* لا بيانات تجريبية */ }

// ══════════════════════════════════════════════════════════
// PWA: manifest + service worker + تخزين دائم + تنبيه نسخ دوري
// ══════════════════════════════════════════════════════════
function _initPWA() {
  try {
    if (!document.querySelector('link[rel="manifest"]')) {
      const link = document.createElement('link');
      link.rel = 'manifest';
      link.href = './manifest.json';
      document.head.appendChild(link);
    }
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register('./sw.js')
        .catch(e => console.warn('تعذر تسجيل service worker', e));
    }
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist()
        .then(granted => { if (!granted) console.warn('التخزين الدائم غير ممنوح'); })
        .catch(e => console.warn('تعذر طلب التخزين الدائم', e));
    }
    _backupReminder();
  } catch (e) { console.warn('تعذر تهيئة PWA', e); }
}

function _backupReminder() {
  try {
    if (sessionStorage.getItem('backup_reminded')) return;
    const last = localStorage.getItem('last_backup_export');
    const lastMs = last ? new Date(last).getTime() : NaN;
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    if (!last || isNaN(lastMs) || Date.now() - lastMs > weekMs) {
      sessionStorage.setItem('backup_reminded', '1');
      setTimeout(() => toast(
        last ? 'مر أكثر من 7 أيام على آخر نسخة احتياطية — صدّر نسخة جديدة من الإعدادات'
             : 'لم تُصدَّر نسخة احتياطية بعد — صدّر نسخة من الإعدادات لحماية بياناتك',
        'warning'), 1500);
    }
  } catch (e) { console.warn('تعذر فحص تنبيه النسخ الاحتياطي', e); }
}

// ══════════════════════════════════════════════════════════
// DOM READY — sidebar + theme + nav + PWA
// ══════════════════════════════════════════════════════════
window.addEventListener('DOMContentLoaded', () => {
  _initPWA();
  document.querySelectorAll('#sbBrand').forEach(el => { el.textContent = STORE_NAME; });
  document.querySelectorAll('#sbSub').forEach(el => { el.textContent = STORE_SUB; });
  document.querySelectorAll('.nav-link').forEach(a => {
    const href = a.getAttribute('href');
    if (href && !href.startsWith('./') && !href.startsWith('/') && !/^https?:/.test(href))
      a.setAttribute('href', './' + href);
  });

  const sidebar = document.querySelector('.sidebar');
  const topbar = document.querySelector('.topbar');
  if (sidebar && topbar) {
    const overlay = document.createElement('div');
    overlay.className = 'sb-overlay';
    document.body.appendChild(overlay);
    const menuBtn = document.createElement('button');
    menuBtn.className = 'menu-btn';
    menuBtn.type = 'button';
    menuBtn.textContent = '☰';
    menuBtn.setAttribute('aria-label', 'القائمة الجانبية');
    menuBtn.setAttribute('aria-expanded', 'false');
    const tbRight = topbar.querySelector('.tb-right');
    if (tbRight) tbRight.appendChild(menuBtn); else topbar.appendChild(menuBtn);

    function openSidebar() {
      sidebar.classList.add('open'); overlay.classList.add('open');
      menuBtn.setAttribute('aria-expanded', 'true');
    }
    function closeSidebar() {
      sidebar.classList.remove('open'); overlay.classList.remove('open');
      menuBtn.setAttribute('aria-expanded', 'false');
    }
    menuBtn.addEventListener('click', () =>
      sidebar.classList.contains('open') ? closeSidebar() : openSidebar());
    overlay.addEventListener('click', closeSidebar);
    sidebar.querySelectorAll('.nav-link').forEach(a =>
      a.addEventListener('click', () => { if (window.innerWidth <= 900) closeSidebar(); }));
  }

  const sbFoot = document.querySelector('.sb-foot');
  if (sbFoot && !document.getElementById('themeBtnText')) {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const btn = document.createElement('button');
    btn.className = 'theme-btn w100';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'تبديل الوضع الليلي');
    btn.addEventListener('click', toggleTheme);
    const icon = document.createElement('span');
    icon.textContent = '🌓';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.id = 'themeBtnText';
    label.textContent = currentTheme === 'dark' ? 'وضع النهار ☀️' : 'وضع الليل 🌙';
    btn.append(icon, label);
    sbFoot.insertBefore(btn, sbFoot.firstChild);
  }

  const page = window.location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('.nav-link').forEach(a => {
    if ((a.getAttribute('href') || '').endsWith(page)) {
      a.classList.add('active');
      a.setAttribute('aria-current', 'page');
    }
  });
});
