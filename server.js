// Always load env from this folder (works even if started from repo root).
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });

 

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const axios = require("axios");
const dns = require("dns");

const app = express();

const Razorpay = require("razorpay");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");

const NodeCache = require("node-cache");
const cache = new NodeCache({ stdTTL: 60 });  
const { sendOrderNotification } = require("./services/notificationService");
const gokwikService = require("./services/gokwikService");


const RAZORPAY_KEY_ID = String(process.env.RAZORPAY_KEY_ID || "").trim();
const RAZORPAY_KEY_SECRET = String(process.env.RAZORPAY_KEY_SECRET || "").trim();
if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
  throw new Error(
    "Missing Razorpay credentials. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in mm-backend/.env (copy from .env.example)."
  );
}

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET,
});

const SHIPROCKET_TOKEN_CACHE_KEY = "shiprocket_jwt";
const SHIPROCKET_TRACKING_CACHE_PREFIX = "shiprocket_track:";
const ORDER_STATUS_CACHE_PREFIX = "order_status:";
const ORDER_STATUS_CACHE_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const TRACKING_STATE_CACHE_PREFIX = "tracking_state:";
const TRACKING_STATE_TTL_SEC = 14 * 24 * 60 * 60; // 14 days
const WHATSAPP_OTP_CACHE_PREFIX = "whatsapp_otp:";
const WHATSAPP_OTP_TTL_SEC = Number(process.env.WHATSAPP_OTP_TTL_SEC || 300);
const WHATSAPP_OTP_MAX_ATTEMPTS = Number(process.env.WHATSAPP_OTP_MAX_ATTEMPTS || 5);
const OTP_CUSTOMER_EMAIL_DOMAIN = String(
  process.env.OTP_CUSTOMER_EMAIL_DOMAIN || "phone.makeupmystery.local"
).trim();

const ADMIN_MONITOR_TOKEN = String(process.env.ADMIN_MONITOR_TOKEN || "").trim();
const MONITORING_ENABLED =
  isTruthyEnv(process.env.MONITORING_ENABLED) ||
  String(process.env.NODE_ENV || "").trim().toLowerCase() !== "production";

const TRACKING_STUCK_HOURS = Number(process.env.TRACKING_STUCK_HOURS || 72);
const SHIPROCKET_FAIL_WINDOW_MIN = Number(process.env.SHIPROCKET_FAIL_WINDOW_MIN || 30);
const SHIPROCKET_FAIL_THRESHOLD = Number(process.env.SHIPROCKET_FAIL_THRESHOLD || 5);

function isTruthyEnv(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "y" || s === "on";
}

function normalizeIndianPhone(raw) {
  let phone = String(raw || "").replace(/[^\d+]/g, "").trim();
  if (!phone) return "";
  if (phone.startsWith("+")) {
    let digits = phone.slice(1).replace(/\D/g, "");
    if (digits.startsWith("0")) digits = digits.replace(/^0+/, "");
    if (digits.length === 10) return `+91${digits}`;
    return `+${digits}`;
  } else {
    phone = phone.replace(/\D/g, "");
    if (phone.length === 11 && phone.startsWith("0")) {
      phone = phone.slice(1);
    }
    if (phone.length === 10) phone = `+91${phone}`;
    else if (phone.startsWith("91") && phone.length === 12) phone = `+${phone}`;
    else phone = `+${phone}`;
  }
  return phone;
}

function otpCacheKey(phone) {
  return `${WHATSAPP_OTP_CACHE_PREFIX}${phone}`;
}

function hashOtp(phone, otp) {
  const secret = process.env.OTP_SECRET || process.env.RAZORPAY_KEY_SECRET || "dev-otp-secret";
  return crypto
    .createHmac("sha256", secret)
    .update(`${phone}:${otp}`)
    .digest("hex");
}

function makeOtpCustomerEmail(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return `${digits}@${OTP_CUSTOMER_EMAIL_DOMAIN}`;
}

function makeOtpCustomerPassword(phone) {
  const secret = process.env.OTP_SECRET || process.env.RAZORPAY_KEY_SECRET || "dev-otp-secret";
  const token = crypto.createHmac("sha256", secret).update(String(phone)).digest("hex").slice(0, 28);
  return `Mm#${token}9a`;
}

// Enable verbose order/tracking logs only when explicitly requested via env.
// Keep production logs minimal by default.
const ORDER_DEBUG_ENABLED =
  isTruthyEnv(process.env.DEBUG_ORDERS) || isTruthyEnv(process.env.ORDER_DEBUG);

function orderLog(...args) {
  if (!ORDER_DEBUG_ENABLED) return;
  console.log(...args);
}

function orderErr(...args) {
  if (!ORDER_DEBUG_ENABLED) return;
  console.error(...args);
}

function statusRank(status) {
  const s = String(status || "").trim().toLowerCase();
  if (!s) return 0;
  // Core lifecycle priority (requested):
  // Confirmed = 1, Shipped = 2, Out for Delivery = 3, Delivered = 4
  if (s === "confirmed") return 1;
  if (s === "shipped" || s === "partially shipped") return 2;
  if (s === "out for delivery") return 3;
  if (s === "delivered") return 4;

  // Terminal / override states
  if (s === "returned" || s === "delivery failed") return 4;
  if (s === "refunded") return 5;
  if (s === "cancelled") return 6;

  // Pre-confirmed informational states (kept below Confirmed)
  if (s === "order placed") return 0.5;
  if (s === "processing") return 0.25;
  return 0;
}

function lockOrderStatus({ orderId, nextStatus, meta }) {
  const key = `${ORDER_STATUS_CACHE_PREFIX}${String(orderId || "")}`;
  const prev = cache.get(key);
  const prevStatus = prev?.status;

  const nextRank = statusRank(nextStatus);
  const prevRank = statusRank(prevStatus);

  const finalStatus = nextRank >= prevRank ? nextStatus : prevStatus;
  cache.set(key, { status: finalStatus, updatedAt: Date.now() }, ORDER_STATUS_CACHE_TTL_SEC);

  monitorLog("status_lock", {
    orderId: String(orderId || ""),
    previousStatus: prevStatus || null,
    newComputedStatus: nextStatus || null,
    finalStatus: finalStatus || null,
    ...(meta || {}),
  });

  return finalStatus;
}

function monitorLog(event, payload) {
  if (!MONITORING_ENABLED) return;
  try {
    console.log(
      "[monitor]",
      JSON.stringify({
        event,
        ts: new Date().toISOString(),
        ...(payload || {}),
      })
    );
  } catch (e) {
    console.log("[monitor]", event, payload);
  }
}

function monitorAlert(event, payload) {
  if (!MONITORING_ENABLED) return;
  try {
    console.error(
      "[ALERT]",
      JSON.stringify({
        event,
        ts: new Date().toISOString(),
        ...(payload || {}),
      })
    );
  } catch (e) {
    console.error("[ALERT]", event, payload);
  }
}

function errorInfo(err) {
  const status = err?.response?.status;
  const code = err?.code;
  const message = err?.message ? String(err.message) : String(err || "");
  return { message, status: status ?? null, code: code ?? null };
}

function normalizePhoneE164(phone, defaultCountry = "IN") {
  const raw = String(phone ?? "").trim();
  if (!raw) return null;

  // Keep only digits and leading +
  let cleaned = raw.replace(/[^\d+]/g, "");

  // Convert 00 prefix to +
  if (cleaned.startsWith("00")) cleaned = `+${cleaned.slice(2)}`;

  if (cleaned.startsWith("+")) {
    let digits = cleaned.slice(1).replace(/\D/g, "");
    if (defaultCountry === "IN" && digits.startsWith("0")) {
      digits = digits.replace(/^0+/, "");
      if (digits.length === 10) return `+91${digits}`;
    }
    if (digits.length < 10 || digits.length > 15) return null;
    return `+${digits}`;
  }

  let digits = cleaned.replace(/\D/g, "");
  if (defaultCountry === "IN") {
    if (digits.length === 11 && digits.startsWith("0")) {
      digits = digits.slice(1);
    }
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  }

  // Fallback: accept 10-15 digits without country code by prefixing +
  if (digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  return null;
}

function parseBoolQuery(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "y" || s === "on";
}

function recordTrackingState(state) {
  if (!state || !state.orderId) return;
  const key = `${TRACKING_STATE_CACHE_PREFIX}${String(state.orderId)}`;
  cache.set(key, { ...state }, TRACKING_STATE_TTL_SEC);
}

function listTrackingStates() {
  const keys = typeof cache.keys === "function" ? cache.keys() : [];
  const out = [];
  for (const k of keys) {
    if (!String(k).startsWith(TRACKING_STATE_CACHE_PREFIX)) continue;
    const v = cache.get(k);
    if (v) out.push(v);
  }
  return out;
}

function newReqId() {
  try {
    return crypto.randomBytes(6).toString("hex");
  } catch {
    return `${Date.now()}`;
  }
}

function toNumericId(gid) {
  if (!gid) return null;
  if (typeof gid === 'number') return gid;
  const str = gid.toString();
  if (str.includes('gid://')) {
    return parseInt(str.split('/').pop());
  }
  return parseInt(str);
}

const BUNDLE_ANY3_QTY = Number(process.env.BUNDLE_ANY3_QTY || 3);
const BUNDLE_ANY3_PRICE = Number(process.env.BUNDLE_ANY3_PRICE || 1500);
const BUNDLE_ANY3_COLLECTION_TITLE = String(
  process.env.BUNDLE_ANY3_COLLECTION_TITLE || "Any 3 at ₹1500"
).trim();
const BUNDLE_ANY3_COLLECTION_HANDLE = String(
  process.env.BUNDLE_ANY3_COLLECTION_HANDLE || ""
)
  .trim()
  .toLowerCase();

function normalizeVariantGid(variantId) {
  if (!variantId) return null;
  const str = String(variantId).trim();
  if (str.startsWith("gid://")) return str;
  const n = toNumericId(str);
  if (!n || Number.isNaN(n)) return null;
  return `gid://shopify/ProductVariant/${n}`;
}

function isAny3BundleCollection(c) {
  if (!c) return false;
  const handle = String(c.handle || "").trim().toLowerCase();
  const title = String(c.title || "").trim().toLowerCase();

  if (BUNDLE_ANY3_COLLECTION_HANDLE && handle === BUNDLE_ANY3_COLLECTION_HANDLE) {
    return true;
  }

  const configuredTitle = String(BUNDLE_ANY3_COLLECTION_TITLE || "")
    .trim()
    .toLowerCase();
  if (configuredTitle && title === configuredTitle) return true;

  // fallback heuristic
  return title.includes("any 3") && (title.includes("1500") || title.includes("1,500"));
}

async function fetchVariantEligibility(variantGids) {
  const ids = Array.isArray(variantGids)
    ? [...new Set(variantGids.map(normalizeVariantGid).filter(Boolean))]
    : [];

  if (ids.length === 0) return new Map();

  const resp = await axios.post(
    `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
    {
      query: `
        query VariantCollections($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant {
              id
              product {
                collections(first: 20) {
                  edges { node { id title handle } }
                }
              }
            }
          }
        }
      `,
      variables: { ids },
    },
    {
      headers: {
        "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    }
  );

  const nodes = resp?.data?.data?.nodes || [];
  const out = new Map();

  for (const n of nodes) {
    if (!n || !n.id) continue;
    const edges = n?.product?.collections?.edges || [];
    const eligible = Array.isArray(edges)
      ? edges.some((e) => isAny3BundleCollection(e?.node))
      : false;
    out.set(String(n.id), !!eligible);
  }

  return out;
}

async function computeAny3BundleDiscount(cart) {
  if (!Array.isArray(cart) || cart.length === 0) {
    return { discount: 0, bundles: 0, eligibleQty: 0 };
  }

  if (!Number.isFinite(BUNDLE_ANY3_QTY) || BUNDLE_ANY3_QTY <= 0) {
    return { discount: 0, bundles: 0, eligibleQty: 0 };
  }

  if (!Number.isFinite(BUNDLE_ANY3_PRICE) || BUNDLE_ANY3_PRICE <= 0) {
    return { discount: 0, bundles: 0, eligibleQty: 0 };
  }

  const variantIds = cart
    .map((i) => normalizeVariantGid(i?.variant_id))
    .filter(Boolean);
  const eligibility = await fetchVariantEligibility(variantIds);

  const eligibleItems = [];
  for (const item of cart) {
    const gid = normalizeVariantGid(item?.variant_id);
    if (!gid) continue;
    if (!eligibility.get(gid)) continue;

    const unitPrice = Number(item?.price || 0);
    const qty = Number(item?.quantity || 1);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) continue;
    if (!Number.isFinite(qty) || qty <= 0) continue;

    eligibleItems.push({ gid, unitPrice, qty });
  }

  const eligibleQty = eligibleItems.reduce((sum, i) => sum + i.qty, 0);
  const bundles = Math.floor(eligibleQty / BUNDLE_ANY3_QTY);
  if (bundles <= 0) return { discount: 0, bundles: 0, eligibleQty };

  let remainingDiscountUnits = bundles * BUNDLE_ANY3_QTY;
  eligibleItems.sort((a, b) => b.unitPrice - a.unitPrice);

  let discountedUnitsPriceTotal = 0;
  for (const i of eligibleItems) {
    if (remainingDiscountUnits <= 0) break;
    const discountedQty = Math.min(i.qty, remainingDiscountUnits);
    remainingDiscountUnits -= discountedQty;
    discountedUnitsPriceTotal += discountedQty * i.unitPrice;
  }

  const target = bundles * BUNDLE_ANY3_PRICE;
  const discount = Math.max(0, discountedUnitsPriceTotal - target);

  return { discount, bundles, eligibleQty };
}

/* ------------------ AUTOMATIC PROMOTIONS & FREE GIFTS ENGINE ------------------ */

const HNK_TOOL_VARIANT_IDS = new Set([
  "49634701115696", "49634736374064", "49634794635568", "49634910142768",
  "49634923020592", "49634924134704", "49634925510960", "49634929639728",
  "49634929672496", "49635038331184", "49635038363952", "49635038396720",
  "49635038429488", "49635038462256", "49635061924144", "49635101901104",
  "49635127460144", "49635127492912", "49635140600112", "49635156132144",
  "49635159769392", "49635163799856", "49635172843824", "49635172876592",
  "49635172909360", "49635172942128", "49635187818800", "49635191521584",
  "49635191554352", "49635193749808", "49635291070768", "50461786439984",
  "50461799776560", "50461805904176", "66739417088304", "66739523420464",
  "66739534201136", "67570488639792"
]);

const HNK_PADDLE_BRUSH_VARIANT_ID = "49634937995568";

const BB_CREAM_VARIANT_IDS = new Set([
  "67720111882544", "67720111915312", "67720111948080",
  "67720111980848", "67720112013616", "67720112046384"
]);

const KAJAL_VARIANT_IDS = new Set([
  // Gorgeous Girl Automatic Kajal Pencil with One Stroke Smooth Glide (₹299)
  "67720339423536", "67720339456304",
  // Gorgeous Girl Kohl kajal with One Stroke Smooth Glide (₹499)
  "67744379076912",
  // Gorgeous Girl Pro 1 Stroke Stay-On Kohl Pencil – Waterproof Long Lasting Kajal (₹449)
  "67745185628464", "67745185661232", "67745185694000", "67745185726768", "67745185759536"
]);

function sanitizeIncomingCart(cart) {
  if (!Array.isArray(cart)) return [];
  return cart.filter(item => {
    const price = Number(item.price ?? item.unitPrice ?? 0);
    const handle = String(item.handle || "").toLowerCase();
    const title = String(item.title || "").toLowerCase();
    const variantId = String(toNumericId(item.variant_id || item.variantId) || "");

    // Known clone/bogos gift variant or handle
    if (variantId === "68045778157872" || handle.includes("sca_clone") || handle.includes("freegift") || handle.includes("bogos") || title.includes("🎁")) {
      console.warn(`[Security/Cart Sanitizer] Blocked rogue clone/gift item: ${title || handle || variantId}`);
      return false;
    }

    // Zero-price item sent directly by client (free gifts may only be added by backend promotions engine)
    if (price <= 0) {
      console.warn(`[Security/Cart Sanitizer] Blocked zero-price item sent by client: ${title || handle || variantId}`);
      return false;
    }

    // Zero-quantity item (Shopify Storefront Cart sets quantity=0 for out-of-stock lines)
    const rawQty = item.quantity !== undefined ? item.quantity : item.qty;
    if (rawQty !== undefined && Number(rawQty) <= 0) {
      console.warn(`[Cart Sanitizer] Removed zero-quantity (out-of-stock) item: ${title || handle || variantId}`);
      return false;
    }

    return true;
  });
}

function buildShopifyLineItemsWithPromotions(rawCart) {
  const cart = sanitizeIncomingCart(rawCart);
  if (!Array.isArray(cart) || cart.length === 0) {
    return { line_items: [], promotionalDiscount: 0, appliedPromotions: [] };
  }

  let promotionalDiscount = 0;
  const appliedPromotions = [];
  const finalLineItems = [];

  const items = cart.map(item => ({
    ...item,
    numericVariantId: String(toNumericId(item.variant_id || item.variantId) || ""),
    qty: Math.max(1, Number(item.quantity ?? item.qty ?? 1)),
    unitPrice: Number(item.price || 0)
  }));

  const handledB1G2Indices = new Set();

  function processB1G2(variantSet, promoTitle, defaultPrice) {
    const matched = [];
    for (let i = 0; i < items.length; i++) {
      if (variantSet.has(items[i].numericVariantId)) {
        matched.push({ index: i, item: items[i] });
      }
    }
    if (matched.length === 0) return;

    matched.forEach(m => handledB1G2Indices.add(m.index));

    const totalQty = matched.reduce((sum, m) => sum + m.item.qty, 0);

    const units = [];
    for (const m of matched) {
      const uPrice = (m.item.unitPrice && m.item.unitPrice > 0) ? m.item.unitPrice : defaultPrice;
      for (let q = 0; q < m.item.qty; q++) {
        units.push({
          variant_id: m.item.numericVariantId,
          title: m.item.title || promoTitle,
          price: uPrice
        });
      }
    }

    // Sort cheapest units first so free items take lowest price (consistent with Shopify BxGY)
    units.sort((a, b) => a.price - b.price);

    const completedBundles = Math.floor(totalQty / 3);
    const remainder = totalQty % 3;

    const freeUnitsCount = completedBundles * 2;
    let promoDiscForCategory = 0;

    for (let u = 0; u < units.length; u++) {
      const isFree = u < freeUnitsCount;
      if (isFree) {
        promoDiscForCategory += units[u].price;
        finalLineItems.push({
          variant_id: units[u].variant_id,
          quantity: 1,
          price: "0.00",
          properties: [
            { name: "_is_free_gift", value: "true" },
            { name: "Promotion", value: `${promoTitle} (Free Item)` }
          ]
        });
      } else {
        finalLineItems.push({
          variant_id: units[u].variant_id,
          quantity: 1,
          price: units[u].price.toFixed(2)
        });
      }
    }

    if (remainder === 1) {
      const lastVariantId = units[units.length - 1].variant_id;
      finalLineItems.push({
        variant_id: lastVariantId,
        quantity: 2,
        price: "0.00",
        properties: [
          { name: "_is_free_gift", value: "true" },
          { name: "Promotion", value: `${promoTitle} (Auto-added 2 Free Items)` }
        ]
      });
    } else if (remainder === 2) {
      const lastVariantId = units[units.length - 1].variant_id;
      finalLineItems.push({
        variant_id: lastVariantId,
        quantity: 4,
        price: "0.00",
        properties: [
          { name: "_is_free_gift", value: "true" },
          { name: "Promotion", value: `${promoTitle} (Auto-added 4 Free Items)` }
        ]
      });
    }

    promotionalDiscount += promoDiscForCategory;
    appliedPromotions.push({
      title: promoTitle,
      discount: promoDiscForCategory,
      totalQty,
      entitledTotal: completedBundles * 3 + (remainder > 0 ? 3 : 0)
    });
  }

  processB1G2(BB_CREAM_VARIANT_IDS, "Gorgeous Girl BB Cream - Buy 1 Get 2 Free", 1099.00);
  processB1G2(KAJAL_VARIANT_IDS, "Gorgeous Girl Kajal - Buy 1 Get 2 Free", 299.00);

  for (let i = 0; i < items.length; i++) {
    if (handledB1G2Indices.has(i)) continue;
    const it = items[i];

    const hasHnkToolInCart = items.some(x => HNK_TOOL_VARIANT_IDS.has(x.numericVariantId));
    if (it.numericVariantId === HNK_PADDLE_BRUSH_VARIANT_ID && hasHnkToolInCart) {
      if (it.qty > 1) {
        finalLineItems.push({
          variant_id: it.numericVariantId,
          quantity: it.qty - 1,
          price: it.unitPrice.toFixed(2)
        });
      }
      finalLineItems.push({
        variant_id: it.numericVariantId,
        quantity: 1,
        price: "0.00",
        properties: [
          { name: "_is_free_gift", value: "true" },
          { name: "Promotion", value: "Free HNK Paddle Brush with Hair Tool" }
        ]
      });
      promotionalDiscount += it.unitPrice || 422.50;
      appliedPromotions.push({
        title: "HNK Hair Tools - Free Paddle Hair Brush",
        discount: it.unitPrice || 422.50
      });
    } else {
      if (it.unitPrice > 0) {
        finalLineItems.push({
          variant_id: it.numericVariantId,
          quantity: it.qty,
          price: it.unitPrice.toFixed(2)
        });
      } else {
        console.warn(`[Order Engine] Skipped non-promotional item with zero price: ${it.numericVariantId}`);
      }
    }
  }

  const hasHnkTool = items.some(x => HNK_TOOL_VARIANT_IDS.has(x.numericVariantId));
  const hasPaddleBrush = items.some(x => x.numericVariantId === HNK_PADDLE_BRUSH_VARIANT_ID);
  if (hasHnkTool && !hasPaddleBrush) {
    finalLineItems.push({
      variant_id: HNK_PADDLE_BRUSH_VARIANT_ID,
      quantity: 1,
      price: "0.00",
      properties: [
        { name: "_is_free_gift", value: "true" },
        { name: "Promotion", value: "Free HNK Paddle Brush with Hair Tool" }
      ]
    });
    appliedPromotions.push({
      title: "HNK Hair Tools - Free Paddle Hair Brush",
      discount: 422.50
    });
  }

  const compacted = [];
  for (const li of finalLineItems) {
    const existing = compacted.find(c =>
      String(c.variant_id) === String(li.variant_id) &&
      c.price === li.price &&
      JSON.stringify(c.properties) === JSON.stringify(li.properties)
    );
    if (existing) {
      existing.quantity += li.quantity;
    } else {
      compacted.push({ ...li });
    }
  }

  return {
    line_items: compacted,
    promotionalDiscount,
    appliedPromotions
  };
}

async function getShopifyCustomerId(email, phone) {
  try {
    if (email && String(email).trim()) {
      const query = encodeURIComponent(`email:${String(email).trim()}`);
      const response = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );
      const customerId = response?.data?.customers?.[0]?.id;
      if (customerId) return customerId;
    }

    const normalizedPhone = normalizePhoneE164(phone, "IN");
    if (normalizedPhone) {
      const query = encodeURIComponent(`phone:${normalizedPhone}`);
      const response = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );
      const customerId = response?.data?.customers?.[0]?.id;
      if (customerId) return customerId;
    }
  } catch (err) {
    console.error("[Shopify Customer Lookup Error]:", err.message);
  }
  return null;
}

async function getShopifyCustomerIdByEmail(email) {
  return getShopifyCustomerId(email, null);
}

function getStorefrontToken() {
  return (
    process.env.SHOPIFY_STOREFRONT_TOKEN ||
    process.env.SHOPIFY_STOREFRONT_ACCESS_TOKEN ||
    process.env.SHOPIFY_STORE_FRONT_TOKEN ||
    process.env.SHOPIFY_API_KEY ||
    ""
  );
}

async function shopifyStorefrontRequest(query, variables) {
  const token = getStorefrontToken();
  if (!process.env.SHOPIFY_STORE || !token) {
    throw new Error("Shopify storefront env vars are not configured");
  }

  const response = await axios.post(
    `https://${process.env.SHOPIFY_STORE}/api/2024-04/graphql.json`,
    { query, variables },
    {
      headers: {
        "X-Shopify-Storefront-Access-Token": token,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    }
  );

  if (Array.isArray(response?.data?.errors) && response.data.errors.length) {
    throw new Error(response.data.errors[0]?.message || "Shopify storefront error");
  }

  return response.data?.data || {};
}

async function createOtpCustomer({ phone, firstName, lastName }) {
  const email = makeOtpCustomerEmail(phone);
  const password = makeOtpCustomerPassword(phone);

  const data = await shopifyStorefrontRequest(
    `
      mutation CreateOtpCustomer($input: CustomerCreateInput!) {
        customerCreate(input: $input) {
          customer { id }
          customerUserErrors { message }
        }
      }
    `,
    {
      input: {
        email,
        password,
        phone,
        firstName: firstName || "Customer",
        lastName: lastName || "Customer",
      },
    }
  );

  const errors = data?.customerCreate?.customerUserErrors || [];
  if (errors.length) {
    const errMsg = String(errors[0]?.message || "");
    if (errMsg.toLowerCase().includes("phone") && errMsg.toLowerCase().includes("taken")) {
      throw new Error("This phone number is already registered to an email account. Please log in using your email and password.");
    }
    if (!errMsg.toLowerCase().includes("already")) {
      throw new Error(errMsg || "Unable to create customer");
    }
  }

  return { email, password };
}

async function loginOtpCustomer(phone) {
  const email = makeOtpCustomerEmail(phone);
  const password = makeOtpCustomerPassword(phone);

  const data = await shopifyStorefrontRequest(
    `
      mutation LoginOtpCustomer($input: CustomerAccessTokenCreateInput!) {
        customerAccessTokenCreate(input: $input) {
          customerAccessToken {
            accessToken
            expiresAt
          }
          customerUserErrors { message }
        }
      }
    `,
    {
      input: { email, password },
    }
  );

  const errors = data?.customerAccessTokenCreate?.customerUserErrors || [];
  const token = data?.customerAccessTokenCreate?.customerAccessToken;
  if (errors.length || !token) {
    throw new Error(errors[0]?.message || "Unable to login customer");
  }

  return token;
}

async function getShopifyCustomerByPhone(phone) {
  if (!phone) return null;
  
  try {
    const query = encodeURIComponent(`phone:${phone.trim()}`);
    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    if (response?.data?.customers?.[0]) {
      return response.data.customers[0];
    }
  } catch (err) {
    console.error("Search customer by E164 phone failed:", err.message);
  }

  try {
    const digitsOnly = phone.replace(/\D/g, "");
    const query = encodeURIComponent(`phone:${digitsOnly}`);
    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    if (response?.data?.customers?.[0]) {
      return response.data.customers[0];
    }
  } catch (err) {
    console.error("Search customer by digits phone failed:", err.message);
  }

  try {
    const digitsOnly = phone.replace(/\D/g, "");
    if (digitsOnly.length > 10) {
      const tenDigits = digitsOnly.substring(digitsOnly.length - 10);
      const query = encodeURIComponent(`phone:${tenDigits}`);
      const response = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );
      if (response?.data?.customers?.[0]) {
        return response.data.customers[0];
      }
    }
  } catch (err) {
    console.error("Search customer by 10-digit phone failed:", err.message);
  }

  return null;
}

