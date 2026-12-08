const mongoose = require("mongoose");

// Pending points #4 — the database still carries a UNIQUE index on cityKey
// (from the Feb-2026 version of this model). The revert removed the field, so
// every city saved since had no cityKey (= null), and the second one clashed
// with the first on that index → "Server error" on Add City. cityKey is back:
// it's the lowercase city name, filled automatically, and also blocks the same
// city being added twice with different casing.
const toCityKey = (v = "") =>
  String(v).trim().replace(/\s+/g, " ").toLowerCase();

const citySchema = new mongoose.Schema(
  {
    city: { type: String, required: true, trim: true },
    cityKey: { type: String, unique: true, index: true },
    feedbackLink: { type: String, required: true, trim: true },
  },
  { timestamps: true }
);

citySchema.pre("validate", function (next) {
  this.city = String(this.city || "").trim().replace(/\s+/g, " ");
  this.cityKey = toCityKey(this.city);
  next();
});

const City = mongoose.model("City", citySchema);

// One-time backfill for cities saved without a cityKey (runs once the DB
// connection is open; harmless when nothing is missing).
async function backfillCityKeys() {
  try {
    const missing = await City.find(
      { $or: [{ cityKey: { $exists: false } }, { cityKey: null }, { cityKey: "" }] },
      { city: 1 },
    ).lean();
    for (const c of missing) {
      const key = toCityKey(c.city);
      if (!key) continue;
      try {
        await City.updateOne({ _id: c._id }, { $set: { cityKey: key } });
      } catch (e) {
        console.error(`[City] cityKey backfill skipped for "${c.city}":`, e?.message);
      }
    }
    if (missing.length) console.log(`[City] cityKey backfilled for ${missing.length} city(ies)`);
  } catch (e) {
    console.error("[City] cityKey backfill error:", e?.message);
  }
}
if (mongoose.connection.readyState === 1) backfillCityKeys();
else mongoose.connection.once("open", backfillCityKeys);

City.toCityKey = toCityKey;
module.exports = City;
