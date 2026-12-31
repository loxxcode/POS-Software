
import { Router } from "express";
import mongoose from "mongoose";
import InventoryLog from "../models/InventoryLog.js";
import Product from "../models/Product.js";
import QuickBooksSyncSettings from "../models/QuickBooksSyncSettings.js";
import {
  createQuickBooksItem,
  updateQuickBooksItem,
  adjustQuickBooksInventory,
  QuickBooksBridgeError,
  getQuickBooksCatalogs,
} from "../services/quickBooksBridge.js";

const router = Router();

// List and search products
router.get("/", async (req, res, next) => {
  try {
    const filter = { active: true };

    if (req.query.itemType) {
      if (!["book", "stationery", "other"].includes(req.query.itemType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid itemType",
        });
      }
      filter.itemType = req.query.itemType;
    }

    if (req.query.search) {
      const term = String(req.query.search).trim().slice(0, 100);
      filter.$or = [
        { name: { $regex: term, $options: "i" } },
        { sku: { $regex: term, $options: "i" } },
        { isbn: { $regex: term, $options: "i" } },
        { barcode: { $regex: term, $options: "i" } },
      ];
    }

    const data = await Product.find(filter)
      .select("-costPrice")
      .sort({ name: 1 })
      .limit(100)
      .lean();

    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

// Add a product
router.post("/", async (req, res, next) => {
  try {
    const {
      sku, name, barcode, unit = "unit", taxRate = null, itemType, isbn, author, category, origin,
      sellingPrice, costPrice, stockQty,
    } = req.body;

    if (
      typeof sku !== "string" || !sku.trim() ||
      typeof name !== "string" || !name.trim() ||
      !Number.isFinite(sellingPrice) || sellingPrice < 0 ||
      Math.abs(sellingPrice * 100 - Math.round(sellingPrice * 100)) > 1e-7 ||
      typeof unit !== "string" || !unit.trim() || unit.trim().length > 30 ||
      (taxRate !== null && (
        !Number.isFinite(taxRate) ||
        taxRate < 0 ||
        taxRate > 100 ||
        Math.abs(taxRate * 100 - Math.round(taxRate * 100)) > 1e-7
      ))
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid sku, name and sellingPrice are required",
      });
    }

    if (
      costPrice !== undefined &&
      (!Number.isFinite(costPrice) || costPrice < 0)
    ) {
      return res.status(400).json({
        success: false,
        message: "costPrice must be a non-negative number",
      });
    }

    if (
      stockQty !== undefined &&
      (!Number.isSafeInteger(stockQty) || stockQty < 0)
    ) {
      return res.status(400).json({
        success: false,
        message: "stockQty must be a non-negative whole number",
      });
    }

    if (
      (barcode !== undefined && typeof barcode !== "string") ||
      (origin !== undefined && typeof origin !== "string")
    ) {
      return res.status(400).json({
        success: false,
        message: "barcode and origin must be strings",
      });
    }

    const existingProduct = await Product.exists({ sku: sku.trim().toUpperCase() });
    if (existingProduct) {
      return res.status(409).json({
        success: false,
        message: "SKU already exists",
      });
    }

    const openingQuantity = Number.isSafeInteger(stockQty) ? stockQty : 0;
    let settings = null;
    if (openingQuantity > 0) {
      settings = await QuickBooksSyncSettings.findById("default").lean();
      if (!settings?.inventoryAdjustmentAccountListId) {
        return res.status(409).json({
          success: false,
          code: "QUICKBOOKS_INVENTORY_ACCOUNT_REQUIRED",
          message: "Configure an inventory-adjustment account before creating a product with opening stock.",
        });
      }
    }

    let quickBooksItem;
    try {
      const catalogs = await getQuickBooksCatalogs();
      const accounts = catalogs.accounts || [];
      const incomeAccount = accounts.find(account =>
        account.type === "atIncome" || account.type === "atOtherIncome"
      );
      const cogsAccount = accounts.find(account => account.type === "atCostOfGoodsSold");
      const assetAccount = accounts.find(account =>
        account.type === "atOtherCurrentAsset" || account.type === "atFixedAsset"
      );
      if (!incomeAccount || !cogsAccount || !assetAccount) {
        return res.status(409).json({
          success: false,
          code: "QUICKBOOKS_INVENTORY_ACCOUNTS_REQUIRED",
          message: "QuickBooks requires an income account, cost-of-goods-sold account, and inventory asset account before a new inventory item can be created.",
        });
      }
      quickBooksItem = await createQuickBooksItem({
        name: name.trim(),
        salesPrice: sellingPrice,
        purchaseCost: costPrice || 0,
        barcode: typeof barcode === "string" ? barcode.trim() : "",
        incomeAccountListId: incomeAccount.listId,
        cogsAccountListId: cogsAccount.listId,
        assetAccountListId: assetAccount.listId,
      });
    } catch (error) {
      if (error instanceof QuickBooksBridgeError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: `Product was not saved because QuickBooks rejected or could not complete item creation: ${error.message}`,
        });
      }
      throw error;
    }

    if (openingQuantity > 0) {
      try {
        await adjustQuickBooksInventory({
          accountListId: settings.inventoryAdjustmentAccountListId,
          itemListId: quickBooksItem.listId,
          quantityDifference: openingQuantity,
          refNumber: `INV${quickBooksItem.listId.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`,
          memo: `Opening stock for ${name.trim()}`,
        });
      } catch (error) {
        try {
          await updateQuickBooksItem(quickBooksItem.listId, {
            name: name.trim(),
            salesPrice: sellingPrice,
            isActive: false,
          });
        } catch {}
        if (error instanceof QuickBooksBridgeError) {
          return res.status(error.statusCode).json({
            success: false,
            code: error.code,
            message: `Product was not saved because QuickBooks rejected the opening-stock adjustment: ${error.message}`,
          });
        }
        throw error;
      }
    }

    const session = await mongoose.startSession();
    let product;
    try {
      await session.withTransaction(async () => {
        [product] = await Product.create(
          [{
            sku, name, barcode, unit: unit.trim(), taxRate, itemType, isbn, author, category, origin,
            sellingPrice, costPrice, stockQty,
            quickBooksItemListId: quickBooksItem?.listId || null,
          }],
          { session }
        );

        if (product.stockQty > 0) {
          await InventoryLog.create(
            [{
              productId: product._id,
              change: product.stockQty,
              quantityBefore: 0,
              quantityAfter: product.stockQty,
              costAmount: Number((product.stockQty * (product.costPrice || 0)).toFixed(2)),
              reason: "opening_stock",
              note: "Opening balance set at product creation.",
              performedBy: req.user.email,
            }],
            { session }
          );
        }
      });
    } finally {
      await session.endSession();
    }

    res.status(201).json({
      success: true,
      data: product,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "SKU already exists",
      });
    }
    next(error);
  }
});