async function getShopifyCustomerByEmail(email) {
  if (!email) return null;
  try {
    const query = encodeURIComponent(`email:${String(email).trim().toLowerCase()}`);
    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/search.json?query=${query}`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    if (response?.data?.customers?.[0]) {
      return response.data.customers[0];
    }
  } catch (err) {
    console.error("Search customer by email failed:", err.message);
  }
  return null;
}

async function updateShopifyCustomerPassword(customerId, newPassword) {
  const cleanId = String(customerId || "").replace(/^gid:\/\/shopify\/Customer\//, "");
  await axios.put(
    `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/${cleanId}.json`,
    {
      customer: {
        id: cleanId,
        password: newPassword,
        password_confirmation: newPassword,
      },
    },
    {
      headers: {
        "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
      },
    }
  );
}

async function loginOtpCustomerWithRealEmail(email, phone) {
  const password = makeOtpCustomerPassword(phone);

  const data = await shopifyStorefrontRequest(
    `
      mutation LoginOtpCustomer($input: CustomerAccessTokenCreateInput!) {
        customerAccessTokenCreate(input: $input) {
          customerAccessToken {
            accessToken
            expiresAt
          }
          customerUserErrors { message }
        }
      }
    `,
    {
      input: { email, password },
    }
  );

  const errors = data?.customerAccessTokenCreate?.customerUserErrors || [];
  const token = data?.customerAccessTokenCreate?.customerAccessToken;
  if (errors.length || !token) {
    throw new Error(errors[0]?.message || "Unable to login customer");
  }

  return token;
}

async function loginCustomerWithStorefront(email, password) {
  const data = await shopifyStorefrontRequest(
    `
      mutation LoginCustomer($input: CustomerAccessTokenCreateInput!) {
        customerAccessTokenCreate(input: $input) {
          customerAccessToken {
            accessToken
            expiresAt
          }
          customerUserErrors { message }
        }
      }
    `,
    {
      input: { email, password },
    }
  );

  const errors = data?.customerAccessTokenCreate?.customerUserErrors || [];
  const token = data?.customerAccessTokenCreate?.customerAccessToken;
  if (errors.length || !token) {
    throw new Error(errors[0]?.message || "Unable to login customer");
  }

  return token;
}

async function getOrCreateOtpCustomerToken({ phone, firstName, lastName }) {
  try {
    return await loginOtpCustomer(phone);
  } catch (_) {
    // Check if the phone is registered to an existing customer account in Shopify
    const existingCustomer = await getShopifyCustomerByPhone(phone);
    if (existingCustomer) {
      const password = makeOtpCustomerPassword(phone);
      const targetEmail = existingCustomer.email || makeOtpCustomerEmail(phone);
      const cleanId = String(existingCustomer.id || "").replace(/^gid:\/\/shopify\/Customer\//, "");

      const updatePayload = {
        id: cleanId,
        password: password,
        password_confirmation: password,
      };
      if (!existingCustomer.email) {
        updatePayload.email = targetEmail;
      }
      if (firstName && (!existingCustomer.first_name || existingCustomer.first_name === "Customer")) {
        updatePayload.first_name = firstName;
      }
      if (lastName && (!existingCustomer.last_name || existingCustomer.last_name === "Customer")) {
        updatePayload.last_name = lastName;
      }

      try {
        await axios.put(
          `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/${cleanId}.json`,
          { customer: updatePayload },
          {
            headers: {
              "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
            },
          }
        );
      } catch (updErr) {
        console.error("Failed to update existing customer credentials in Shopify:", updErr.response?.data || updErr.message);
      }

      return await loginOtpCustomerWithRealEmail(targetEmail, phone);
    }

    await createOtpCustomer({ phone, firstName, lastName });
    return await loginOtpCustomer(phone);
  }
}

async function getShiprocketToken() {
  const cached = cache.get(SHIPROCKET_TOKEN_CACHE_KEY);
  if (cached) return cached;

  if (!process.env.SHIPROCKET_EMAIL || !process.env.SHIPROCKET_PASSWORD) {
    const err = new Error("Shiprocket env vars not configured");
    err.code = "SHIPROCKET_ENV_MISSING";
    throw err;
  }

  const response = await axios.post(
    "https://apiv2.shiprocket.in/v1/external/auth/local/register/login",
    {
      email: process.env.SHIPROCKET_EMAIL,
      password: process.env.SHIPROCKET_PASSWORD,
    },
    { timeout: 10000 }
  );

  const token = response?.data?.token;
  if (!token) {
    const err = new Error("Shiprocket auth failed");
    err.data = response?.data;
    throw err;
  }

  // Token is generally valid for 24h; cache for 23h to be safe.
  cache.set(SHIPROCKET_TOKEN_CACHE_KEY, token, 23 * 60 * 60);
  return token;
}

function normalizeShiprocketStatus(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";

  // Shiprocket frequently returns short status codes.
  // Map the requested codes to clean labels; otherwise return raw as-is.
  const code = s.toUpperCase();
  switch (code) {
    case "DLVD":
      return "Delivered";
    case "OFD":
      return "Out for Delivery";
    case "PKD":
      return "Picked Up";
    case "IT":
      return "In Transit";
    case "RTO":
      return "Returned";
    case "CANC":
      return "Cancelled";
    case "SHIPPED":
      return "Shipped";
    case "DELIVERY_FAILED":
    case "DELIVERY FAIL":
    case "DELIVERY FAILED":
    case "FAILED":
      return "Delivery Failed";
    default:
      // Common full-text variants (case-insensitive) — keep output consistent for timeline mapping.
      if (code === "DELIVERED") return "Delivered";
      if (code === "OUT FOR DELIVERY" || code === "OUT_FOR_DELIVERY") return "Out for Delivery";
      if (code === "IN TRANSIT" || code === "IN_TRANSIT") return "In Transit";
      if (code === "PICKED UP" || code === "PICKED_UP") return "Picked Up";
      if (code === "RETURN TO ORIGIN" || code === "RETURN_TO_ORIGIN") return "Returned";
      if (code === "RTO IN TRANSIT" || code === "RTO_IN_TRANSIT") return "Returned";
      if (code === "DELIVERY FAILED" || code === "DELIVERY_FAILED") return "Delivery Failed";
      return s;
  }
}

function formatPrettyDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function formatShortMonthDay(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatEtaRangeFromDateOnly(yyyyMmDd) {
  const s = String(yyyyMmDd || "").trim();
  if (!s) return null;
  const d0 = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d0.getTime())) return null;
  const d1 = new Date(d0.getTime() + 24 * 60 * 60 * 1000);
  const a = formatShortMonthDay(d0);
  const b = formatShortMonthDay(d1);
  if (!a) return null;
  if (!b) return a;
  return `${a} - ${b}`;
}

function getDisplayStatus(order) {
  const financial = String(
    order?.financial_status || order?.financialStatus || order?.displayFinancialStatus || ""
  )
    .trim()
    .toLowerCase();

  const fulfillment = String(
    order?.fulfillment_status || order?.fulfillmentStatus || order?.displayFulfillmentStatus || ""
  )
    .trim()
    .toLowerCase();

  const cancelReason = order?.cancel_reason || order?.cancelReason || null;
  const cancelledAt = order?.cancelled_at || order?.cancelledAt || null;

  // Priority order — check top to bottom:
  if (cancelReason || cancelledAt) return "Cancelled";
  if (financial === "voided") return "Cancelled";
  if (financial === "refunded") return "Refunded";
  if (financial === "partially_refunded") return "Partially Refunded";
  // NOTE: "Fulfilled" in Shopify generally means the order has been shipped/fulfilled,
  // not necessarily delivered to the customer. We only show "Delivered" when the
  // shipping provider (Shiprocket) indicates delivery.
  if (fulfillment === "fulfilled" || fulfillment === "in_progress") return "Shipped";
  if (fulfillment === "partial" || fulfillment === "partially_fulfilled") return "Partially Shipped";
  if (financial === "paid" || financial === "partially_paid") return "Confirmed";
  // Keep lifecycle simple for customers: show Confirmed initially.
  if (financial === "pending") return "Confirmed";
  return "Processing";
}

function toIsoDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function toIsoDateOnly(value) {
  const iso = toIsoDate(value);
  return iso ? iso.slice(0, 10) : null;
}

function parseShiprocketDdMmmYyyyTime(value) {
  const s = String(value || "").trim();
  if (!s) return null;

  // Expected like: "20 Jul, 2025 14:30" (may be with/without comma).
  const m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})[,]?\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;

  const day = Number(m[1]);
  const mon = String(m[2]).toLowerCase();
  const year = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;

  const monthMap = {
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    may: 4,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    oct: 9,
    nov: 10,
    dec: 11,
  };

  const monthIndex = monthMap[mon];
  if (monthIndex === undefined) return null;

  // Shiprocket times are usually local; we keep it as local time and serialize to ISO.
  const d = new Date(year, monthIndex, day, hour, minute, second);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function extractShiprocketEDD(payload) {
  const etdRaw = payload?.tracking_data?.etd;
  const d = parseShiprocketDdMmmYyyyTime(etdRaw);
  if (!d) return null;
  return d.toISOString().slice(0, 10);
}

function extractShiprocketEvents(payload) {
  const events = [];

  const rawScans = payload?.tracking_data?.shipment_track_activities || [];

  if (Array.isArray(rawScans)) {
    for (const e of rawScans) {
      const rawTime = e?.activity_date || null;
      const parsed = parseShiprocketDdMmmYyyyTime(rawTime) || new Date(rawTime);
      const time = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null;

      const location = e?.location || "";
      const description = e?.activity || "";

      if (time || location || description) {
        events.push({
          time,
          location: String(location || ""),
          description: String(description || ""),
        });
      }
    }
  }

  return events;
}

async function fetchShiprocketTrackingByAwb(awb, opts) {
  const token = await getShiprocketToken();

  const awbStr = String(awb || "").trim();
  if (!awbStr) {
    const err = new Error("Invalid AWB");
    err.code = "SHIPROCKET_AWB_INVALID";
    throw err;
  }

  const cacheKey = `${SHIPROCKET_TRACKING_CACHE_PREFIX}${awbStr}`;
  const force = Boolean(opts?.force);
  const cached = force ? null : cache.get(cacheKey);
  if (cached) {
    orderLog("[shiprocket] track:cache_hit", { awb: awbStr });
    return cached;
  }

  orderLog("[shiprocket] track:request", { awb: awbStr });

  const response = await axios.get(
    `https://apiv2.shiprocket.in/v1/external/courier/track/awb/${encodeURIComponent(awbStr)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 8000,
    }
  );

  const payload = response?.data || {};

  const statusRaw =
    payload?.tracking_data?.current_status ||
    payload?.tracking_data?.shipment_track?.[0]?.current_status ||
    payload?.tracking_data?.shipment_track?.[0]?.status ||
    "";

  const status = normalizeShiprocketStatus(statusRaw);
  const estimatedDelivery = extractShiprocketEDD(payload);
  const events = extractShiprocketEvents(payload);

  orderLog("[shiprocket] track:response", {
    httpStatus: response?.status,
    statusRaw: String(statusRaw || ""),
    status,
    estimatedDelivery,
    eventsCount: Array.isArray(events) ? events.length : 0,
  });

  const result = { status, estimatedDelivery, events, raw: payload };
  // Cache briefly to reduce API calls from app refresh/polling.
  cache.set(cacheKey, result, 30);
  return result;
}



app.use(cors());
app.use("/assets", express.static(path.join(__dirname, "assets")));
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf.toString();
  }
}));

app.use("/api/notifications", require("./routes/notificationRoutes"));
app.use("/api/webhooks", require("./routes/webhookRoutes"));
app.use("/api/rewards", require("./routes/rewardRoutes"));

app.use((req, res, next) => {
  res.locals.reqId = res.locals.reqId || newReqId();
  next();
});

app.use("/api/order", (req, res, next) => {
  const reqId = res.locals.reqId;
  const startedAt = Date.now();

  const bodyKeys =
    req.method === "GET" || !req.body || typeof req.body !== "object"
      ? null
      : Object.keys(req.body);

  orderLog(`[${reqId}] order:req`, {
    method: req.method,
    url: req.originalUrl,
    params: req.params,
    query: req.query,
    bodyKeys,
  });

  res.on("finish", () => {
    orderLog(`[${reqId}] order:res`, {
      statusCode: res.statusCode,
      ms: Date.now() - startedAt,
    });
  });

  next();
});

