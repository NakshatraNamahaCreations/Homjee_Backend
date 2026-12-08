const vendorAuthSchema = require("../../models/vendor/vendorAuth");
const otpSchema = require("../../models/user/otp");
const { sendWhatsAppOtp } = require("../../helpers/finbiteWhatsapp");
const userBooking = require("../../models/user/userBookings");
const crypto = require("crypto");
const moment = require("moment");
const mongoose = require("mongoose");
const XLSX = require("xlsx");
const Vendor = require("../../models/vendor/vendorAuth"); // adjust path

const PhoneRegistry = require("../../models/vendor/PhoneRegistry"); // adjust path if needed

const {
  toPhoneNumber,
  assertValidPhone,
  reservePhone,
  movePhone,
} = require("../../helpers/phoneRegistry");
const { canonicalizeCity, buildCityMatchRegex } = require("../../helpers/serviceCity");
const {
  computeVendorStatus,
  describeStatus,
  ACTIVE_PROJECT_STATUSES,
} = require("../../helpers/vendorStatus");

// Batch-fetches the active hiring bookings for a list of vendor ids and
// returns a Map<vendorId, [bookings]> so each vendor's status can be
// resolved without an N+1.
async function buildActiveBookingsMap(vendorIds) {
  try {
    if (!Array.isArray(vendorIds) || vendorIds.length === 0) return new Map();
    const ids = vendorIds.map(String);
    const bookings = await userBooking
      .find({
        "assignedProfessional.professionalId": { $in: ids },
        "bookingDetails.status": { $in: Array.from(ACTIVE_PROJECT_STATUSES) },
        $or: [
          { "assignedProfessional.hiring.status": "active" },
          { "assignedProfessional.hiring.status": { $exists: false } },
        ],
      })
      .select("assignedProfessional bookingDetails.status")
      .lean();

    const map = new Map();
    for (const b of bookings) {
      const pid = String(b?.assignedProfessional?.professionalId || "");
      if (!pid) continue;
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid).push(b);
    }
    return map;
  } catch (e) {
    console.error("buildActiveBookingsMap error:", e);
    return new Map();
  }
}

// Adds a derived `status` field (and label/color) to a vendor object.
// Doesn't mutate the input — returns a shallow-merged plain object.
function withStatus(vendor, activeBookings = []) {
  try {
    const v = vendor?.toObject ? vendor.toObject() : { ...(vendor || {}) };
    const status = computeVendorStatus(v, { activeBookings });
    const desc = describeStatus(status);
    return { ...v, status, statusLabel: desc.label, statusColor: desc.color };
  } catch (e) {
    console.error("withStatus error:", e);
    return vendor;
  }
}
function generateOTP() {
  return crypto.randomInt(1000, 10000);
}

const safeJson = (val) => {
  try {
    if (!val) return {};
    if (typeof val === "object") return val;
    return JSON.parse(val);
  } catch (e) {
    return {};
  }
};

const hasOwn = (obj, key) =>
  obj && Object.prototype.hasOwnProperty.call(obj, key);

// Your rule: "" means IGNORE (keep existing)
const isIgnorable = (v) => v === "" || v === undefined || v === null;

const setIfPresent = (update, obj, key, path, castFn) => {
  if (!hasOwn(obj, key)) return; // key not sent -> ignore
  const val = obj[key];
  if (isIgnorable(val)) return; // empty string -> ignore
  update[path] = castFn ? castFn(val) : val;
};

// exports.createVendor = async (req, res) => {
//   console.log("FILES:", Object.keys(req.files || {}));
//   console.log(
//     "SIZES:",
//     Object.fromEntries(
//       Object.entries(req.files || {}).map(([k, arr]) => [k, arr?.[0]?.size]),
//     ),
//   );

//   try {
//     const vendor = JSON.parse(req.body.vendor || "{}");
//     const documents = JSON.parse(req.body.documents || "{}");
//     const bankDetails = JSON.parse(req.body.bankDetails || "{}");
//     const addressDetails = JSON.parse(req.body.address || "{}");

//     const profileImageUrl = req.files["profileImage"]?.[0]?.path;
//     const aadhaarfrontImageUrl = req.files["aadhaarfrontImage"]?.[0]?.path;
//     const aadhaarbackImageUrl = req.files["aadhaarbackImage"]?.[0]?.path;

//     const panImageUrl = req.files["panImage"]?.[0]?.path;
//     const otherPolicyUrl = req.files["otherPolicy"]?.[0]?.path;

//     const newVendor = new vendorAuthSchema({
//       vendor: {
//         vendorName: vendor.vendorName || "",
//         mobileNumber: vendor.mobileNumber || "",
//         profileImage: profileImageUrl || "",
//         dateOfBirth: vendor.dateOfBirth || "",
//         yearOfWorking: vendor.yearOfWorking || "",
//         serviceType: vendor.serviceType || "",
//         capacity: vendor.capacity || "",
//         serviceArea: vendor.serviceArea || "",
//         city: vendor.city || "",
//       },
//       documents: {
//         aadhaarNumber: documents.aadhaarNumber || "",
//         panNumber: documents.panNumber || "",
//         aadhaarfrontImage: aadhaarfrontImageUrl,
//         aadhaarbackImage: aadhaarbackImageUrl,

//         panImage: panImageUrl,
//         otherPolicy: otherPolicyUrl,
//       },
//       bankDetails: {
//         accountNumber: bankDetails.accountNumber || "",
//         ifscCode: bankDetails.ifscCode || "",
//         bankName: bankDetails.bankName || "",
//         branchName: bankDetails.branchName || "",
//         holderName: bankDetails.holderName || "",
//         accountType: bankDetails.accountType || "",
//         gstNumber: bankDetails.gstNumber || "",
//       },
//       address: {
//         location: addressDetails.location || "",
//         latitude: addressDetails.latitude || "",
//         longitude: addressDetails.longitude || "",
//       },
//     });

//     await newVendor.save();

//     res.status(201).json({ message: "Vendor account created!", newVendor });
//   } catch (error) {
//     console.error("Error creating newVendor:");
//     console.dir(error, { depth: null });

//     if (error.name === "ValidationError") {
//       return res
//         .status(400)
//         .json({ message: "Validation error", error: error.errors });
//     }
//     res.status(500).json({ message: "Server error", error: error.message });
//   }
// };

// exports.updateVendor = async (req, res) => {
//   try {
//     const { vendorId } = req.params;

//     const existing = await vendorAuthSchema.findById(vendorId);
//     if (!existing) {
//       return res
//         .status(404)
//         .json({ status: "fail", message: "Vendor not found" });
//     }

//     // JSON blocks coming from multipart/form-data
//     const vendor = safeJson(req.body.vendor);
//     const documents = safeJson(req.body.documents);
//     const bankDetails = safeJson(req.body.bankDetails);
//     const address = safeJson(req.body.address);

//     const update = {};

//     // ---------------- Vendor fields ----------------
//     setIfPresent(update, vendor, "vendorName", "vendor.vendorName");
//     setIfPresent(update, vendor, "mobileNumber", "vendor.mobileNumber");
//     setIfPresent(update, vendor, "dateOfBirth", "vendor.dateOfBirth");
//     setIfPresent(update, vendor, "yearOfWorking", "vendor.yearOfWorking");
//     setIfPresent(update, vendor, "city", "vendor.city");
//     setIfPresent(update, vendor, "serviceType", "vendor.serviceType");
//     setIfPresent(update, vendor, "capacity", "vendor.capacity");
//     setIfPresent(update, vendor, "serviceArea", "vendor.serviceArea");

//     // ---------------- Documents fields ----------------
//     setIfPresent(update, documents, "aadhaarNumber", "documents.aadhaarNumber");
//     setIfPresent(update, documents, "panNumber", "documents.panNumber");

//     // ---------------- Bank fields ----------------
//     setIfPresent(
//       update,
//       bankDetails,
//       "accountNumber",
//       "bankDetails.accountNumber",
//     );
//     setIfPresent(update, bankDetails, "ifscCode", "bankDetails.ifscCode");
//     setIfPresent(update, bankDetails, "bankName", "bankDetails.bankName");
//     setIfPresent(update, bankDetails, "holderName", "bankDetails.holderName");
//     setIfPresent(update, bankDetails, "accountType", "bankDetails.accountType");
//     setIfPresent(update, bankDetails, "gstNumber", "bankDetails.gstNumber");

//     // ---------------- Address fields ----------------
//     setIfPresent(update, address, "location", "address.location");
//     setIfPresent(update, address, "latitude", "address.latitude", Number);
//     setIfPresent(update, address, "longitude", "address.longitude", Number);

//     // ---------------- Files (only if uploaded) ----------------
//     // Multer field names must match your frontend: profileImage, aadhaarfrontImage, ...
//     const files = req.files || {};

//     if (files.profileImage?.[0]) {
//       update["vendor.profileImage"] = files.profileImage[0].path;
//     }
//     if (files.aadhaarfrontImage?.[0]) {
//       update["documents.aadhaarfrontImage"] = files.aadhaarfrontImage[0].path;
//     }
//     if (files.aadhaarbackImage?.[0]) {
//       update["documents.aadhaarbackImage"] = files.aadhaarbackImage[0].path;
//     }
//     if (files.panImage?.[0]) {
//       update["documents.panImage"] = files.panImage[0].path;
//     }
//     if (files.otherPolicy?.[0]) {
//       update["documents.otherPolicy"] = files.otherPolicy[0].path;
//     }

//     // If nothing to update, return existing safely
//     if (Object.keys(update).length === 0) {
//       return res.status(200).json({
//         status: "success",
//         message: "No changes detected",
//         vendor: existing,
//       });
//     }

//     const updated = await vendorAuthSchema.findByIdAndUpdate(
//       vendorId,
//       { $set: update },
//       { new: true, runValidators: true },
//     );

//     return res.status(200).json({
//       status: "success",
//       message: "Vendor updated successfully",
//       vendor: updated,
//     });
//   } catch (err) {
//     console.error("updateVendor error:", err);
//     return res.status(500).json({
//       status: "fail",
//       message: "Server error",
//       error: err.message,
//     });
//   }
// };

// exports.addTeamMember = async (req, res) => {
//   try {
//     const vendorId = req.body.vendorId;

//     if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) {
//       return res.status(400).json({ message: "Valid vendorId is required" });
//     }

//     // ✅ safer parse (won't crash)
//     const member = safeJson(req.body.member);
//     const documents = safeJson(req.body.documents);
//     const bankDetails = safeJson(req.body.bankDetails);
//     const addressDetails = safeJson(req.body.address);

