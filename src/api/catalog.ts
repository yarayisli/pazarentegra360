import type { ChannelStockInfo, MarketplaceType, PackageStatus, ProductItem, ShipmentPackage } from "../types";
import { apiFetch } from "./client";

// Products, orders and sync backed by the server (ADR 0019). Server shapes are mapped onto the
// existing screen types so the views keep working unchanged.

export interface ApiChannel {
  active: boolean;
  price: number | null;
  listPrice: number | null;
  stock: number;
  commissionRate: number | null;
  lastSyncAt: number | null;
}

export interface ApiProduct {
  id: string;
  name: string;
  barcode: string;
  sku: string | null;
  category: string | null;
  brand: string | null;
  imageUrl: string | null;
  totalStock: number;
  reservedStock: number;
  buyingPrice: number | null;
  basePrice: number | null;
  vatRate: number | null;
  channels: Partial<Record<string, ApiChannel>>;
}

export interface ApiOrderLine {
  id: string;
  /** The marketplace's own line id, needed for status notices and cancellations. */
  lineId?: string | null;
  productName: string;
  barcode: string | null;
  merchantSku: string | null;
  quantity: number;
  price: number;
  currencyCode: string;
}

export interface ApiOrder {
  id: string;
  externalId: number;
  marketplace: string;
  orderNumber: string;
  packageStatus: string;
  customerFirstName: string | null;
  customerLastName: string | null;
  grossAmount: number | null;
  totalPrice: number | null;
  cargoProviderName: string | null;
  cargoTrackingNumber: string | null;
  invoiceNumber?: string | null;
  invoiceLink?: string | null;
  orderDate: number;
  lines: ApiOrderLine[];
}

export interface PushResult {
  accountId: string;
  marketplace: string;
  outcome: "EXECUTED" | "PENDING" | "FAILED" | "UP_TO_DATE";
  updates: number;
  actionId?: string;
  error?: string;
}

export interface SyncSummary {
  accountId: string;
  marketplace: string;
  products?: { fetched: number; created: number; linked: number };
  orders?: { fetched: number; created: number; statusChanged: number; baseline: boolean };
  stockPush?: PushResult[];
  error?: string;
}

export const listProducts = async () => (await apiFetch<{ products: ApiProduct[] }>("/api/products")).products;

export const listOrders = async () => (await apiFetch<{ orders: ApiOrder[] }>("/api/orders")).orders;

export const setProductStock = async (id: string, stock: number) =>
  (await apiFetch<{ results: PushResult[] }>(`/api/products/${id}/stock`, { method: "PUT", body: { stock } })).results;

export const syncAll = async () =>
  (await apiFetch<{ summaries: SyncSummary[] }>("/api/sync", { method: "POST", body: {} })).summaries;

const timeFmt = new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" });

function toChannel(c: ApiChannel | undefined): ChannelStockInfo {
  if (!c) return { active: false, price: 0, stock: 0, commissionRate: 0, lastSync: "Listelenmiyor" };
  return {
    active: c.active,
    price: c.price ?? 0,
    stock: c.stock,
    commissionRate: c.commissionRate ?? 0,
    lastSync: c.lastSyncAt ? timeFmt.format(new Date(c.lastSyncAt)) : "Henüz eşitlenmedi",
  };
}

export function toProductItem(p: ApiProduct): ProductItem {
  return {
    id: p.id,
    name: p.name,
    barcode: p.barcode,
    sku: p.sku ?? p.barcode,
    category: p.category ?? "",
    brand: p.brand ?? "",
    imageUrl: p.imageUrl ?? "",
    totalStock: p.totalStock,
    reservedStock: p.reservedStock,
    buyingPrice: p.buyingPrice ?? 0,
    basePrice: p.basePrice ?? 0,
    vatRate: p.vatRate ?? 20,
    channels: {
      trendyol: toChannel(p.channels.trendyol),
      hepsiburada: toChannel(p.channels.hepsiburada),
      n11: toChannel(p.channels.n11),
      ...(p.channels.ikas ? { ikas: toChannel(p.channels.ikas) } : {}),
      ...(p.channels.amazon ? { amazon: toChannel(p.channels.amazon) } : {}),
      ...(p.channels.idefix ? { idefix: toChannel(p.channels.idefix) } : {}),
    },
  };
}