function requireAdminMonitor(req, res, next) {
  if (!ADMIN_MONITOR_TOKEN) return res.status(503).json({ error: "Admin monitor token not configured" });
  const token = String(req.headers["x-admin-token"] || "").trim();
  if (!token || token !== ADMIN_MONITOR_TOKEN) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function toOrderGid(id) {
  const raw = decodeURIComponent(String(id || "")).trim();
  if (!raw) return null;

  if (raw.startsWith("gid://shopify/Order/")) return raw;

  if (/^\d+$/.test(raw)) {
    return `gid://shopify/Order/${raw}`;
  }

  // If caller sends an already-URL-encoded gid (or other gid), allow only Order gids.
  if (raw.startsWith("gid://")) {
    return raw.includes("gid://shopify/Order/") ? raw : null;
  }

  return null;
}

function formatMoney(amount, currency = "INR") {
  const num = Number(amount || 0);
  if (Number.isNaN(num)) return `${currency} 0.00`;
  return `${currency} ${num.toFixed(2)}`;
}

function calculateShipping(cartSubtotal, isCod = false) {
  const amount = Number(cartSubtotal || 0);
  if (amount >= 1500) {
    return { title: "Free Shipping", price: "0.00", code: "FREE" };
  }
  return isCod
    ? { title: "COD Shipping",      price: "120.00", code: "COD" }
    : { title: "Standard Shipping", price: "99.00",  code: "FLAT" };
}

function getShippingForCart(cart, cartSubtotal) {
  if (!Array.isArray(cart) || cart.length === 0) {
    return calculateShipping(cartSubtotal, false);
  }
  
  let shipping = 0;
  let hasRegularProduct = false;
  
  for (const item of cart) {
    const handle = String(item.handle || "").trim().toLowerCase();
    const qty = Number(item.quantity || item.qty || 1);
    
    if (handle === "portable-makeup-artist-chair-with-headrest") {
      shipping += 300 * qty;
    } else if (
      handle === "premium-edition-vanity-bag-with-6-pouches" ||
      handle === "makeup-mystery-vanity-bag-with-6-pouches" ||
      handle === "beyond-vanity-bag" ||
      handle === "makeup-mystery-hair-makeup-vanity-bag-with-4-pouches" ||
      handle === "beyond-box-makeup-vanity"
    ) {
      shipping += 480 * qty;
    } else {
      hasRegularProduct = true;
    }
  }
  
  if (hasRegularProduct) {
    shipping += 99;
  }
  
  return {
    title: shipping === 0 ? "Free Shipping" : "Standard Shipping",
    price: shipping.toFixed(2),
    code: shipping === 0 ? "FREE" : "FLAT",
  };
}

function toProductGid(productIdOrGid) {
  const raw = decodeURIComponent(String(productIdOrGid || "")).trim();
  if (!raw) return null;

  if (raw.startsWith("gid://shopify/Product/")) return raw;
  if (/^\d+$/.test(raw)) return `gid://shopify/Product/${raw}`;

  if (raw.startsWith("gid://")) {
    return raw.includes("gid://shopify/Product/") ? raw : null;
  }

  return null;
}

async function hasPurchasedProduct({ email, productGid }) {
  if (!email || !productGid) return false;
  if (!process.env.SHOPIFY_STORE || !process.env.SHOPIFY_ADMIN_TOKEN) return false;

  const url = `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`;
  const response = await axios.post(
      url,
      {
        query: `
          query OrdersByEmail($query: String!) {
            orders(first: 25, query: $query, sortKey: CREATED_AT, reverse: true) {
              edges {
                node {
                  id
                  lineItems(first: 100) {
                    edges {
                      node {
                        product { id }
                      }
                    }
                  }
                }
              }
            }
          }
        `,
        variables: { query: `email:${email}` },
      },
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

  const data = response.data;
  if (data?.errors?.length) return false;

  const orders = data?.data?.orders?.edges || [];
  for (const edge of orders) {
    const lineItems = edge?.node?.lineItems?.edges || [];
    for (const li of lineItems) {
      const id = li?.node?.product?.id;
      if (id && String(id) === String(productGid)) return true;
    }
  }

  return false;
}

function requirePurchasedReview() {
  const raw = String(process.env.REQUIRE_PURCHASED_REVIEW ?? "true").trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "no" || raw === "off");
}

async function fetchOrderForInvoice(orderGid) {
  const numericId = String(orderGid)
    .replace("gid://shopify/Order/", "")
    .split("?")[0]
    .trim();
  const graphOrderId = String(orderGid || "").includes("gid://shopify/Order/")
    ? String(orderGid).split("?")[0].trim()
    : `gid://shopify/Order/${numericId}`;

  orderLog("[invoice] shopify:request", { orderGid: String(orderGid), numericId });

  const response = await axios.get(
    `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders/${numericId}.json`,
    {
      headers: {
        "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
      },
      timeout: 10000,
    }
  );

  orderLog("[invoice] shopify:response", {
    httpStatus: response?.status,
    hasOrder: Boolean(response?.data?.order),
  });

  const order = response?.data?.order;

  orderLog("[invoice] order:summary", {
    id: order?.id,
    name: order?.name,
    financial_status: order?.financial_status,
    fulfillment_status: order?.fulfillment_status,
    cancelled_at: order?.cancelled_at,
    cancel_reason: order?.cancel_reason,
  });

  if (!order) return null;

  const debugInvoice = String(process.env.DEBUG_INVOICE || "").trim() === "1";
  if (debugInvoice) {
    console.log("billing_address:", JSON.stringify(order.billing_address));
    console.log("shipping_address:", JSON.stringify(order.shipping_address));
  }

  // Shopify REST order responses sometimes omit address PII (name/address1/phone) while the Admin GraphQL
  // order query still returns the full address. Fetch addresses via GraphQL and use them as the source of truth.
  let graphOrder = null;
  try {
    const graphResp = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
      {
        query: `
          query OrderInvoiceAddresses($id: ID!) {
            order(id: $id) {
              id
              email
              phone
              customer {
                firstName
                lastName
                email
                phone
              }
              billingAddress {
                name
                firstName
                lastName
                address1
                address2
                city
                province
                country
                zip
                phone
              }
              shippingAddress {
                name
                firstName
                lastName
                address1
                address2
                city
                province
                country
                zip
                phone
              }
            }
          }
        `,
        variables: { id: graphOrderId },
      },
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
        timeout: 10000,
      }
    );

    const data = graphResp?.data;
    if (data?.errors?.length) {
      orderLog("[invoice] shopify_graphql:error", { errors: data.errors });
    } else {
      graphOrder = data?.data?.order || null;
      if (!graphOrder) {
        orderLog("[invoice] shopify_graphql:missing_order", { orderGid: String(orderGid), graphOrderId });
      }
    }
  } catch (e) {
    orderLog("[invoice] shopify_graphql:exception", { message: e?.message || String(e) });
  }

  if (debugInvoice && graphOrder) {
    console.log("billingAddress(GraphQL):", JSON.stringify(graphOrder.billingAddress));
    console.log("shippingAddress(GraphQL):", JSON.stringify(graphOrder.shippingAddress));
  }

  const noteAttrs = {};
  (order.note_attributes || []).forEach((attr) => {
    if (!attr?.name) return;
    noteAttrs[attr.name] = attr.value;
  });

  const strOrEmpty = (v) => String(v || "").trim();

  const pickStr = (obj, keys) => {
    for (const key of keys) {
      const val = strOrEmpty(obj?.[key]);
      if (val) return val;
    }
    return "";
  };

  const pickStrFrom = (objs, keys) => {
    for (const obj of objs) {
      const val = pickStr(obj, keys);
      if (val) return val;
    }
    return "";
  };

  const nameFromParts = (obj) => {
    const name = pickStr(obj, ["name"]);
    if (name) return name;

    const first = pickStr(obj, ["first_name", "firstName"]);
    const last = pickStr(obj, ["last_name", "lastName"]);
    return [first, last].filter(Boolean).join(" ").trim();
  };

  const billingRaw =
    graphOrder?.billingAddress ||
    order.billing_address ||
    order.billingAddress ||
    {};
  const shippingRaw =
    graphOrder?.shippingAddress ||
    order.shipping_address ||
    order.shippingAddress ||
    {};

  const customerName =
    nameFromParts(graphOrder?.customer) ||
    nameFromParts(order.customer) ||
    nameFromParts(billingRaw) ||
    nameFromParts(shippingRaw) ||
    "Customer";

  const customerEmail =
    graphOrder?.email ||
    graphOrder?.customer?.email ||
    order.email ||
    order.contact_email ||
    order.customer?.email ||
    "";

  const customerPhone =
    noteAttrs["Customer Phone"] ||
    billingRaw?.phone ||
    shippingRaw?.phone ||
    graphOrder?.phone ||
    graphOrder?.customer?.phone ||
    order.customer?.phone ||
    "";

  // Some Shopify orders (esp. certain payment flows) may have an empty billing_address even though
  // shipping_address is populated. For invoices, fall back to whichever address has data.
  const billingName =
    nameFromParts(billingRaw) ||
    nameFromParts(shippingRaw) ||
    customerName;
  const shippingName =
    nameFromParts(shippingRaw) ||
    nameFromParts(billingRaw) ||
    customerName;

  const billingAddress = {
    name: billingName,
    address1: pickStrFrom([billingRaw, shippingRaw], ["address1"]) || "",
    address2: pickStrFrom([billingRaw, shippingRaw], ["address2"]) || "",
    city: pickStrFrom([billingRaw, shippingRaw], ["city"]) || "",
    province: pickStrFrom([billingRaw, shippingRaw], ["province"]) || "",
    country: pickStrFrom([billingRaw, shippingRaw], ["country"]) || "",
    zip: pickStrFrom([billingRaw, shippingRaw], ["zip"]) || "",
    phone: pickStrFrom([billingRaw, shippingRaw], ["phone"]) || customerPhone,
  };

  const shippingAddress = {
    name: shippingName,
    address1: pickStrFrom([shippingRaw, billingRaw], ["address1"]) || "",
    address2: pickStrFrom([shippingRaw, billingRaw], ["address2"]) || "",
    city: pickStrFrom([shippingRaw, billingRaw], ["city"]) || "",
    province: pickStrFrom([shippingRaw, billingRaw], ["province"]) || "",
    country: pickStrFrom([shippingRaw, billingRaw], ["country"]) || "",
    zip: pickStrFrom([shippingRaw, billingRaw], ["zip"]) || "",
    phone: pickStrFrom([shippingRaw, billingRaw], ["phone"]) || customerPhone,
  };

  const currency = order.currency || "INR";

  const shippingAmount =
    order.total_shipping_price_set?.shop_money?.amount ||
    order.shipping_lines?.[0]?.price ||
    "0";

  const discountCodes = Array.isArray(order.discount_codes) ? order.discount_codes : [];
  const appliedCouponsFromCodes = discountCodes
    .map((d) => String(d?.code || "").trim())
    .filter(Boolean)
    .join(", ");

  const couponDiscountFromCodes = discountCodes.reduce((sum, d) => {
    const a = Number(d?.amount || 0);
    return sum + (Number.isFinite(a) ? a : 0);
  }, 0);

  const couponDiscountFromNote = Number(noteAttrs["Coupon Discount"] || 0);
  const couponCodeFromNote = String(noteAttrs["Coupon Code"] || "").trim();
  const appliedCoupons = appliedCouponsFromCodes || couponCodeFromNote || "";
  const couponDiscountAmount = (couponDiscountFromCodes > 0
    ? couponDiscountFromCodes
    : (Number.isFinite(couponDiscountFromNote) ? couponDiscountFromNote : 0)
  ).toFixed(2);

  const shippingAmountFromNote = String(noteAttrs["Shipping Amount"] || "").trim();
  const shopifyShip = String(shippingAmount || "").trim();
  const noteShip = String(shippingAmountFromNote || "").trim();
  const finalShippingAmount = (
    Number(shopifyShip || 0) === 0 && Number(noteShip || 0) > 0
      ? noteShip
      : (shopifyShip || noteShip || "0")
  );

  const totalMrpFromNoteRaw = String(noteAttrs["Total MRP"] || "").trim();
  const subtotalForInvoice = totalMrpFromNoteRaw ? totalMrpFromNoteRaw : (order.subtotal_price || "0");

  const finalPayableFromNoteRaw = String(noteAttrs["Final Payable"] || "").trim();
  const totalForInvoice = finalPayableFromNoteRaw
    ? finalPayableFromNoteRaw
    : (order.current_total_price || order.total_price || "0");

  const subtotalNum = Number(subtotalForInvoice || 0);
  const currentTotalNum = Number(totalForInvoice || 0);
  const shippingNum = Number(finalShippingAmount || 0);
  const couponDiscNum = Number(couponDiscountAmount || 0);
  const productDiscountAmount = Math.max(
    0,
    subtotalNum - currentTotalNum + shippingNum - couponDiscNum
  ).toFixed(2);

  return {
    id: order.admin_graphql_api_id || `gid://shopify/Order/${numericId}`,
    name: order.name || "-",
    createdAt: order.created_at || null,
    processedAt: order.processed_at || order.created_at || null,
    displayFinancialStatus: (order.financial_status || "pending").toUpperCase(),
    displayFulfillmentStatus: (order.fulfillment_status || "unfulfilled").toUpperCase(),
    displayStatus: getDisplayStatus(order),

    customerName,
    customerEmail,
    customerPhone,

    billingAddress,
    shippingAddress,

    subtotalPriceSet: {
      shopMoney: {
        amount: subtotalForInvoice,
        currencyCode: currency,
      },
    },
    totalShippingPriceSet: {
      shopMoney: {
        amount: finalShippingAmount,
        currencyCode: currency,
      },
    },
    currentTotalPriceSet: {
      shopMoney: {
        amount: totalForInvoice,
        currencyCode: currency,
      },
    },
    totalTaxSet: {
      shopMoney: {
        amount: order.total_tax || "0",
        currencyCode: currency,
      },
    },
    lineItems: {
      edges: (order.line_items || []).map((item) => ({
        node: {
          title: item.title || "Item",
          quantity: item.quantity || 1,
          variantTitle: item.variant_title || "",
          originalUnitPriceSet: {
            shopMoney: {
              amount: item.price || "0",
              currencyCode: currency,
            },
          },
        },
      })),
    },
    shippingCharge: finalShippingAmount,
    shippingTitle: order.shipping_lines?.[0]?.title || "Shipping",
    isFreeShipping: Number(finalShippingAmount) === 0,
    shippingAmount: finalShippingAmount,
    couponDiscountAmount,
    appliedCoupons,
    couponCode: appliedCoupons || null,
    couponDiscount: couponDiscountAmount,
    productDiscount: productDiscountAmount,
  };
}

async function fetchOrderForTracking(orderGid) {
  const url = `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`;

  orderLog("[tracking] shopify:request", { orderGid: String(orderGid) });

  const response = await axios.post(
    url,
    {
      query: `
        query OrderForTracking($id: ID!) {
          order(id: $id) {
            id
            name
            createdAt
            processedAt
            displayFinancialStatus
            displayFulfillmentStatus
            cancelReason
            cancelledAt
            fulfillments {
              status
              createdAt
              trackingInfo {
                number
                url
                company
              }
            }
          }
        }
      `,
      variables: { id: orderGid },
    },
    {
      headers: {
        "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
      },
      timeout: 10000,
    }
  );

  const data = response.data;

  orderLog("[tracking] shopify:response", {
    httpStatus: response?.status,
    hasErrors: Boolean(data?.errors?.length),
    orderName: data?.data?.order?.name,
    displayFinancialStatus: data?.data?.order?.displayFinancialStatus,
    displayFulfillmentStatus: data?.data?.order?.displayFulfillmentStatus,
    fulfillmentCount: Array.isArray(data?.data?.order?.fulfillments) ? data.data.order.fulfillments.length : 0,
  });

  if (data?.errors?.length) {
    const msg = data.errors[0]?.message || "Shopify GraphQL error";
    const err = new Error(msg);
    err.shopifyErrors = data.errors;
    throw err;
  }

  return data?.data?.order || null;
}

function buildOrderTrackingTimeline(order) {
  const createdAt = order?.createdAt || null;
  const processedAt = order?.processedAt || null;
  const fulfillmentStatus = String(order?.displayFulfillmentStatus || "").toUpperCase();

  const fulfillments = Array.isArray(order?.fulfillments) ? order.fulfillments : [];
  const hasFulfillment = fulfillments.length > 0;

  // Delivered is driven by Shiprocket tracking; Shopify fulfillment does not mean delivered.
  // This timeline is only a Shopify fallback when Shiprocket data is not available.
  const delivered = false;
  const shipped =
    fulfillmentStatus === "FULFILLED" ||
    fulfillmentStatus === "IN_PROGRESS" ||
    fulfillmentStatus === "PARTIALLY_FULFILLED" ||
    hasFulfillment;

  // Shopify does not expose "Out for delivery" in Admin API without integrating a shipping provider.
  // We mark it true only when shipped + tracking exists (best-effort), otherwise false.
  const firstTracking = (() => {
    for (const f of fulfillments) {
      const infos = Array.isArray(f?.trackingInfo) ? f.trackingInfo : [];
      const t = infos.find((x) => x?.number || x?.url || x?.company);
      if (t) return t;
    }
    return null;
  })();

  const outForDelivery = Boolean(shipped && firstTracking);

  orderLog("[timeline] computed", {
    orderId: order?.id,
    orderName: order?.name,
    fulfillmentStatus,
    fulfillments: fulfillments.length,
    shipped,
    delivered,
    outForDelivery,
    tracking: firstTracking
      ? { number: firstTracking.number || null, company: firstTracking.company || null, url: firstTracking.url || null }
      : null,
  });

  return {
    createdAt,
    processedAt,
    confirmedAt: hasFulfillment ? (fulfillments[0]?.createdAt || processedAt || createdAt) : (processedAt || createdAt),
    steps: [
      { key: "placed", label: "Order placed", completed: Boolean(createdAt), timestamp: createdAt },
      { key: "confirmed", label: "Confirmed", completed: Boolean(hasFulfillment), timestamp: hasFulfillment ? (fulfillments[0]?.createdAt || processedAt || createdAt) : null },
      { key: "shipped", label: "Shipped", completed: Boolean(shipped), timestamp: shipped ? (fulfillments[0]?.createdAt || processedAt || createdAt) : null },
      { key: "out_for_delivery", label: "Out for delivery", completed: Boolean(outForDelivery), timestamp: null },
      { key: "delivered", label: "Delivered", completed: Boolean(delivered), timestamp: null },
    ],
    tracking: firstTracking
      ? {
          number: firstTracking.number || null,
          url: firstTracking.url || null,
          company: firstTracking.company || null,
        }
      : null,
  };
}