//     const profileImageUrl = req.files?.profileImage?.[0]?.path || "";

//     const aadhaarfrontImageUrl = req.files?.aadhaarfrontImage?.[0]?.path || "";
//     const aadhaarbackImageUrl = req.files?.aadhaarbackImage?.[0]?.path || "";

//     // ✅ backward compatibility: if FE sends "aadhaarImage" only
//     const aadhaarSingleUrl = req.files?.aadhaarImage?.[0]?.path || "";
//     const finalAadhaarFront = aadhaarfrontImageUrl || aadhaarSingleUrl || "";
//     const finalAadhaarBack = aadhaarbackImageUrl || aadhaarSingleUrl || "";

//     const panImageUrl = req.files?.panImage?.[0]?.path || "";
//     const otherPolicyUrl = req.files?.otherPolicy?.[0]?.path || "";

//     const lat = parseFloat(addressDetails.latitude);
//     const lng = parseFloat(addressDetails.longitude);

//     const teamMember = {
//       name: member.name || "",
//       mobileNumber: member.mobileNumber || "",
//       profileImage: profileImageUrl,
//       dateOfBirth: member.dateOfBirth || "",
//       city: member.city || "",
//       serviceType: member.serviceType || "",
//       serviceArea: member.serviceArea || "",

//       documents: {
//         aadhaarNumber: documents.aadhaarNumber || "",
//         panNumber: documents.panNumber || "",
//         aadhaarfrontImage: finalAadhaarFront,
//         aadhaarbackImage: finalAadhaarBack,
//         panImage: panImageUrl,
//         otherPolicy: otherPolicyUrl,
//       },

//       bankDetails: {
//         accountNumber: bankDetails.accountNumber || "",
//         ifscCode: bankDetails.ifscCode || "",
//         bankName: bankDetails.bankName || "",
//         branchName: bankDetails.branchName || "",
//         holderName: bankDetails.holderName || "",
//         accountType: bankDetails.accountType || "",
//         gstNumber: bankDetails.gstNumber || "",
//       },

//       address: {
//         location: addressDetails.location || "",
//         latitude: Number.isNaN(lat) ? 0 : lat,
//         longitude: Number.isNaN(lng) ? 0 : lng,
//       },

//       // ✅ IMPORTANT: always empty at creation
//       markedLeaves: [],
//     };

//     const vendor = await vendorAuthSchema.findByIdAndUpdate(
//       vendorId,
//       { $push: { team: teamMember } },
//       { new: true },
//     );

//     if (!vendor) {
//       return res.status(404).json({ message: "Vendor not found" });
//     }

//     return res.status(200).json({
//       message: "Team member added",
//       team: vendor.team,
//     });
//   } catch (err) {
//     console.error("addTeamMember error:", err);
//     return res
//       .status(500)
//       .json({ message: "Server error", error: err.message });
//   }
// };

// exports.updateTeamMember = async (req, res) => {
//   try {
//     const { vendorId, memberId } = req.body;

//     if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) {
//       return res.status(400).json({ message: "Valid vendorId is required" });
//     }
//     if (!memberId || !mongoose.Types.ObjectId.isValid(memberId)) {
//       return res.status(400).json({ message: "Valid memberId is required" });
//     }

//     // ✅ safer parse
//     const member = safeJson(req.body.member);
//     const documents = safeJson(req.body.documents);
//     const bankDetails = safeJson(req.body.bankDetails);
//     const addressDetails = safeJson(req.body.address);

//     const vendor = await vendorAuthSchema.findById(vendorId);
//     if (!vendor) return res.status(404).json({ message: "Vendor not found" });

//     const teamMember = vendor.team.id(memberId);
//     if (!teamMember) {
//       return res.status(404).json({ message: "Team member not found" });
//     }

//     // Ensure nested objects exist
//     teamMember.documents = teamMember.documents || {};
//     teamMember.bankDetails = teamMember.bankDetails || {};
//     teamMember.address = teamMember.address || {};

//     // ✅ Update member fields only if key was sent AND not empty string
//     if (hasOwn(member, "name") && !isIgnorable(member.name))
//       teamMember.name = member.name;
//     if (hasOwn(member, "mobileNumber") && !isIgnorable(member.mobileNumber))
//       teamMember.mobileNumber = member.mobileNumber;
//     if (hasOwn(member, "dateOfBirth") && !isIgnorable(member.dateOfBirth))
//       teamMember.dateOfBirth = member.dateOfBirth;
//     if (hasOwn(member, "city") && !isIgnorable(member.city))
//       teamMember.city = member.city;
//     if (hasOwn(member, "serviceType") && !isIgnorable(member.serviceType))
//       teamMember.serviceType = member.serviceType;
//     if (hasOwn(member, "serviceArea") && !isIgnorable(member.serviceArea))
//       teamMember.serviceArea = member.serviceArea;

//     // ✅ Images: only if uploaded
//     const profileImageUrl = req.files?.profileImage?.[0]?.path;
//     if (profileImageUrl) teamMember.profileImage = profileImageUrl;

//     // ✅ Documents text fields (ignore "")
//     if (
//       hasOwn(documents, "aadhaarNumber") &&
//       !isIgnorable(documents.aadhaarNumber)
//     ) {
//       teamMember.documents.aadhaarNumber = documents.aadhaarNumber;
//     }
//     if (hasOwn(documents, "panNumber") && !isIgnorable(documents.panNumber)) {
//       teamMember.documents.panNumber = documents.panNumber;
//     }

//     // ✅ Documents images (only if uploaded)
//     const aadhaarfrontImageUrl = req.files?.aadhaarfrontImage?.[0]?.path;
//     const aadhaarbackImageUrl = req.files?.aadhaarbackImage?.[0]?.path;
//     const panImageUrl = req.files?.panImage?.[0]?.path;
//     const otherPolicyUrl = req.files?.otherPolicy?.[0]?.path;

//     if (aadhaarfrontImageUrl)
//       teamMember.documents.aadhaarfrontImage = aadhaarfrontImageUrl;
//     if (aadhaarbackImageUrl)
//       teamMember.documents.aadhaarbackImage = aadhaarbackImageUrl;

//     // ✅ backward compat: if FE sends "aadhaarImage" only
//     const aadhaarSingleUrl = req.files?.aadhaarImage?.[0]?.path;
//     if (aadhaarSingleUrl && !aadhaarfrontImageUrl && !aadhaarbackImageUrl) {
//       teamMember.documents.aadhaarfrontImage = aadhaarSingleUrl;
//       teamMember.documents.aadhaarbackImage = aadhaarSingleUrl;
//     }

//     if (panImageUrl) teamMember.documents.panImage = panImageUrl;
//     if (otherPolicyUrl) teamMember.documents.otherPolicy = otherPolicyUrl;

//     // ✅ Bank details (ignore "")
//     if (
//       hasOwn(bankDetails, "accountNumber") &&
//       !isIgnorable(bankDetails.accountNumber)
//     )
//       teamMember.bankDetails.accountNumber = bankDetails.accountNumber;
//     if (hasOwn(bankDetails, "ifscCode") && !isIgnorable(bankDetails.ifscCode))
//       teamMember.bankDetails.ifscCode = bankDetails.ifscCode;
//     if (hasOwn(bankDetails, "bankName") && !isIgnorable(bankDetails.bankName))
//       teamMember.bankDetails.bankName = bankDetails.bankName;
//     if (
//       hasOwn(bankDetails, "branchName") &&
//       !isIgnorable(bankDetails.branchName)
//     )
//       teamMember.bankDetails.branchName = bankDetails.branchName;
//     if (
//       hasOwn(bankDetails, "holderName") &&
//       !isIgnorable(bankDetails.holderName)
//     )
//       teamMember.bankDetails.holderName = bankDetails.holderName;
//     if (
//       hasOwn(bankDetails, "accountType") &&
//       !isIgnorable(bankDetails.accountType)
//     )
//       teamMember.bankDetails.accountType = bankDetails.accountType;
//     if (hasOwn(bankDetails, "gstNumber") && !isIgnorable(bankDetails.gstNumber))
//       teamMember.bankDetails.gstNumber = bankDetails.gstNumber;

//     // ✅ Address (ignore "" and don't force 0)
//     if (
//       hasOwn(addressDetails, "location") &&
//       !isIgnorable(addressDetails.location)
//     ) {
//       teamMember.address.location = addressDetails.location;
//     }
//     if (
//       hasOwn(addressDetails, "latitude") &&
//       !isIgnorable(addressDetails.latitude)
//     ) {
//       const lat = parseFloat(addressDetails.latitude);
//       if (!Number.isNaN(lat)) teamMember.address.latitude = lat;
//     }
//     if (
//       hasOwn(addressDetails, "longitude") &&
//       !isIgnorable(addressDetails.longitude)
//     ) {
//       const lng = parseFloat(addressDetails.longitude);
//       if (!Number.isNaN(lng)) teamMember.address.longitude = lng;
//     }

//     // ✅ IMPORTANT: do NOT touch markedLeaves here (so it stays as-is)

//     vendor.markModified("team");
//     await vendor.save();

//     return res.status(200).json({
//       message: "Team member updated",
//       team: vendor.team,
//     });
//   } catch (err) {
//     console.error("updateTeamMember error:", err);
//     return res
//       .status(500)
//       .json({ message: "Server error", error: err.message });
//   }
// };