const EMPTY_ADDRESS = { fullName: "", address1: "", city: "", district: "", postalCode: "", phone: "" };

export function toShipmentPackage(o: ApiOrder): ShipmentPackage {
  const fullName = [o.customerFirstName, o.customerLastName].filter(Boolean).join(" ");
  const total = o.totalPrice ?? 0;
  return {
    id: o.externalId,
    liveId: o.id,
    invoiceNumber: o.invoiceNumber ?? undefined,
    invoiceLink: o.invoiceLink ?? undefined,
    orderNumber: o.orderNumber,
    // A platform the screens have no badge for still shows its own code, never another platform's.
    marketplace: o.marketplace as MarketplaceType,
    packageStatus: o.packageStatus as PackageStatus,
    customerFirstName: o.customerFirstName ?? "",
    customerLastName: o.customerLastName ?? "",
    customerId: "",
    grossAmount: o.grossAmount ?? total,
    totalDiscount: Math.max(0, (o.grossAmount ?? total) - total),
    totalPrice: total,
    cargoProviderName: o.cargoProviderName ?? "",
    cargoTrackingNumber: o.cargoTrackingNumber ?? "",
    cargoTrackingLink: "",
    cargoBarcode: "",
    orderDate: o.orderDate,
    agreedDeliveryDate: o.orderDate + 2 * 24 * 60 * 60 * 1000,
    fastDelivery: false,
    shipmentAddress: { ...EMPTY_ADDRESS, fullName },
    invoiceAddress: { ...EMPTY_ADDRESS, fullName },
    lines: o.lines.map((l, i) => ({
      id: l.id,
      lineId: i + 1,
      marketplaceLineId: l.lineId ?? undefined,
      productName: l.productName,
      barcode: l.barcode ?? "",
      merchantSku: l.merchantSku ?? "",
      quantity: l.quantity,
      price: l.price,
      vatBaseAmount: l.price,
      currencyCode: l.currencyCode,
      imageUrl: "",
    })),
    packageHistories: [{ createdDate: o.orderDate, status: o.packageStatus, description: "Pazaryerinden çekildi" }],
  };
}

/** One Turkish sentence describing a sync run, for the header button. */
export function describeSync(summaries: SyncSummary[]): string {
  if (summaries.length === 0) return "Bağlı pazaryeri hesabı yok. Ayarlar'dan hesap ekleyip bağlantıyı test edin.";
  const parts = summaries.map((s) => {
    const name = s.marketplace === "n11" ? "N11" : s.marketplace.charAt(0).toUpperCase() + s.marketplace.slice(1);
    if (s.error) return `${name}: ${s.error}`;
    const pending = (s.stockPush ?? []).filter((p) => p.outcome === "PENDING").length;
    const extra = pending ? `, ${pending} stok güncellemesi onay bekliyor` : "";
    return `${name}: ${s.products?.fetched ?? 0} ürün, ${s.orders?.created ?? 0} yeni sipariş${extra}`;
  });
  return parts.join("\n");
}

/** One Turkish sentence describing a master stock change. */
export function describeStockPush(results: PushResult[]): string {
  if (results.length === 0) return "Stok kaydedildi. Ürün bağlı bir kanalda listelenmiyor.";
  const pending = results.filter((r) => r.outcome === "PENDING").length;
  const failed = results.filter((r) => r.outcome === "FAILED");
  const parts = ["Stok kaydedildi."];
  if (pending) parts.push(`${pending} kanal için güncelleme Onay Kuyruğu'nda bekliyor.`);
  if (failed.length)
    parts.push(`Başarısız: ${failed.map((f) => `${f.marketplace} (${f.error ?? "hata"})`).join(", ")}.`);
  return parts.join(" ");
}
