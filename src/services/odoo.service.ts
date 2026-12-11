// src/services/odoo.service.ts
// Non-blocking one-way Order Management sync to Odoo ERP via JSON-RPC.
// Creates/matches customers (res.partner), resolves/creates products (product.product),
// and creates a Draft Quotation (sale.order with state='draft') in Odoo.
//
// Safe by design:
// - Gated behind env.ODOO_ENABLED === 'true'
// - Never throws or blocks customer checkout
// - Deduplicates using in-memory lock, MongoDB odooOrderId, and Odoo client_order_ref
// - Retries failed syncs automatically via node-cron

import cron from "node-cron";
import { env } from "../config/env";
import { Order, OrderItem, Product, ProductVariant, User } from "../models/mongoose";
import logger from "../utils/logger";

const ODOO_TIMEOUT_MS = 12_000;
const inFlightOrders = new Set<string>();
let cachedUid: number | null = null;
let retryCronStarted = false;

function isOdooConfigured(): boolean {
  return (
    env.ODOO_ENABLED.toLowerCase() === "true" &&
    Boolean(env.ODOO_URL) &&
    Boolean(env.ODOO_DB) &&
    Boolean(env.ODOO_USERNAME) &&
    Boolean(env.ODOO_API_KEY)
  );
}

async function odooJsonRpc<T = unknown>(
  service: "common" | "object",
  method: string,
  args: unknown[],
): Promise<T> {
  const baseUrl = env.ODOO_URL.replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "call",
      params: { service, method, args },
      id: Date.now(),
    }),
    signal: AbortSignal.timeout(ODOO_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Odoo HTTP ${res.status}: ${res.statusText}`);
  }

  const payload = (await res.json()) as {
    result?: T;
    error?: { message?: string; data?: { message?: string } };
  };

  if (payload.error) {
    const detail = payload.error.data?.message || payload.error.message || "Unknown Odoo RPC error";
    throw new Error(`Odoo RPC error: ${detail}`);
  }

  return payload.result as T;
}

async function getOdooUid(forceRefresh = false): Promise<number> {
  if (cachedUid && !forceRefresh) return cachedUid;
  const uid = await odooJsonRpc<number | false>("common", "authenticate", [
    env.ODOO_DB,
    env.ODOO_USERNAME,
    env.ODOO_API_KEY,
    {},
  ]);
  if (!uid || typeof uid !== "number") {
    throw new Error("Odoo authentication failed — check ODOO_DB, ODOO_USERNAME, ODOO_API_KEY");
  }
  cachedUid = uid;
  return uid;
}

async function executeKw<T = unknown>(
  model: string,
  method: string,
  args: unknown[],
  kwargs: Record<string, unknown> = {},
): Promise<T> {
  const uid = await getOdooUid();
  return odooJsonRpc<T>("object", "execute_kw", [
    env.ODOO_DB,
    uid,
    env.ODOO_API_KEY,
    model,
    method,
    args,
    kwargs,
  ]);
}

async function findOrCreatePartner(params: {
  name: string;
  phone?: string;
  email?: string;
  street?: string;
  street2?: string;
  city?: string;
  zip?: string;
}): Promise<number> {
  const cleanPhone = params.phone?.trim() || "";
  const cleanEmail = params.email?.trim() || "";

  if (cleanPhone) {
    const byPhone = await executeKw<number[]>("res.partner", "search", [[["phone", "=", cleanPhone]]], {
      limit: 1,
    });
    if (byPhone?.length > 0) return byPhone[0];
  }

  if (cleanEmail) {
    const byEmail = await executeKw<number[]>("res.partner", "search", [[["email", "=", cleanEmail]]], {
      limit: 1,
    });
    if (byEmail?.length > 0) return byEmail[0];
  }

  const partnerData: Record<string, unknown> = {
    name: params.name || "Website Customer",
  };
  if (cleanPhone) partnerData.phone = cleanPhone;
  if (cleanEmail) partnerData.email = cleanEmail;
  if (params.street) partnerData.street = params.street;
  if (params.street2) partnerData.street2 = params.street2;
  if (params.city) partnerData.city = params.city;
  if (params.zip) partnerData.zip = params.zip;

  return executeKw<number>("res.partner", "create", [partnerData]);
}

async function findOrCreateProduct(params: {
  name: string;
  sku: string;
  price: number;
  type?: "consu" | "service";
}): Promise<number> {
  if (params.sku) {
    const bySku = await executeKw<number[]>(
      "product.product",
      "search",
      [[["default_code", "=", params.sku]]],
      { limit: 1 },
    );
    if (bySku?.length > 0) return bySku[0];
  }

  const byName = await executeKw<number[]>(
    "product.product",
    "search",
    [[["name", "=ilike", params.name]]],
    { limit: 1 },
  );
  if (byName?.length > 0) return byName[0];

  return executeKw<number>("product.product", "create", [
    {
      name: params.name,
      default_code: params.sku || false,
      list_price: Math.max(0, params.price),
      type: params.type ?? "consu",
    },
  ]);
}

/**
 * Syncs a confirmed website order to Odoo as a Draft Sales Order.
 * Safe to call without awaiting — all errors are caught and logged.
 */
export async function syncOrderToOdoo(orderId: string): Promise<void> {
  if (!isOdooConfigured()) return;
  if (!orderId || inFlightOrders.has(orderId)) return;

  inFlightOrders.add(orderId);
  try {
    const order = await Order.findById(orderId).lean();
    if (!order) return;

    // Already synced — skip
    if (order.odooOrderId || order.odooSyncStatus === "SYNCED") {
      return;
    }

    // Check Odoo first using client_order_ref to guarantee zero duplicates
    const existingOdooOrders = await executeKw<number[]>(
      "sale.order",
      "search",
      [[["client_order_ref", "=", orderId]]],
      { limit: 1 },
    );
    if (existingOdooOrders?.length > 0) {
      await Order.findByIdAndUpdate(orderId, {
        odooOrderId: existingOdooOrders[0],
        odooSyncStatus: "SYNCED",
        odooSyncError: null,
      });
      return;
    }

    const [user, items] = await Promise.all([
      User.findById(order.userId).select("username email phone").lean(),
      OrderItem.find({ orderId: order._id }).lean(),
    ]);

    const addr = (order.shippingAddress || {}) as Record<string, unknown>;
    const partnerId = await findOrCreatePartner({
      name: String(addr.name || user?.username || "Website Customer"),
      phone: String(addr.phone || user?.phone || ""),
      email: user?.email ? String(user.email) : undefined,
      street: String(addr.fullAddress || ""),
      street2: addr.locality ? String(addr.locality) : undefined,
      city: String(addr.city || ""),
      zip: String(addr.zipCode || ""),
    });

    const productIds = items.map((i) => i.productId);
    const variantIds = items.map((i) => i.variantId).filter(Boolean);

    const [products, variants] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select("code name").lean(),
      variantIds.length > 0
        ? ProductVariant.find({ _id: { $in: variantIds } }).select("sku options optionsKey").lean()
        : Promise.resolve([]),
    ]);

    const productMap = new Map(products.map((p) => [String(p._id), p]));
    const variantMap = new Map(variants.map((v) => [String(v._id), v]));

    const orderLines: Array<[number, number, Record<string, unknown>]> = [];

    for (const item of items) {
      const prod = productMap.get(String(item.productId));
      const variant = item.variantId ? variantMap.get(String(item.variantId)) : undefined;

      const variantLabel = variant?.options
        ? Object.values(variant.options as Record<string, string>)
            .filter(Boolean)
            .join(", ")
        : "";
      const baseName = prod?.name || "Website Product";
      const displayName = variantLabel ? `${baseName} (${variantLabel})` : baseName;
      const sku =
        variant?.sku?.trim() ||
        (prod?.code ? (variant ? `${prod.code}-${variant.optionsKey}` : prod.code) : String(item.productId));

      const odooProductId = await findOrCreateProduct({
        name: displayName,
        sku,
        price: Number(item.price),
        type: "consu",
      });

      const lineDesc = item.selectedPlace
        ? `${displayName} [Local Delivery: ${item.selectedPlace}]`
        : displayName;

      orderLines.push([
        0,
        0,
        {
          product_id: odooProductId,
          name: lineDesc,
          product_uom_qty: Number(item.quantity),
          price_unit: Number(item.price),
        },
      ]);
    }

    if (Number(order.shippingCharge) > 0) {
      const shippingProdId = await findOrCreateProduct({
        name: "Delivery / Shipping Charge",
        sku: "SHIPPING_CHARGE",
        price: Number(order.shippingCharge),
        type: "service",
      });
      orderLines.push([
        0,
        0,
        {
          product_id: shippingProdId,
          name: "Delivery / Shipping Charge",
          product_uom_qty: 1,
          price_unit: Number(order.shippingCharge),
        },
      ]);
    }

    if (Number(order.discountAmount) > 0) {
      const discountProdId = await findOrCreateProduct({
        name: "Discount",
        sku: "ORDER_DISCOUNT",
        price: 0,
        type: "service",
      });
      orderLines.push([
        0,
        0,
        {
          product_id: discountProdId,
          name: "Coupon / Order Discount",
          product_uom_qty: 1,
          price_unit: -Math.abs(Number(order.discountAmount)),
        },
      ]);
    }

    const noteParts = [
      `Website Order ID: ${orderId}`,
      `Payment Method: ${order.paymentMethod} (${order.paymentStatus})`,
    ];
    if (order.transactionId) noteParts.push(`Transaction ID: ${order.transactionId}`);
    if (order.razorpayPaymentId) noteParts.push(`Razorpay Payment ID: ${order.razorpayPaymentId}`);

    const odooOrderId = await executeKw<number>("sale.order", "create", [
      {
        partner_id: partnerId,
        state: "draft",
        client_order_ref: orderId,
        note: noteParts.join("\n"),
        order_line: orderLines,
      },
    ]);

    await Order.findByIdAndUpdate(orderId, {
      odooOrderId,
      odooSyncStatus: "SYNCED",
      odooSyncError: null,
    });

    logger.info(`[Odoo] Synced website order ${orderId} -> Odoo sale.order #${odooOrderId}`);
  } catch (err: any) {
    const message = err?.message || String(err);
    // Reset cached UID in case session/credentials changed
    cachedUid = null;
    logger.error(`[Odoo] Failed to sync order ${orderId}: ${message}`);
    await Order.findByIdAndUpdate(orderId, {
      odooSyncStatus: "FAILED",
      odooSyncError: message.slice(0, 500),
    }).catch(() => {});
  } finally {
    inFlightOrders.delete(orderId);
  }
}

/**
 * Retries orders from the last 48 hours whose Odoo sync failed.
 * Runs every 10 minutes when ODOO_ENABLED=true.
 */
export function initOdooSyncSchedule(): void {
  if (retryCronStarted || !isOdooConfigured()) return;
  retryCronStarted = true;

  cron.schedule("*/10 * * * *", async () => {
    try {
      const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const failedOrders = await Order.find({
        odooSyncStatus: "FAILED",
        odooOrderId: null,
        createdAt: { $gte: cutoff },
      })
        .select("_id")
        .limit(20)
        .lean();

      for (const ord of failedOrders) {
        await syncOrderToOdoo(String(ord._id));
      }
    } catch (err) {
      logger.error("[Odoo] Retry cron failed", err);
    }
  });

  logger.info("[Odoo] Order sync retry cron initialized (every 10 minutes)");
}
