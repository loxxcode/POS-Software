import mongoose from "mongoose";

const expenseSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    category: { type: String, required: true, trim: true, maxlength: 80 },
    amount: { type: Number, required: true, min: 0.01 },
    expenseDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    paymentMethod: {
      type: String,
      enum: ["cash", "card", "mobile_money", "bank", "other"],
      default: "cash",
    },
    note: { type: String, trim: true, maxlength: 500, default: "" },
    recordedBy: { type: String, required: true, trim: true, maxlength: 254 },
    quickBooksTxnId: { type: String, trim: true, default: null, maxlength: 100 },
    quickBooksTxnType: { type: String, enum: ["Check", null], default: null },
    quickBooksStatus: {
      type: String,
      enum: ["pending", "synced", "failed", "outcome_unknown"],
      default: "synced",
    },
    quickBooksSyncedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

expenseSchema.index({ expenseDate: -1, createdAt: -1 });

export default mongoose.model("Expense", expenseSchema);
