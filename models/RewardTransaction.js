const mongoose = require("mongoose");

const rewardTransactionSchema = new mongoose.Schema(
  {
    walletId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RewardWallet",
      required: true,
      index: true,
    },
    customerKey: {
      type: String,
      required: true,
      index: true,
    },
    txnId: {
      type: String,
      required: true,
      unique: true,
    },
    type: {
      type: String,
      enum: [
        "SIGNUP_BONUS",
        "ORDER_EARN",
        "REVIEW_BONUS",
        "REDEEM",
        "CLAWBACK",
        "ADMIN_ADJUST",
        "WALLET_TOPUP",
      ],
      required: true,
    },
    // Positive = credit, Negative = debit
    points: {
      type: Number,
      required: true,
    },
    // Nykaa rule: 100 points = ₹1
    rupeeValue: {
      type: Number,
      required: true,
    },
    referenceId: {
      type: String,
      default: "",
      index: true,
    },
    title: {
      type: String,
      default: "",
    },
    description: {
      type: String,
      default: "",
    },
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("RewardTransaction", rewardTransactionSchema);
