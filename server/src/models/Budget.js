import mongoose from "mongoose";

const budgetSchema = new mongoose.Schema(
  {
    category: { type: String, required: true, trim: true, maxlength: 80 },
    period: { type: String, required: true, trim: true, match: /^\d{4}-\d{2}$/ },
    amount: { type: Number, required: true, min: 0 },
    createdBy: { type: String, required: true, trim: true, maxlength: 254 },
  },
  { timestamps: true }
);

budgetSchema.index({ period: 1, category: 1 }, { unique: true });

export default mongoose.model("Budget", budgetSchema);