function buildInvoicePdfBuffer(order) {
  const doc = new PDFDocument({ size: "A4", margin: 0 });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const brandColor = "#EA0180";
  const darkColor  = "#1a1a2e";
  const grayColor  = "#6c757d";
  const lightGray  = "#f8f9fa";
  const borderColor = "#dee2e6";
  const M = 36;
  const pageW = doc.page.width;   // 595
  const pageH = doc.page.height;  // 842
  const cW = pageW - M * 2;       // 523

  const orderName = (() => {
    const r = String(order?.name || "").trim();
    if (!r || r.includes("gid://")) return "-";
    return r.startsWith("#") ? r : `#${r}`;
  })();

  const dateStr = (() => {
    const d = new Date(order?.processedAt || order?.createdAt || "");
    if (isNaN(d)) return "-";
    return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  })();

  const currency =
    order?.currentTotalPriceSet?.shopMoney?.currencyCode ||
    order?.subtotalPriceSet?.shopMoney?.currencyCode ||
    "INR";

  const subtotal = Number(order?.subtotalPriceSet?.shopMoney?.amount || 0);
  const shipAmt  = Number(order?.shippingAmount || order?.totalShippingPriceSet?.shopMoney?.amount || 0);
  const tax      = Number(order?.totalTaxSet?.shopMoney?.amount || 0);
  const total    = Number(order?.currentTotalPriceSet?.shopMoney?.amount || 0);
  const couponDisc = Number(order?.couponDiscountAmount || 0);
  const productDisc = Math.max(
    0,
    subtotal - total + shipAmt - couponDisc
  );

  const ba = order?.billingAddress || {};
  const sa = order?.shippingAddress || {};

  const customerName = String(order?.customerName || "").trim();
  const customerEmail = String(order?.customerEmail || "").trim();
  const customerPhone = String(order?.customerPhone || "").trim();

  const safeCustomerName =
    customerName && customerName.trim() && customerName.trim().toLowerCase() !== "customer"
      ? customerName.trim()
      : "";

  const billCityProvince = [ba.city, ba.province].filter(Boolean).join(", ");
  const billZipCountry = [ba.zip, ba.country].filter(Boolean).join(", ");

  const shipCityProvince = [sa.city, sa.province].filter(Boolean).join(", ");
  const shipZipCountry = [sa.zip, sa.country].filter(Boolean).join(", ");

  const billLines = [
    { text: ba.name || safeCustomerName || null, bold: true },
    { text: customerEmail || null, bold: false },
    { text: ba.address1 || null, bold: false },
    { text: ba.address2 || null, bold: false },
    { text: billCityProvince || null, bold: false },
    { text: billZipCountry || null, bold: false },
    { text: ba.phone || customerPhone || null, bold: false },
  ].filter((l) => l.text && String(l.text).trim().length > 0);
  if (!billLines.length) billLines.push({ text: "-", bold: false });

  const shipLines = [
    { text: sa.name || safeCustomerName || null, bold: true },
    { text: sa.address1 || null, bold: false },
    { text: sa.address2 || null, bold: false },
    { text: shipCityProvince || null, bold: false },
    { text: shipZipCountry || null, bold: false },
    { text: sa.phone || customerPhone || null, bold: false },
  ].filter((l) => l.text && String(l.text).trim().length > 0);
  if (!shipLines.length) shipLines.push({ text: "-", bold: false });

  function text1Line(text, x, y, opts) {
    doc.text(String(text || ""), x, y, { ...(opts || {}), lineBreak: false, ellipsis: true });
  }

  // ── HEADER (0–56) — compact ──
  doc.rect(0, 0, pageW, 56).fill(brandColor);

  const logoCandidates = [
    path.join(__dirname, "assets", "logo.png"),
    path.join(__dirname, "assets", "Logo.png"),
    path.join(__dirname, "assets", "logo.jpg"),
    path.join(__dirname, "src", "assets", "logo.png"),
    path.join(__dirname, "images", "logo.png"),
    path.join(__dirname, "public", "logo.png"),
    path.join(__dirname, "public", "images", "logo.png"),
  ];

  const logoPath = logoCandidates.find((p) => fs.existsSync(p)) || null;

  if (logoPath) {
    // No white circle — just render logo directly, fitted to height
    doc.roundedRect(M, 8, 120, 40, 4).fill("#ffffff");
    doc.image(logoPath, M + 2, 9, { height: 38, fit: [116, 38] });
  } else {
    doc.circle(M + 16, 28, 14).fill("#ffffff");
    doc.fillColor("#EA0180").font("Helvetica-Bold").fontSize(14)
      .text("M", M + 9, 22, { width: 14, align: "center" });
  }

  // Brand name starts after logo — push right enough
  const textStartX = M + 130;
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(13)
    .text("Makeup Mystery India", textStartX, 16);
  doc.fillColor("rgba(255,255,255,0.80)").font("Helvetica").fontSize(7.5)
    .text("Premium Beauty & Cosmetics  \u00B7  makeupmysteryindia.in", textStartX, 32);

  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(22)
    .text("INVOICE", 0, 17, { width: pageW - M, align: "right" });

  // ── META ROW (64–108) ──
  const metaY = 64;
  doc.fillColor(darkColor).font("Helvetica-Bold").fontSize(7.5).text("INVOICE NUMBER", M, metaY);
  doc.fillColor(brandColor).font("Helvetica-Bold").fontSize(11).text(orderName, M, metaY + 11);
  doc.fillColor(grayColor).font("Helvetica").fontSize(7.5).text("Invoice Date", M, metaY + 27);
  doc.fillColor(darkColor).font("Helvetica").fontSize(8.5).text(dateStr, M, metaY + 38);

  const statusTxt = String(order?.displayFinancialStatus || "PAID").toUpperCase();
  const badgeClr = statusTxt === "PAID" ? "#28a745" : "#ffc107";
  const bX = pageW - M - 80;
  doc.roundedRect(bX, metaY, 80, 20, 3).fill(badgeClr);
  doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9)
    .text(statusTxt, bX, metaY + 6, { width: 80, align: "center" });
  doc.fillColor(grayColor).font("Helvetica").fontSize(7.5)
    .text(String(order?.displayFulfillmentStatus || "UNFULFILLED"), bX, metaY + 28, { width: 80, align: "center" });

  // ── DIVIDER ──
  doc.strokeColor(borderColor).lineWidth(0.5).moveTo(M, 112).lineTo(pageW - M, 112).stroke();

  // ── BILL / SHIP BOXES (118–...) ──
  const boxY = 118;
  const lineH = 11;

  const isSameAddress =
    (ba.address1 || "") === (sa.address1 || "") &&
    (ba.city || "") === (sa.city || "") &&
    (ba.zip || "") === (sa.zip || "");

  const renderAddressLines = (lines, x, yStart, width) => {
    let y = yStart;
    lines.forEach((l) => {
      const isBold = Boolean(l.bold);
      doc
        .fillColor(isBold ? darkColor : grayColor)
        .font(isBold ? "Helvetica-Bold" : "Helvetica")
        .fontSize(isBold ? 8.5 : 7.5);
      text1Line(l.text, x, y, { width });
      y += isBold ? 13 : lineH;
    });
    return y;
  };

  let boxH;
  let tableStartY;

  if (isSameAddress) {
    boxH = Math.max(60, 20 + shipLines.length * lineH + 6);

    doc.rect(M, boxY, cW, boxH).fillAndStroke(lightGray, borderColor);
    doc.rect(M, boxY, 175, 13).fill(brandColor);
    doc.fillColor("#fff").font("Helvetica-Bold").fontSize(6.5)
      .text("BILLING & SHIPPING ADDRESS", M + 5, boxY + 4);

    renderAddressLines(shipLines, M + 6, boxY + 18, cW - 12);

    tableStartY = boxY + boxH + 8;
  } else {
    const colW = (cW - 14) / 2;
    boxH = Math.max(60, 20 + Math.max(billLines.length, shipLines.length) * lineH + 6);

    // Bill To
    doc.rect(M, boxY, colW, boxH).fillAndStroke(lightGray, borderColor);
    doc.rect(M, boxY, 44, 13).fill(brandColor);
    doc.fillColor("#fff").font("Helvetica-Bold").fontSize(6.5)
      .text("BILL TO", M + 5, boxY + 4);
    renderAddressLines(billLines, M + 6, boxY + 18, colW - 12);

    // Ship To
    const sX = M + colW + 14;
    doc.rect(sX, boxY, colW, boxH).fillAndStroke(lightGray, borderColor);
    doc.rect(sX, boxY, 46, 13).fill(darkColor);
    doc.fillColor("#fff").font("Helvetica-Bold").fontSize(6.5)
      .text("SHIP TO", sX + 5, boxY + 4);
    renderAddressLines(shipLines, sX + 6, boxY + 18, colW - 12);

    tableStartY = boxY + boxH + 8;
  }

  // ── ITEMS TABLE ──
  const tHdrH = 20;
  const tRowH = 22;
  const tY0 = tableStartY;

  const COL = {
    item:  { x: M,       w: 258 },
    qty:   { x: M + 262, w: 36  },
    unit:  { x: M + 302, w: 98  },
    total: { x: M + 404, w: 119 },
  };

  doc.rect(M, tY0, cW, tHdrH).fill(darkColor);
  doc.fillColor("#fff").font("Helvetica-Bold").fontSize(7.5);
  text1Line("ITEM DESCRIPTION", COL.item.x + 6, tY0 + 6, { width: COL.item.w - 6 });
  text1Line("QTY", COL.qty.x, tY0 + 6, { width: COL.qty.w, align: "center" });
  text1Line("UNIT PRICE", COL.unit.x, tY0 + 6, { width: COL.unit.w, align: "right" });
  text1Line("TOTAL", COL.total.x, tY0 + 6, { width: COL.total.w - 4, align: "right" });

  let rY = tY0 + tHdrH;
  const footerY = pageH - 42;
  const reserveBelowTable = 120;
  const maxTableBottom = footerY - reserveBelowTable;
  const maxRows = Math.max(0, Math.floor((maxTableBottom - rY) / tRowH));

  const edges = (order?.lineItems?.edges || []).slice(0, maxRows);
  edges.forEach((edge, idx) => {
    const nd = edge?.node || {};
    const qty = Number(nd.quantity || 0);
    const unit = Number(nd?.originalUnitPriceSet?.shopMoney?.amount || 0);
    const tot = unit * qty;
    const vari = String(nd.variantTitle || "").trim();
    const title = String(nd.title || "Item");
    const displayTitle = vari && vari.toLowerCase() !== "default title" ? `${title} - ${vari}` : title;

    doc.rect(M, rY, cW, tRowH).fill(idx % 2 === 0 ? "#ffffff" : lightGray);
    doc.strokeColor(borderColor).lineWidth(0.3).moveTo(M, rY + tRowH).lineTo(pageW - M, rY + tRowH).stroke();

    doc.fillColor(darkColor).font("Helvetica").fontSize(8);
    text1Line(displayTitle, COL.item.x + 6, rY + 6, { width: COL.item.w - 6 });
    text1Line(String(qty), COL.qty.x, rY + 6, { width: COL.qty.w, align: "center" });
    text1Line(`Rs. ${unit.toFixed(2)}`, COL.unit.x, rY + 6, { width: COL.unit.w, align: "right" });
    text1Line(`Rs. ${tot.toFixed(2)}`, COL.total.x, rY + 6, { width: COL.total.w - 4, align: "right" });

    rY += tRowH;
  });

  // ── TOTALS ──
  rY += 10;
  const tLblX = pageW - M - 210;
  const tValW = 100;
  const tLblW = 106;

  function tRow(lbl, val, bold, clr) {
    const fs = bold ? 9 : 8;
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs).fillColor(grayColor);
    text1Line(lbl, tLblX, rY, { width: tLblW });
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs).fillColor(clr || darkColor);
    text1Line(val, tLblX + tLblW, rY, { width: tValW, align: "right" });
    rY += bold ? 15 : 13;
  }

  tRow("Subtotal", `Rs. ${subtotal.toFixed(2)}`);

  if (productDisc > 0) {
    tRow("Discount", `-Rs. ${productDisc.toFixed(2)}`, false, "#28a745");
  }

  if (couponDisc > 0) {
    const couponLabel = order?.appliedCoupons
      ? `Coupon (${order.appliedCoupons})`
      : "Coupon Discount";
    tRow(couponLabel, `-Rs. ${couponDisc.toFixed(2)}`, false, "#28a745");
  }

  tRow(
    "Shipping",
    shipAmt === 0 ? "FREE" : `Rs. ${shipAmt.toFixed(2)}`,
    false,
    shipAmt === 0 ? "#28a745" : darkColor
  );

  if (tax > 0) tRow("Tax", `Rs. ${tax.toFixed(2)}`);

  doc.strokeColor(brandColor).lineWidth(1).moveTo(tLblX, rY + 2).lineTo(pageW - M, rY + 2).stroke();
  rY += 8;

  const totBgW = tLblW + tValW + 8;
  doc.rect(tLblX - 4, rY - 2, totBgW, 22).fill(brandColor);
  doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9.5);
  text1Line("TOTAL AMOUNT", tLblX, rY + 5, { width: tLblW });
  text1Line(`Rs. ${total.toFixed(2)}`, tLblX + tLblW, rY + 5, { width: tValW, align: "right" });

  // ── FOOTER (pinned) ──
  doc.rect(0, footerY, pageW, 42).fill(darkColor);
  doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9)
    .text("Thank you for your purchase!", 0, footerY + 8, { width: pageW, align: "center" });
  doc.fillColor("rgba(255,255,255,0.60)").font("Helvetica").fontSize(7)
    .text("support@makeupmysteryindia.com  |  makeupmysteryindia.in", 0, footerY + 24, { width: pageW, align: "center" });

  doc.end();
  return done;
}

 
/* ------------------ SCHEMA ------------------ */
const SectionSchema = new mongoose.Schema({
  title: String,
  type: String,
  order: Number,
  visible: { type: Boolean, default: true },
  settings: {
    layout: { type: String, default: "column" },
    columns: { type: Number, default: 4 },
    backgroundColor: { type: String, default: "#ffffff" },
    gradientStart: { type: String, default: "" },
    gradientEnd: { type: String, default: "" },
    backgroundImage: { type: String, default: "" },
    overlayOpacity: { type: Number, default: 0 },
    paddingTop: { type: Number, default: 16 },
    paddingBottom: { type: Number, default: 16 },
    borderRadius: { type: Number, default: 0 },
    containerWidth: { type: String, default: "full" },
     sliderStyle: { type: String, default: "small" }, 
  },
  items: [
    {
      title: String,
      collectionId: String,
      collectionHandle: String,  
      productId: String,
      image: String,
      visible: { type: Boolean, default: true },
      video: String,          // uploaded reel video
      thumbnail: String,      // reel cover image
    },
  ],
});

const Section = mongoose.model("Section", SectionSchema);

 
const ImageKit = require("imagekit");

const upload = multer(); // memory storage

const imagekit = new ImageKit({
  publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
  privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
  urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
});
/* ------------------ IMAGE UPLOAD ------------------ */
app.post("/api/upload", upload.single("image"), async (req, res) => {
  try {
    const file = req.file;

    const response = await imagekit.upload({
      file: file.buffer,
      fileName: Date.now() + "_" + file.originalname,
      folder: "uploads",
      useUniqueFileName: true,
    });

    res.json({
      imageUrl: response.url, // ✅ CLOUD URL
    });

  } catch (err) {
    console.error("Image upload error:", err);
    res.status(500).json({ error: "Upload failed" });
  }
});

app.post("/api/upload-video", upload.single("video"), async (req, res) => {
  try {
    const file = req.file;

    const response = await imagekit.upload({
      file: file.buffer,
      fileName: Date.now() + "_" + file.originalname,
      folder: "videos",
    });

    res.json({
      videoUrl: response.url, // ✅ CLOUD URL
    });

  } catch (err) {
    console.error("Video upload error:", err);
    res.status(500).json({ error: "Upload failed" });
  }
});

/* ================= SECTION API ================= */

app.get("/api/sections", async (req, res) => {
  try {
    // 🔥 1. check cache
    const cached = cache.get("sections");

    if (cached) {
      // cache hit
      return res.json(cached);
    }

    // 🔥 2. DB call
    // db hit
    const sections = await Section.find().sort({ order: 1 }).lean(); 

    // 🔥 3. save in cache
    cache.set("sections", sections);

    res.json(sections);

  } catch (err) {
    console.error("Sections fetch error:", err);
    res.status(500).json({ error: "Failed to load sections", details: err.message });
  }
});

app.post("/api/sections", async (req, res) => {
  try {
    const section = new Section(req.body);
    await section.save();

    cache.del("sections"); // 🔥 clear cache

    res.json(section);
  } catch (err) {
    console.error("Create section error:", err);
    res.status(500).json({});
  }
});

app.put("/api/sections/:id", async (req, res) => {
  try {
    const updated = await Section.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true }
    );

    cache.del("sections"); // 🔥 clear cache

    res.json(updated);
  } catch (err) {
    console.error("Update section error:", err);
    res.status(500).json({});
  }
});

app.delete("/api/sections/:id", async (req, res) => {
  try {
    await Section.findByIdAndDelete(req.params.id);

    cache.del("sections"); // 🔥 clear cache

    res.json({ success: true });
  } catch (err) {
    console.error("Delete section error:", err);
    res.status(500).json({});
  }
});



/* ================= SHOPIFY PRODUCT (CACHED) ================= */

app.get("/api/products/:id", async (req, res) => {
  try {
    const productId = decodeURIComponent(req.params.id);
    const cacheKey = `product_${productId}`;

    const cached = cache.get(cacheKey);
    if (cached) {
      // cache hit
      return res.json(cached);
    }

    // api hit

    const response = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
      {
        query: `
{
  product(id: "${productId}") {
    id
    title
    descriptionHtml
    images(first: 10) {
      edges { node { url } }
    }
    variants(first: 50) {
      edges {
        node {
          id
          title
          inventoryPolicy
          inventoryQuantity
          image {
            url
          }
          price
          compareAtPrice
          selectedOptions {
            name
            value
          }
        }
      }
    }
  }
}
`,
      },
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

    const product = response.data?.data?.product;
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    // Map Admin API inventory fields to Storefront-compatible fields expected by mobile app
    if (product.variants && Array.isArray(product.variants.edges)) {
      product.variants.edges = product.variants.edges.map((edge) => {
        const node = edge?.node || {};
        const qty = typeof node.inventoryQuantity === "number" ? node.inventoryQuantity : 0;
        const policy = String(node.inventoryPolicy || "DENY").toUpperCase();
        return {
          ...edge,
          node: {
            ...node,
            quantityAvailable: qty,
            availableForSale: policy === "CONTINUE" || qty > 0,
          },
        };
      });
    }

    cache.set(cacheKey, product, 60);

    res.json(product);

  } catch (err) {
    console.error("Product error:", err.message);
    res.status(500).json({ error: "Product fetch failed", details: err.message });
  }
});

/* ================= SHOPIFY COLLECTIONS (CACHED) ================= */

app.get("/api/shopify/collections", async (req, res) => {
  try {
    const cacheKey = "collections";

    const cached = cache.get(cacheKey);
    if (cached) {
      // cache hit
      return res.json(cached);
    }

    // api hit

    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/collections.json?limit=20`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
        timeout: 10000,
      }
    );

    const collections = (response.data.collections || []).map((c) => ({
      id: c.admin_graphql_api_id,
      handle: c.handle,
      title: c.title,
      image: c.image?.src || "",
    }));

    cache.set(cacheKey, collections, 300);

    res.json(collections);

  } catch (err) {
    console.error("Collections error:", err.message);
    res.status(500).json([]);
  }
}); 

/* ================= SHOPIFY SEARCH (CACHED) ================= */

app.get("/api/shopify/search", async (req, res) => {
  const { type = "product", q = "" } = req.query;

  if (!q) return res.json([]);

  try {
    const cacheKey = `search_${type}_${q}`;

    const cached = cache.get(cacheKey);
    if (cached) {
      // cache hit
      return res.json(cached);
    }

    // api hit

    const query = `
    {
      products(first: 20, query: "title:*${q}* OR vendor:*${q}*") {
        edges {
          node {
            id
            title
            featuredImage { url }
          }
        }
      }
      collections(first: 20, query: "title:*${q}*") {
        edges {
          node {
            id
            title
            image { url }
          }
        }
      }
    }
    `;

    const response = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
      { query },
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );

    const data = response.data.data;

    let result = [];

    if (type === "product") {
      result = data.products.edges.map((e) => ({
        id: e.node.id,
        title: e.node.title,
        image: e.node.featuredImage?.url || "",
      }));
    }

    if (type === "collection") {
      result = data.collections.edges.map((e) => ({
        id: e.node.id,
        title: e.node.title,
        image: e.node.image?.url || "",
      }));
    }

    cache.set(cacheKey, result, 120);

    res.json(result);

  } catch (err) {
    console.error("Search error:", err.message);
    res.status(500).json([]);
  }
});


/* ------------------ TRENDING SCHEMA ------------------ */

const TrendingSchema = new mongoose.Schema({
  productId: String,
  views: { type: Number, default: 1 },
  date: { type: Date, default: Date.now },
});

const Trending = mongoose.model("Trending", TrendingSchema);
 
/* ------------------ ORDER SCHEMA & PERSISTENCE ------------------ */

const OrderSchema = new mongoose.Schema({
  razorpay_order_id: { type: String, required: true, unique: true, index: true },
  razorpay_payment_id: { type: String, index: true },
  razorpay_signature: String,
  status: {
    type: String,
    enum: ["created", "paid", "shopify_created", "failed"],
    default: "created",
    index: true,
  },
  amount: Number,
  cart: { type: Array, default: [] },
  email: String,
  phone: String,
  first_name: String,
  last_name: String,
  billing_address: Object,
  shipping_address: Object,
  couponCode: String,
  couponDiscount: Number,
  shippingAmount: Number,
  totalMrp: Number,
  productDiscount: Number,
  promotionalDiscount: Number,
  shopify_order_id: String,
  shopify_order_number: String,
  shopify_order_data: Object,
  error_log: String,
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now },
});

const Order = mongoose.model("Order", OrderSchema);


/* ------------------ TRACK PRODUCT VIEW ------------------ */

app.post("/api/trending/view", async (req, res) => {
  try {

    const { productId } = req.body;

    if (!productId) {
      return res.json({ success: false });
    }

    const today = new Date();
    today.setHours(0,0,0,0);

    let record = await Trending.findOne({
      productId,
      date: { $gte: today }
    });

    if (record) {
      record.views += 1;
      await record.save();
    } else {
      await Trending.create({
        productId,
        views: 1
      });
    }

    res.json({ success: true });

  } catch (err) {
    console.error("Trending view error:", err);
    res.json({ success: false });
  }
});



/* ------------------ TRENDING PRODUCTS ------------------ */

app.get("/api/trending", async (req, res) => {
  try {

    const last7days = new Date();
    last7days.setDate(last7days.getDate() - 7);

    const trending = await Trending.aggregate([
      { $match: { date: { $gte: last7days } } },
      {
        $group: {
          _id: "$productId",
          views: { $sum: "$views" }
        }
      },
      { $sort: { views: -1 } },
      { $limit: 20 }
    ]);

    res.json(trending);

  } catch (err) {
    console.error("Trending fetch error:", err);
    res.json([]);
  }
});


/* ------------------ BEST SELLING ------------------ */

app.get("/api/shopify/best-selling", async (req, res) => {
  try {

    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/products.json?limit=50&order=best-selling`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );

    const products = (response.data.products || []).map((p) => ({
      id: p.admin_graphql_api_id,
      title: p.title,
      vendor: p.vendor,
      productType: p.product_type,
      image: p.image?.src || "",
      price: p.variants?.[0]?.price || "0",
      totalInventory: p.variants?.[0]?.inventory_quantity || 0,
    }));

    res.json(products);

  } catch (err) {
    console.error("Best Selling Error:", errorInfo(err));
    res.json([]);
  }
});

/* ------------------ SHOPIFY SEARCH ------------------ */

app.get("/api/shopify/search", async (req, res) => {
  const { type = "product", q = "" } = req.query;

  if (!q) return res.json([]);

  try {

    const query = `
    {
      products(first: 20, query: "title:*${q}* OR vendor:*${q}*") {
        edges {
          node {
            id
            title
            vendor
            featuredImage {
              url
            }
          }
        }
      }

      collections(first: 20, query: "title:*${q}*") {
        edges {
          node {
            id
            title
            image {
              url
            }
          }
        }
      }
    }
    `;

    const response = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
      { query },
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          "Content-Type": "application/json",
        },
      }
    );

    const data = response.data.data;

    if (type === "product") {
      const products = data.products.edges.map((e) => ({
        id: e.node.id,
        title: e.node.title,
        image: e.node.featuredImage?.url || "",
      }));

      return res.json(products);
    }

    if (type === "collection") {
      const collections = data.collections.edges.map((e) => ({
        id: e.node.id,
        title: e.node.title,
        image: e.node.image?.url || "",
      }));

      return res.json(collections);
    }

    res.json([]);

  } catch (err) {
    console.error("GraphQL Search Error:", errorInfo(err));
    res.status(500).json([]);
  }
});


/* ------------------ SHOPIFY COUPONS ------------------ */

function getNextShopifyLink(linkHeader) {
  const header = String(linkHeader || "").trim();
  if (!header) return null;
  const parts = header.split(",");
  for (const part of parts) {
    const seg = part.trim();
    if (!seg.includes('rel="next"')) continue;
    const m = seg.match(/<([^>]+)>/);
    return m?.[1] || null;
  }
  return null;
}

