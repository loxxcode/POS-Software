
import { Router } from "express";
import mongoose from "mongoose";
import { createHash, randomUUID } from "node:crypto";
import Product from "../models/Product.js";
import InventoryLog from "../models/InventoryLog.js";
import SyncJob from "../models/SyncJob.js";
import QuickBooksSyncSettings from "../models/QuickBooksSyncSettings.js";
import {
  getQuickBooksCatalogs,
  QuickBooksBridgeError,
  adjustQuickBooksInventory,
  updateQuickBooksItem,
} from "../services/quickBooksBridge.js";

const router = Router();

// GET /api/inventory
router.get("/", async (req, res, next) => {
  try {
    const data = await Product.find({
      active: true,
      quickBooksItemListId: { $type: "string", $nin: [""] },
    })
      .select("sku name barcode unit taxRate itemType category origin stockQty sellingPrice costPrice quickBooksItemListId")
      .sort({ name: 1 })
      .limit(2000)
      .lean();

    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

router.get("/restock-summary", async (req, res, next) => {
  if (!["administration", "daf"].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view inventory spending." });
  }
  try {
    const logs = await InventoryLog.find({
      reason: { $in: ["opening_stock", "restock"] },
      change: { $gt: 0 },
    })
      .sort({ createdAt: -1 })
      .lean();
    const productIds = [...new Set(logs.map(log => String(log.productId)))];
    const products = await Product.find({ _id: { $in: productIds } })
      .select("_id name sku category costPrice")
      .lean();
    const productById = new Map(products.map(product => [String(product._id), product]));
    const data = logs.map(log => {
      const product = productById.get(String(log.productId));
      const costPrice = Number.isFinite(log.costAmount) && log.costAmount > 0
        ? log.costAmount
        : Number(product?.costPrice || 0) * log.change;
      return {
        logId: String(log._id),
        productId: String(log.productId),
        productName: product?.name || "Unknown product",
        category: product?.category || "Inventory",
        quantity: log.change,
        amount: Number(costPrice.toFixed(2)),
        date: new Date(log.createdAt).toISOString().slice(0, 10),
        period: new Date(log.createdAt).toISOString().slice(0, 7),
        reason: log.reason,
      };
    });
    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

router.get("/quickbooks", async (_req, res, next) => {
  try {
    const catalogs = await getQuickBooksCatalogs();
    return res.json({
      success: true,
      data: {
        items: catalogs.items
          .filter(item =>
            item.isSalesItem &&
            ["inventory", "inventory_assembly"].includes(item.type)
          )
          .map(item => ({
            listId: item.listId,
            name: item.fullName || item.name,
            type: item.type,
            quantityOnHand: Number.isFinite(item.quantityOnHand) ? item.quantityOnHand : null,
            salesPrice: Number.isFinite(item.salesPrice) ? item.salesPrice : null,
          })),
        truncated: catalogs.truncated.items,
      },
    });
  } catch (error) {
    if (error instanceof QuickBooksBridgeError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    return next(error);
  }
});

router.patch("/quickbooks/:listId", async (req, res, next) => {
  const listId = String(req.params.listId || "").trim();
  const {
    name,
    salesPrice,
    isActive = true,
    quantity,
    barcode = "",
    unit = "unit",
    category = "General",
    origin = "Local",
    costPrice = 0,
    taxRate,
  } = req.body || {};
  if (
    !listId ||
    listId.length > 100 ||
    typeof name !== "string" ||
    !name.trim() ||
    name.trim().length > 31 ||
    !Number.isFinite(salesPrice) ||
    salesPrice < 0 ||
    typeof isActive !== "boolean" ||
    (quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 0)) ||
    typeof barcode !== "string" ||
    typeof unit !== "string" ||
    typeof category !== "string" ||
    typeof origin !== "string" ||
    !Number.isFinite(costPrice) ||
    costPrice < 0 ||
    (taxRate !== undefined && taxRate !== null && (
      !Number.isFinite(taxRate) ||
      taxRate < 0 ||
      taxRate > 100 ||
      Math.abs(taxRate * 100 - Math.round(taxRate * 100)) > 1e-7
    ))
  ) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid QuickBooks item name, sales price, and active state.",
    });
  }

  try {
    const catalogs = await getQuickBooksCatalogs();
    const catalogItem = (catalogs.items || []).find(item =>
      item.listId === listId
    );
    if (!catalogItem) {
      return res.status(404).json({
        success: false,
        code: "QUICKBOOKS_ITEM_NOT_FOUND",
        message: "The QuickBooks item was not found in the active catalog.",
      });
    }
    if (!["inventory", "inventory_assembly"].includes(catalogItem.type)) {
      return res.status(409).json({
        success: false,
        code: "ITEM_TYPE_NOT_SUPPORTED",
        message: "Only QuickBooks inventory and inventory-assembly items can be updated or deactivated from POS.",
      });
    }

    const result = await updateQuickBooksItem(listId, {
      name: name.trim(),
      salesPrice,
      isActive,
    });

    let mappedProduct = await Product.findOne({
      active: true,
      quickBooksItemListId: listId,
    });
    if (mappedProduct) {
      mappedProduct.name = name.trim();
      mappedProduct.sellingPrice = salesPrice;
      mappedProduct.barcode = barcode.trim();
      mappedProduct.unit = unit.trim() || "unit";
      mappedProduct.category = category.trim() || "General";
      mappedProduct.origin = origin.trim() || "Local";
      mappedProduct.costPrice = costPrice;
      if (taxRate !== undefined) mappedProduct.taxRate = taxRate;
      mappedProduct.active = isActive;
      await mappedProduct.save();
    } else if (isActive) {
      const sku = `QB-${listId}`;
      const stockQty = Number.isSafeInteger(quantity)
        ? quantity
        : (Number.isFinite(catalogItem.quantityOnHand) ? catalogItem.quantityOnHand : 0);
      [mappedProduct] = await Product.create([{
        sku,
        name: name.trim(),
        barcode: barcode.trim(),
        unit: unit.trim() || "unit",
        taxRate: taxRate ?? null,
        itemType: "other",
        category: category.trim() || "General",
        origin: origin.trim() || "Local",
        sellingPrice: salesPrice,
        costPrice,
        stockQty,
        quickBooksItemListId: listId,
        active: true,
      }]);
      if (stockQty > 0) {
        await InventoryLog.create([{
          productId: mappedProduct._id,
          change: stockQty,
          quantityBefore: 0,
          quantityAfter: stockQty,
          reason: "correction",
          note: "Imported from QuickBooks inventory during POS edit.",
          performedBy: req.user.email,
        }]);
      }
    }

    return res.json({
      success: true,
      data: {
        listId: result.listId,
        name: result.name,
        isActive,
        mappedPosProductId: mappedProduct ? String(mappedProduct._id) : null,
      },
    });
  } catch (error) {
    if (error instanceof QuickBooksBridgeError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    return next(error);
  }
});

// POST /api/inventory/adjust
router.post("/adjust", async (req, res, next) => {
  const { productId, change, expectedQuantity, reason, note = "" } = req.body || {};

  const validReasons = [
    "restock",
    "damage",
    "loss",
    "correction",
  ];

  if (
    !mongoose.isValidObjectId(productId) ||
    !Number.isSafeInteger(change) ||
    change === 0 ||
    !Number.isSafeInteger(expectedQuantity) ||
    expectedQuantity < 0 ||
    !validReasons.includes(reason) ||
    typeof note !== "string" ||
    note.length > 500 ||
    (reason === "restock" && change < 0) ||
    ((reason === "damage" || reason === "loss") && change > 0)
  ) {
    return res.status(400).json({
      success: false,
    message: "Choose a valid adjustment reason and direction, product, non-zero change, and note of at most 500 characters.",
    });
  }

  const preflightProduct = await Product.findOne({
    _id: productId,
    active: true,
  }).select("stockQty costPrice quickBooksItemListId").lean();
  if (!preflightProduct) {
    return res.status(404).json({ success: false, message: "Product not found." });
  }
  if (preflightProduct.stockQty !== expectedQuantity) {
    return res.status(409).json({
    success: false,
    message: "Stock changed since you loaded inventory. Review the updated quantity and retry.",
    });
  }

  let accountingResult = null;
  if (preflightProduct.quickBooksItemListId) {
    const settings = await QuickBooksSyncSettings.findById("default").lean();
    if (!settings?.inventoryAdjustmentAccountListId) {
      return res.status(409).json({
        success: false,
        code: "QUICKBOOKS_INVENTORY_ACCOUNT_REQUIRED",
        message: "Configure an inventory-adjustment account in QuickBooks mapping settings before saving inventory adjustments.",
      });
    }
    try {
      const beforeCatalog = await getQuickBooksCatalogs();
      const beforeItem = (beforeCatalog.items || []).find(item => item.listId === preflightProduct.quickBooksItemListId);
      const quantityBeforeInQuickBooks = Number.isFinite(beforeItem?.quantityOnHand)
        ? beforeItem.quantityOnHand
        : null;

      accountingResult = await adjustQuickBooksInventory({
        accountListId: settings.inventoryAdjustmentAccountListId,
        itemListId: preflightProduct.quickBooksItemListId,
        quantityDifference: change,
        refNumber: `INV${randomUUID().replace(/-/g, "").slice(0, 8)}`,
        memo: `POS inventory adjustment ${reason}${note ? `: ${note}` : ""}`,
      });

      if (quantityBeforeInQuickBooks !== null) {
        const afterCatalog = await getQuickBooksCatalogs();
        const afterItem = (afterCatalog.items || []).find(item => item.listId === preflightProduct.quickBooksItemListId);
        const quantityAfterInQuickBooks = Number.isFinite(afterItem?.quantityOnHand)
          ? afterItem.quantityOnHand
          : null;
        const expectedQuantityInQuickBooks = quantityBeforeInQuickBooks + change;

        if (quantityAfterInQuickBooks !== expectedQuantityInQuickBooks) {
          return res.status(409).json({
            success: false,
            code: "QUICKBOOKS_INVENTORY_NOT_UPDATED",
            message: "QuickBooks returned a successful adjustment response, but its on-hand quantity did not change as expected.",
            detail: `Expected on-hand ${expectedQuantityInQuickBooks}; QuickBooks reported ${quantityAfterInQuickBooks === null ? "an unavailable quantity" : quantityAfterInQuickBooks}. The POS quantity was not changed.`,
          });
        }
      }
    } catch (error) {
      if (error instanceof QuickBooksBridgeError) {
        return res.status(error.statusCode || 502).json({
          success: false,
          code: error.code,
          message: "QuickBooks inventory adjustment failed. The POS database was not changed.",
          detail: error.message,
        });
      }
      throw error;
    }
  }

  const session = await mongoose.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      const product = await Product.findOne({
        _id: productId,
        active: true,
      }).session(session);

      if (!product) {
        throw Object.assign(new Error("Product not found"), {
          status: 404,
        });
      }

      if (product.stockQty !== expectedQuantity) {
        throw Object.assign(
          new Error("Stock changed since you loaded inventory. Review the updated quantity and retry."),
          { status: 409 }
        );
      }

      const before = product.stockQty;
      const after = before + change;

      if (!Number.isSafeInteger(after) || after < 0) {
        throw Object.assign(
          new Error("Stock cannot become negative"),
          { status: 400 }
        );
      }

      product.stockQty = after;
      await product.save({ session });

      const [log] = await InventoryLog.create(
        [{
          productId: product._id,
          change,
          quantityBefore: before,
          quantityAfter: after,
          costAmount: reason === "restock"
            ? Number((Math.max(change, 0) * preflightProduct.costPrice).toFixed(2))
            : 0,
          reason,
          note,
          performedBy: req.user.email,
        }],
        { session }
      );

      result = {
        productId: product._id,
        stockBefore: before,
        stockAfter: after,
        logId: log._id,
      };

      if (product.quickBooksItemListId) {
        await SyncJob.create(
          [{
            internalJobId: randomUUID(),
            operationType: "adjustInventory",
            entityType: "inventoryAdjustment",
            entityId: product._id,
            direction: "posToQuickBooks",
            payloadReference: `inventory-adjustment:${log._id}`,
            requestHash: createHash("sha256").update(`inventory-adjustment:${log._id}`).digest("hex"),
            idempotencyKey: `inventory-adjustment:${log._id}`,
            status: accountingResult ? "synced" : "pending",
            ...(accountingResult ? {
              quickBooksTxnId: accountingResult.txnId,
              processedAt: new Date(),
            } : {}),
          }],
          { session }
        );
      }
    });

    if (accountingResult) result.quickBooksTxnId = accountingResult.txnId;

    res.json({ success: true, data: result });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        success: false,
        message: error.message,
      });
    }
    next(error);
  } finally {
    await session.endSession();
  }
});

export default router;
