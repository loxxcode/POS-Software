import { Router } from "express";
import mongoose from "mongoose";
import Sale from "../models/Sale.js";
import Expense from "../models/Expense.js";
import InventoryLog from "../models/InventoryLog.js";
import Product from "../models/Product.js";
import BankReconciliation from "../models/BankReconciliation.js";
import QuickBooksSyncSettings from "../models/QuickBooksSyncSettings.js";
import { getQuickBooksCatalogs, QuickBooksBridgeError } from "../services/quickBooksBridge.js";

const router = Router();

function requireAccountingRole(req, res, next) {
  if (!["accountant", "daf", "administration"].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to access accounting records." });
  }
  next();
}

router.use(requireAccountingRole);

router.get("/chart-of-accounts", async (_req, res, next) => {
  try {
    const [catalogs, settings] = await Promise.all([
      getQuickBooksCatalogs(),
      QuickBooksSyncSettings.findOne({ _id: "default" }).lean(),
    ]);
    res.json({
      success: true,
      data: {
        accounts: catalogs.accounts || [],
        mappings: {
          accountsReceivable: settings?.accountsReceivableAccountListId || null,
          inventoryAdjustment: settings?.inventoryAdjustmentAccountListId || null,
          expenseBank: settings?.expenseBankAccountListId || null,
          expense: settings?.expenseAccountListId || null,
        },
      },
    });
  } catch (error) {
    if (error instanceof QuickBooksBridgeError) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    next(error);
  }
});

router.get("/journal-entries", async (req, res, next) => {
  const date = typeof req.query.date === "string" ? req.query.date : "";
  const dateFilter = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
  try {
    const [sales, expenses, restocks] = await Promise.all([
      dateFilter
        ? Sale.find({ createdAt: { $gte: new Date(`${dateFilter}T00:00:00.000Z`), $lt: new Date(`${dateFilter}T23:59:59.999Z`) } }).lean()
        : Sale.find().sort({ createdAt: -1 }).limit(100).lean(),
      dateFilter
        ? Expense.find({ expenseDate: dateFilter }).lean()
        : Expense.find().sort({ expenseDate: -1 }).limit(100).lean(),
      dateFilter
        ? InventoryLog.find({ reason: { $in: ["opening_stock", "restock"] }, change: { $gt: 0 }, createdAt: { $gte: new Date(`${dateFilter}T00:00:00.000Z`), $lt: new Date(`${dateFilter}T23:59:59.999Z`) } }).lean()
        : InventoryLog.find({ reason: { $in: ["opening_stock", "restock"] }, change: { $gt: 0 } }).sort({ createdAt: -1 }).limit(100).lean(),
    ]);

    const products = await Product.find({
      _id: { $in: restocks.map(log => log.productId) },
    }).select("_id name costPrice").lean();
    const productMap = new Map(products.map(product => [String(product._id), product]));

    const entries = [];
    for (const sale of sales) {
      entries.push({
        id: String(sale._id),
        date: new Date(sale.createdAt).toISOString().slice(0, 10),
        reference: sale.receiptNumber,
        description: `Sale - ${sale.customerName || "Customer"}`,
        debit: sale.total,
        credit: sale.total,
        debitAccount: sale.paymentStatus === "paid" ? "Cash / Deposits" : "Accounts Receivable",
        creditAccount: "Sales Revenue",
        source: "Sale",
        syncStatus: sale.quickBooksStatus,
      });
    }
    for (const expense of expenses) {
      entries.push({
        id: String(expense._id),
        date: expense.expenseDate,
        reference: expense.quickBooksTxnId || String(expense._id),
        description: expense.title,
        debit: expense.amount,
        credit: expense.amount,
        debitAccount: expense.category,
        creditAccount: "Cash / Bank",
        source: "Expense",
        syncStatus: expense.quickBooksStatus,
      });
    }
    for (const log of restocks) {
      const product = productMap.get(String(log.productId));
      const amount = Number(log.costAmount || (product?.costPrice || 0) * log.change);
      if (amount <= 0) continue;
      entries.push({
        id: String(log._id),
        date: new Date(log.createdAt).toISOString().slice(0, 10),
        reference: product?.name || String(log.productId),
        description: `${log.reason === "opening_stock" ? "Opening stock" : "Stock restock"} - ${product?.name || "Inventory"}`,
        debit: amount,
        credit: amount,
        debitAccount: "Inventory",
        creditAccount: "Cash / Purchases",
        source: "Inventory",
        syncStatus: "POS record",
      });
    }
    entries.sort((a, b) => b.date.localeCompare(a.date));
    res.json({ success: true, count: entries.length, data: entries });
  } catch (error) {
    next(error);
  }
});

router.get("/bank-reconciliations", async (_req, res, next) => {
  try {
    const data = await BankReconciliation.find().sort({ statementDate: -1, createdAt: -1 }).limit(500).lean();
    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

router.post("/bank-reconciliations", async (req, res, next) => {
  const { statementDate, accountListId = null, accountName = "Bank account", openingBalance, closingBalance, recordedMovement, reconciledAmount, note = "" } = req.body || {};
  if (
    typeof statementDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(statementDate) ||
    (accountListId !== null && (typeof accountListId !== "string" || accountListId.length > 100)) ||
    typeof accountName !== "string" || accountName.length > 120 ||
    !Number.isFinite(openingBalance) || openingBalance < 0 ||
    !Number.isFinite(closingBalance) || closingBalance < 0 ||
    !Number.isFinite(recordedMovement) ||
    !Number.isFinite(reconciledAmount) ||
    typeof note !== "string" || note.length > 500
  ) {
    return res.status(400).json({ success: false, message: "Enter valid bank reconciliation details." });
  }
  const difference = Number((closingBalance - openingBalance - recordedMovement).toFixed(2));
  const status = Math.abs(difference - reconciledAmount) < 0.005 && Math.abs(difference) < 0.005
    ? "Matched"
    : "Review required";
  try {
    const data = await BankReconciliation.create({
      statementDate,
      accountListId,
      accountName: accountName.trim() || "Bank account",
      openingBalance,
      closingBalance,
      recordedMovement,
      reconciledAmount,
      difference,
      status,
      note: note.trim(),
      recordedBy: req.user.email,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

export default router;