exports.createVendor = async (req, res) => {
  console.log("FILES:", Object.keys(req.files || {}));
  console.log(
    "SIZES:",
    Object.fromEntries(
      Object.entries(req.files || {}).map(([k, arr]) => [k, arr?.[0]?.size]),
    ),
  );

  // ✅ ADD: transaction session (no removals)
  const session = await mongoose.startSession();

  try {
    const vendor = JSON.parse(req.body.vendor || "{}");
    const documents = JSON.parse(req.body.documents || "{}");
    const bankDetails = JSON.parse(req.body.bankDetails || "{}");
    const addressDetails = JSON.parse(req.body.address || "{}");

    // ✅ ADD: normalize + validate phone (Number stays Number)
    const vendorPhone = toPhoneNumber(vendor.mobileNumber);
    assertValidPhone(vendorPhone);

    const profileImageUrl = req.files["profileImage"]?.[0]?.path;
    const aadhaarfrontImageUrl = req.files["aadhaarfrontImage"]?.[0]?.path;
    const aadhaarbackImageUrl = req.files["aadhaarbackImage"]?.[0]?.path;

    const panImageUrl = req.files["panImage"]?.[0]?.path;
    const otherPolicyUrl = req.files["otherPolicy"]?.[0]?.path;

    const newVendor = new vendorAuthSchema({
      vendor: {
        vendorName: vendor.vendorName || "",
        // ✅ ADD: store normalized number
        mobileNumber: vendorPhone,
        profileImage: profileImageUrl || "",
        dateOfBirth: vendor.dateOfBirth || "",
        yearOfWorking: vendor.yearOfWorking || "",
        serviceType: vendor.serviceType || "",
        capacity: vendor.capacity || "",
        serviceArea: vendor.serviceArea || "",
        // Canonicalize to a service-area name (e.g. Pimpri-Chinchwad -> Pune)
        // so the record matches the slot pipeline's city filter.
        city: canonicalizeCity(vendor.city),
      },
      documents: {
        aadhaarNumber: documents.aadhaarNumber || "",
        panNumber: documents.panNumber || "",
        aadhaarfrontImage: aadhaarfrontImageUrl,
        aadhaarbackImage: aadhaarbackImageUrl,

        panImage: panImageUrl,
        otherPolicy: otherPolicyUrl,
      },
      bankDetails: {
        accountNumber: bankDetails.accountNumber || "",
        ifscCode: bankDetails.ifscCode || "",
        bankName: bankDetails.bankName || "",
        branchName: bankDetails.branchName || "",
        holderName: bankDetails.holderName || "",
        accountType: bankDetails.accountType || "",
        gstNumber: bankDetails.gstNumber || "",
      },
      address: {
        location: addressDetails.location || "",
        latitude: addressDetails.latitude || "",
        longitude: addressDetails.longitude || "",
      },
    });

    // ✅ ADD: reserve phone in registry + save vendor atomically
    await session.withTransaction(async () => {
      await reservePhone(
        { phone: vendorPhone, ownerType: "VENDOR", vendorId: newVendor._id },
        session,
      );

      await newVendor.save({ session });
    });

    res.status(201).json({ message: "Vendor account created!", newVendor });
  } catch (error) {
    console.error("Error creating newVendor:");
    console.dir(error, { depth: null });

    if (error.name === "ValidationError") {
      return res
        .status(400)
        .json({ message: "Validation error", error: error.errors });
    }

    // ✅ ADD: if duplicate
    if (error.statusCode === 409) {
      return res.status(409).json({ message: "Mobile number already exists" });
    }

    res.status(500).json({ message: "Server error", error: error.message });
  } finally {
    // ✅ ADD
    session.endSession();
  }
};

exports.updateVendor = async (req, res) => {
  // ✅ ADD: session for safe movePhone + update
  const session = await mongoose.startSession();

  try {
    const { vendorId } = req.params;

    const existing = await vendorAuthSchema.findById(vendorId);
    if (!existing) {
      return res
        .status(404)
        .json({ status: "fail", message: "Vendor not found" });
    }

    // JSON blocks coming from multipart/form-data
    const vendor = safeJson(req.body.vendor);
    const documents = safeJson(req.body.documents);
    const bankDetails = safeJson(req.body.bankDetails);
    const address = safeJson(req.body.address);

    const update = {};

    // ---------------- Vendor fields ----------------
    setIfPresent(update, vendor, "vendorName", "vendor.vendorName");

    // ✅ ADD: enforce unique mobile if provided (without removing existing line below)
    // (We still keep your setIfPresent line, but we will override safely if changed)
    setIfPresent(update, vendor, "mobileNumber", "vendor.mobileNumber");

    setIfPresent(update, vendor, "dateOfBirth", "vendor.dateOfBirth");
    setIfPresent(update, vendor, "yearOfWorking", "vendor.yearOfWorking");
    setIfPresent(update, vendor, "city", "vendor.city");
    // Canonicalize to a service-area name (e.g. Pimpri-Chinchwad -> Pune)
    // so the record matches the slot pipeline's city filter.
    if (update["vendor.city"] != null) {
      update["vendor.city"] = canonicalizeCity(update["vendor.city"]);
    }
    setIfPresent(update, vendor, "serviceType", "vendor.serviceType");
    setIfPresent(update, vendor, "capacity", "vendor.capacity");
    setIfPresent(update, vendor, "serviceArea", "vendor.serviceArea");

    // ---------------- Documents fields ----------------
    setIfPresent(update, documents, "aadhaarNumber", "documents.aadhaarNumber");
    setIfPresent(update, documents, "panNumber", "documents.panNumber");

    // ---------------- Bank fields ----------------
    setIfPresent(
      update,
      bankDetails,
      "accountNumber",
      "bankDetails.accountNumber",
    );
    setIfPresent(update, bankDetails, "ifscCode", "bankDetails.ifscCode");
    setIfPresent(update, bankDetails, "bankName", "bankDetails.bankName");
    setIfPresent(update, bankDetails, "holderName", "bankDetails.holderName");
    setIfPresent(update, bankDetails, "accountType", "bankDetails.accountType");
    setIfPresent(update, bankDetails, "gstNumber", "bankDetails.gstNumber");

    // ---------------- Address fields ----------------
    setIfPresent(update, address, "location", "address.location");
    setIfPresent(update, address, "latitude", "address.latitude", Number);
    setIfPresent(update, address, "longitude", "address.longitude", Number);

    // ---------------- Files (only if uploaded) ----------------
    // Multer field names must match your frontend: profileImage, aadhaarfrontImage, ...
    const files = req.files || {};

    if (files.profileImage?.[0]) {
      update["vendor.profileImage"] = files.profileImage[0].path;
    }
    if (files.aadhaarfrontImage?.[0]) {
      update["documents.aadhaarfrontImage"] = files.aadhaarfrontImage[0].path;
    }
    if (files.aadhaarbackImage?.[0]) {
      update["documents.aadhaarbackImage"] = files.aadhaarbackImage[0].path;
    }
    if (files.panImage?.[0]) {
      update["documents.panImage"] = files.panImage[0].path;
    }
    if (files.otherPolicy?.[0]) {
      update["documents.otherPolicy"] = files.otherPolicy[0].path;
    }

    // ✅ ADD: handle phone uniqueness safely (Number)
    const oldPhone = Number(existing?.vendor?.mobileNumber);
    let newPhone = null;

    if (
      vendor &&
      Object.prototype.hasOwnProperty.call(vendor, "mobileNumber")
    ) {
      newPhone = toPhoneNumber(vendor.mobileNumber);
      assertValidPhone(newPhone);

      // overwrite update with normalized number
      if (newPhone !== oldPhone) {
        update["vendor.mobileNumber"] = newPhone;
      } else {
        // if same phone, avoid useless set
        if (update["vendor.mobileNumber"] != null)
          delete update["vendor.mobileNumber"];
      }
    }

    // If nothing to update, return existing safely
    if (Object.keys(update).length === 0) {
      return res.status(200).json({
        status: "success",
        message: "No changes detected",
        vendor: existing,
      });
    }

    // ✅ ADD: transaction to move phone + update vendor together
    await session.withTransaction(async () => {
      if (newPhone && newPhone !== oldPhone) {
        await movePhone(
          { oldPhone, newPhone, ownerType: "VENDOR", vendorId: existing._id },
          session,
        );
      }

      await vendorAuthSchema.findByIdAndUpdate(
        vendorId,
        { $set: update },
        { new: true, runValidators: true, session },
      );
    });

    const updated = await vendorAuthSchema.findById(vendorId);

    return res.status(200).json({
      status: "success",
      message: "Vendor updated successfully",
      vendor: updated,
    });
  } catch (err) {
    console.error("updateVendor error:", err);

    // ✅ ADD
    if (err.statusCode === 409) {
      return res.status(409).json({
        status: "fail",
        message: "Mobile number already exists",
      });
    }

    return res.status(500).json({
      status: "fail",
      message: "Server error",
      error: err.message,
    });
  } finally {
    // ✅ ADD
    session.endSession();
  }
};

exports.addTeamMember = async (req, res) => {
  // ✅ ADD: session
  const session = await mongoose.startSession();

  try {
    const vendorId = req.body.vendorId;

    if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) {
      return res.status(400).json({ message: "Valid vendorId is required" });
    }

    // ✅ safer parse (won't crash)
    const member = safeJson(req.body.member);
    const documents = safeJson(req.body.documents);
    const bankDetails = safeJson(req.body.bankDetails);
    const addressDetails = safeJson(req.body.address);

    // ✅ ADD: normalize + validate phone (Number)
    const memberPhone = toPhoneNumber(member.mobileNumber);
    assertValidPhone(memberPhone);

    // ✅ ADD: generate memberId now so registry can store it
    const memberId = new mongoose.Types.ObjectId();

    const profileImageUrl = req.files?.profileImage?.[0]?.path || "";

    const aadhaarfrontImageUrl = req.files?.aadhaarfrontImage?.[0]?.path || "";
    const aadhaarbackImageUrl = req.files?.aadhaarbackImage?.[0]?.path || "";

    // ✅ backward compatibility: if FE sends "aadhaarImage" only
    const aadhaarSingleUrl = req.files?.aadhaarImage?.[0]?.path || "";
    const finalAadhaarFront = aadhaarfrontImageUrl || aadhaarSingleUrl || "";
    const finalAadhaarBack = aadhaarbackImageUrl || aadhaarSingleUrl || "";

    const panImageUrl = req.files?.panImage?.[0]?.path || "";
    const otherPolicyUrl = req.files?.otherPolicy?.[0]?.path || "";

    const lat = parseFloat(addressDetails.latitude);
    const lng = parseFloat(addressDetails.longitude);

    const teamMember = {
      // ✅ ADD: use created id
      _id: memberId,

      name: member.name || "",
      mobileNumber: memberPhone, // ✅ ADD: normalized number
      profileImage: profileImageUrl,
      dateOfBirth: member.dateOfBirth || "",
      city: member.city || "",
      serviceType: member.serviceType || "",
      serviceArea: member.serviceArea || "",

      documents: {
        aadhaarNumber: documents.aadhaarNumber || "",
        panNumber: documents.panNumber || "",
        aadhaarfrontImage: finalAadhaarFront,
        aadhaarbackImage: finalAadhaarBack,
        panImage: panImageUrl,
        otherPolicy: otherPolicyUrl,
      },

      bankDetails: {
        accountNumber: bankDetails.accountNumber || "",
        ifscCode: bankDetails.ifscCode || "",
        bankName: bankDetails.bankName || "",
        branchName: bankDetails.branchName || "",
        holderName: bankDetails.holderName || "",
        accountType: bankDetails.accountType || "",
        gstNumber: bankDetails.gstNumber || "",
      },

      address: {
        location: addressDetails.location || "",
        latitude: Number.isNaN(lat) ? 0 : lat,
        longitude: Number.isNaN(lng) ? 0 : lng,
      },

      // ✅ IMPORTANT: always empty at creation
      markedLeaves: [],
    };

    // ✅ ADD: transaction reserve + push
    await session.withTransaction(async () => {
      await reservePhone(
        { phone: memberPhone, ownerType: "TEAM", vendorId, memberId },
        session,
      );

      const vendor = await vendorAuthSchema.findByIdAndUpdate(
        vendorId,
        { $push: { team: teamMember } },
        { new: true, session },
      );

      if (!vendor) {
        const e = new Error("Vendor not found");
        e.statusCode = 404;
        throw e;
      }
    });

    const vendor = await vendorAuthSchema.findById(vendorId);

    return res.status(200).json({
      message: "Team member added",
      team: vendor.team,
    });
  } catch (err) {
    console.error("addTeamMember error:", err);

    // ✅ ADD
    if (err.statusCode === 409) {
      return res.status(409).json({ message: "Mobile number already exists" });
    }

    return res
      .status(500)
      .json({ message: "Server error", error: err.message });
  } finally {
    // ✅ ADD
    session.endSession();
  }
};

