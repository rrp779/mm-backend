const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const Razorpay = require("razorpay");
const RewardWallet = require("../models/RewardWallet");
const RewardTransaction = require("../models/RewardTransaction");

const router = express.Router();

// Makeup Mystery Rewards Rules
const POINTS_PER_RUPEE_VALUE = 1000; // 1000 points = ₹1 (e.g. 4500 pts = ₹4.50)
const SIGNUP_BONUS_POINTS = 10000; // +10,000 points (₹10) on signup
const POINTS_PER_RUPEE_SPENT = 1; // 1 point per ₹1 spent on paid orders
const MIN_REDEEM_POINTS = 100; // multiples of 100 (e.g. 4500 pts = ₹4.50)
const EXPIRY_DAYS = 365; // 1 year from credit date

function normalizeShopifyId(id) {
  if (!id) return "";
  const str = String(id).trim();
  const match = str.match(/(\d+)$/);
  return match ? match[1] : str;
}

function buildCustomerKey({ customerId, email, phone }) {
  const cid = normalizeShopifyId(customerId);
  if (cid) return `cid:${cid}`;
  const cleanEmail = (email || "").trim().toLowerCase();
  if (cleanEmail) return `email:${cleanEmail}`;
  const cleanPhone = (phone || "").replace(/\D/g, "").slice(-10);
  if (cleanPhone) return `phone:${cleanPhone}`;
  return "";
}

function generateTxnId() {
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `MM${Date.now().toString().slice(-7)}${rand}`;
}

function oneYearFromNow() {
  return new Date(Date.now() + EXPIRY_DAYS * 24 * 60 * 60 * 1000);
}

async function getOrCreateWallet({ customerId, email, phone }) {
  const cid = normalizeShopifyId(customerId);
  const cleanEmail = (email || "").trim().toLowerCase();
  const cleanPhone = (phone || "").replace(/\D/g, "").slice(-10);

  const orConditions = [];
  if (cid) orConditions.push({ shopifyCustomerId: cid }, { customerKey: `cid:${cid}` });
  if (cleanEmail) orConditions.push({ email: cleanEmail }, { customerKey: `email:${cleanEmail}` });
  if (cleanPhone) orConditions.push({ phone: cleanPhone }, { customerKey: `phone:${cleanPhone}` });

  if (orConditions.length === 0) return null;

  let wallet = await RewardWallet.findOne({ $or: orConditions });

  if (!wallet) {
    const customerKey = buildCustomerKey({ customerId: cid, email: cleanEmail, phone: cleanPhone });
    wallet = await RewardWallet.create({
      customerKey,
      shopifyCustomerId: cid,
      email: cleanEmail,
      phone: cleanPhone,
    });
  } else {
    let changed = false;
    if (cid && !wallet.shopifyCustomerId) {
      wallet.shopifyCustomerId = cid;
      changed = true;
    }
    if (cleanEmail && !wallet.email) {
      wallet.email = cleanEmail;
      changed = true;
    }
    if (cleanPhone && !wallet.phone) {
      wallet.phone = cleanPhone;
      changed = true;
    }
    if (changed) await wallet.save();
  }

  // Auto-grant Nykaa-style signup bonus (+100 points = ₹1) once per customer
  if (!wallet.signupBonusClaimed) {
    wallet.signupBonusClaimed = true;
    wallet.pointsBalance += SIGNUP_BONUS_POINTS;
    wallet.lifetimePointsEarned += SIGNUP_BONUS_POINTS;
    await wallet.save();

    const refId = `registration_${wallet.shopifyCustomerId || wallet._id}_mm`;
    await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "SIGNUP_BONUS",
      points: SIGNUP_BONUS_POINTS,
      rupeeValue: Number((SIGNUP_BONUS_POINTS / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      referenceId: refId,
      title: "Registration Bonus",
      description: "Welcome to Makeup Mystery Rewards",
      expiresAt: oneYearFromNow(),
    });
  }

  return wallet;
}

async function createShopifySingleUseDiscount(rupeeAmount) {
  const store = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ADMIN_TOKEN;
  if (!store || !token) {
    throw new Error("Shopify Admin credentials not configured");
  }

  const code = `MMRW-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const client = axios.create({
    baseURL: `https://${store}/admin/api/2025-01`,
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json",
    },
  });

  const startsAt = new Date(Date.now() - 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  const prRes = await client.post("/price_rules.json", {
    price_rule: {
      title: code,
      target_type: "line_item",
      target_selection: "all",
      allocation_method: "across",
      value_type: "fixed_amount",
      value: `-${Number(rupeeAmount).toFixed(2)}`,
      customer_selection: "all",
      usage_limit: 1,
      once_per_customer: true,
      starts_at: startsAt,
      ends_at: endsAt,
    },
  });

  const priceRuleId = prRes.data?.price_rule?.id;
  if (!priceRuleId) throw new Error("Failed to create Shopify price rule");

  await client.post(`/price_rules/${priceRuleId}/discount_codes.json`, {
    discount_code: { code },
  });

  return code;
}