app.get("/api/shopify/coupons", async (req, res) => {
  try {

    const rules = [];
    let nextUrl = `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/price_rules.json?limit=250`;
    for (let page = 0; page < 20 && nextUrl; page++) {
      const resp = await axios.get(nextUrl, {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      });
      rules.push(...(resp.data.price_rules || []));
      nextUrl = getNextShopifyLink(resp.headers?.link);
    }

    let coupons = [];
    const now = new Date();

    for (const rule of rules) {
      const startsAt = rule.starts_at ? new Date(rule.starts_at) : null;
      const endsAt = rule.ends_at ? new Date(rule.ends_at) : null;
      const is_expired = endsAt ? endsAt < now : false;
      const is_started = startsAt ? startsAt <= now : true;

      const discountType = rule.value_type;
      if (discountType !== "fixed_amount" && discountType !== "percentage") {
        continue; // only support percentage & fixed_amount
      }

      const valueNumber = Math.abs(Number.parseFloat(rule.value));
      if (!Number.isFinite(valueNumber) || valueNumber <= 0) continue;

      const codesResponse = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/price_rules/${rule.id}/discount_codes.json?limit=250`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );

      const codes = codesResponse.data.discount_codes || [];

      codes.forEach((code) => {

       coupons.push({
  id: code.id,
  title: rule.title,
  code: code.code,

  discount_type: discountType,

  value: valueNumber,

  minimum:
    rule.prerequisite_subtotal_range?.greater_than_or_equal_to || null,

  starts_at: rule.starts_at || null,
  ends_at: rule.ends_at || null,
  is_expired,
  is_started,

  buy_quantity: rule.prerequisite_quantity_range?.greater_than_or_equal_to || null,

  get_quantity: rule.entitled_quantity || null,
});
      });

    }

    res.json(coupons);

  } catch (err) {

    console.error("Coupons Fetch Error:", errorInfo(err));

    res.status(500).json([]);

  }
});

/* ------------------ PRODUCT REVIEWS ------------------ */

app.get("/api/review/:productId", async (req, res) => {
  try {
    const productId = decodeURIComponent(String(req.params.productId || "")).trim();

    if (!productId) return res.json([]);

    const reviews = await Review.find({ productId })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    res.json(
      reviews.map((r) => ({
        productId: r.productId,
        rating: r.rating,
        body: r.body,
        reviewer: r.reviewer,
        timestamp: r.createdAt,
      }))
    );
  } catch (err) {
    console.error("Reviews Fetch Error:", err.message);
    res.status(500).json([]);
  }
});

app.post("/api/review", async (req, res) => {
  try {
    const { productId, rating, body, reviewer } = req.body || {};

    const normalizedProductId = String(productId || "").trim();
    const normalizedRating = Number(rating);
    const normalizedBody = String(body || "").trim();

    const reviewerName = String(reviewer?.name || "").trim();
    const reviewerEmail = String(reviewer?.email || "").trim().toLowerCase();

    if (!normalizedProductId) {
      return res.status(400).json({ error: "productId is required" });
    }
    if (!Number.isFinite(normalizedRating) || normalizedRating < 1 || normalizedRating > 5) {
      return res.status(400).json({ error: "rating must be between 1 and 5" });
    }
    if (!normalizedBody) {
      return res.status(400).json({ error: "review text is required" });
    }
    if (!reviewerName || !reviewerEmail) {
      return res.status(400).json({ error: "reviewer name and email are required" });
    }

    // Optional (preferred): restrict reviews to purchased users.
    if (requirePurchasedReview()) {
      const productGid = toProductGid(normalizedProductId);
      if (productGid) {
        if (!process.env.SHOPIFY_STORE || !process.env.SHOPIFY_ADMIN_TOKEN) {
          return res.status(500).json({ error: "Shopify credentials not configured for purchase validation" });
        }

        try {
          const purchased = await hasPurchasedProduct({ email: reviewerEmail, productGid });
          if (!purchased) {
            return res.status(403).json({ error: "Only purchased users can review this product" });
          }
        } catch (e) {
          const status = e?.response?.status;
          if (status === 401 || status === 403) {
            return res.status(502).json({ error: "Shopify Admin token is invalid for purchase validation" });
          }
          return res.status(502).json({ error: "Purchase validation failed" });
        }
      }
    }

    const saved = await Review.create({
      productId: normalizedProductId,
      rating: normalizedRating,
      body: normalizedBody,
      reviewer: {
        name: reviewerName,
        email: reviewerEmail,
      },
    });

    res.json({
      success: true,
      review: {
        productId: saved.productId,
        rating: saved.rating,
        body: saved.body,
        reviewer: saved.reviewer,
        timestamp: saved.createdAt,
      },
    });
  } catch (err) {
    console.error("Review Create Error:", errorInfo(err));
    res.status(500).json({ error: "Failed to submit review" });
  }
});

/* ------------------ ORDER INVOICE (PDF) ------------------ */

app.get("/api/order/:id", async (req, res) => {
  try {
    const reqId = res.locals.reqId;
    const orderGid = toOrderGid(req.params.id);

    if (!orderGid) {
      return res.status(400).json({ error: "Invalid order id" });
    }

    if (!process.env.SHOPIFY_STORE || !process.env.SHOPIFY_ADMIN_TOKEN) {
      return res.status(500).json({ error: "Shopify env vars not configured" });
    }

    const order = await fetchOrderForInvoice(orderGid);

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    const computedStatus = getDisplayStatus(order);
    const orderKey = `${ORDER_STATUS_CACHE_PREFIX}${String(order?.id || orderGid || "")}`;
    const previousStatus = cache.get(orderKey)?.status || null;

    const lockedStatus = lockOrderStatus({
      orderId: order?.id || orderGid,
      nextStatus: computedStatus,
      meta: {
        endpoint: "/api/order/:id",
        reqId,
      },
    });

    orderLog(`[${reqId}] order:details`, {
      orderGid,
      numericId: order?.id,
      name: order?.name,
      previousStatus,
      newComputedStatus: computedStatus,
      finalStatus: lockedStatus,
      financial_status: order?.financial_status,
      fulfillment_status: order?.fulfillment_status,
    });

    return res.status(200).json({ ...order, displayStatus: lockedStatus });
  } catch (err) {
    console.error("Order Fetch Error:", errorInfo(err));
    console.error("Order Fetch Stack:", err.stack);
    return res.status(500).json({ error: "Order fetch failed" });
  }
});

app.get("/api/order/:id/invoice", async (req, res) => {
  try {
    const reqId = res.locals.reqId;
    const orderGid = toOrderGid(req.params.id);

    if (!orderGid) {
      return res.status(400).json({ error: "Invalid order id" });
    }

    if (!process.env.SHOPIFY_STORE || !process.env.SHOPIFY_ADMIN_TOKEN) {
      return res.status(500).json({ error: "Shopify env vars not configured" });
    }

    const order = await fetchOrderForInvoice(orderGid);

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    orderLog(`[${reqId}] invoice:build`, {
      orderGid,
      numericId: order?.id,
      name: order?.name,
      displayStatus: getDisplayStatus(order),
    });

    const pdfBuffer = await buildInvoicePdfBuffer(order);

    const safeName = String(order?.name || "order").replace(/[^a-zA-Z0-9-_]/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="invoice-${safeName || "order"}.pdf"`);
    return res.status(200).send(pdfBuffer);
  } catch (err) {
    console.error("Invoice Error:", errorInfo(err));
    console.error("Invoice Stack:", err.stack);
    return res.status(500).json({ error: "Invoice generation failed" });
  }
});

/* ------------------ ORDER TRACKING ------------------ */

app.get("/api/order/:id/tracking", async (req, res) => {
  try {
    const reqId = res.locals.reqId;
    const orderGid = toOrderGid(req.params.id);

    if (!orderGid) {
      return res.status(400).json({ error: "Invalid order id" });
    }

    if (!process.env.SHOPIFY_STORE || !process.env.SHOPIFY_ADMIN_TOKEN) {
      return res.status(500).json({ error: "Shopify env vars not configured" });
    }

    const order = await fetchOrderForTracking(orderGid);

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    orderLog(`[${reqId}] tracking:order`, {
      orderGid,
      id: order?.id,
      name: order?.name,
      displayFinancialStatus: order?.displayFinancialStatus,
      displayFulfillmentStatus: order?.displayFulfillmentStatus,
      cancelReason: order?.cancelReason,
      cancelledAt: order?.cancelledAt,
      fulfillments: Array.isArray(order?.fulfillments) ? order.fulfillments.length : 0,
    });

    const displayStatus = getDisplayStatus({
      displayFinancialStatus: order?.displayFinancialStatus,
      displayFulfillmentStatus: order?.displayFulfillmentStatus,
      cancelReason: order?.cancelReason,
      cancelledAt: order?.cancelledAt,
    });

    const shopifyTimeline = buildOrderTrackingTimeline(order);

    const trackingNumber = shopifyTimeline?.tracking?.number || null;
    const courier = shopifyTimeline?.tracking?.company || null;
    let liveTrackingUrl = shopifyTimeline?.tracking?.url || null;

    const trackingEnabled = Boolean(trackingNumber && String(trackingNumber).trim().length > 0);
    const forceRefresh = parseBoolQuery(req.query?.force);

    orderLog(`[${reqId}] tracking:shopify`, {
      trackingNumber,
      courier,
      liveTrackingUrl,
      shopifySteps: Array.isArray(shopifyTimeline?.steps) ? shopifyTimeline.steps.map((s) => ({ key: s.key, completed: s.completed })) : null,
    });

    let shiprocketAvailable = false;
    let shiprocketStatus = "";
    let estimatedDelivery = null;
    let trackingEvents = [];
    let shiprocketDelayed = false;

    if (trackingEnabled) {
      try {
        const shiprocket = await fetchShiprocketTrackingByAwb(trackingNumber, { force: forceRefresh });
        shiprocketAvailable = true;
        shiprocketStatus = normalizeShiprocketStatus(shiprocket.status || "");
        estimatedDelivery = shiprocket.estimatedDelivery || null;
        trackingEvents = shiprocket.events || [];
      } catch (e) {
        shiprocketAvailable = false;
        shiprocketDelayed = true;
        console.error("Shiprocket Tracking Error:", e?.response?.data || e.message);
        const failKey = `shiprocket_fail_window:${Math.floor(Date.now() / (SHIPROCKET_FAIL_WINDOW_MIN * 60 * 1000))}`;
        const currFails = Number(cache.get(failKey) || 0) + 1;
        cache.set(failKey, currFails, SHIPROCKET_FAIL_WINDOW_MIN * 60);
        monitorLog("shiprocket_api_failure", {
          orderId: order?.id,
          awbCode: trackingNumber,
          shiprocketStatus: null,
          shopifyStatus: { displayFulfillmentStatus: order?.displayFulfillmentStatus, displayFinancialStatus: order?.displayFinancialStatus },
          error: e?.message || "Shiprocket failure",
        });
        if (currFails >= SHIPROCKET_FAIL_THRESHOLD) {
          monitorAlert("shiprocket_api_repeated_failures", { failures: currFails, windowMin: SHIPROCKET_FAIL_WINDOW_MIN });
        }
      }
    }

    const fulfillments = Array.isArray(order?.fulfillments) ? order.fulfillments : [];
    const hasFulfillment = fulfillments.length > 0;

    const placedTime = toIsoDate(order?.createdAt) || null;
    const firstFulfillmentCreatedAt = (() => {
      const dates = fulfillments
        .map((f) => toIsoDate(f?.createdAt))
        .filter(Boolean)
        .sort();
      return dates.length ? dates[0] : null;
    })();

    // Confirmed should show immediately after order is created (Amazon/Flipkart style).
    // We still keep cancellation/refund overrides via `displayStatus` below.
    const confirmedDone = Boolean(placedTime);
    const confirmedTime = confirmedDone ? (firstFulfillmentCreatedAt || toIsoDate(order?.processedAt) || placedTime) : null;

    // Shiprocket-first lifecycle status mapping (delivery-related updates)
    const shiprocketLifecycle = (() => {
      const s = String(shiprocketStatus || "").trim();
      if (!shiprocketAvailable || !s) return null;
      if (s === "Delivered") return "Delivered";
      if (s === "Out for Delivery") return "Out for Delivery";
      if (s === "Returned") return "Returned";
      if (s === "Delivery Failed") return "Delivery Failed";
      if (s === "Cancelled") return "Cancelled";
      if (["In Transit", "Shipped", "Picked Up"].includes(s)) return "Shipped";
      return s;
    })();

    // Shopify fallback when Shiprocket is not available
    const shopifyFulfillment = String(order?.displayFulfillmentStatus || "").toUpperCase();
    const shopifyFinancial = String(order?.displayFinancialStatus || "").toUpperCase();
    const shopifyShipped =
      shopifyFulfillment === "FULFILLED" ||
      shopifyFulfillment === "IN_PROGRESS" ||
      shopifyFulfillment === "PARTIALLY_FULFILLED" ||
      hasFulfillment;

    orderLog(`[${reqId}] tracking:status`, {
      displayStatus,
      shiprocketAvailable,
      shiprocketStatus,
      shiprocketLifecycle,
      estimatedDelivery,
      trackingEventsCount: Array.isArray(trackingEvents) ? trackingEvents.length : 0,
    });

    const cleanStatus = shiprocketAvailable ? normalizeShiprocketStatus(shiprocketStatus) : "";

    const shiprocketShippedStatuses = new Set([
      "Shipped",
      "Picked Up",
      "In Transit",
      "Out for Delivery",
      "Delivered",
      "Returned",
      "Delivery Failed",
    ]);

    const shippedDone = shiprocketAvailable
      ? shiprocketShippedStatuses.has(cleanStatus)
      : (trackingEnabled ? true : shopifyShipped);

    const outForDeliveryDone = shiprocketAvailable
      ? (cleanStatus === "Out for Delivery" || cleanStatus === "Delivered")
      : false;

    const deliveredDone = shiprocketAvailable
      ? (cleanStatus === "Delivered")
      : false;

    const sortedEvents = (trackingEvents || [])
      .filter((e) => e?.time)
      .slice()
      .sort((a, b) => String(a.time).localeCompare(String(b.time)));

    const statusFromEvent = (desc) => {
      const s = String(desc || "").trim();
      if (!s) return "";
      const token = s.split(/\s+/)[0].toUpperCase();
      if (["DLVD", "OFD", "PKD", "IT", "RTO", "CANC"].includes(token)) {
        return normalizeShiprocketStatus(token);
      }
      if (["DLVD", "OFD", "PKD", "IT", "RTO", "CANC"].includes(s.toUpperCase())) {
        return normalizeShiprocketStatus(s.toUpperCase());
      }
      return normalizeShiprocketStatus(s);
    };

    const firstEventTimeForStatuses = (statuses) => {
      for (const e of sortedEvents) {
        const ev = statusFromEvent(e?.description);
        if (statuses.has(ev)) return e.time || null;
      }
      return null;
    };

    const shippedTime = shippedDone
      ? (firstEventTimeForStatuses(shiprocketShippedStatuses) || confirmedTime || placedTime)
      : null;

    const outForDeliveryTime = outForDeliveryDone
      ? (firstEventTimeForStatuses(new Set(["Out for Delivery"])) || null)
      : null;

    const deliveredTime = deliveredDone
      ? (sortedEvents.length ? (sortedEvents[sortedEvents.length - 1].time || null) : null)
      : null;

    const lastCarrierUpdateAt = (() => {
      if (sortedEvents.length) return sortedEvents[sortedEvents.length - 1].time || null;
      return null;
    })();

    // Human-friendly fields expected by the Flutter tracking screen
    // Show ETA as soon as AWB exists (shipment created), even if shipment hasn't moved yet.
    let estimatedDeliveryText = "After shipment";
    if (shiprocketLifecycle === "Delivered" || deliveredDone) {
      const pretty = formatPrettyDate(deliveredTime) || formatPrettyDate(estimatedDelivery) || null;
      estimatedDeliveryText = pretty ? `Delivered on ${pretty}` : "Delivered";
    } else if (shiprocketLifecycle === "Returned") {
      estimatedDeliveryText = "Returned";
    } else if (shiprocketLifecycle === "Delivery Failed") {
      estimatedDeliveryText = "Delivery Failed";
    } else if (shiprocketLifecycle === "Out for Delivery" || outForDeliveryDone) {
      estimatedDeliveryText = "Arriving Today";
    } else if (trackingEnabled) {
      if (shiprocketAvailable) {
        const range = formatEtaRangeFromDateOnly(estimatedDelivery);
        estimatedDeliveryText = range || "Estimated delivery will be updated shortly";
      } else {
        estimatedDeliveryText = "Estimated delivery will be updated shortly";
      }
    } else {
      estimatedDeliveryText = "After shipment";
    }

    let courierDisplay = "Not assigned yet";
    if (courier && trackingNumber) courierDisplay = `${courier} • ${trackingNumber}`;
    else if (trackingNumber) courierDisplay = String(trackingNumber);

    orderLog(`[${reqId}] tracking:timeline`, {
      placedTime,
      confirmedDone,
      confirmedTime,
      shippedDone,
      shippedTime,
      outForDeliveryDone,
      outForDeliveryTime,
      deliveredDone,
      deliveredTime,
      estimatedDeliveryText,
      courierDisplay,
    });

    if (!liveTrackingUrl && trackingNumber) {
      liveTrackingUrl = `https://shiprocket.co/tracking/${encodeURIComponent(String(trackingNumber))}`;
    }

    const statusFromLifecycle = (() => {
      // Cancellation/refund should override everything else.
      if (displayStatus === "Cancelled" || displayStatus === "Refunded") return displayStatus;
      if (shiprocketLifecycle) return shiprocketLifecycle;
      if (trackingEnabled) return "Shipped";
      if (shopifyShipped) return "Shipped";
      if (confirmedDone) return "Confirmed";
      return "Order Placed";
    })();

    const trackingMessage = (() => {
      if (!trackingEnabled) return "Tracking will be available once your order is shipped";
      if (trackingEnabled && shiprocketDelayed && !shiprocketAvailable) return "Tracking updates will be available shortly";
      return null;
    })();

    const prevStatus = (() => {
      const k = `${ORDER_STATUS_CACHE_PREFIX}${String(order.id || "")}`;
      const prev = cache.get(k);
      return prev?.status || null;
    })();

    if (statusFromLifecycle === "Delivered" && !shiprocketAvailable && prevStatus !== "Delivered") {
      monitorAlert("invalid_delivered_without_shiprocket", {
        orderId: order.id,
        awbCode: trackingNumber,
        shopifyStatus: { displayFulfillmentStatus: shopifyFulfillment || null, displayFinancialStatus: shopifyFinancial || null },
      });
    }

    const finalStatus = lockOrderStatus({
      orderId: order.id,
      nextStatus: statusFromLifecycle,
      meta: {
        endpoint: "/api/order/:id/tracking",
        reqId,
        awbCode: trackingEnabled ? String(trackingNumber || "") : null,
        shiprocketStatus: shiprocketAvailable ? shiprocketStatus : null,
        shopifyStatus: { displayFulfillmentStatus: shopifyFulfillment || null, displayFinancialStatus: shopifyFinancial || null },
      },
    });
    const lastUpdated = new Date().toISOString();

    recordTrackingState({
      orderId: order.id,
      awbCode: trackingEnabled ? String(trackingNumber || "") : null,
      trackingEnabled,
      shiprocketAvailable,
      shiprocketDelayed,
      shiprocketStatus: shiprocketAvailable ? shiprocketStatus : null,
      shopifyStatus: { displayFulfillmentStatus: shopifyFulfillment || null, displayFinancialStatus: shopifyFinancial || null },
      displayStatus: finalStatus,
      estimatedDeliveryText,
      lastUpdated,
      placedTime,
      confirmedTime,
      shippedTime,
      outForDeliveryTime,
      deliveredTime,
      lastCarrierUpdateAt,
    });

    if (trackingEnabled && !String(trackingNumber || "").trim()) {
      monitorAlert("invalid_state_missing_awb", { orderId: order.id, trackingEnabled: true });
    }

    if (trackingEnabled && shiprocketDelayed && !shiprocketAvailable) {
      monitorLog("shiprocket_tracking_delayed", {
        orderId: order.id,
        awbCode: trackingNumber,
        shopifyStatus: { displayFulfillmentStatus: shopifyFulfillment || null, displayFinancialStatus: shopifyFinancial || null },
      });
    }

    const stuckHours = TRACKING_STUCK_HOURS > 0 ? TRACKING_STUCK_HOURS : 72;
    const shippedAnchor = lastCarrierUpdateAt || shippedTime || confirmedTime || placedTime;
    if (finalStatus === "Shipped" && shippedAnchor) {
      const ageMs = Date.now() - new Date(shippedAnchor).getTime();
      if (!Number.isNaN(ageMs) && ageMs > stuckHours * 60 * 60 * 1000) {
        monitorAlert("shipment_stuck_no_update", {
          orderId: order.id,
          awbCode: trackingNumber,
          shiprocketStatus: shiprocketAvailable ? shiprocketStatus : null,
          shopifyStatus: { displayFulfillmentStatus: shopifyFulfillment || null, displayFinancialStatus: shopifyFinancial || null },
          hoursSinceUpdate: Math.round(ageMs / (60 * 60 * 1000)),
        });
      }
    }

    return res.json({
      orderId: order.id,
      orderName: order.name,
      trackingNumber,
      awbCode: trackingNumber,
      courier,
      currentStatus: finalStatus,
      estimatedDelivery,
      displayStatus: finalStatus,
      trackingEnabled,
      trackingMessage,
      shiprocketStatus: shiprocketAvailable ? shiprocketStatus : null,
      shiprocketAvailable: shiprocketAvailable,
      shopifyStatus: {
        displayFulfillmentStatus: shopifyFulfillment || null,
        displayFinancialStatus: shopifyFinancial || null,
      },
      lastUpdated,
      timeline: [
        { step: "Order Placed", done: true, time: placedTime },
        { step: "Confirmed", done: Boolean(confirmedDone), time: confirmedTime },
        { step: "Shipped", done: Boolean(shippedDone), time: shippedTime },
        { step: "Out for Delivery", done: Boolean(outForDeliveryDone || deliveredDone), time: outForDeliveryTime },
        { step: "Delivered", done: Boolean(deliveredDone), time: deliveredTime },
      ],
      trackingEvents,
      liveTrackingUrl,
      shiprocket_available: shiprocketAvailable,
      estimatedDeliveryText,
      courierDisplay,
    });
  } catch (err) {
    const reqId = res.locals.reqId;
    orderErr(`[${reqId}] tracking:error`, errorInfo(err));
    console.error("Order Tracking Error:", errorInfo(err));
    const status = err?.response?.status;
    if (status === 401 || status === 403) {
      return res.status(502).json({ error: "Shopify Admin token is invalid" });
    }
    return res.status(500).json({ error: "Failed to fetch tracking" });
  }
});