exports.updateTeamMember = async (req, res) => {
  // ✅ ADD session
  const session = await mongoose.startSession();

  try {
    const { vendorId, memberId } = req.body;

    if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) {
      return res.status(400).json({ message: "Valid vendorId is required" });
    }
    if (!memberId || !mongoose.Types.ObjectId.isValid(memberId)) {
      return res.status(400).json({ message: "Valid memberId is required" });
    }

    // ✅ safer parse
    const member = safeJson(req.body.member);
    const documents = safeJson(req.body.documents);
    const bankDetails = safeJson(req.body.bankDetails);
    const addressDetails = safeJson(req.body.address);

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor) return res.status(404).json({ message: "Vendor not found" });

    const teamMember = vendor.team.id(memberId);
    if (!teamMember) {
      return res.status(404).json({ message: "Team member not found" });
    }

    // ✅ ADD: compute phone change (Number)
    const oldPhone = Number(teamMember.mobileNumber);
    let newPhone = null;

    if (hasOwn(member, "mobileNumber") && !isIgnorable(member.mobileNumber)) {
      newPhone = toPhoneNumber(member.mobileNumber);
      assertValidPhone(newPhone);
    }

    // Ensure nested objects exist
    teamMember.documents = teamMember.documents || {};
    teamMember.bankDetails = teamMember.bankDetails || {};
    teamMember.address = teamMember.address || {};

    // ✅ ADD: move phone in registry first (transaction)
    await session.withTransaction(async () => {
      if (newPhone && newPhone !== oldPhone) {
        await movePhone(
          { oldPhone, newPhone, ownerType: "TEAM", vendorId, memberId },
          session,
        );
        teamMember.mobileNumber = newPhone;
      }

      // ✅ Update member fields only if key was sent AND not empty string
      if (hasOwn(member, "name") && !isIgnorable(member.name))
        teamMember.name = member.name;

      // NOTE: your original mobileNumber update line remains logically handled by the block above.
      // (We are not removing any line; we are just controlling update via registry + normalized number.)

      if (hasOwn(member, "dateOfBirth") && !isIgnorable(member.dateOfBirth))
        teamMember.dateOfBirth = member.dateOfBirth;
      if (hasOwn(member, "city") && !isIgnorable(member.city))
        teamMember.city = member.city;
      if (hasOwn(member, "serviceType") && !isIgnorable(member.serviceType))
        teamMember.serviceType = member.serviceType;
      if (hasOwn(member, "serviceArea") && !isIgnorable(member.serviceArea))
        teamMember.serviceArea = member.serviceArea;

      // ✅ Images: only if uploaded
      const profileImageUrl = req.files?.profileImage?.[0]?.path;
      if (profileImageUrl) teamMember.profileImage = profileImageUrl;

      // ✅ Documents text fields (ignore "")
      if (
        hasOwn(documents, "aadhaarNumber") &&
        !isIgnorable(documents.aadhaarNumber)
      ) {
        teamMember.documents.aadhaarNumber = documents.aadhaarNumber;
      }
      if (hasOwn(documents, "panNumber") && !isIgnorable(documents.panNumber)) {
        teamMember.documents.panNumber = documents.panNumber;
      }

      // ✅ Documents images (only if uploaded)
      const aadhaarfrontImageUrl = req.files?.aadhaarfrontImage?.[0]?.path;
      const aadhaarbackImageUrl = req.files?.aadhaarbackImage?.[0]?.path;
      const panImageUrl = req.files?.panImage?.[0]?.path;
      const otherPolicyUrl = req.files?.otherPolicy?.[0]?.path;

      if (aadhaarfrontImageUrl)
        teamMember.documents.aadhaarfrontImage = aadhaarfrontImageUrl;
      if (aadhaarbackImageUrl)
        teamMember.documents.aadhaarbackImage = aadhaarbackImageUrl;

      // ✅ backward compat: if FE sends "aadhaarImage" only
      const aadhaarSingleUrl = req.files?.aadhaarImage?.[0]?.path;
      if (aadhaarSingleUrl && !aadhaarfrontImageUrl && !aadhaarbackImageUrl) {
        teamMember.documents.aadhaarfrontImage = aadhaarSingleUrl;
        teamMember.documents.aadhaarbackImage = aadhaarSingleUrl;
      }

      if (panImageUrl) teamMember.documents.panImage = panImageUrl;
      if (otherPolicyUrl) teamMember.documents.otherPolicy = otherPolicyUrl;

      // ✅ Bank details (ignore "")
      if (
        hasOwn(bankDetails, "accountNumber") &&
        !isIgnorable(bankDetails.accountNumber)
      )
        teamMember.bankDetails.accountNumber = bankDetails.accountNumber;
      if (hasOwn(bankDetails, "ifscCode") && !isIgnorable(bankDetails.ifscCode))
        teamMember.bankDetails.ifscCode = bankDetails.ifscCode;
      if (hasOwn(bankDetails, "bankName") && !isIgnorable(bankDetails.bankName))
        teamMember.bankDetails.bankName = bankDetails.bankName;
      if (
        hasOwn(bankDetails, "branchName") &&
        !isIgnorable(bankDetails.branchName)
      )
        teamMember.bankDetails.branchName = bankDetails.branchName;
      if (
        hasOwn(bankDetails, "holderName") &&
        !isIgnorable(bankDetails.holderName)
      )
        teamMember.bankDetails.holderName = bankDetails.holderName;
      if (
        hasOwn(bankDetails, "accountType") &&
        !isIgnorable(bankDetails.accountType)
      )
        teamMember.bankDetails.accountType = bankDetails.accountType;
      if (
        hasOwn(bankDetails, "gstNumber") &&
        !isIgnorable(bankDetails.gstNumber)
      )
        teamMember.bankDetails.gstNumber = bankDetails.gstNumber;

      // ✅ Address (ignore "" and don't force 0)
      if (
        hasOwn(addressDetails, "location") &&
        !isIgnorable(addressDetails.location)
      ) {
        teamMember.address.location = addressDetails.location;
      }
      if (
        hasOwn(addressDetails, "latitude") &&
        !isIgnorable(addressDetails.latitude)
      ) {
        const lat = parseFloat(addressDetails.latitude);
        if (!Number.isNaN(lat)) teamMember.address.latitude = lat;
      }
      if (
        hasOwn(addressDetails, "longitude") &&
        !isIgnorable(addressDetails.longitude)
      ) {
        const lng = parseFloat(addressDetails.longitude);
        if (!Number.isNaN(lng)) teamMember.address.longitude = lng;
      }

      // ✅ IMPORTANT: do NOT touch markedLeaves here (so it stays as-is)

      vendor.markModified("team");
      await vendor.save({ session });
    });

    const fresh = await vendorAuthSchema.findById(vendorId);

    return res.status(200).json({
      message: "Team member updated",
      team: fresh.team,
    });
  } catch (err) {
    console.error("updateTeamMember error:", err);

    // ✅ ADD
    if (err.statusCode === 409) {
      return res.status(409).json({ message: "Mobile number already exists" });
    }

    return res
      .status(500)
      .json({ message: "Server error", error: err.message });
  } finally {
    // ✅ ADD
    session.endSession();
  }
};
exports.updateVendorLeaves = async (req, res) => {
  try {
    const { vendorId, markedLeaves } = req.body;

    if (!vendorId) {
      return res
        .status(400)
        .json({ success: false, message: "vendorId is required" });
    }

    if (!Array.isArray(markedLeaves)) {
      return res
        .status(400)
        .json({ success: false, message: "markedLeaves must be an array" });
    }

    // clean + dedupe + sort
    const cleanedLeaves = [
      ...new Set(markedLeaves.map((d) => String(d).trim())),
    ]
      .filter(Boolean)
      .sort();

    const vendor = await vendorAuthSchema.findByIdAndUpdate(
      vendorId,
      { $set: { markedLeaves: cleanedLeaves } }, // ✅ overwrite
      { new: true },
    );

    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    return res.json({
      success: true,
      message: "Leaves updated successfully",
      results: vendor,
    });
  } catch (err) {
    console.error("Error updating leaves:", err);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

// seperate.......quick....................
exports.addSmallTeamMember = async (req, res) => {
  try {
    const vendorId = req.params.vendorId;
    const member = JSON.parse(req.body.member || "{}");

    if (!vendorId) {
      return res.status(400).json({ message: "vendorId is required" });
    }

    const teamMember = {
      name: member.name || "",
      mobileNumber: member.mobileNumber || "",
      dateOfBirth: member.dateOfBirth || "",
      city: member.city || "",
      serviceType: member.serviceType || "",
      serviceArea: member.serviceArea || "",
    };

    const vendor = await vendorAuthSchema.findByIdAndUpdate(
      vendorId,
      { $push: { team: teamMember } },
      { new: true, runValidators: true },
    );

    if (!vendor) return res.status(404).json({ message: "Vendor not found" });

    res.status(200).json({
      message: "Team member added",
      team: vendor.team,
    });
  } catch (err) {
    console.error("addTeamMember error:", err);
    if (err.name === "ValidationError") {
      return res
        .status(400)
        .json({ message: "Validation error", error: err.errors });
    }
    res.status(500).json({ message: "Server error", error: err.message });
  }
};

exports.getTeamByVendorID = async (req, res) => {
  try {
    const { vendorId } = req.params;

    const findVendor = await vendorAuthSchema.findOne({ _id: vendorId });
    if (!findVendor) {
      return res.status(404).json({ message: "Vendor not found" });
    }

    // Assuming `team` is a field/array in vendorAuthSchema
    return res.status(200).json({ team: findVendor.team });
  } catch (err) {
    console.error("Error fetching vendor team:", err);
    return res
      .status(500)
      .json({ message: "Server error", error: err.message });
  }
};

// exports.removeTeamMember = async (req, res) => {
//   try {
//     const { vendorId, memberId } = req.body;
//     if (!vendorId || !memberId) {
//       return res
//         .status(400)
//         .json({ message: "vendorId and memberId are required" });
//     }
//     const vendor = await vendorAuthSchema.findByIdAndUpdate(
//       vendorId,
//       { $pull: { team: { _id: memberId } } },
//       { new: true },
//     );
//     if (!vendor) return res.status(404).json({ message: "Vendor not found" });
//     res.status(200).json({ message: "Team member removed", team: vendor.team });
//   } catch (err) {
//     console.error("removeTeamMember error:", err);
//     res.status(500).json({ message: "Server error", error: err.message });
//   }
// };

exports.removeTeamMember = async (req, res) => {
  // ✅ ADD: session for atomic delete
  const session = await mongoose.startSession();

  try {
    const { vendorId, memberId } = req.body;
    if (!vendorId || !memberId) {
      return res
        .status(400)
        .json({ message: "vendorId and memberId are required" });
    }

    // ✅ ADD: fetch vendor to find the member phone BEFORE pull
    const existingVendor = await vendorAuthSchema.findById(vendorId);
    if (!existingVendor)
      return res.status(404).json({ message: "Vendor not found" });

    const member = existingVendor.team?.id(memberId);
    if (!member) {
      return res.status(404).json({ message: "Team member not found" });
    }

    const memberPhone = Number(member.mobileNumber); // ✅ Number stays Number

    // ✅ ADD: do both operations in a transaction
    let vendor = null;

    await session.withTransaction(async () => {
      // ✅ remove from vendor.team (your existing logic, same query, just add session)
      vendor = await vendorAuthSchema.findByIdAndUpdate(
        vendorId,
        { $pull: { team: { _id: memberId } } },
        { new: true, session }, // ✅ ADD session
      );

      if (!vendor) {
        const e = new Error("Vendor not found");
        e.statusCode = 404;
        throw e;
      }

      // ✅ remove from PhoneRegistry (by phone + vendorId + memberId for safety)
      // (This is safer than deleting by phone only.)
      await PhoneRegistry.deleteOne(
        {
          phone: memberPhone,
          ownerType: "TEAM",
          vendorId: vendorId,
          memberId: memberId,
        },
        { session },
      );
    });

    // your original checks still remain logically valid
    if (!vendor) return res.status(404).json({ message: "Vendor not found" });

    res.status(200).json({ message: "Team member removed", team: vendor.team });
  } catch (err) {
    console.error("removeTeamMember error:", err);

    // ✅ optional: keep your exact response line but add safe status support
    res
      .status(err.statusCode || 500)
      .json({ message: "Server error", error: err.message });
  } finally {
    // ✅ ADD
    session.endSession();
  }
};

exports.updateTeamMemberLeaves = async (req, res) => {
  try {
    const { vendorId, teamMemberId } = req.params;
    const { leaveDates } = req.body; // ["2025-09-16", "2025-09-17"]

    if (!Array.isArray(leaveDates)) {
      return res
        .status(400)
        .json({ success: false, message: "leaveDates must be an array" });
    }

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor)
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });

    const member = vendor.team.id(teamMemberId);
    if (!member)
      return res
        .status(404)
        .json({ success: false, message: "Team member not found" });

    // Save new leave dates
    member.markedLeaves = leaveDates;
    await vendor.save();

    res.json({
      success: true,
      message: "Leaves updated successfully",
      results: member,
    });
  } catch (err) {
    console.error("Error updating leaves:", err);
    res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

exports.teamMemberById = async (req, res) => {
  try {
    const { vendorId, teamMemberId } = req.params;

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor)
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });

    const member = vendor.team.id(teamMemberId);
    if (!member)
      return res
        .status(404)
        .json({ success: false, message: "Team member not found" });

    res.json({
      success: true,
      message: "Leaves updated successfully",
      results: member,
    });
  } catch (err) {
    console.error("Error fetching team:", err);
    res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

exports.getTeamMemberBusyDates = async (req, res) => {
  try {
    const { vendorId, teamMemberId } = req.params;

    // find all bookings for this vendor where this team member is in hiring
    const bookings = await userBooking
      .find({
        "assignedProfessional.professionalId": vendorId,
        "assignedProfessional.hiring.teamMember.memberId": teamMemberId,
      })
      .lean();

    // collect busy dates
    const busyDates = [];
    bookings.forEach((b) => {
      const projectDates = b.assignedProfessional?.hiring?.projectDate || [];
      busyDates.push(...projectDates);
    });

    res.json({
      success: true,
      busyDates: [...new Set(busyDates)], // remove duplicates
    });
  } catch (err) {
    console.error("Error fetching busy dates:", err);
    res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

exports.getVendorTeamStatuses = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const today = moment().format("YYYY-MM-DD");
    const getVendor = await vendorAuthSchema.findById(vendorId);
    // console.log("getVendor", getVendor);

    const vendor = await vendorAuthSchema
      .findById(vendorId)
      .select("team._id team.markedLeaves team.name")
      .lean();

    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    const team = vendor.team || [];
    const teamIdStrs = team.map((m) => String(m._id));

    // find all bookings where this vendor has a project running TODAY
    const bookingsToday = await userBooking
      .find({
        "assignedProfessional.professionalId": vendorId,
        "assignedProfessional.hiring.projectDate": today,
      })
      .select("assignedProfessional.hiring.teamMember.memberId")
      .lean();

    // build a set of memberIds that are working today
    const workingSet = new Set();
    for (const b of bookingsToday) {
      const members = b?.assignedProfessional?.hiring?.teamMember || [];
      for (const tm of members) workingSet.add(String(tm.memberId));
    }

    const statuses = {};
    for (const member of team) {
      const id = String(member._id);
      const isLeave =
        Array.isArray(member.markedLeaves) &&
        member.markedLeaves.includes(today);
      const isWorking = workingSet.has(id);

      // Business rule: if a conflict exists (shouldn’t happen), treat as Working.
      let status = "Available";
      if (isWorking) status = "Working";
      else if (isLeave) status = "On Leave";

      statuses[id] = { status };
    }

    return res.json({ success: true, date: today, statuses, getVendor });
  } catch (err) {
    console.error("getVendorTeamStatuses error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

exports.checkVendorAvailability = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { startDate, daysRequired } = req.query;

    if (!startDate || !daysRequired) {
      return res.status(400).json({
        success: false,
        message: "startDate and daysRequired are required",
      });
    }

    const vendor = await vendorAuthSchema.findById(vendorId).lean();
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    const projectDays = [];
    for (let i = 0; i < Number(daysRequired); i++) {
      projectDays.push(moment(startDate).add(i, "days").format("YYYY-MM-DD"));
    }

    // Check team availability for each project day
    const availableMembers = vendor.team.filter((member) => {
      return !member.markedLeaves?.some((leaveDate) =>
        projectDays.includes(leaveDate),
      );
    });

    const requiredMembers = 2; // house painters need 2
    const isAvailable = availableMembers.length >= requiredMembers;

    return res.json({
      success: true,
      vendorId,
      startDate,
      daysRequired: Number(daysRequired),
      availableMembers,
      capacity: vendor.vendor.capacity,
      canStart: isAvailable,
    });
  } catch (err) {
    console.error("Error checking availability:", err);
    res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

// exports.checkVendorAvailabilityRange = async (req, res) => {
//   try {
//     const { vendorId } = req.params;
//     const { startDate, endDate, daysRequired } = req.query;

//     if (!startDate || !endDate || !daysRequired) {
//       return res.status(400).json({
//         success: false,
//         message: "startDate, endDate and daysRequired are required",
//       });
//     }

//     const vendor = await vendorAuthSchema.findById(vendorId).lean();
//     if (!vendor) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Vendor not found" });
//     }

//     const results = {};
//     const requiredMembers = 2;
//     const capacity = vendor.vendor.capacity;

//     let current = moment(startDate);
//     const last = moment(endDate);

//     while (current.isSameOrBefore(last)) {
//       const projectDays = [];
//       for (let i = 0; i < Number(daysRequired); i++) {
//         projectDays.push(current.clone().add(i, "days").format("YYYY-MM-DD"));
//       }

//       const availableMembers = vendor.team.filter((member) => {
//         return !member.markedLeaves?.some((leaveDate) =>
//           projectDays.includes(leaveDate),
//         );
//       });

//       const isAvailable = availableMembers.length >= requiredMembers;

//       results[current.format("YYYY-MM-DD")] = {
//         canStart: isAvailable,
//         availableMembers: availableMembers.map((m) => ({
//           _id: m._id,
//           name: m.name,
//           markedLeaves: m.markedLeaves || [],
//         })),
//       };

//       current = current.add(1, "day");
//     }

//     return res.json({
//       success: true,
//       vendorId,
//       daysRequired: Number(daysRequired),
//       capacity,
//       availability: results, // keyed by date
//     });
//   } catch (err) {
//     console.error("Error checking availability:", err);
//     res
//       .status(500)
//       .json({ success: false, message: "Server error", error: err.message });
//   }
// };

exports.checkVendorAvailabilityRange = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { startDate, endDate, daysRequired, membersRequired } = req.query;

    if (!startDate || !endDate || !daysRequired) {
      return res.status(400).json({
        success: false,
        message: "startDate, endDate and daysRequired are required",
      });
    }

    const vendor = await vendorAuthSchema.findById(vendorId).lean();
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    const results = {};
    // `canStart` = vendor has at least this many free members that day. This
    // was hardcoded to 2, which wrongly hid the team for any lead needing 1
    // member (e.g. chimney cleaning) or any vendor with a single member — the
    // app then rendered "No team members available". The real per-lead minimum
    // is enforced client-side (canContinue = selected >= teamMembersRequired),
    // so the floor here is 1; callers may still pass an explicit override.
    const requiredMembers = Math.max(1, Number(membersRequired) || 1);
    const capacity = vendor.vendor.capacity;

    let current = moment(startDate);
    const last = moment(endDate);

    // Pending points #8/#9 — the vendor app now loads ~2 months of dates when
    // the hiring calendar opens (to grey out days the team is busy), so fetch
    // every active hiring in the whole window ONCE instead of one query per
    // day. Per-day results are identical to before.
    const windowDays = [];
    {
      const c = moment(startDate);
      const end = moment(endDate).add(Math.max(0, Number(daysRequired) - 1), "days");
      while (c.isSameOrBefore(end) && windowDays.length < 400) {
        windowDays.push(c.format("YYYY-MM-DD"));
        c.add(1, "day");
      }
    }
    const windowBookings = await userBooking
      .find(
        {
          "assignedProfessional.professionalId": vendorId,
          "assignedProfessional.hiring.status": "active",
          "assignedProfessional.hiring.projectDate": { $in: windowDays },
        },
        { "assignedProfessional.hiring": 1 },
      )
      .lean();

    while (current.isSameOrBefore(last)) {
      const projectDays = [];
      for (let i = 0; i < Number(daysRequired); i++) {
        projectDays.push(current.clone().add(i, "days").format("YYYY-MM-DD"));
      }
      // old bookings that overlap these project days
      const existingBookings = windowBookings;

      const busyMemberIds = new Set();
      existingBookings.forEach((booking) => {
        const hiring = booking.assignedProfessional?.hiring;
        if (!hiring) return;

        const projectDates = hiring.projectDate || [];
        const overlaps = projectDates.some((d) => projectDays.includes(d));
        if (!overlaps) return;

        (hiring.teamMember || []).forEach((tm) => {
          busyMemberIds.add(String(tm.memberId));
        });
      });

      // console.log("Checking availability for projectDays:", projectDays);

      // console.log("Existing bookings count:", existingBookings.length);
      // existingBookings.forEach(b => {
      //   console.log("Booking projectDate:", b.assignedProfessional?.hiring?.projectDate);
      //   console.log("Booking teamMember:", b.assignedProfessional?.hiring?.teamMember);
      // });

      // console.log("busyMemberIds:", Array.from(busyMemberIds));
      const availableMembers = vendor.team.filter((member) => {
        const memberId = String(member._id);

        const hasLeaveOnProjectDays = member.markedLeaves?.some((leaveDate) =>
          projectDays.includes(leaveDate),
        );
        if (hasLeaveOnProjectDays) return false;

        if (busyMemberIds.has(memberId)) return false;

        return true;
      });

      const isAvailable = availableMembers.length >= requiredMembers;

      results[current.format("YYYY-MM-DD")] = {
        canStart: isAvailable,
        availableMembers: availableMembers.map((m) => ({
          _id: m._id,
          name: m.name,
          markedLeaves: m.markedLeaves || [],
        })),
      };

      current = current.add(1, "day");
    }

    return res.json({
      success: true,
      vendorId,
      daysRequired: Number(daysRequired),
      capacity,
      availability: results, // keyed by date
    });
  } catch (err) {
    console.error("Error checking availability:", err);
    res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

// exports.loginWithMobile = async (req, res) => {
//   try {
//     const { mobileNumber } = req.body;
//     if (!mobileNumber) {
//       return res.status(400).json({ message: "Phone number is required" });
//     }

//     const vendor = await vendorAuthSchema.findOne({
//       "vendor.mobileNumber": mobileNumber,
//     });
//     if (!vendor) {
//       return res.status(404).json({ message: "Vendor not found" });
//     }

//     const otp = generateOTP();

//     const expiry = new Date(Date.now() + 60 * 1000);

//     await otpSchema.deleteMany({ mobileNumber: mobileNumber });

//     await otpSchema.create({ mobileNumber: mobileNumber, otp, expiry });

//     console.log(`OTP for ${mobileNumber}: ${otp}`);

//     res
//       .status(200)
//       .json({ message: "OTP sent successfully", mobileNumber, otp: otp });
//   } catch (error) {
//     console.error("Error during vendor login:", error);
//     if (error.name === "ValidationError") {
//       return res
//         .status(400)
//         .json({ message: "Validation error", error: error.errors });
//     }
//     res.status(500).json({ message: "Server error", error: error.message });
//   }
// };

exports.loginWithMobile = async (req, res) => {
  try {
    const { mobileNumber } = req.body;
    if (!mobileNumber) {
      return res.status(400).json({ message: "Phone number is required" });
    }

    // ✅ ADD: normalize + validate (Number)
    const phone = toPhoneNumber(mobileNumber);
    assertValidPhone(phone);

    const vendor = await vendorAuthSchema.findOne({
      "vendor.mobileNumber": phone, // ✅ use phone
    });
    if (!vendor) {
      return res.status(404).json({ message: "Vendor not found" });
    }

    // 🔒 Block archived vendors from logging in
    if (vendor.isArchived === true) {
      return res.status(403).json({
        code: "VENDOR_ARCHIVED",
        message:
          "Your vendor account has been archived by the administrator. Please contact support.",
      });
    }

    const otp = generateOTP();

    // 5 min: WhatsApp delivery + reading + typing needs more than 60s.
    const expiry = new Date(Date.now() + 5 * 60 * 1000);

    // ✅ use phone everywhere
    await otpSchema.deleteMany({ mobileNumber: phone });

    await otpSchema.create({ mobileNumber: phone, otp, expiry });

    // Deliver the OTP over WhatsApp (best-effort; never blocks login).
    const wa = await sendWhatsAppOtp(phone, otp);

    res.status(200).json({
      message: "OTP sent successfully",
      mobileNumber: phone,
      whatsappSent: wa.sent,
      // OTP returned only while AUTH_DEBUG_OTP=true (testing). Set false in
      // Render once WhatsApp delivery is confirmed.
      ...(process.env.AUTH_DEBUG_OTP === "true" ? { otp } : {}),
    });
  } catch (error) {
    console.error("Error during vendor login:", error);
    if (error.name === "ValidationError") {
      return res
        .status(400)
        .json({ message: "Validation error", error: error.errors });
    }
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// exports.verifyOTP = async (req, res) => {
//   const { mobileNumber, otp } = req.body;

//   try {
//     const record = await otpSchema.findOne({ mobileNumber, otp });

//     if (!record) {
//       return res.status(400).json({ message: "Invalid OTP" });
//     }

//     if (record.expiry < new Date()) {
//       return res.status(400).json({ message: "OTP expired" });
//     }

//     await otpSchema.deleteMany({ mobileNumber });

//     let user = await vendorAuthSchema.findOne({
//       "vendor.mobileNumber": mobileNumber,
//     });

//     if (!user) {
//       isNewUser = true;
//       user = new vendorAuthSchema({
//         mobileNumber,
//       });
//       await user.save();
//     }

//     res.status(200).json({
//       message: "OTP verified successfully",
//       data: user,
//       status: "Online",
//     });
//   } catch (error) {
//     console.error("OTP verification error:", error);
//     res.status(500).json({ message: "Server error" });
//   }
// };

exports.verifyOTP = async (req, res) => {
  const { mobileNumber, otp } = req.body;

  try {
    // ✅ ADD: normalize + validate (Number)
    const phone = toPhoneNumber(mobileNumber);
    assertValidPhone(phone);

    const record = await otpSchema.findOne({ mobileNumber: phone, otp }); // ✅ use phone

    if (!record) {
      return res.status(400).json({ message: "Invalid OTP" });
    }

    if (record.expiry < new Date()) {
      return res.status(400).json({ message: "OTP expired" });
    }

    await otpSchema.deleteMany({ mobileNumber: phone }); // ✅ use phone

    let user = await vendorAuthSchema.findOne({
      "vendor.mobileNumber": phone, // ✅ use phone
    });

    // 🔒 Block archived vendors from completing login
    if (user && user.isArchived === true) {
      return res.status(403).json({
        code: "VENDOR_ARCHIVED",
        message:
          "Your vendor account has been archived by the administrator. Please contact support.",
      });
    }

    res.status(200).json({
      message: "OTP verified successfully",
      data: user,
      status: "Online",
    });
  } catch (error) {
    console.error("OTP verification error:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.resendOTP = async (req, res) => {
  const { mobileNumber } = req.body;
  try {
    const user = await vendorAuthSchema.findOne({
      "vendor.mobileNumber": mobileNumber,
    });
    if (!user) {
      console.log("Mobile Number not match");
      return res.status(400).json({ message: "mobile number not match" });
    }

    const otp = generateOTP();

    const expiry = new Date(Date.now() + 5 * 60 * 1000);

    await otpSchema.deleteMany({ mobileNumber: mobileNumber });

    await otpSchema.create({ mobileNumber: mobileNumber, otp, expiry });

    // Resend the OTP over WhatsApp too (best-effort).
    const wa = await sendWhatsAppOtp(mobileNumber, otp);

    res.status(200).json({
      message: "OTP Re-sent",
      user,
      whatsappSent: wa.sent,
      ...(process.env.AUTH_DEBUG_OTP === "true" ? { otp } : {}),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getVendorByVendorId = async (req, res) => {
  try {
    const vendor = await vendorAuthSchema.findById({
      _id: req.params.id,
    });
    if (!vendor) {
      // console.log("Vendor Not Found");
      return res.status(400).json({ message: "Vendor Not Found" });
    }

    // Attach derived status (live / low_coins / team_unavailable / archived).
    // Pulls just this vendor's active hirings so the team-unavailable
    // computation has data; failure is swallowed inside withStatus.
    const map = await buildActiveBookingsMap([vendor._id]);
    const enriched = withStatus(vendor, map.get(String(vendor._id)) || []);

    res.status(200).json({
      status: true,
      message: "Vendor Found",
      vendor: enriched,
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "Server error", error: error });
  }
};

// exports.getAllVendors = async (req, res) => {
//   try {
//     const page = Number.parseInt(req.query.page, 10);
//     const limit = Number.parseInt(req.query.limit, 10);

//     // ✅ No pagination → return all (latest first)
//     if (!page || !limit) {
//       const vendor = await vendorAuthSchema
//         .find()
//         .sort({ createdAt: -1, _id: -1 });

//       if (!vendor.length) {
//         return res.status(404).json({ message: "Vendor Not Found" });
//       }

//       return res.status(200).json({
//         status: true,
//         message: "Vendor Found",
//         vendor,
//         pagination: null,
//       });
//     }

//     // ✅ Pagination enabled (latest first)
//     const safePage = Math.max(1, page);
//     const safeLimit = Math.max(1, limit);
//     const skip = (safePage - 1) * safeLimit;

//     const [vendor, total] = await Promise.all([
//       vendorAuthSchema
//         .find()
//         .sort({ createdAt: -1, _id: -1 }) // ✅ IMPORTANT: sort before skip/limit
//         .skip(skip)
//         .limit(safeLimit),
//       vendorAuthSchema.countDocuments(),
//     ]);

//     if (!vendor.length) {
//       return res.status(404).json({ message: "Vendor Not Found" });
//     }

//     return res.status(200).json({
//       status: true,
//       message: "Vendor Found",
//       vendor,
//       pagination: {
//         page: safePage,
//         limit: safeLimit,
//         total,
//         totalPages: Math.ceil(total / safeLimit),
//       },
//     });
//   } catch (error) {
//     console.error("getAllVendors error:", error);
//     return res.status(500).json({
//       message: "Server error",
//       error: error.message,
//     });
//   }
// };

// GET /api/vendor/get-all-vendor?page=1&limit=10&serviceType=Deep%20Cleaning&city=Bengaluru&search=whitefield
exports.getAllVendors = async (req, res) => {
  try {
    const page = Number.parseInt(req.query.page, 10) || 1;
    const limit = Number.parseInt(req.query.limit, 10) || 10;

    const serviceType = (req.query.serviceType || "").trim();
    const city = (req.query.city || "").trim();

    // search can match serviceArea OR address.location OR vendor name (optional)
    const search = (req.query.search || "").trim();

    const filter = {};

    if (serviceType && serviceType !== "All Services") {
      // Case-insensitive substring match. Stored values vary across vendors
      // ("Deep Cleaning" / "deep-cleaner" / "House Painting" / "house-painter"),
      // so callers can pass canonical labels ("Deep Cleaning") OR keyword
      // tokens ("deep", "paint") and we still match consistently.
      const escaped = String(serviceType).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter["vendor.serviceType"] = new RegExp(escaped, "i");
    }

    if (city && city !== "All Cities") {
      // Match every alias of the resolved service city (e.g. a lead in
      // "Pimpri-Chinchwad" finds vendors stored under "Pune" and vice versa)
      // since vendor.city is inconsistent free text.
      filter["vendor.city"] = buildCityMatchRegex(city) || city;
    }

    if (search) {
      const rx = new RegExp(search, "i");
      filter.$or = [
        { "vendor.vendorName": rx },
        // { "vendor.serviceArea": rx },
        // { "address.location": rx },
      ];
    }

    const skip = (page - 1) * limit;

    const [vendor, total] = await Promise.all([
      vendorAuthSchema
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      vendorAuthSchema.countDocuments(filter),
    ]);

    if (!vendor.length) {
      return res.status(404).json({ message: "Vendor Not Found" });
    }

    // Batch-fetch active hirings for this page's vendors so each row gets
    // its derived status without an N+1.
    const map = await buildActiveBookingsMap(vendor.map((v) => v._id));
    const enrichedVendors = vendor.map((v) =>
      withStatus(v, map.get(String(v._id)) || []),
    );

    return res.status(200).json({
      status: true,
      message: "Vendor Found",
      vendor: enrichedVendors,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("getAllVendors error:", error);
    return res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
};

// ── FCM device-token registration (push notifications #3) ───────────────────
// The vendor app calls this after login (and on token refresh) with its FCM
// token. We keep an array per vendor so multi-device login works. $addToSet
// avoids duplicates.
exports.registerDeviceToken = async (req, res) => {
  try {
    const { vendorId, token } = req.body;
    if (!vendorId || !token) {
      return res
        .status(400)
        .json({ success: false, message: "vendorId and token are required" });
    }

    const updated = await vendorAuthSchema.findByIdAndUpdate(
      vendorId,
      { $addToSet: { fcmTokens: token } },
      { new: true, projection: { fcmTokens: 1 } },
    );

    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    return res
      .status(200)
      .json({ success: true, message: "Device token registered" });
  } catch (error) {
    console.error("registerDeviceToken error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

// Remove a token (called on logout so a device stops receiving leads).
exports.removeDeviceToken = async (req, res) => {
  try {
    const { vendorId, token } = req.body;
    if (!vendorId || !token) {
      return res
        .status(400)
        .json({ success: false, message: "vendorId and token are required" });
    }

    await vendorAuthSchema.findByIdAndUpdate(vendorId, {
      $pull: { fcmTokens: token },
    });

    return res
      .status(200)
      .json({ success: true, message: "Device token removed" });
  } catch (error) {
    console.error("removeDeviceToken error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

// ... (Other existing endpoints like loginWithMobile, verifyOTP, etc. remain unchanged)
// ✅ ADD COIN
exports.addCoin = async (req, res) => {
  try {
    const { vendorId, coins } = req.body;

    if (!vendorId || coins === undefined) {
      return res.status(400).json({
        success: false,
        message: "vendorId and coins are required",
      });
    }

    const coinVal = Number(coins);
    if (!Number.isFinite(coinVal) || coinVal <= 0) {
      return res.status(400).json({
        success: false,
        message: "coins must be a valid number > 0",
      });
    }

    // 1) First add coins to wallet + overallCoinPurchased
    const updatedVendor = await vendorAuthSchema.findByIdAndUpdate(
      vendorId,
      {
        $inc: {
          "wallet.coins": coinVal,
          "wallet.overallCoinPurchased": coinVal,
        },
      },
      { new: true },
    );

    if (!updatedVendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    // 2) Now check updated wallet.coins and set canRespondLead accordingly
    const updatedCoins = Number(updatedVendor?.wallet?.coins || 0);
    const canRespondLead = updatedCoins > 100;

    // 3) Update canRespondLead based on threshold
    //    (Only if it needs change, but safe to set anyway)
    updatedVendor.wallet.canRespondLead = canRespondLead;
    await updatedVendor.save();

    return res.status(200).json({
      success: true,
      message: "Coins added successfully",
      wallet: updatedVendor.wallet,
    });
  } catch (error) {
    console.error("AddCoin error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

// ✅ REDUCE COIN
exports.reduceCoin = async (req, res) => {
  try {
    const { vendorId, coins } = req.body;

    if (!vendorId || coins === undefined) {
      return res.status(400).json({
        success: false,
        message: "vendorId and coins are required",
      });
    }

    const coinVal = Number(coins);
    if (!Number.isFinite(coinVal) || coinVal <= 0) {
      return res.status(400).json({
        success: false,
        message: "coins must be a valid number > 0",
      });
    }

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    const currentCoins = Number(vendor?.wallet?.coins || 0);
    if (currentCoins < coinVal) {
      return res.status(400).json({
        success: false,
        message: "Insufficient coins",
      });
    }

    // ✅ Reduce from wallet.coins AND overallCoinPurchased
    // (Don't allow overallCoinPurchased to go negative)
    const currentOverall = Number(vendor?.wallet?.overallCoinPurchased || 0);

    vendor.wallet.coins = currentCoins - coinVal;
    vendor.wallet.overallCoinPurchased = Math.max(0, currentOverall - coinVal);

    // ✅ After reduction, set canRespondLead based on updated wallet.coins
    vendor.wallet.canRespondLead = vendor.wallet.coins > 100;

    await vendor.save();

    return res.status(200).json({
      success: true,
      message: "Coins reduced successfully",
      wallet: vendor.wallet,
    });
  } catch (error) {
    console.error("ReduceCoin error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

exports.bulkUploadVendors = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "Excel file is required" });
    }

    // 1️⃣ Read Excel
    const workbook = XLSX.read(req.file.buffer);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet);

    if (!rows.length) {
      return res.status(400).json({ message: "Excel is empty" });
    }

    // 2️⃣ Group by vendor mobile
    const vendorMap = {};

    for (const row of rows) {
      const vendorKey = row.vendorMobile;

      if (!vendorKey) continue;

      // Create vendor entry if not exists
      if (!vendorMap[vendorKey]) {
        vendorMap[vendorKey] = {
          vendor: {
            vendorName: row.vendorName,
            mobileNumber: row.vendorMobile,
            dateOfBirth: row.vendorDOB,
            yearOfWorking: row.vendorExperience,
            city: row.city,
            serviceType: row.serviceType,
            capacity: row.capacity || 1,
            serviceArea: row.serviceArea,
          },
          documents: {
            aadhaarNumber: row.vendorAadhaar,
            panNumber: row.vendorPAN,
          },
          bankDetails: {
            accountNumber: row.accountNumber,
            ifscCode: row.ifscCode,
            bankName: row.bankName,
            holderName: row.vendorName,
            accountType: row.accountType || "Savings",
          },
          address: {
            location: row.serviceArea,
            latitude: Number(row.vendorLat),
            longitude: Number(row.vendorLng),
          },
          team: [],
        };
      }

      // 3️⃣ Add team member (if exists)
      if (row.memberName) {
        vendorMap[vendorKey].team.push({
          name: row.memberName,
          mobileNumber: row.memberMobile,
          dateOfBirth: row.memberDOB,
          city: row.city,
          serviceType: row.serviceType,
          serviceArea: row.serviceArea,
          documents: {
            aadhaarNumber: row.memberAadhaar,
            panNumber: row.memberPAN,
          },
          bankDetails: {
            accountNumber: row.memberAccountNumber,
            ifscCode: row.ifscCode,
            bankName: row.bankName,
            holderName: row.memberName,
            accountType: "Savings",
          },
          address: {
            location: row.serviceArea,
            latitude: Number(row.memberLat),
            longitude: Number(row.memberLng),
          },
          markedLeaves: [],
        });
      }
    }

    // 4️⃣ Save vendors + team
    const createdVendors = [];

    for (const data of Object.values(vendorMap)) {
      const vendor = await Vendor.create({
        vendor: data.vendor,
        documents: data.documents,
        bankDetails: data.bankDetails,
        address: data.address,
        team: data.team,
        wallet: { coins: 0 },
      });

      createdVendors.push(vendor._id);
    }

    return res.status(201).json({
      message: "Bulk vendors uploaded successfully",
      totalVendors: createdVendors.length,
    });
  } catch (error) {
    console.error("Bulk upload error:", error);
    res.status(500).json({ message: error.message });
  }
};

/* ---------------------------------------
   Utils
--------------------------------------- */
function timeToMinutes(timeStr) {
  const [time, period] = timeStr.split(" ");
  let [h, m] = time.split(":").map(Number);

  if (period === "PM" && h !== 12) h += 12;
  if (period === "AM" && h === 12) h = 0;

  return h * 60 + m;
}

function getDistanceInMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;

  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// exports.getAvailableVendors = async (req, res) => {
//   try {
//     const {
//       lat,
//       lng,
//       slotDate,
//       slotTime,
//       serviceType,
//       requiredTeamMembers,
//     } = req.body;

//     if (!lat || !lng || !slotDate || !slotTime || !serviceType) {
//       return res.status(400).json({
//         success: false,
//         message: "Missing required fields",
//       });
//     }

//     if (!["deep_cleaning", "house_painting"].includes(serviceType)) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid serviceType",
//       });
//     }

//     const normalizedDate = slotDate.split("T")[0];
//     const slotMinutes = timeToMinutes(slotTime);

//     /* ================= SERVICE TYPE SAFE MATCH ================= */
//     const serviceRegex =
//       serviceType === "deep_cleaning"
//         ? /deep\s*cleaning/i
//         : /house\s*painting/i;

//     /* ================= FETCH VENDORS ================= */
//     const vendors = await Vendor.find({
//       // activeStatus: true,
//       "vendor.serviceType": serviceRegex,
//     }).lean();

//     /* ================= LOCATION FILTER ================= */
//     const locationFiltered = vendors.filter((v) => {
//       if (!v.address?.latitude || !v.address?.longitude) return false;

//       return (
//         getDistanceInMeters(
//           lat,
//           lng,
//           v.address.latitude,
//           v.address.longitude,
//         ) <= 5000
//       );
//     });

//     if (!locationFiltered.length) {
//       return res.json({ success: true, count: 0, data: [] });
//     }

//     const vendorIds = locationFiltered.map((v) => v._id.toString());

//     /* ================= SLOT CONFLICT ================= */
//     const bookings = await userBooking
//       .find({
//         isEnquiry: false,
//         "assignedProfessional.professionalId": { $in: vendorIds },
//         "selectedSlot.slotDate": normalizedDate,
//         "bookingDetails.status": {
//           $nin: ["Cancelled", "Admin Cancelled", "Customer Cancelled"],
//         },
//       })
//       .lean();

//     const blockedVendors = new Set();

//     for (const booking of bookings) {
//       if (!booking.selectedSlot?.slotTime) continue;

//       const start = timeToMinutes(booking.selectedSlot.slotTime);
//       const duration = Array.isArray(booking.service)
//         ? booking.service.reduce((s, x) => s + (x.duration || 120), 0)
//         : 120;

//       if (slotMinutes >= start && slotMinutes < start + duration) {
//         blockedVendors.add(booking.assignedProfessional.professionalId);
//       }
//     }

//     const slotAvailable = locationFiltered.filter(
//       (v) => !blockedVendors.has(v._id.toString()),
//     );

//     /* ================= TEAM VALIDATION ================= */
//     const finalAvailable = [];

//     for (const vendor of slotAvailable) {
//       if (serviceType === "house_painting") {
//         finalAvailable.push(vendor);
//         continue;
//       }

//       const team = vendor.team || [];
//       const availableCount = team.filter(
//         (m) => !m.markedLeaves?.includes(normalizedDate),
//       ).length;

//       if (availableCount >= requiredTeamMembers) {
//         finalAvailable.push(vendor);
//       }
//     }

//     return res.json({
//       success: true,
//       count: finalAvailable.length,
//       data: finalAvailable,
//     });
//   } catch (err) {
//     console.error("Available vendor error:", err);
//     return res.status(500).json({
//       success: false,
//       message: "Server error",
//     });
//   }
// };

exports.getAvailableVendors = async (req, res) => {
  try {
    const {
      lat,
      lng,
      slotDate,
      slotTime,
      serviceType,
      requiredTeamMembers = 1,
    } = req.body;

    // ✅ safer validation (lat/lng can be 0 in theory)
    if (lat == null || lng == null || !slotDate || !slotTime || !serviceType) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields",
      });
    }

    if (!["deep_cleaning", "house_painting"].includes(serviceType)) {
      return res.status(400).json({
        success: false,
        message: "Invalid serviceType",
      });
    }

    const normalizedDate = String(slotDate).split("T")[0]; // "YYYY-MM-DD"
    const slotMinutes = timeToMinutes(slotTime);

    /* ================= SERVICE TYPE SAFE MATCH ================= */
    const serviceRegex =
      serviceType === "deep_cleaning"
        ? /deep\s*cleaning/i
        : /house\s*painting/i;

    /* ================= FETCH VENDORS ================= */
    const vendors = await Vendor.find({
      // activeStatus: true,
      "vendor.serviceType": serviceRegex,
    }).lean();

    /* ================= LOCATION FILTER (10 KM) ================= */
    const locationFiltered = vendors.filter((v) => {
      if (v?.address?.latitude == null || v?.address?.longitude == null) {
        return false;
      }

      const dist = getDistanceInMeters(
        Number(lat),
        Number(lng),
        Number(v.address.latitude),
        Number(v.address.longitude),
      );

      return dist <= 10000; // ✅ 10km
    });

    if (!locationFiltered.length) {
      return res.json({ success: true, count: 0, data: [] });
    }

    const vendorIds = locationFiltered.map((v) => v._id.toString());

    /* ================= SLOT CONFLICT ================= */
    const bookings = await userBooking
      .find({
        isEnquiry: false,
        "assignedProfessional.professionalId": { $in: vendorIds },
        "selectedSlot.slotDate": normalizedDate,
        "bookingDetails.status": {
          $nin: ["Cancelled", "Admin Cancelled", "Customer Cancelled"],
        },
      })
      .lean();

    const blockedVendors = new Set();

    for (const booking of bookings) {
      if (!booking?.selectedSlot?.slotTime) continue;

      const start = timeToMinutes(booking.selectedSlot.slotTime);
      const duration = Array.isArray(booking.service)
        ? booking.service.reduce((s, x) => s + (Number(x?.duration) || 120), 0)
        : 120;

      // Current logic: if requested slot start is inside existing booking window
      if (slotMinutes >= start && slotMinutes < start + duration) {
        blockedVendors.add(String(booking.assignedProfessional.professionalId));
      }
    }

    const slotAvailable = locationFiltered.filter(
      (v) => !blockedVendors.has(v._id.toString()),
    );

    /* ================= VENDOR + TEAM LEAVE VALIDATION ================= */
    const finalAvailable = [];

    for (const vendor of slotAvailable) {
      // ✅ 1) Vendor-level leave check (if vendor is on leave, skip vendor fully)
      // Change this path if your schema uses a different field for vendor leaves
      const vendorLeaves =
        vendor?.vendor?.markedLeaves || vendor?.markedLeaves || [];
      const vendorOnLeave = Array.isArray(vendorLeaves)
        ? vendorLeaves.includes(normalizedDate)
        : false;

      if (vendorOnLeave) continue;

      // ✅ 2) Filter team members who are NOT on leave for that date
      const team = Array.isArray(vendor.team) ? vendor.team : [];
      const availableTeam = team.filter((m) => {
        const leaves = Array.isArray(m?.markedLeaves) ? m.markedLeaves : [];
        return !leaves.includes(normalizedDate);
      });

      // ✅ Replace team in response so leave members won't show
      const vendorWithFilteredTeam = {
        ...vendor,
        team: availableTeam,
        availableTeamCount: availableTeam.length, // optional (helps UI)
      };

      // ✅ House painting: vendor allowed, but still return only available team
      if (serviceType === "house_painting") {
        finalAvailable.push(vendorWithFilteredTeam);
        continue;
      }

      // ✅ Deep cleaning: must have enough team members available
      if (availableTeam.length >= Number(requiredTeamMembers || 1)) {
        finalAvailable.push(vendorWithFilteredTeam);
      }
    }

    /* ================= WALLET COIN FILTER (>= 100) ================= */
    const MIN_VENDOR_COINS = 100;

    const coinEligible = finalAvailable.filter((v) => {
      const coins = Number(v?.wallet?.coins ?? 0);
      return coins >= MIN_VENDOR_COINS;
    });

    return res.json({
      success: true,
      count: coinEligible.length,
      data: coinEligible,
    });
  } catch (err) {
    console.error("Available vendor error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

exports.getOverallCoinPurchasedTotal = async (req, res) => {
  try {
    const agg = await vendorAuthSchema.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ["$wallet.overallCoinPurchased", 0] } },
        },
      },
    ]);

    const total = agg?.[0]?.total || 0;

    return res.json({
      success: true,
      total,
    });
  } catch (err) {
    return res.status(400).json({
      success: false,
      message:
        err.message || "Failed to calculate overall coin purchased total",
    });
  }
};

// =============================================================
// 🔒 Archive / Unarchive vendor (admin-only actions)
// =============================================================

// Shadow ban toggle: vendor keeps normal app access but receives no new
// leads (fan-out treats them as capacity 0).
exports.toggleShadowBan = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { shadowBanned } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid vendor id" });
    }
    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }
    const next =
      typeof shadowBanned === "boolean" ? shadowBanned : !vendor.shadowBanned;
    vendor.shadowBanned = next;
    vendor.shadowBannedAt = next ? new Date() : null;
    await vendor.save();
    return res.status(200).json({
      success: true,
      message: next
        ? "Vendor shadow-banned — no new leads will be sent."
        : "Shadow ban removed.",
      vendor,
    });
  } catch (error) {
    console.error("toggleShadowBan error:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

exports.archiveVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { reason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid vendor id" });
    }

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    if (vendor.isArchived === true) {
      return res.status(200).json({
        success: true,
        message: "Vendor is already archived",
        vendor,
      });
    }

    vendor.isArchived = true;
    vendor.archivedAt = new Date();
    vendor.archiveReason = reason || null;
    if (req.admin && req.admin._id) {
      vendor.archivedBy = req.admin._id;
    }
    await vendor.save();

    return res.status(200).json({
      success: true,
      message: "Vendor archived successfully",
      vendor,
    });
  } catch (error) {
    console.error("archiveVendor error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to archive vendor",
      error: error.message,
    });
  }
};

exports.unarchiveVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid vendor id" });
    }

    const vendor = await vendorAuthSchema.findById(vendorId);
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }

    if (!vendor.isArchived) {
      return res.status(200).json({
        success: true,
        message: "Vendor is not archived",
        vendor,
      });
    }

    vendor.isArchived = false;
    vendor.archivedAt = null;
    vendor.archiveReason = null;
    vendor.archivedBy = null;
    await vendor.save();

    return res.status(200).json({
      success: true,
      message: "Vendor unarchived successfully",
      vendor,
    });
  } catch (error) {
    console.error("unarchiveVendor error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to unarchive vendor",
      error: error.message,
    });
  }
};

// Lightweight endpoint used by the Vendor App to poll archive state.
// Returns only { isArchived } so it is cheap to call frequently.
exports.getVendorArchiveStatus = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid vendor id" });
    }

    const vendor = await vendorAuthSchema
      .findById(vendorId)
      .select("isArchived archiveReason");

    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, isArchived: true, message: "Vendor not found" });
    }

    return res.status(200).json({
      success: true,
      isArchived: vendor.isArchived === true,
      archiveReason: vendor.archiveReason || null,
    });
  } catch (error) {
    console.error("getVendorArchiveStatus error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch archive status",
      error: error.message,
    });
  }
};