/* ================= GET WALLET & HISTORY ================= */
router.get("/wallet", async (req, res) => {
  try {
    const { customerId, email, phone } = req.query;
    const wallet = await getOrCreateWallet({ customerId, email, phone });
    if (!wallet) {
      return res.status(400).json({ error: "Provide customerId, email, or phone" });
    }

    const transactions = await RewardTransaction.find({ walletId: wallet._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    res.json({
      customerKey: wallet.customerKey,
      pointsBalance: wallet.pointsBalance,
      rupeeValue: Number((wallet.pointsBalance / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      walletBalanceInr: wallet.walletBalanceInr,
      lifetimePointsEarned: wallet.lifetimePointsEarned,
      lifetimePointsRedeemed: wallet.lifetimePointsRedeemed,
      conversionRate: POINTS_PER_RUPEE_VALUE,
      transactions,
    });
  } catch (err) {
    console.error("GET /api/rewards/wallet error:", err.message);
    res.status(500).json({ error: "Failed to load rewards wallet" });
  }
});

/* ================= REDEEM POINTS FOR SHOPIFY DISCOUNT CODE ================= */
router.post("/redeem", async (req, res) => {
  try {
    const { customerId, email, phone, points } = req.body;
    const pts = Math.floor(Number(points) || 0);

    if (pts < MIN_REDEEM_POINTS || pts % MIN_REDEEM_POINTS !== 0) {
      return res.status(400).json({
        error: `Points must be at least ${MIN_REDEEM_POINTS} and in multiples of ${MIN_REDEEM_POINTS} (1000 points = ₹1).`,
      });
    }

    const wallet = await getOrCreateWallet({ customerId, email, phone });
    if (!wallet) {
      return res.status(400).json({ error: "Customer identifier is required" });
    }

    if (wallet.pointsBalance < pts) {
      return res.status(400).json({
        error: `Insufficient points. Available: ${wallet.pointsBalance} points.`,
      });
    }

    const rupeeAmount = Number((pts / POINTS_PER_RUPEE_VALUE).toFixed(2));
    const discountCode = await createShopifySingleUseDiscount(rupeeAmount);

    wallet.pointsBalance -= pts;
    wallet.lifetimePointsRedeemed += pts;
    await wallet.save();

    const txn = await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "REDEEM",
      points: -pts,
      rupeeValue: -rupeeAmount,
      referenceId: discountCode,
      title: `Redeemed ${pts} points`,
      description: `Discount code ${discountCode} (₹${rupeeAmount} OFF)`,
    });

    res.json({
      success: true,
      discountCode,
      discountInr: rupeeAmount,
      pointsRedeemed: pts,
      remainingPoints: wallet.pointsBalance,
      remainingRupeeValue: Number(
        (wallet.pointsBalance / POINTS_PER_RUPEE_VALUE).toFixed(2)
      ),
      transaction: txn,
    });
  } catch (err) {
    console.error("POST /api/rewards/redeem error:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to redeem reward points" });
  }
});

/* ================= SHOPIFY WEBHOOK: ORDER PAID ================= */
router.post("/webhooks/order-paid", async (req, res) => {
  try {
    const order = req.body;
    if (!order || !order.id) return res.status(200).json({ ok: true });

    const orderRef = `order_${order.id}`;
    const alreadyCredited = await RewardTransaction.findOne({
      referenceId: orderRef,
      type: "ORDER_EARN",
    });
    if (alreadyCredited) {
      return res.status(200).json({ ok: true, duplicate: true });
    }

    const wallet = await getOrCreateWallet({
      customerId: order.customer?.id,
      email: order.email || order.customer?.email,
      phone: order.phone || order.customer?.phone,
    });
    if (!wallet) return res.status(200).json({ ok: true, skipped: "no customer" });

    const totalPrice = parseFloat(order.total_price || "0");
    const earnedPoints = Math.floor(totalPrice * POINTS_PER_RUPEE_SPENT);
    if (earnedPoints <= 0) return res.status(200).json({ ok: true, earned: 0 });

    wallet.pointsBalance += earnedPoints;
    wallet.lifetimePointsEarned += earnedPoints;
    await wallet.save();

    await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "ORDER_EARN",
      points: earnedPoints,
      rupeeValue: Number((earnedPoints / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      referenceId: orderRef,
      title: `Order ${order.name || "#" + order.order_number || order.id}`,
      description: `Earned ${earnedPoints} points on order`,
      expiresAt: oneYearFromNow(),
    });

    res.status(200).json({ ok: true, earnedPoints });
  } catch (err) {
    console.error("Webhook order-paid error:", err.message);
    res.status(200).json({ ok: false });
  }
});

/* ================= SHOPIFY WEBHOOK: ORDER CANCELLED ================= */
router.post("/webhooks/order-cancelled", async (req, res) => {
  try {
    const order = req.body;
    if (!order || !order.id) return res.status(200).json({ ok: true });

    const orderRef = `order_${order.id}`;
    const earnedTxn = await RewardTransaction.findOne({
      referenceId: orderRef,
      type: "ORDER_EARN",
    });
    if (!earnedTxn) return res.status(200).json({ ok: true, skipped: "not earned" });

    const alreadyReversed = await RewardTransaction.findOne({
      referenceId: orderRef,
      type: "CLAWBACK",
    });
    if (alreadyReversed) return res.status(200).json({ ok: true, duplicate: true });

    const wallet = await RewardWallet.findById(earnedTxn.walletId);
    if (!wallet) return res.status(200).json({ ok: true });

    const deduct = Math.min(wallet.pointsBalance, earnedTxn.points);
    wallet.pointsBalance -= deduct;
    await wallet.save();

    await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "CLAWBACK",
      points: -deduct,
      rupeeValue: -Number((deduct / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      referenceId: orderRef,
      title: `Cancelled Order ${order.name || order.id}`,
      description: `Reversed ${deduct} points due to cancellation`,
    });

    res.status(200).json({ ok: true, reversedPoints: deduct });
  } catch (err) {
    console.error("Webhook order-cancelled error:", err.message);
    res.status(200).json({ ok: false });
  }
});

/* ================= ADMIN MANUAL ADJUST ================= */
router.post("/admin/adjust", async (req, res) => {
  try {
    const { customerId, email, phone, points, description } = req.body;
    const pts = Math.trunc(Number(points) || 0);
    if (pts === 0) return res.status(400).json({ error: "points cannot be 0" });

    const wallet = await getOrCreateWallet({ customerId, email, phone });
    if (!wallet) return res.status(400).json({ error: "Customer identifier required" });

    wallet.pointsBalance = Math.max(0, wallet.pointsBalance + pts);
    if (pts > 0) wallet.lifetimePointsEarned += pts;
    await wallet.save();

    const txn = await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "ADMIN_ADJUST",
      points: pts,
      rupeeValue: Number((pts / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      referenceId: `admin_${Date.now()}`,
      title: pts > 0 ? "Bonus Points Added" : "Points Adjusted",
      description: description || "Adjusted by Makeup Mystery team",
      expiresAt: pts > 0 ? oneYearFromNow() : null,
    });

    res.json({
      success: true,
      pointsBalance: wallet.pointsBalance,
      rupeeValue: Number((wallet.pointsBalance / POINTS_PER_RUPEE_VALUE).toFixed(2)),
      transaction: txn,
    });
  } catch (err) {
    console.error("POST /api/rewards/admin/adjust error:", err.message);
    res.status(500).json({ error: "Failed to adjust points" });
  }
});

/* ================= RAZORPAY WALLET TOP-UP ================= */
router.post("/wallet/topup-order", async (req, res) => {
  try {
    const { customerId, email, phone, amount } = req.body;
    const amt = Math.floor(Number(amount) || 0);
    if (amt < 100 || amt > 50000) {
      return res.status(400).json({ error: "Top-up amount must be between ₹100 and ₹50,000" });
    }
    const wallet = await getOrCreateWallet({ customerId, email, phone });
    if (!wallet) return res.status(400).json({ error: "Customer identifier required" });

    const rzp = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });

    const order = await rzp.orders.create({
      amount: amt * 100,
      currency: "INR",
      receipt: `mmw_${Date.now().toString().slice(-8)}`,
      notes: { customerKey: wallet.customerKey, type: "wallet_topup" },
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      amountInr: amt,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    console.error("POST /api/rewards/wallet/topup-order error:", err.message);
    res.status(500).json({ error: "Failed to initiate Razorpay top-up" });
  }
});

router.post("/wallet/topup-verify", async (req, res) => {
  try {
    const {
      customerId,
      email,
      phone,
      amountInr,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: "Missing Razorpay payment details" });
    }

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expected !== razorpay_signature) {
      return res.status(400).json({ error: "Payment signature verification failed" });
    }

    const alreadyDone = await RewardTransaction.findOne({
      referenceId: razorpay_payment_id,
      type: "WALLET_TOPUP",
    });
    if (alreadyDone) {
      return res.json({ success: true, duplicate: true });
    }

    const wallet = await getOrCreateWallet({ customerId, email, phone });
    if (!wallet) return res.status(400).json({ error: "Customer not found" });

    const amt = Math.floor(Number(amountInr) || 0);
    wallet.walletBalanceInr += amt;
    await wallet.save();

    await RewardTransaction.create({
      walletId: wallet._id,
      customerKey: wallet.customerKey,
      txnId: generateTxnId(),
      type: "WALLET_TOPUP",
      points: 0,
      rupeeValue: amt,
      referenceId: razorpay_payment_id,
      title: `Wallet Top-Up`,
      description: `Added ₹${amt} via Razorpay`,
      expiresAt: oneYearFromNow(),
    });

    res.json({
      success: true,
      walletBalanceInr: wallet.walletBalanceInr,
    });
  } catch (err) {
    console.error("POST /api/rewards/wallet/topup-verify error:", err.message);
    res.status(500).json({ error: "Failed to verify wallet top-up" });
  }
});

module.exports = router;