/* ------------------ ADMIN: TRACKING MONITORING ------------------ */

app.get("/api/admin/tracking/issues", requireAdminMonitor, async (req, res) => {
  try {
    const now = Date.now();
    const stuckHours = Number(req.query?.stuckHours || TRACKING_STUCK_HOURS || 72);
    const thresholdMs = stuckHours * 60 * 60 * 1000;

    const states = listTrackingStates();
    const issues = [];

    for (const s of states) {
      const orderId = s?.orderId;
      const awbCode = s?.awbCode || null;
      const displayStatus = s?.displayStatus || null;
      const shiprocketAvailable = s?.shiprocketAvailable === true;
      const shiprocketDelayed = s?.shiprocketDelayed === true;
      const shiprocketStatus = s?.shiprocketStatus || null;
      const shopifyStatus = s?.shopifyStatus || null;
      const trackingEnabled = s?.trackingEnabled === true;

      const tags = [];

      if (trackingEnabled && (!awbCode || !String(awbCode).trim())) tags.push("invalid_missing_awb");
      if (trackingEnabled && shiprocketDelayed && !shiprocketAvailable) tags.push("shiprocket_delayed");

      const shippedAnchor = s?.lastCarrierUpdateAt || s?.shippedTime || s?.confirmedTime || s?.placedTime || null;
      if (displayStatus === "Shipped" && shippedAnchor) {
        const ageMs = now - new Date(shippedAnchor).getTime();
        if (!Number.isNaN(ageMs) && ageMs > thresholdMs) tags.push("stuck_shipped_no_update");
      }

      if (tags.length) {
        issues.push({
          orderId,
          awbCode,
          displayStatus,
          shiprocketStatus,
          shiprocketAvailable,
          shopifyStatus,
          trackingEnabled,
          lastUpdated: s?.lastUpdated || null,
          tags,
        });
      }
    }

    return res.json({ now: new Date().toISOString(), count: issues.length, issues });
  } catch (e) {
    return res.status(500).json({ error: "Failed to compute issues" });
  }
});

app.get("/api/admin/tracking/metrics", requireAdminMonitor, async (req, res) => {
  try {
    const states = listTrackingStates();
    const counts = {
      total: states.length,
      delivered: 0,
      out_for_delivery: 0,
      shipped: 0,
      confirmed: 0,
      cancelled: 0,
      returned: 0,
      delivery_failed: 0,
    };

    const deliveryDurationsHours = [];

    for (const s of states) {
      const st = String(s?.displayStatus || "").toLowerCase();
      if (st === "delivered") counts.delivered += 1;
      else if (st === "out for delivery") counts.out_for_delivery += 1;
      else if (st === "shipped") counts.shipped += 1;
      else if (st === "confirmed") counts.confirmed += 1;
      else if (st === "cancelled") counts.cancelled += 1;
      else if (st === "returned") counts.returned += 1;
      else if (st === "delivery failed") counts.delivery_failed += 1;

      const placed = s?.placedTime ? new Date(s.placedTime).getTime() : null;
      const delivered = s?.deliveredTime ? new Date(s.deliveredTime).getTime() : null;
      if (placed && delivered && !Number.isNaN(placed) && !Number.isNaN(delivered) && delivered >= placed) {
        deliveryDurationsHours.push((delivered - placed) / (60 * 60 * 1000));
      }
    }

    const avgDeliveryHours =
      deliveryDurationsHours.length
        ? deliveryDurationsHours.reduce((a, b) => a + b, 0) / deliveryDurationsHours.length
        : null;

    return res.json({
      now: new Date().toISOString(),
      counts,
      avgDeliveryHours,
      deliveredSampleSize: deliveryDurationsHours.length,
    });
  } catch (e) {
    return res.status(500).json({ error: "Failed to compute metrics" });
  }
});

/* ------------------ SINGLE PRODUCT (ADMIN GRAPHQL) ------------------ */

// (Duplicate /api/products/:id route removed; handled by cached route above with inventory fields)


app.get("/api/shopify/collections", async (req, res) => {
  try {
    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/collections.json?limit=20`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );

    const collections = (response.data.collections || []).map((c) => ({
      id: c.admin_graphql_api_id,
       handle: c.handle,  
      title: c.title,
      image: c.image?.src || "",
    }));

    res.json(collections);

  } catch (err) {
    console.error("Collections Error:", errorInfo(err));
    res.status(500).json([]);
  }
});


/* ------------------ WHATSAPP OTP AUTH ------------------ */

async function sendWhatsAppOtpMessage(phone, otp) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const template = process.env.WHATSAPP_OTP_TEMPLATE || "otp_login";
  const language = process.env.WHATSAPP_OTP_LANGUAGE || "en";
  const apiVersion = process.env.WHATSAPP_API_VERSION || "v20.0";

  if (!token || !phoneNumberId) {
    console.warn("WhatsApp credentials not configured");
    return { deliveryFailed: true, error: "WhatsApp credentials not configured on server" };
  }

  try {
    await axios.post(
      `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        to: phone.replace(/^\+/, ""),
        type: "template",
        template: {
          name: template,
          language: { code: language },
          components: [
            {
              type: "body",
              parameters: [{ type: "text", text: otp }],
            },
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [{ type: "text", text: otp }],
            },
          ],
        },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    console.log(`[WhatsApp] OTP sent successfully to ${phone}`);
    return { success: true };
  } catch (err) {
    const metaErrorMsg = err?.response?.data?.error?.message || err.message;
    console.warn("WhatsApp send failed:", metaErrorMsg);
    return {
      deliveryFailed: true,
      error: metaErrorMsg,
    };
  }
}

app.post("/api/auth/whatsapp/send-otp", async (req, res) => {
  try {
    const phone = normalizeIndianPhone(req.body?.phone);
    if (!/^\+\d{10,15}$/.test(phone)) {
      return res.status(400).json({ success: false, message: "Enter a valid phone number" });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    cache.set(
      otpCacheKey(phone),
      {
        hash: hashOtp(phone, otp),
        attempts: 0,
        createdAt: Date.now(),
      },
      WHATSAPP_OTP_TTL_SEC
    );

    // 1. If GoKwik / KwikEngage is configured, attempt sending OTP via KwikEngage WhatsApp
    if (gokwikService.isConfigured()) {
      const gokwikRes = await gokwikService.sendOtp(phone, otp);
      if (gokwikRes.success) {
        return res.json({
          success: true,
          provider: "kwikengage",
          message: "OTP sent to your WhatsApp",
        });
      }
      console.warn("[GoKwik] Send failed, falling back to direct Meta API...", gokwikRes.error);
    }

    // 2. Direct Meta WhatsApp API Fallback
    cache.set(
      otpCacheKey(phone),
      {
        provider: "direct",
        hash: hashOtp(phone, otp),
        attempts: 0,
        createdAt: Date.now(),
      },
      WHATSAPP_OTP_TTL_SEC
    );


    const sendResult = await sendWhatsAppOtpMessage(phone, otp);

    if (sendResult.deliveryFailed) {
      return res.status(502).json({
        success: false,
        message: `WhatsApp OTP delivery failed (${sendResult.error || "WhatsApp service error"}). Please contact support.`,
      });
    }

    return res.json({
      success: true,
      provider: "direct",
      message: "OTP sent to your WhatsApp",
    });
  } catch (err) {
    console.error("WhatsApp OTP send error:", errorInfo(err));
    if (err?.response?.data) console.error("WhatsApp error details:", err.response.data);
    return res.status(500).json({
      success: false,
      message: "Unable to send WhatsApp OTP",
      details: err?.response?.data || null,
    });
  }
});

app.post("/api/auth/whatsapp/verify-otp", async (req, res) => {
  try {
    const phone = normalizeIndianPhone(req.body?.phone);
    const otp = String(req.body?.otp || "").trim();
    const firstName = String(req.body?.firstName || "").trim();
    const lastName = String(req.body?.lastName || "").trim();
    const verifyOnly = Boolean(req.body?.verifyOnly);

    if (!/^\+\d{10,15}$/.test(phone) || !/^\d{4,6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: "Invalid phone or OTP" });
    }

    const entry = cache.get(otpCacheKey(phone));
    if (!entry) {
      return res.status(400).json({ success: false, message: "OTP expired. Please request a new OTP." });
    }

    if (Number(entry.attempts || 0) >= WHATSAPP_OTP_MAX_ATTEMPTS) {
      cache.del(otpCacheKey(phone));
      return res.status(429).json({ success: false, message: "Too many attempts. Please request a new OTP." });
    }

    const expected = String(entry.hash || "");
    const actual = hashOtp(phone, otp);
    const ok =
      expected.length === actual.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));

    if (!ok) {
      cache.set(
        otpCacheKey(phone),
        { ...entry, attempts: Number(entry.attempts || 0) + 1 },
        WHATSAPP_OTP_TTL_SEC
      );
      return res.status(400).json({ success: false, message: "Incorrect OTP" });
    }

    if (verifyOnly) {
      cache.del(otpCacheKey(phone));
      return res.json({
        success: true,
        phone,
        verified: true,
      });
    }

    const token = await getOrCreateOtpCustomerToken({ phone, firstName, lastName });

    cache.del(otpCacheKey(phone));

    return res.json({
      success: true,
      customer: {
        accessToken: token.accessToken,
        expiresAt: token.expiresAt,
        phone,
        authProvider: "whatsapp",
      },
    });
  } catch (err) {
    console.error("WhatsApp OTP verify error:", errorInfo(err));
    if (err?.response?.data) console.error("Shopify OTP customer error details:", err.response.data);
    return res.status(500).json({
      success: false,
      message: err.message || "Unable to verify WhatsApp OTP",
      details: err?.response?.data || null,
    });
  }
});

/* ------------------ FORGOT PASSWORD VIA OTP ------------------ */

const FORGOT_PASSWORD_OTP_PREFIX = "forgot-otp:";
const FORGOT_PASSWORD_TOKEN_PREFIX = "reset-token:";
const FORGOT_PASSWORD_OTP_TTL_SEC = 600; // 10 minutes
const FORGOT_PASSWORD_TOKEN_TTL_SEC = 900; // 15 minutes
const FORGOT_PASSWORD_MAX_ATTEMPTS = 5;

app.post("/api/auth/forgot-password/send-otp", async (req, res) => {
  try {
    const rawInput = String(req.body?.phone || req.body?.email || req.body?.identifier || "").trim();
    if (!rawInput) {
      return res.status(400).json({ success: false, message: "Please enter your mobile number or email" });
    }

    let phone = "";
    let customer = null;

    if (rawInput.includes("@")) {
      customer = await getShopifyCustomerByEmail(rawInput);
      if (!customer) {
        return res.status(404).json({
          success: false,
          message: "No account found with this email address. Please check and try again.",
        });
      }
      if (customer.phone) {
        phone = normalizeIndianPhone(customer.phone);
      } else {
        return res.status(400).json({
          success: false,
          message: "No mobile number is linked to this account. Please contact support or login using email.",
        });
      }
    } else {
      phone = normalizeIndianPhone(rawInput);
      if (!/^\+\d{10,15}$/.test(phone)) {
        return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number" });
      }

      customer = await getShopifyCustomerByPhone(phone);
      if (!customer) {
        customer = await getShopifyCustomerByEmail(makeOtpCustomerEmail(phone));
      }

      if (!customer) {
        try {
          await createOtpCustomer({ phone, firstName: "Customer", lastName: "" });
          customer = await getShopifyCustomerByEmail(makeOtpCustomerEmail(phone));
        } catch (createErr) {
          console.warn("Could not auto-create customer for forgot-password:", errorInfo(createErr));
        }
      }

      if (!customer) {
        return res.status(404).json({
          success: false,
          message: "No account found with this mobile number. Please check the number or register.",
        });
      }
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const cacheKey = `${FORGOT_PASSWORD_OTP_PREFIX}${phone}`;

    cache.set(
      cacheKey,
      {
        hash: hashOtp(phone, otp),
        attempts: 0,
        customerId: customer.id,
        customerEmail: customer.email || makeOtpCustomerEmail(phone),
        createdAt: Date.now(),
      },
      FORGOT_PASSWORD_OTP_TTL_SEC
    );

    // 1. If KwikEngage / GoKwik is configured, send via KwikEngage WhatsApp
    let otpSent = false;
    if (gokwikService.isConfigured()) {
      const gokwikRes = await gokwikService.sendOtp(phone, otp);
      if (gokwikRes.success) {
        otpSent = true;
      } else {
        console.warn("[Forgot Password] KwikEngage send failed, falling back to direct Meta API...", gokwikRes.error);
      }
    }

    // 2. Direct Meta WhatsApp API Fallback
    if (!otpSent) {
      const sendResult = await sendWhatsAppOtpMessage(phone, otp);
      if (sendResult.deliveryFailed) {
        return res.status(502).json({
          success: false,
          message: `WhatsApp OTP delivery failed (${sendResult.error || "WhatsApp service error"}). Please check service credentials.`,
        });
      }
    }


    const maskedPhone = phone.length >= 10
      ? `${phone.slice(0, phone.length - 4).replace(/./g, "*")}${phone.slice(-4)}`
      : phone;

    return res.json({
      success: true,
      message: `OTP sent to your WhatsApp number ending in ${phone.slice(-4)}`,
      phone,
      maskedPhone,
    });
  } catch (err) {
    console.error("Forgot password OTP send error:", errorInfo(err));
    return res.status(500).json({
      success: false,
      message: err.message || "Unable to send OTP. Please try again later.",
    });
  }
});

app.post("/api/auth/forgot-password/verify-otp", async (req, res) => {
  try {
    const rawPhone = req.body?.phone;
    const phone = normalizeIndianPhone(rawPhone);
    const otp = String(req.body?.otp || "").trim();

    if (!/^\+\d{10,15}$/.test(phone) || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: "Enter a valid 6-digit OTP" });
    }

    const cacheKey = `${FORGOT_PASSWORD_OTP_PREFIX}${phone}`;
    const entry = cache.get(cacheKey);

    if (!entry) {
      return res.status(400).json({
        success: false,
        message: "OTP expired or not found. Please request a new OTP.",
      });
    }

    if (Number(entry.attempts || 0) >= FORGOT_PASSWORD_MAX_ATTEMPTS) {
      cache.del(cacheKey);
      return res.status(429).json({
        success: false,
        message: "Too many incorrect attempts. Please request a new OTP.",
      });
    }

    const expected = String(entry.hash || "");
    const actual = hashOtp(phone, otp);
    const ok =
      expected.length === actual.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));

    if (!ok) {
      cache.set(
        cacheKey,
        { ...entry, attempts: Number(entry.attempts || 0) + 1 },
        FORGOT_PASSWORD_OTP_TTL_SEC
      );
      return res.status(400).json({ success: false, message: "Incorrect OTP. Please try again." });
    }

    cache.del(cacheKey);

    const resetToken = crypto.randomBytes(32).toString("hex");
    cache.set(
      `${FORGOT_PASSWORD_TOKEN_PREFIX}${resetToken}`,
      {
        phone,
        customerId: entry.customerId,
        customerEmail: entry.customerEmail,
        createdAt: Date.now(),
      },
      FORGOT_PASSWORD_TOKEN_TTL_SEC
    );

    return res.json({
      success: true,
      message: "OTP verified successfully",
      resetToken,
      phone,
    });
  } catch (err) {
    console.error("Forgot password OTP verify error:", errorInfo(err));
    return res.status(500).json({
      success: false,
      message: err.message || "Unable to verify OTP. Please try again.",
    });
  }
});

app.post("/api/auth/forgot-password/reset-password", async (req, res) => {
  try {
    const resetToken = String(req.body?.resetToken || "").trim();
    const newPassword = String(req.body?.newPassword || "").trim();

    if (!resetToken) {
      return res.status(400).json({ success: false, message: "Reset token is required." });
    }

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters long.",
      });
    }

    const tokenKey = `${FORGOT_PASSWORD_TOKEN_PREFIX}${resetToken}`;
    const session = cache.get(tokenKey);

    if (!session) {
      return res.status(400).json({
        success: false,
        message: "Your reset session has expired. Please request a new OTP.",
      });
    }

    const { customerId, customerEmail, phone } = session;

    try {
      await updateShopifyCustomerPassword(customerId, newPassword);
    } catch (updateErr) {
      console.error("Failed to update Shopify customer password:", errorInfo(updateErr));
      return res.status(500).json({
        success: false,
        message: "Could not update password on store. Please try again.",
      });
    }

    cache.del(tokenKey);

    let loginToken = null;
    const targetEmail = customerEmail || makeOtpCustomerEmail(phone);
    try {
      loginToken = await loginCustomerWithStorefront(targetEmail, newPassword);
    } catch (loginErr) {
      console.warn("Storefront auto-login after password reset warning:", errorInfo(loginErr));
    }

    return res.json({
      success: true,
      message: "Password reset successfully",
      customer: loginToken
        ? {
            accessToken: loginToken.accessToken,
            expiresAt: loginToken.expiresAt,
            email: targetEmail,
            phone: phone || null,
            authProvider: "email",
          }
        : null,
    });
  } catch (err) {
    console.error("Forgot password reset error:", errorInfo(err));
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to reset password. Please try again.",
    });
  }
});

/* ------------------ CREATE PAYMENT ORDER ------------------ */

// Public config needed by mobile app (safe to expose key_id).
app.get("/api/payment/config", (req, res) => {
  res.json({
    key_id: String(process.env.RAZORPAY_KEY_ID || "").trim(),
  });
});

/* ------------------ CART PROMOTIONS ENDPOINT ------------------ */

