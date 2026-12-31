import mongoose from "mongoose";

const bankReconciliationSchema = new mongoose.Schema(
  {
    statementDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    accountListId: { type: String, trim: true, maxlength: 100, default: null },
    accountName: { type: String, trim: true, maxlength: 120, default: "Bank account" },
    openingBalance: { type: Number, required: true, min: 0 },
    closingBalance: { type: Number, required: true, min: 0 },
    recordedMovement: { type: Number, required: true },
    reconciledAmount: { type: Number, required: true },
    difference: { type: Number, required: true },
    status: { type: String, enum: ["Matched", "Review required"], required: true },
    note: { type: String, trim: true, maxlength: 500, default: "" },
    recordedBy: { type: String, required: true, trim: true, maxlength: 254 },
  },
  { timestamps: true }
);

bankReconciliationSchema.index({ statementDate: -1, createdAt: -1 });

export default mongoose.model("BankReconciliation", bankReconciliationSchema);
