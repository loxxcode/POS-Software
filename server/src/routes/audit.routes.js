import { Router } from "express";
import AuditLog from "../models/AuditLog.js";

const router = Router();

router.get("/", async (req, res, next) => {
  if (!["administration", "daf"].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view audit logs." });
  }
  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 500) : 100;
  try {
    const data = await AuditLog.find().sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
});

export default router;