app.post("/api/cart/calculate-promotions", (req, res) => {
  try {
    const cart = Array.isArray(req.body?.cart) ? req.body.cart : [];
    const result = buildShopifyLineItemsWithPromotions(cart);
    res.json({
      success: true,
      promotionalDiscount: result.promotionalDiscount,
      appliedPromotions: result.appliedPromotions,
      line_items: result.line_items,
    });
  } catch (err) {
    console.error("[Promotions Engine Error]:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Validate real-time Shopify inventory for every item in cart before Razorpay payment.
 * Returns { ok: boolean, outOfStockItems: Array, error?: string }.
 */
async function validateCartInventory(cartItems) {
  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    return { ok: false, outOfStockItems: [], error: "Your cart is empty." };
  }

  // Aggregate requested quantities per variant ID
  const requestedByVariant = new Map();
  for (const item of cartItems) {
    const numId = toNumericId(item.variant_id);
    if (!numId) continue;
    const gid = `gid://shopify/ProductVariant/${numId}`;
    const qty = Math.max(1, Number(item.quantity || 1));
    requestedByVariant.set(gid, (requestedByVariant.get(gid) || 0) + qty);
  }

  const gids = Array.from(requestedByVariant.keys());
  if (gids.length === 0) {
    return { ok: false, outOfStockItems: [], error: "No valid products found in cart." };
  }

  const query = `
    query ValidateCartInventory($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          title
          inventoryQuantity
          inventoryPolicy
          product {
            title
            status
          }
        }
      }
    }
  `;

  const resp = await axios.post(
    `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
    { query, variables: { ids: gids } },
    {
      headers: {
        "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        "Content-Type": "application/json",
      },
      timeout: 10000,
    }
  );

  const nodes = resp.data?.data?.nodes || [];
  const nodeById = new Map();
  for (const n of nodes) {
    if (n && n.id) nodeById.set(n.id, n);
  }

  const outOfStockItems = [];
  for (const [gid, requestedQty] of requestedByVariant.entries()) {
    const variant = nodeById.get(gid);
    if (!variant) {
      outOfStockItems.push({
        variant_id: gid,
        title: "Unavailable product",
        requested: requestedQty,
        available: 0,
      });
      continue;
    }

    const productTitle = variant.product?.title || "Product";
    const variantTitle = variant.title && variant.title !== "Default Title" ? ` (${variant.title})` : "";
    const fullTitle = `${productTitle}${variantTitle}`;
    const status = String(variant.product?.status || "ACTIVE").toUpperCase();
    const policy = String(variant.inventoryPolicy || "DENY").toUpperCase();
    const availableQty = typeof variant.inventoryQuantity === "number" ? variant.inventoryQuantity : 0;

    if (status !== "ACTIVE") {
      outOfStockItems.push({
        variant_id: gid,
        title: fullTitle,
        requested: requestedQty,
        available: 0,
      });
      continue;
    }

    if (policy !== "CONTINUE" && availableQty < requestedQty) {
      outOfStockItems.push({
        variant_id: gid,
        title: fullTitle,
        requested: requestedQty,
        available: Math.max(0, availableQty),
      });
    }
  }

  if (outOfStockItems.length > 0) {
    const summary = outOfStockItems
      .map((i) => (i.available <= 0 ? `${i.title} (Out of stock)` : `${i.title} (Only ${i.available} left)`))
      .join(", ");
    return {
      ok: false,
      outOfStockItems,
      error: `Some items in your cart are out of stock: ${summary}. Please update your cart before paying.`,
    };
  }

  return { ok: true, outOfStockItems: [] };
}

app.post("/api/payment/create-order", async (req, res) => {
  try {
    const {
      amount,
      cart,
      email,
      phone,
      first_name,
      last_name,
      address,
      billing_address,
      shipping_address,
      couponCode,
      couponDiscount,
      coupon_discount,
      shippingAmount,
      shipping,
      totalMrp,
      total_mrp,
      productDiscount,
      discount,
      promotionalDiscount,
      promotional_discount,
    } = req.body;

    const effectiveShippingAmount = shippingAmount !== undefined ? shippingAmount : shipping;
    const effectiveCouponDiscount = couponDiscount !== undefined ? couponDiscount : coupon_discount;
    const effectiveTotalMrp = totalMrp !== undefined ? totalMrp : total_mrp;
    const effectiveProductDiscount = productDiscount !== undefined ? productDiscount : discount;
    const rawPromoDisc = promotionalDiscount !== undefined ? promotionalDiscount : promotional_discount;

    const keyId = String(process.env.RAZORPAY_KEY_ID || "").trim();

    if (!keyId || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ error: "Payment config missing" });
    }

    // Sanitize incoming cart from client
    const sanitizedCart = sanitizeIncomingCart(cart);

    // Real-time Shopify inventory check BEFORE creating Razorpay order
    try {
      const stockCheck = await validateCartInventory(sanitizedCart);
      if (!stockCheck.ok) {
        console.warn("[Create Order] Blocked due to out-of-stock items:", stockCheck.outOfStockItems);
        return res.status(400).json({
          error: stockCheck.error,
          outOfStockItems: stockCheck.outOfStockItems,
        });
      }
    } catch (invErr) {
      console.error("[Create Order] Inventory check failed:", invErr.message);
      return res.status(503).json({
        error: "Unable to verify product stock right now. Please try again.",
      });
    }

    // Evaluate automatic promotions on cart
    const autoOffers = buildShopifyLineItemsWithPromotions(sanitizedCart);
    const calculatedPromoDisc = Math.max(0, Number(autoOffers.promotionalDiscount || 0));
    const effectivePromoDisc = Number.isFinite(Number(rawPromoDisc)) && Number(rawPromoDisc) > 0
      ? Number(rawPromoDisc)
      : calculatedPromoDisc;

    const receiptId = "order_" + Date.now();
    const cleanEmail = String(email || "").trim();
    const cleanPhone = String(phone || "").trim();

    // Lightweight notes to stay strictly under Razorpay 1024-character note limits
    const options = {
      amount,
      currency: "INR",
      receipt: receiptId,
      notes: {
        email: cleanEmail.slice(0, 100),
        phone: cleanPhone.slice(0, 30),
        receipt: receiptId,
        itemsCount: Array.isArray(sanitizedCart) ? String(sanitizedCart.length) : "0",
      },
    };

    const order = await razorpay.orders.create(options);

    // Persist full order & cart metadata in MongoDB
    try {
      const selectedShipAddr = shipping_address || address || {};
      const selectedBillAddr = billing_address || address || {};

      await Order.create({
        razorpay_order_id: order.id,
        status: "created",
        amount: Number(amount || 0) / 100,
        cart: sanitizedCart,
        email: cleanEmail,
        phone: cleanPhone,
        first_name: String(first_name || "").trim(),
        last_name: String(last_name || "").trim(),
        shipping_address: selectedShipAddr,
        billing_address: selectedBillAddr,
        couponCode: couponCode || null,
        couponDiscount: Number(effectiveCouponDiscount || 0),
        shippingAmount: (effectiveShippingAmount !== undefined && effectiveShippingAmount !== null && !isNaN(Number(effectiveShippingAmount)))
          ? Number(effectiveShippingAmount)
          : null,
        totalMrp: effectiveTotalMrp !== undefined ? Number(effectiveTotalMrp) : null,
        productDiscount: effectiveProductDiscount !== undefined ? Number(effectiveProductDiscount) : null,
        promotionalDiscount: effectivePromoDisc,
      });
      console.log(`[Order Persistence] Saved initial order record in MongoDB for Razorpay Order ${order.id} (Shipping: ₹${effectiveShippingAmount ?? 'calculated'}, Promotional discount: ₹${effectivePromoDisc})`);
    } catch (dbErr) {
      console.error("[Order Persistence Error]:", dbErr.message);
    }

    res.json({
      ...order,
      key_id: keyId,
    });

  } catch (error) {
    console.error("Razorpay order error:", error);
    res.status(500).json({ error: "Payment order failed" });
  }
});

/* ------------------ PROCESS & CREATE SHOPIFY ORDER ENGINE ------------------ */

async function markShopifyOrderAsPaid(numericOrderId) {
  const query = `
    mutation orderMarkAsPaid($input: OrderMarkAsPaidInput!) {
      orderMarkAsPaid(input: $input) {
        order {
          id
          displayFinancialStatus
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
  try {
    const res = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/graphql.json`,
      {
        query,
        variables: {
          input: {
            id: `gid://shopify/Order/${numericOrderId}`,
          },
        },
      },
      {
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    const result = res.data?.data?.orderMarkAsPaid;
    if (result?.order?.displayFinancialStatus === "PAID") {
      console.log(`[Order Engine] Successfully marked order ${numericOrderId} as fully PAID via GraphQL`);
      return true;
    }
    if (result?.userErrors?.length) {
      console.warn(`[Order Engine] GraphQL user errors marking order ${numericOrderId} as paid:`, result.userErrors);
    }
  } catch (err) {
    console.warn(`[Order Engine] Failed to mark order ${numericOrderId} as paid:`, err.message);
  }
  return false;
}

// Concurrency Mutex Lock: prevents race condition when webhook and verify fire simultaneously
const activeOrderLocks = new Map();

async function processAndCreateShopifyOrder({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  customerData = {},
}) {
  if (!razorpay_order_id) {
    throw new Error("Missing razorpay_order_id");
  }

  // 0. SYNCHRONOUS In-Memory Lock Check BEFORE ANY AWAIT!
  if (activeOrderLocks.has(razorpay_order_id)) {
    console.log(`[Order Engine] Concurrent execution detected for ${razorpay_order_id}. Waiting for active Shopify order creation to complete...`);
    try {
      await activeOrderLocks.get(razorpay_order_id);
    } catch (waitErr) {
      console.warn(`[Order Engine] Active order creation promise rejected:`, waitErr.message);
    }

    // After active creation finishes, check MongoDB and return the created order
    let existingDbOrder = await Order.findOne({ razorpay_order_id });
    if (existingDbOrder && existingDbOrder.status === "shopify_created" && existingDbOrder.shopify_order_id) {
      console.log(`[Order Engine] Concurrent lock resolved: returning existing order ${existingDbOrder.shopify_order_id}`);

      // Backfill address if Shopify order was created without an address
      const incomingAddress1 = customerData.address1 || customerData.shipping_address?.address1;
      const existingHasAddress = !!(existingDbOrder.shipping_address?.address1 || existingDbOrder.shopify_order_data?.shipping_address?.address1);

      if (incomingAddress1 && !existingHasAddress) {
        try {
          const updateAddr = {
            first_name: customerData.first_name || existingDbOrder.first_name || "",
            last_name: customerData.last_name || existingDbOrder.last_name || "",
            address1: incomingAddress1,
            address2: customerData.address2 || "",
            city: customerData.city || "",
            province: customerData.province || customerData.state || "",
            country: customerData.country || "India",
            zip: customerData.pincode || customerData.zip || "",
            phone: customerData.phone || existingDbOrder.phone || "",
          };
          await axios.put(
            `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders/${existingDbOrder.shopify_order_id}.json`,
            {
              order: {
                id: Number(existingDbOrder.shopify_order_id),
                shipping_address: updateAddr,
                billing_address: updateAddr,
                ...(customerData.first_name ? {
                  customer: {
                    first_name: customerData.first_name,
                    last_name: customerData.last_name || "",
                  }
                } : {})
              },
            },
            {
              headers: {
                "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
              },
            }
          );
          existingDbOrder.shipping_address = updateAddr;
          existingDbOrder.billing_address = updateAddr;
          if (customerData.first_name && (!existingDbOrder.first_name || existingDbOrder.first_name === "Customer")) {
            existingDbOrder.first_name = customerData.first_name;
            existingDbOrder.last_name = customerData.last_name || "";
          }
          await existingDbOrder.save();
          console.log(`[Order Engine] Successfully backfilled address after concurrent lock for order ${existingDbOrder.shopify_order_id}`);
        } catch (updErr) {
          console.error("[Order Engine] Failed to backfill address after concurrent lock:", updErr.message);
        }
      }

      return {
        success: true,
        order: existingDbOrder.shopify_order_data || { id: existingDbOrder.shopify_order_id, name: existingDbOrder.shopify_order_number },
        message: "Order already created (concurrent lock)",
      };
    }
  }

  // IMMEDIATELY acquire in-memory lock SYNCHRONOUSLY before ANY await!
  let lockResolve, lockReject;
  const lockPromise = new Promise((resolve, reject) => {
    lockResolve = resolve;
    lockReject = reject;
  });
  activeOrderLocks.set(razorpay_order_id, lockPromise);

  try {
    // 1. Fetch order from MongoDB
    let dbOrder = await Order.findOne({ razorpay_order_id });

    // If already created in Shopify, return existing order (Idempotent)
    if (dbOrder && dbOrder.status === "shopify_created" && dbOrder.shopify_order_id) {
      console.log(`[Order Engine] Order ${razorpay_order_id} already created in Shopify (ID: ${dbOrder.shopify_order_id})`);

      // Backfill address if Shopify order or dbOrder was created without an address
      const incomingAddress1 = customerData.address1 || customerData.shipping_address?.address1;
      const existingHasAddress = !!(dbOrder.shipping_address?.address1 || dbOrder.shopify_order_data?.shipping_address?.address1);

      if (incomingAddress1 && !existingHasAddress) {
        try {
          console.log(`[Order Engine] Existing Shopify order ${dbOrder.shopify_order_id} was missing shipping address. Backfilling now...`);
          const updateAddr = {
            first_name: customerData.first_name || dbOrder.first_name || "",
            last_name: customerData.last_name || dbOrder.last_name || "",
            address1: incomingAddress1,
            address2: customerData.address2 || "",
            city: customerData.city || "",
            province: customerData.province || customerData.state || "",
            country: customerData.country || "India",
            zip: customerData.pincode || customerData.zip || "",
            phone: customerData.phone || dbOrder.phone || "",
          };
          await axios.put(
            `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders/${dbOrder.shopify_order_id}.json`,
            {
              order: {
                id: Number(dbOrder.shopify_order_id),
                shipping_address: updateAddr,
                billing_address: updateAddr,
                ...(customerData.first_name ? {
                  customer: {
                    first_name: customerData.first_name,
                    last_name: customerData.last_name || "",
                  }
                } : {})
              },
            },
            {
              headers: {
                "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
              },
            }
          );
          dbOrder.shipping_address = updateAddr;
          dbOrder.billing_address = updateAddr;
          if (customerData.first_name && (!dbOrder.first_name || dbOrder.first_name === "Customer")) {
            dbOrder.first_name = customerData.first_name;
            dbOrder.last_name = customerData.last_name || "";
          }
          await dbOrder.save();
          console.log(`[Order Engine] Successfully backfilled address on existing Shopify order ${dbOrder.shopify_order_id}`);
        } catch (updErr) {
          console.error("[Order Engine] Failed to backfill address on existing order:", updErr.message);
        }
      }

      lockResolve(dbOrder.shopify_order_data || { id: dbOrder.shopify_order_id, name: dbOrder.shopify_order_number });
      return {
        success: true,
        order: dbOrder.shopify_order_data || { id: dbOrder.shopify_order_id, name: dbOrder.shopify_order_number },
        message: "Order already created",
      };
    }

    // 1b. Distributed Atomic Mutex: Atomically claim creation rights across all cluster instances
    if (dbOrder) {
      const atomicClaim = await Order.findOneAndUpdate(
        {
          razorpay_order_id,
          $and: [
            {
              $or: [
                { shopify_order_id: { $exists: false } },
                { shopify_order_id: null },
                { shopify_order_id: "" }
              ]
            },
            {
              $or: [
                { is_processing_shopify: { $ne: true } },
                { processing_started_at: { $lt: new Date(Date.now() - 60000) } }
              ]
            }
          ]
        },
        {
          $set: {
            is_processing_shopify: true,
            processing_started_at: new Date()
          }
        },
        { new: true }
      );

      if (!atomicClaim) {
        console.log(`[Order Engine] Distributed lock already claimed by another worker for ${razorpay_order_id}. Polling for completion...`);
        for (let attempt = 0; attempt < 20; attempt++) {
          await new Promise(r => setTimeout(r, 1000));
          const polled = await Order.findOne({ razorpay_order_id });
          if (polled && polled.status === "shopify_created" && polled.shopify_order_id) {
            if (lockResolve) lockResolve(polled.shopify_order_data || { id: polled.shopify_order_id, name: polled.shopify_order_number });
            return {
              success: true,
              order: polled.shopify_order_data || { id: polled.shopify_order_id, name: polled.shopify_order_number },
              message: "Order already created (distributed lock resolved)",
            };
          }
        }
        const finalPolled = await Order.findOne({ razorpay_order_id });
        if (finalPolled && finalPolled.status === "shopify_created" && finalPolled.shopify_order_id) {
          if (lockResolve) lockResolve(finalPolled.shopify_order_data || { id: finalPolled.shopify_order_id, name: finalPolled.shopify_order_number });
          return {
            success: true,
            order: finalPolled.shopify_order_data || { id: finalPolled.shopify_order_id, name: finalPolled.shopify_order_number },
            message: "Order already created (distributed lock resolved)",
          };
        }
        throw new Error(`Order creation is already being processed by another worker for ${razorpay_order_id}`);
      }
    }

    // 2. Fetch Razorpay Order for verification & fallback
    let razorpayOrder = null;
    try {
      razorpayOrder = await razorpay.orders.fetch(razorpay_order_id);
  } catch (rErr) {
    console.error("[Order Engine] Failed to fetch Razorpay order:", rErr.message);
  }

  // Retrieve cart: prefer MongoDB saved cart, fallback to notes.cart
  let cart = (dbOrder && Array.isArray(dbOrder.cart) && dbOrder.cart.length > 0)
    ? dbOrder.cart
    : [];

  if (cart.length === 0 && razorpayOrder?.notes?.cart) {
    try {
      cart = JSON.parse(razorpayOrder.notes.cart || "[]");
    } catch (parseErr) {
      console.error("[Order Engine] Error parsing cart from notes:", parseErr.message);
    }
  }

  cart = sanitizeIncomingCart(cart);

  // Merge customer and address info
  let first_name = customerData.first_name || dbOrder?.first_name || "";
  let last_name = customerData.last_name || dbOrder?.last_name || "";
  let email = customerData.email || dbOrder?.email || razorpayOrder?.notes?.email || "";
  let phone = customerData.phone || dbOrder?.phone || razorpayOrder?.notes?.phone || "";
  let address1 = customerData.address1 || dbOrder?.shipping_address?.address1 || "";
  let address2 = customerData.address2 || dbOrder?.shipping_address?.address2 || "";
  let city = customerData.city || dbOrder?.shipping_address?.city || "";
  let province = customerData.province || customerData.state || dbOrder?.shipping_address?.province || "";
  let country = customerData.country || dbOrder?.shipping_address?.country || "India";
  let pincode = customerData.pincode || customerData.zip || dbOrder?.shipping_address?.zip || "";

  // Lookup Customer ID early to enable default address fallback if needed
  const shopifyCustomerId = await getShopifyCustomerId(email, phone);
  const normalizedPhone = normalizePhoneE164(phone, "IN");

  // Fallback: If address1 is missing, fetch customer's default address from Shopify Customer profile
  if (!address1 && shopifyCustomerId) {
    try {
      const custResp = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/customers/${shopifyCustomerId}.json`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );
      const cust = custResp.data?.customer;
      const defAddr = cust?.default_address;
      if (defAddr && defAddr.address1) {
        address1 = defAddr.address1 || "";
        address2 = defAddr.address2 || "";
        city = defAddr.city || "";
        province = defAddr.province || "";
        country = defAddr.country || "India";
        pincode = defAddr.zip || "";
        if (!first_name || first_name === "Customer") first_name = defAddr.first_name || cust.first_name || first_name;
        if (!last_name || last_name === "Customer") last_name = defAddr.last_name || cust.last_name || last_name;
        console.log(`[Order Engine] Auto-populated missing address from Shopify customer profile ${shopifyCustomerId} (${defAddr.address1}, ${defAddr.city})`);
      }
    } catch (custErr) {
      console.warn("[Order Engine] Could not fetch customer default address fallback:", custErr.message);
    }
  }

  const couponCode = customerData.couponCode || dbOrder?.couponCode || null;
  const couponDiscount = Number(customerData.couponDiscount || dbOrder?.couponDiscount || 0);
  const totalMrp = customerData.totalMrp ?? dbOrder?.totalMrp;
  const productDiscount = customerData.productDiscount ?? dbOrder?.productDiscount;

  // 3. Compute Totals & Discounts
  const cartSubtotal = cart.reduce((sum, item) => {
    return sum + (Number(item.price || 0) * Number(item.quantity || 1));
  }, 0);
  const finalShipping = getShippingForCart(cart, cartSubtotal);

  const bundleInfo = await computeAny3BundleDiscount(cart);
  const bundleDisc = Math.max(0, Number(bundleInfo?.discount || 0));
  const couponDisc = Math.max(0, Number(couponDiscount || 0));

  const autoOffers = buildShopifyLineItemsWithPromotions(cart);
  const promoDisc = Math.max(0, Number(autoOffers.promotionalDiscount || 0));

  const totalDiscounts = couponDisc + bundleDisc + promoDisc;
  const subtotalAfterDiscounts = Math.max(0, cartSubtotal - totalDiscounts);

  const paidAmount = Number(razorpayOrder?.amount_paid || razorpayOrder?.amount || customerData.amount || 0) / 100;

  // Respect shipping actually charged to customer
  let shippingCharged = null;
  if (customerData.shippingAmount !== undefined && customerData.shippingAmount !== null && Number(customerData.shippingAmount) >= 0) {
    shippingCharged = Number(customerData.shippingAmount);
  } else if (dbOrder?.shippingAmount !== undefined && dbOrder?.shippingAmount !== null && Number(dbOrder.shippingAmount) > 0) {
    shippingCharged = Number(dbOrder.shippingAmount);
  } else if (paidAmount > subtotalAfterDiscounts) {
    // If customer paid more than subtotal minus discounts, the excess is the shipping fee!
    // This guarantees that if ₹99 shipping was collected, the order NEVER gets created with Free Shipping!
    shippingCharged = Number((paidAmount - subtotalAfterDiscounts).toFixed(2));
  } else if (dbOrder?.shippingAmount !== undefined && dbOrder?.shippingAmount !== null) {
    shippingCharged = Number(dbOrder.shippingAmount);
  } else {
    shippingCharged = Number(finalShipping.price);
  }

  const effectiveShippingPrice = Number.isFinite(shippingCharged) ? shippingCharged.toFixed(2) : finalShipping.price;
  const effectiveShippingTitle = Number(effectiveShippingPrice) === 0 ? "Free Shipping" : (finalShipping.title || "Standard Shipping");
  const effectiveShippingCode = Number(effectiveShippingPrice) === 0 ? "FREE" : (finalShipping.code || "STANDARD");

  const calculatedOrderTotal = Math.max(
    0,
    cartSubtotal + Number(effectiveShippingPrice) - totalDiscounts
  );
  const orderTotal = Number.isFinite(paidAmount) && paidAmount > 0
    ? paidAmount
    : calculatedOrderTotal;

  const discountCodesPayload = [];
  if (couponCode && Number(couponDiscount) > 0) {
    discountCodesPayload.push({
      code: String(couponCode),
      amount: Number(couponDiscount).toFixed(2),
      type: "fixed_amount",
    });
  }
  if (bundleDisc > 0) {
    discountCodesPayload.push({
      code: "AUTO_BUNDLE_ANY3_1500",
      amount: bundleDisc.toFixed(2),
      type: "fixed_amount",
    });
  }
  if (promoDisc > 0) {
    discountCodesPayload.push({
      code: "AUTO_PROMO_OFFER",
      amount: promoDisc.toFixed(2),
      type: "fixed_amount",
    });
  }

  // 4. Duplicate Check in Shopify (Avoid creating two orders for same payment ID)
  try {
    const existingOrder = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders.json?status=any&limit=50`,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    const matchedShopifyOrder = existingOrder.data.orders.find(o =>
      (razorpay_payment_id && (o.note?.includes(razorpay_payment_id) || o.note_attributes?.some(a => a.value === razorpay_payment_id))) ||
      (razorpay_order_id && (o.note?.includes(razorpay_order_id) || o.note_attributes?.some(a => a.value === razorpay_order_id)))
    );

    if (matchedShopifyOrder) {
      if (!matchedShopifyOrder.shipping_address?.address1 && address1) {
        try {
          const updateAddr = {
            first_name: first_name || "",
            last_name: last_name || "",
            address1,
            address2,
            city,
            province,
            country: country || "India",
            zip: pincode,
            phone: phone || "",
          };
          await axios.put(
            `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders/${matchedShopifyOrder.id}.json`,
            {
              order: {
                id: matchedShopifyOrder.id,
                shipping_address: updateAddr,
                billing_address: updateAddr,
                ...(first_name ? {
                  customer: {
                    first_name,
                    last_name: last_name || "",
                  }
                } : {})
              },
            },
            {
              headers: {
                "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
              },
            }
          );
          console.log(`[Order Engine] Updated missing shipping address on matched Shopify order ${matchedShopifyOrder.id}`);
        } catch (updErr) {
          console.error("[Order Engine] Failed to update address on matched order:", updErr.message);
        }
      }

      if (dbOrder) {
        dbOrder.status = "shopify_created";
        dbOrder.shopify_order_id = String(matchedShopifyOrder.id);
        dbOrder.shopify_order_number = String(matchedShopifyOrder.name);
        dbOrder.shopify_order_data = matchedShopifyOrder;
        dbOrder.updated_at = new Date();
        await dbOrder.save();
      }
      if (lockResolve) lockResolve(matchedShopifyOrder);
      return {
        success: true,
        order: matchedShopifyOrder,
        message: "Order already created",
      };
    }
  } catch (chkErr) {
    console.warn("[Order Engine] Shopify duplicate check note (proceeding):", chkErr.message);
  }

  // 6. Build Order Payload
  const orderPayload = {
    order: {
      line_items: autoOffers.line_items.map(item => ({
        variant_id: toNumericId(item.variant_id),
        quantity: item.quantity,
        ...(item.price !== undefined ? { price: item.price } : {}),
        ...(Array.isArray(item.properties) && item.properties.length > 0 ? { properties: item.properties } : {}),
      })),
      financial_status: "paid",
      customer: shopifyCustomerId
        ? { id: shopifyCustomerId }
        : {
            first_name,
            last_name,
            ...(email ? { email } : {}),
            ...(normalizedPhone ? { phone: normalizedPhone } : {}),
          },
      ...(email ? { email } : {}),
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      billing_address: {
        first_name,
        last_name,
        address1,
        address2,
        city,
        province: province,
        country: country || "India",
        zip: pincode,
        ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      },
      shipping_address: {
        first_name,
        last_name,
        address1,
        address2,
        city,
        province: province,
        country: country || "India",
        zip: pincode,
        ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      },
      shipping_lines: [
        {
          title: effectiveShippingTitle,
          price: effectiveShippingPrice,
          code: effectiveShippingCode,
        },
      ],
      discount_codes: discountCodesPayload,
      transactions: [
        {
          kind: "sale",
          status: "success",
          amount: orderTotal.toFixed(2),
          gateway: "Razorpay",
        },
      ],
      tags: `razorpay,mobile_app${autoOffers.appliedPromotions.length > 0 ? ',free_gift,promotional_offer' : ''}`,
      gateway: "Razorpay",
      note: `Razorpay Payment ID: ${razorpay_payment_id || ""} | Order ID: ${razorpay_order_id}${autoOffers.appliedPromotions.length > 0 ? ' | Promos: ' + autoOffers.appliedPromotions.map(p => p.title).join(", ") : ""}`,
      note_attributes: [
        { name: "Payment ID", value: String(razorpay_payment_id || "") },
        { name: "Order ID", value: String(razorpay_order_id) },
        { name: "Customer Phone", value: normalizedPhone || String(phone || "") },
        { name: "Receipt", value: String(razorpayOrder?.receipt || "") },
        ...(couponCode ? [
          { name: "Coupon Code", value: String(couponCode) },
          { name: "Coupon Discount", value: String(couponDiscount || 0) },
        ] : []),
        ...(bundleDisc > 0 ? [
          { name: "Bundle Discount", value: String(bundleDisc.toFixed(2)) },
          { name: "Bundle Offer", value: `Any ${BUNDLE_ANY3_QTY} @ ${BUNDLE_ANY3_PRICE}` },
        ] : []),
        { name: "Shipping Amount", value: String(finalShipping.price) },
        { name: "Final Payable", value: String(orderTotal.toFixed(2)) },
        ...(totalMrp !== undefined && totalMrp !== null ? [{ name: "Total MRP", value: String(totalMrp) }] : []),
        ...(productDiscount !== undefined && productDiscount !== null ? [{ name: "Product Discount", value: String(productDiscount) }] : []),
      ],
      metafields: [
        {
          namespace: "custom",
          key: "razorpay_payment_id",
          value: String(razorpay_payment_id || ""),
          type: "single_line_text_field",
        },
        {
          namespace: "custom",
          key: "razorpay_order_id",
          value: String(razorpay_order_id),
          type: "single_line_text_field",
        },
        {
          namespace: "custom",
          key: "cart_data",
          value: JSON.stringify(cart),
          type: "json",
        },
      ],
      processing_method: "direct",
    },
  };

  // 7. Create Order in Shopify
  let createdOrder;
  try {
    const shopifyOrderResponse = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders.json`,
      orderPayload,
      {
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
        },
      }
    );
    createdOrder = shopifyOrderResponse.data.order;
  } catch (firstErr) {
    const errStr = JSON.stringify(firstErr?.response?.data || "").toLowerCase();
    if (errStr.includes("phone")) {
      console.warn("[Order Engine] Shopify order rejected due to invalid phone. Stripping phone and retrying creation so payment is never lost...");
      const fallbackPayload = JSON.parse(JSON.stringify(orderPayload));
      delete fallbackPayload.order.phone;
      if (fallbackPayload.order.customer) delete fallbackPayload.order.customer.phone;
      if (fallbackPayload.order.billing_address) delete fallbackPayload.order.billing_address.phone;
      if (fallbackPayload.order.shipping_address) delete fallbackPayload.order.shipping_address.phone;

      const retryRes = await axios.post(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2024-04/orders.json`,
        fallbackPayload,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN,
          },
        }
      );
      createdOrder = retryRes.data.order;
    } else {
      throw firstErr;
    }
  }

  // 7b. Guarantee financial_status is fully PAID (auto-heal any legacy app shipping or decimal/rounding differences)
  if (createdOrder && (createdOrder.financial_status === "partially_paid" || Number(createdOrder.total_outstanding || 0) > 0)) {
    console.warn(`[Order Engine] Order ${createdOrder.name} created as partially_paid (Outstanding: ₹${createdOrder.total_outstanding}). Reconciling to PAID via GraphQL...`);
    const marked = await markShopifyOrderAsPaid(createdOrder.id);
    if (marked) {
      createdOrder.financial_status = "paid";
      createdOrder.total_outstanding = "0.00";
    }
  }

  // 8. Update MongoDB Record
  try {
    if (dbOrder) {
      dbOrder.status = "shopify_created";
      dbOrder.is_processing_shopify = false;
      dbOrder.razorpay_payment_id = razorpay_payment_id || dbOrder.razorpay_payment_id;
      dbOrder.razorpay_signature = razorpay_signature || dbOrder.razorpay_signature;
      dbOrder.shopify_order_id = String(createdOrder.id);
      dbOrder.shopify_order_number = String(createdOrder.name);
      dbOrder.shopify_order_data = createdOrder;
      dbOrder.updated_at = new Date();
      await dbOrder.save();
    } else {
      await Order.create({
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        status: "shopify_created",
        is_processing_shopify: false,
        amount: orderTotal,
        cart,
        email,
        phone,
        first_name,
        last_name,
        shipping_address: { address1, address2, city, province, country, zip: pincode },
        shopify_order_id: String(createdOrder.id),
        shopify_order_number: String(createdOrder.name),
        shopify_order_data: createdOrder,
      });
    }
  } catch (saveErr) {
    console.error("[Order Engine] MongoDB order save error:", saveErr.message);
  }

  console.log(`[Order Engine] Successfully created Shopify order ${createdOrder.name} (ID: ${createdOrder.id}) for Razorpay Order ${razorpay_order_id}`);

  // Automated Push Notification: Order Placed
  sendOrderNotification({
    orderId: String(createdOrder.id),
    orderNumber: createdOrder.name || String(createdOrder.order_number || createdOrder.id),
    status: "order_placed",
    customerId: createdOrder.customer?.id
      ? String(createdOrder.customer.id)
      : (shopifyCustomerId ? String(shopifyCustomerId) : null),
    email: email || createdOrder.customer?.email || createdOrder.email || "",
    phone: phone || createdOrder.customer?.phone || createdOrder.phone || "",
    additionalData: {
      razorpay_order_id,
      razorpay_payment_id: razorpay_payment_id || "",
    },
  }).catch((notifErr) =>
    console.error("[Order Engine] Notification trigger error:", notifErr.message)
  );

    if (lockResolve) lockResolve(createdOrder);
    return {
      success: true,
      order: createdOrder,
    };
  } catch (creationErr) {
    try {
      await Order.updateOne(
        { razorpay_order_id },
        { $set: { is_processing_shopify: false } }
      );
    } catch (_) {}
    if (lockReject) lockReject(creationErr);
    throw creationErr;
  } finally {
    setTimeout(() => {
      activeOrderLocks.delete(razorpay_order_id);
    }, 60000);
  }
}

/* ------------------ VERIFY PAYMENT ------------------ */

app.post("/api/payment/verify", async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,

      first_name,
      last_name,
      email,
      phone,
      address1,
      address2,
      city,
      state,
      province,
      country,
      pincode,
      amount,
      couponCode,
      couponDiscount,
      shippingAmount,
      totalMrp,
      productDiscount,
    } = req.body;

    /* ------------------ VERIFY SIGNATURE ------------------ */

    const body = razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      if (razorpay_order_id) {
        sendOrderNotification({
          orderId: razorpay_order_id,
          status: "payment_failed",
          email,
          phone,
        }).catch((e) => console.error("[Payment Failed Notif Error]:", e.message));
      }
      return res.json({ success: false, message: "Invalid signature" });
    }

    /* ------------------ PROCESS & CREATE SHOPIFY ORDER ------------------ */

    const result = await processAndCreateShopifyOrder({
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      customerData: {
        first_name,
        last_name,
        email,
        phone,
        address1,
        address2,
        city,
        province: province || state,
        country: country || "India",
        pincode,
        amount,
        couponCode,
        couponDiscount,
        shippingAmount,
        totalMrp,
        productDiscount,
      },
    });

    res.json(result);

  } catch (err) {
    const info = errorInfo(err);
    const shopifyStatus = err?.response?.status ?? null;
    const shopifyData = err?.response?.data ?? null;

    console.error("ORDER VERIFY FULL ERROR:", info);
    if (shopifyStatus || shopifyData) {
      console.error("SHOPIFY ERROR DETAILS:", {
        status: shopifyStatus,
        data: shopifyData,
      });
    }

    // Log failure in MongoDB if record exists & trigger payment_failed notification
    if (req.body?.razorpay_order_id) {
      sendOrderNotification({
        orderId: req.body.razorpay_order_id,
        status: "payment_failed",
        email: req.body?.email,
        phone: req.body?.phone,
      }).catch((e) => console.error("[Payment Failed Notif Error]:", e.message));

      try {
        await Order.updateOne(
          { razorpay_order_id: req.body.razorpay_order_id, status: { $ne: "shopify_created" } },
          {
            status: "failed",
            error_log: JSON.stringify(shopifyData || info.message),
            updated_at: new Date(),
          }
        );
      } catch (logErr) {
        console.error("[Order Verify] Failed to record error in MongoDB:", logErr.message);
      }
    }

    const details =
      shopifyData?.errors ||
      shopifyData?.error ||
      shopifyData ||
      null;

    res.json({
      success: false,
      message: info.message || "Order creation failed",
      details,
    });
  } 
});

