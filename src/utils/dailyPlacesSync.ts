import { AppSetting, Product } from "../models/mongoose";
import logger from "./logger";

export const DAILY_PLACES_KEY = "DAILY_DELIVERY_PLACES";

export const parseDailyPlaces = (raw: unknown): string[] => {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string" && item.trim().length > 0) {
      const val = item.trim();
      const key = val.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        cleaned.push(val);
      }
    }
  }
  return cleaned;
};

/**
 * Returns the currently active delivery places configured in Warehouse Settings.
 */
export const getActiveDailyPlaces = async (): Promise<string[]> => {
  try {
    const setting = await AppSetting.findOne({ key: DAILY_PLACES_KEY }).lean();
    return parseDailyPlaces(setting?.value);
  } catch (err) {
    logger.error("getActiveDailyPlaces error", err);
    return [];
  }
};

/**
 * Filters an array of place names to only those present in the active places list (case-insensitive).
 */
export const filterValidPlaces = (
  candidatePlaces: string[] | undefined | null,
  activePlaces: string[]
): string[] => {
  if (!Array.isArray(candidatePlaces) || candidatePlaces.length === 0) return [];
  const validSet = new Set(activePlaces.map((p) => p.trim().toLowerCase()));
  return candidatePlaces.filter((p) => typeof p === "string" && validSet.has(p.trim().toLowerCase()));
};

/**
 * Prunes any removed or stale delivery places from all daily products in the catalog.
 */
export const syncDailyPlacesWithProducts = async (placesOverride?: string[]): Promise<number> => {
  try {
    const validPlaces = placesOverride ?? (await getActiveDailyPlaces());
    const validLower = new Set(validPlaces.map((p) => p.trim().toLowerCase()));

    const dailyProducts = await Product.find({ isDailyProduct: true });
    let updatedCount = 0;

    for (const prod of dailyProducts) {
      const orig = Array.isArray(prod.availablePlaces) ? prod.availablePlaces : [];
      const filtered = orig.filter((p: string) => typeof p === "string" && validLower.has(p.trim().toLowerCase()));
      if (filtered.length !== orig.length) {
        await Product.updateOne({ _id: prod._id }, { $set: { availablePlaces: filtered } });
        updatedCount++;
      }
    }

    if (updatedCount > 0) {
      logger.info(`Pruned stale delivery places from ${updatedCount} daily products`);
    }
    return updatedCount;
  } catch (err) {
    logger.error("syncDailyPlacesWithProducts error", err);
    return 0;
  }
};
