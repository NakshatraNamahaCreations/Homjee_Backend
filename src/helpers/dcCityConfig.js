// Pending points #2/#3 — pick the right per-city Deep Cleaning price entry.
//
// Packages carry a cityConfigs[] list (DeepCleaningPackage.cityConfigs and
// CleaningCatalogConfig.data[cat][i].cityConfigs). When a city is deleted and
// added again in admin Settings it gets a NEW _id, and the admin Product page
// then saves prices under the new id while the old entry (same city name,
// deleted id) stays in the list. Matching by name and taking the FIRST entry
// therefore returned the stale price, so price updates never reached the
// website / Create Lead / Edit Enquiry.
//
// Rule used everywhere now: among entries for the same service city (alias
// aware, e.g. "Bangalore" = "Bengaluru", "Pimpri-Chinchwad" = "Pune"), prefer
// one whose cityId is a city that still exists; otherwise the most recently
// added one.

const City = require("../models/city/City");
const { canonicalizeCity } = require("./serviceCity");

const cityKey = (v) => canonicalizeCity(v).toLowerCase();

// Set of _id strings of the cities that currently exist.
async function getCurrentCityIds() {
  try {
    const rows = await City.find({}, { _id: 1 }).lean();
    return new Set(rows.map((r) => String(r._id)));
  } catch (e) {
    return new Set();
  }
}

// The single entry to use for `cityName` (or null when the package has none).
function pickCityConfig(cityConfigs, cityName, currentIds) {
  const list = Array.isArray(cityConfigs) ? cityConfigs : [];
  const want = cityKey(cityName);
  if (!want) return null;
  const matches = list.filter((c) => c && cityKey(c.city) === want);
  if (!matches.length) return null;
  const live = matches.filter(
    (c) => c.cityId && currentIds && currentIds.has(String(c.cityId)),
  );
  const pool = live.length ? live : matches;
  return pool[pool.length - 1];
}

module.exports = { getCurrentCityIds, pickCityConfig, cityKey };