/* ------------------ PAYMENT FAILED CLIENT REPORT ------------------ */

app.post("/api/payment/failed", async (req, res) => {
  try {
    const { razorpay_order_id, error_code, error_description, email, phone } = req.body;
    if (razorpay_order_id) {
      sendOrderNotification({
        orderId: razorpay_order_id,
        status: "payment_failed",
        email,
        phone,
        additionalData: {
          error_code: String(error_code || ""),
          error_description: String(error_description || ""),
        },
      }).catch((e) => console.error("[Payment Failed Notif Error]:", e.message));
    }
    return res.json({ success: true, message: "Payment failure logged and notification queued" });
  } catch (err) {
    return res.status(500).json({ error: "Failed to record payment failure" });
  }
});

/* ------------------ RAZORPAY WEBHOOK ------------------ */

app.get("/api/payment/webhook", (req, res) => {
  res.json({
    status: "ok",
    message: "Razorpay webhook endpoint is live and listening for POST requests.",
  });
});

app.post("/api/payment/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;

    if (signature && webhookSecret) {
      const rawBody = typeof req.rawBody === "string" 
        ? req.rawBody 
        : JSON.stringify(req.body);

      const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      if (expectedSignature !== signature) {
        console.warn("[Webhook] Invalid signature received on Razorpay webhook");
        return res.status(400).json({ error: "Invalid signature" });
      }
    }

    const event = req.body.event;
    console.log(`[Webhook] Received Razorpay event: ${event}`);

    if (event === "order.paid" || event === "payment.captured") {
      const paymentEntity = req.body.payload?.payment?.entity;
      const orderEntity = req.body.payload?.order?.entity;

      const razorpay_order_id = paymentEntity?.order_id || orderEntity?.id;
      const razorpay_payment_id = paymentEntity?.id;

      if (razorpay_order_id) {
        // Quick deduplication check: if order already created in Shopify, skip processing
        try {
          const existingOrder = await Order.findOne({ razorpay_order_id }).select("status shopify_order_id").lean();
          if (existingOrder && existingOrder.status === "shopify_created" && existingOrder.shopify_order_id) {
            console.log(`[Webhook] Order ${razorpay_order_id} already created in Shopify (ID: ${existingOrder.shopify_order_id}). Skipping redundant webhook processing.`);
            return res.status(200).json({ status: "ok", message: "Order already created" });
          }
        } catch (findErr) {
          console.warn("[Webhook] Error checking existing order:", findErr.message);
        }

        console.log(`[Webhook] Processing order for ${razorpay_order_id} (Payment: ${razorpay_payment_id}, Event: ${event})`);
        processAndCreateShopifyOrder({
          razorpay_order_id,
          razorpay_payment_id,
          customerData: {
            email: paymentEntity?.email,
            phone: paymentEntity?.contact,
          },
        }).catch(err => {
          console.error("[Webhook] Background order creation error:", err.message);
        });
      }
    }

    // Always respond 200 OK to Razorpay so they don't retry
    res.status(200).json({ status: "ok" });
  } catch (err) {
    console.error("[Webhook Error]:", err);
    res.status(500).json({ error: "Webhook processing error" });
  }
});

 

/* ------------------ START SERVER ------------------ */

function getMongoHostname(mongoUri) {
  try {
    return new URL(String(mongoUri)).hostname || null;
  } catch {
    return null;
  }
}

async function preflightMongoSrvLookup(mongoUri) {
  const uri = String(mongoUri || "").trim();
  if (!uri || !uri.startsWith("mongodb+srv://")) return;

  const host = getMongoHostname(uri);
  if (!host) return;

  const srvRecord = `_mongodb._tcp.${host}`;

  const override = String(process.env.MONGO_DNS_SERVERS || "").trim();
  if (override) {
    const servers = override
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (servers.length) dns.setServers(servers);
  }

  try {
    await dns.promises.resolveSrv(srvRecord);
  } catch (err) {
    const code = err?.code;
    if (code === "ECONNREFUSED" || code === "ETIMEOUT") {
      const hint =
        "MongoDB SRV DNS lookup failed from Node. This usually means your DNS server/network is refusing SRV queries.\n" +
        `SRV record: ${srvRecord}\n` +
        "Fix options:\n" +
        "- Set MONGO_DNS_SERVERS=1.1.1.1,8.8.8.8 (or your trusted DNS servers)\n" +
        "- Or change MONGO_URI to a non-SRV mongodb:// connection string (comma-separated hosts)\n";
      const e = new Error(hint);
      e.code = "MONGO_SRV_DNS";
      e.cause = err;
      throw e;
    }
    throw err;
  }
}

/* ------------------ AUTOMATED PAYMENT RECONCILER (SAFETY NET) ------------------ */

let isReconciling = false;
async function reconcilePendingCapturedPayments() {
  if (isReconciling) return;
  isReconciling = true;
  try {
    // Look back at orders created in the last 24 hours that remain in 'created' status
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const pendingOrders = await Order.find({
      status: "created",
      created_at: { $gte: oneDayAgo },
      razorpay_order_id: { $exists: true, $ne: null },
    }).limit(15);

    if (!pendingOrders || pendingOrders.length === 0) {
      isReconciling = false;
      return;
    }

    for (const pending of pendingOrders) {
      try {
        const payments = await razorpay.orders.fetchPayments(pending.razorpay_order_id);
        const captured = (payments.items || []).find((p) => p.status === "captured" && p.captured);

        if (captured) {
          console.log(
            `[Auto-Reconciler] Found captured payment ${captured.id} for pending order ${pending.razorpay_order_id}. Auto-creating Shopify order...`
          );
          await processAndCreateShopifyOrder({
            razorpay_order_id: pending.razorpay_order_id,
            razorpay_payment_id: captured.id,
            customerData: {
              email: captured.email || pending.email,
              phone: captured.contact || pending.phone,
              amount: captured.amount / 100,
            },
          });
        }
      } catch (checkErr) {
        // Individual order check failure, continue with other pending orders
      }
    }
  } catch (err) {
    console.error("[Auto-Reconciler Error]:", err.message);
  } finally {
    isReconciling = false;
  }
}

async function startServer() {
  try {
    
    
    await preflightMongoSrvLookup(process.env.MONGO_URI);
    await mongoose.connect(process.env.MONGO_URI);

    console.log("MongoDB Atlas connected ✅");

    const PORT = process.env.PORT || 5500;

    const logoCandidates = [
      path.join(__dirname, "assets", "logo.png"),
      path.join(__dirname, "assets", "Logo.png"),
      path.join(__dirname, "assets", "logo.jpg"),
      path.join(__dirname, "src", "assets", "logo.png"),
      path.join(__dirname, "images", "logo.png"),
      path.join(__dirname, "public", "logo.png"),
      path.join(__dirname, "public", "images", "logo.png"),
    ];
    const foundLogo = logoCandidates.find((p) => fs.existsSync(p));
    if (foundLogo) {
      console.log("✅ Logo found at:", foundLogo);
    } else {
      console.warn("⚠️  Logo not found. Place logo.png in assets/ folder.");
    }

    const server = app.listen(PORT, () => {
      console.log(`Server running on port ${PORT} 🚀`);
      // Start automated background payment auto-reconciler (safety net)
      setInterval(reconcilePendingCapturedPayments, 3 * 60 * 1000);
      setTimeout(reconcilePendingCapturedPayments, 15 * 1000);
    });

    server.on("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(
          `Port ${PORT} is already in use (EADDRINUSE). Stop the other process or change PORT in mm-backend/.env.`
        );
        process.exit(1);
      }
      console.error("Server failed to start:", errorInfo(err));
      process.exit(1);
    });

  } catch (error) {
    console.error("MongoDB connection failed ❌");
    console.error(errorInfo(error));
    console.error(
      "MongoDB fix checklist: allow your current IP in MongoDB Atlas Network Access, confirm your network/VPN allows outbound TCP 27017, and remove/fix NODE_EXTRA_CA_CERTS if it points to a missing cert file."
    );
    process.exit(1);
  }
}

startServer();
