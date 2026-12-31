import { Router } from "express";
import mongoose from "mongoose";
import Budget from "../models/Budget.js";

const router = Router();
router.use((req, res, next) => {
  if (!["administration", "daf"].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to manage budgets." });
  }
  next();
});

router.get("/", async (_req, res, next) => {
  try {
    const data = await Budget.find().sort({ period: -1, category: 1 }).lean();
    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  const { category, period, amount } = req.body || {};
  if (
    typeof category !== "string" || !category.trim() || category.trim().length > 80 ||
    typeof period !== "string" || !/^\d{4}-\d{2}$/.test(period) ||
    !Number.isFinite(amount) || amount < 0
  ) {
    return res.status(400).json({ success: false, message: "Enter a valid category, month, and budget amount." });
  }
  try {
    const data = await Budget.create({
      category: category.trim(),
      period,
      amount: Number(amount.toFixed(2)),
      createdBy: req.user.email,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: "A budget already exists for this category and month." });
    }
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid budget ID." });
  }
  const { category, period, amount } = req.body || {};
  if (
    typeof category !== "string" || !category.trim() || category.trim().length > 80 ||
    typeof period !== "string" || !/^\d{4}-\d{2}$/.test(period) ||
    !Number.isFinite(amount) || amount < 0
  ) {
    return res.status(400).json({ success: false, message: "Enter valid budget details." });
  }
  try {
    const data = await Budget.findByIdAndUpdate(
      req.params.id,
      { category: category.trim(), period, amount: Number(amount.toFixed(2)) },
      { new: true, runValidators: true }
    );
    if (!data) return res.status(404).json({ success: false, message: "Budget not found." });
    res.json({ success: true, data });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: "A budget already exists for this category and month." });
    }
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid budget ID." });
  }
  const data = await Budget.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: "Budget not found." });
  res.json({ success: true, message: "Budget removed." });
});

export default router;
