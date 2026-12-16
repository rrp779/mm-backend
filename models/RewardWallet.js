const mongoose = require("mongoose");

const rewardWalletSchema = new mongoose.Schema(
  {
    customerKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    shopifyCustomerId: {
      type: String,
      default: "",
      index: true,
    },
    email: {
      type: String,
      default: "",
      lowercase: true,
      trim: true,
      index: true,
    },
    phone: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },
    // Nykaa rule: 100 points = ₹1
    pointsBalance: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Store credit / instant refunds balance in ₹
    walletBalanceInr: {
      type: Number,
      default: 0,
      min: 0,
    },
    lifetimePointsEarned: {
      type: Number,
      default: 0,
    },
    lifetimePointsRedeemed: {
      type: Number,
      default: 0,
    },
    signupBonusClaimed: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("RewardWallet", rewardWalletSchema);
