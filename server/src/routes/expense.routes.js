import { Router } from "express";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import Expense from "../models/Expense.js";
import QuickBooksSyncSettings from "../models/QuickBooksSyncSettings.js";
import {
  createQuickBooksExpense,
  getQuickBooksCompany,
  QuickBooksBridgeError,
} from "../services/quickBooksBridge.js";

const router = Router();
const allowedPaymentMethods = ["cash", "card", "mobile_money", "bank", "other"];

router.get("/", async (_req, res, next) => {
  try {
    const data = await Expense.find().sort({ expenseDate: -1, createdAt: -1 }).limit(1000).lean();
    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  const { title, category, amount, expenseDate, paymentMethod = "cash", note = "" } = req.body || {};
  if (
    typeof title !== "string" || !title.trim() || title.trim().length > 120 ||
    typeof category !== "string" || !category.trim() || category.trim().length > 80 ||
    !Number.isFinite(amount) || amount <= 0 ||
    typeof expenseDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expenseDate) ||
    !allowedPaymentMethods.includes(paymentMethod) ||
    typeof note !== "string" || note.length > 500
  ) {
    return res.status(400).json({ success: false, message: "Enter valid expense details." });
  }

  try {
    const [company, settings] = await Promise.all([
      getQuickBooksCompany(),
      QuickBooksSyncSettings.findOneAndUpdate(
        { _id: "default" },
        { $setOnInsert: {} },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
      ).lean(),
    ]);
    if (!settings?.expenseBankAccountListId || !settings.expenseAccountListId) {
      return res.status(409).json({
        success: false,
        code: "QUICKBOOKS_EXPENSE_MAPPING_REQUIRED",
        message: "Configure the QuickBooks bank and expense accounts before saving expenses.",
      });
    }
    if (settings.expectedCompanyIdentityKey && company.companyIdentityKey !== settings.expectedCompanyIdentityKey) {
      return res.status(409).json({
        success: false,
        code: "QUICKBOOKS_COMPANY_MISMATCH",
        message: "The open QuickBooks company does not match the configured POS company.",
      });
    }

    const accounting = await createQuickBooksExpense({
      bankAccountListId: settings.expenseBankAccountListId,
      expenseAccountListId: settings.expenseAccountListId,
      amount,
      transactionDate: expenseDate,
      refNumber: `EXP${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      memo: `${title.trim()}${category.trim() ? ` - ${category.trim()}` : ""}${note.trim() ? ` - ${note.trim()}` : ""}`,
    });

    const data = await Expense.create({
      title: title.trim(),
      category: category.trim(),
      amount: Number(amount.toFixed(2)),
      expenseDate,
      paymentMethod,
      note: note.trim(),
      recordedBy: req.user.email,
      quickBooksTxnId: accounting.txnId,
      quickBooksTxnType: "Check",
      quickBooksStatus: "synced",
      quickBooksSyncedAt: new Date(),
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    if (error instanceof QuickBooksBridgeError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: `Expense was not saved because QuickBooks rejected or could not complete the transaction: ${error.message}`,
      });
    }
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid expense ID." });
  }
  if (!["administration", "accountant"].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to remove expenses." });
  }
  try {
    const existing = await Expense.findById(req.params.id).select("quickBooksTxnId").lean();
    if (!existing) return res.status(404).json({ success: false, message: "Expense not found." });
    if (existing.quickBooksTxnId) {
      return res.status(409).json({
        success: false,
        message: "Expenses saved to QuickBooks cannot be removed locally.",
      });
    }
    const data = await Expense.findByIdAndDelete(req.params.id);
    if (!data) return res.status(404).json({ success: false, message: "Expense not found." });
    res.json({ success: true, message: "Expense removed." });
  } catch (error) {
    next(error);
  }
});

export default router;