// Update product details without changing its stock quantity.
router.patch("/:id", async (req, res, next) => {
  const {
    sku,
    name,
    barcode = "",
    unit = "unit",
    category = "General",
    origin = "Local",
    sellingPrice,
    costPrice = 0,
  } = req.body || {};
  const taxRate = Object.prototype.hasOwnProperty.call(req.body || {}, "taxRate")
    ? req.body.taxRate
    : undefined;
  if (
    !mongoose.isValidObjectId(req.params.id) ||
    typeof sku !== "string" ||
    !sku.trim() ||
    typeof name !== "string" ||
    !name.trim() ||
    typeof barcode !== "string" ||
    typeof unit !== "string" || !unit.trim() || unit.trim().length > 30 ||
    (taxRate !== undefined && taxRate !== null && (
      !Number.isFinite(taxRate) ||
      taxRate < 0 ||
      taxRate > 100 ||
      Math.abs(taxRate * 100 - Math.round(taxRate * 100)) > 1e-7
    )) ||
    typeof category !== "string" ||
    typeof origin !== "string" ||
    !Number.isFinite(sellingPrice) ||
    sellingPrice < 0 ||
    Math.abs(sellingPrice * 100 - Math.round(sellingPrice * 100)) > 1e-7 ||
    !Number.isFinite(costPrice) ||
    costPrice < 0
  ) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid product ID, code, name, barcode, category, origin, and non-negative prices.",
    });
  }

  try {
    const existing = await Product.findOne({
      _id: req.params.id,
      active: true,
    }).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Product not found." });
    }

    const normalizedSku = sku.trim().toUpperCase();
    const skuConflict = await Product.exists({
      sku: normalizedSku,
      _id: { $ne: req.params.id },
    });
    if (skuConflict) {
      return res.status(409).json({ success: false, message: "A product with this code already exists." });
    }
    if (existing.quickBooksItemListId) {
      try {
        await updateQuickBooksItem(existing.quickBooksItemListId, {
          name: name.trim(),
          salesPrice: sellingPrice,
          isActive: true,
        });
      } catch (error) {
        if (error instanceof QuickBooksBridgeError) {
          return res.status(error.statusCode).json({
            success: false,
            code: error.code,
            message: `Product was not updated because QuickBooks rejected or could not complete the update: ${error.message}`,
          });
        }
        throw error;
      }
    }
    const data = await Product.findOneAndUpdate(
      { _id: req.params.id, active: true },
      {
        $set: {
          sku: normalizedSku,
          name: name.trim(),
          barcode: barcode.trim(),
          unit: unit.trim(),
          ...(taxRate !== undefined ? { taxRate } : {}),
          category: category.trim(),
          origin: origin.trim(),
          sellingPrice,
          costPrice,
        },
      },
      { new: true, runValidators: true }
    ).lean();

    if (!data) {
      return res.status(404).json({ success: false, message: "Product not found." });
    }

    return res.json({ success: true, data });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: "A product with this code already exists." });
    }
    return next(error);
  }
});

// Deactivate a QuickBooks-backed product in both systems.
router.delete("/:id", async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid product ID." });
  }

  try {
    const existing = await Product.findOne({
      _id: req.params.id,
      active: true,
      quickBooksItemListId: { $type: "string", $nin: [""] },
    }).lean();
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Only active QuickBooks-backed products can be removed.",
      });
    }

    try {
      await updateQuickBooksItem(existing.quickBooksItemListId, {
        name: existing.name,
        salesPrice: existing.sellingPrice,
        isActive: false,
      });
    } catch (error) {
      if (error instanceof QuickBooksBridgeError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: `Product was not removed because QuickBooks rejected or could not complete deactivation: ${error.message}`,
        });
      }
      throw error;
    }

    await Product.updateOne(
      { _id: existing._id, active: true },
      { $set: { active: false } }
    );

    return res.json({
      success: true,
      data: { _id: existing._id, active: false },
    });
  } catch (error) {
    return next(error);
  }
});

// Get one product
router.get("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID",
      });
    }

    const data = await Product.findOne({
      _id: req.params.id,
      active: true,
    }).select("-costPrice");

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

export default router;
