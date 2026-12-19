import cors from "cors";
import "dotenv/config";
import express from "express";
import { MongoClient, ObjectId } from "mongodb";
import multer from "multer";

import Stripe from "stripe";
import { createServer } from "http";
import { createHmac, timingSafeEqual } from "crypto";
import { Server } from "socket.io";

if (!process.env.STRIPE_SECRET_KEY) {
  throw new Error("STRIPE_SECRET_KEY is missing");
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
// =============================================
// 1. INITIAL SETUP
// =============================================

const app = express();
const port = process.env.PORT || 8000;

// =============================================
// 2. GLOBAL MIDDLEWARE
// =============================================

// JSON Request গ্রহণ করার জন্য
app.use(
  express.json({
    verify: (req, res, buf) => {
      if (req.originalUrl === "/stripe/webhook") {
        req.rawBody = Buffer.from(buf);
      }
    },
  }),
);

// Frontend থেকে Request গ্রহণ করার জন্য
app.use(cors());

// =============================================
// 3. MONGODB CONNECTION
// =============================================

// Environment Variable থেকে MongoDB Credentials নেওয়া

const dbUser = process.env.DB_USER_ID;
const dbPassword = process.env.DB_PASSWORD;

if (!dbUser || !dbPassword) {
  throw new Error("MongoDB credentials are missing!");
}

const mongoUri =
  `mongodb+srv://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}` +
  `@cluster0.stvgba2.mongodb.net/`;

const client = new MongoClient(mongoUri);

// Connect MongoDB before starting the server
await client.connect();

console.log("MongoDB Connected Successfully!");

const db = client.db("WEDDING_PLAN");

export { db };

// Collections
const servicesCollection = db.collection("services");
const usersCollection = db.collection("user");
const transactionsCollection = db.collection("transactions");
const bookingsCollection = db.collection("bookings");
const conversationsCollection = db.collection("conversations");
const messagesCollection = db.collection("messages");

// Socket.IO server instance (assigned when the HTTP server is created)
let io;

console.log("All MongoDB collections initialized successfully!");

// =============================================
// 5. MULTER IMAGE UPLOAD CONFIGURATION
// =============================================

// Image Memory-তে রাখার জন্য Storage তৈরি
const storage = multer.memoryStorage();

// Multer Configuration
const upload = multer({
  storage,

  // File Size এবং সংখ্যা নির্ধারণ
  limits: {
    fileSize: 5 * 1024 * 1024, // Maximum 5 MB
    files: 5, // Maximum 5 Images
  },

  // শুধুমাত্র Image File গ্রহণ করা হবে
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed!"));
    }
  },
});

// =============================================
// 6. INTERNAL REQUEST VERIFICATION
// =============================================

// শুধুমাত্র Next.js API Route থেকে আসা
// Authorized Request গ্রহণ করার জন্য
const verifyInternalRequest = (req, res, next) => {
  const secret = req.headers["x-internal-secret"];

  // Internal Secret যাচাই
  if (
    !secret ||
    !process.env.INTERNAL_API_SECRET ||
    secret !== process.env.INTERNAL_API_SECRET
  ) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized access",
    });
  }

  next();
};

// =============================================
// 7. IMGBB IMAGE UPLOAD FUNCTION
// =============================================

// Image ImgBB-তে Upload করে URL Return করবে
const uploadToImgBB = async (file) => {
  try {
    // ImgBB API Key সংগ্রহ
    const apiKey = process.env.IMGBB_API_KEY;

    if (!apiKey) {
      throw new Error("ImgBB API Key is missing!");
    }

    // FormData তৈরি
    const formData = new FormData();

    // Buffer থেকে Blob তৈরি
    const imageBlob = new Blob([file.buffer], {
      type: file.mimetype,
    });

    // Image FormData-তে যুক্ত
    formData.append("image", imageBlob, file.originalname);

    // সঠিক ImgBB API URL
    const imgBBUrl = `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`;

    // ImgBB API-তে Image পাঠানো
    const response = await fetch(imgBBUrl, {
      method: "POST",
      body: formData,
    });

    // API Response JSON-এ Convert
    const result = await response.json();

    console.log("ImgBB Response Status:", response.status);

    // Upload সফল হয়েছে কিনা যাচাই
    if (!response.ok || !result.success) {
      throw new Error(result.error?.message || "ImgBB image upload failed");
    }

    // Uploaded Image URL Return
    return result.data.url;
  } catch (error) {
    console.error("IMGBB UPLOAD ERROR:", error);

    // মূল Error পরবর্তী Catch Block-এ পাঠানো
    throw error;
  }
};

// =============================================
// 8. ADD NEW SERVICE API
// =============================================

app.post(
  "/services",
  verifyInternalRequest,
  upload.array("images", 5),

  async (req, res) => {
    try {
      // =========================================
      // STEP 1: GET VENDOR INFORMATION
      // =========================================

      const vendorEmail = req.headers["x-user-email"];
      const userId = req.headers["x-user-id"];

      if (!vendorEmail || !userId) {
        return res.status(400).json({
          success: false,
          message: "Vendor information is required",
        });
      }

      // =========================================
      // STEP 2: FIND VENDOR FROM DATABASE
      // =========================================

      const vendor = await usersCollection.findOne({
        email: vendorEmail,
      });

      if (!vendor) {
        return res.status(404).json({
          success: false,
          message: "Vendor not found",
        });
      }

      // =========================================
      // STEP 3: VERIFY VENDOR ID
      // =========================================

      if (vendor._id.toString() !== userId) {
        return res.status(403).json({
          success: false,
          message: "Vendor ID does not match",
        });
      }

      const vendorId = vendor._id.toString();

      console.log("Received Vendor ID:", vendorId);
      console.log("Received Vendor Email:", vendorEmail);

      // =========================================
      // STEP 4: CHECK VENDOR ROLE
      // =========================================

      if (vendor.accountType !== "vendor") {
        return res.status(403).json({
          success: false,
          message: "Only vendors can add services",
        });
      }

      // =========================================
      // STEP 5: CHECK BLOCK STATUS
      // =========================================

      // Admin Block API uses banned field.
      if (vendor.banned === true) {
        return res.status(403).json({
          success: false,
          message: "Your account has been blocked",
        });
      }

      // =========================================
      // STEP 6: CHECK PREMIUM STATUS
      // =========================================

      const isPremium =
        vendor.subscriptionPlan === "premium" &&
        vendor.subscriptionStatus === "active";

      // =========================================
      // STEP 7: FREE VENDOR SERVICE LIMIT
      // =========================================

      if (!isPremium) {
        const totalServices = await servicesCollection.countDocuments({
          vendorId: vendorId,
        });

        // Free vendor can add maximum 3 services.
        if (totalServices >= 3) {
          return res.status(403).json({
            success: false,
            code: "SERVICE_LIMIT_REACHED",
            upgradeRequired: true,
            message:
              "You have reached your free service limit. Please pay $199 to unlock Lifetime Premium.",
            totalServices,
            freeLimit: 3,
            upgradeUrl: "/vendor/upgrade",
          });
        }
      }

      // =========================================
      // STEP 8: GET SERVICE FORM DATA
      // =========================================

      const { serviceName, category, description, price, location } = req.body;

      // =========================================
      // STEP 9: VALIDATE REQUIRED FIELDS
      // =========================================

      if (
        typeof serviceName !== "string" ||
        !serviceName.trim() ||
        typeof category !== "string" ||
        !category.trim() ||
        typeof description !== "string" ||
        !description.trim() ||
        price === undefined ||
        price === null ||
        price === "" ||
        typeof location !== "string" ||
        !location.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "All service fields are required",
        });
      }

      // =========================================
      // STEP 10: VALIDATE SERVICE PRICE
      // =========================================

      const servicePrice = Number(price);

      if (!Number.isFinite(servicePrice) || servicePrice <= 0) {
        return res.status(400).json({
          success: false,
          message: "Please provide a valid price",
        });
      }

      // =========================================
      // STEP 11: CHECK UPLOADED IMAGES
      // =========================================

      const images = req.files || [];

      if (images.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Please upload at least one image",
        });
      }

      // =========================================
      // STEP 12: UPLOAD IMAGES TO IMGBB
      // =========================================

      // Multer memoryStorage provides file.buffer.
      // uploadToImgBB must accept the Multer file object.

      const imageUrls = await Promise.all(
        images.map((file) => uploadToImgBB(file)),
      );

      console.log("Images uploaded successfully:", imageUrls.length);

      // Verify all image uploads were successful.
      if (
        imageUrls.length !== images.length ||
        imageUrls.some((url) => typeof url !== "string" || !url)
      ) {
        return res.status(500).json({
          success: false,
          message: "Image upload failed",
        });
      }

      // =========================================
      // STEP 13: CREATE NEW SERVICE DOCUMENT
      // =========================================

      const newService = {
        // Vendor Information
        vendorId: vendorId,
        vendorName: vendor.name,
        vendorEmail: vendor.email,

        // Service Information
        serviceName: serviceName.trim(),
        category: category.trim(),
        description: description.trim(),
        price: servicePrice,
        location: location.trim(),

        // Uploaded ImgBB Image URLs
        images: imageUrls,

        // Admin Approval
        approvalStatus: "pending",

        // Creation and Update Date
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      // =========================================
      // STEP 14: SAVE SERVICE TO MONGODB
      // =========================================

      const result = await servicesCollection.insertOne(newService);

      // =========================================
      // STEP 15: SEND SUCCESS RESPONSE
      // =========================================

      return res.status(201).json({
        success: true,
        message: "Service added successfully. Waiting for admin approval.",

        serviceId: result.insertedId,

        isPremium,
        totalImages: imageUrls.length,

        service: {
          ...newService,
          _id: result.insertedId,
        },
      });
    } catch (error) {
      // =========================================
      // ERROR HANDLING
      // =========================================

      console.error("ADD SERVICE ERROR:", error);

      return res.status(500).json({
        success: false,
        message: "Failed to add service",
        error: error.message,
        cause: error.cause?.message || null,
      });
    }
  },
);

// !!! GET METHOD for VENDOR service==============>
// !!! GET METHOD for VENDOR service==============>

app.get("/vendor/services", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];

    if (!vendorId) {
      return res.status(401).json({
        success: false,
        message: "Vendor authentication required",
      });
    }

    // Find only this vendor's services
    const query = {
      vendorId: vendorId,
    };

    // Fetch all vendor services without filtering or sorting
    const services = await servicesCollection.find(query).toArray();

    // Calculate status counts
    const statusCounts = await servicesCollection
      .aggregate([
        {
          $match: {
            vendorId: vendorId,
          },
        },
        {
          $group: {
            _id: { $ifNull: ["$approvalStatus", "$status"] },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const counts = {
      pending: 0,
      approved: 0,
      rejected: 0,
    };

    statusCounts.forEach((item) => {
      if (item._id in counts) {
        counts[item._id] = item.count;
      }
    });

    return res.status(200).json({
      success: true,
      totalServices: services.length,
      counts,
      services,
    });
  } catch (error) {
    console.error("GET VENDOR SERVICES ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch services",
      error: error.message,
    });
  }
});

// ===========================================
// ? END
// ===========================================

// ===========================================
//  Get single card details
// ===========================================

// =================================================
//! ADMIN middleware
// =================================================

/* =================================================
   ADMIN MIDDLEWARE & HELPERS
================================================= */

// Admin User IDs
const adminUserIds = (process.env.ADMIN_USER_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

// Admin Verification Middleware
const verifyAdmin = (req, res, next) => {
  const secret = req.headers["x-internal-secret"];
  const userId = req.headers["x-user-id"];

  // Verify internal secret
  if (
    !process.env.INTERNAL_API_SECRET ||
    secret !== process.env.INTERNAL_API_SECRET
  ) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized request",
    });
  }

  // Verify Admin User ID
  if (!adminUserIds.includes(String(userId || ""))) {
    return res.status(403).json({
      success: false,
      message: "Admin access required",
    });
  }

  next();
};

// MongoDB ID Helper
const getIdFilter = (id) => {
  if (ObjectId.isValid(id)) {
    return {
      $or: [{ _id: new ObjectId(id) }, { _id: id }, { id: id }],
    };
  }

  return {
    $or: [{ _id: id }, { id: id }],
  };
};

// Remove Password from User Data
const safeUser = (user) => {
  if (!user) return null;

  const { password, ...rest } = user;

  return {
    ...rest,
    id: String(user._id || user.id),
  };
};

// Escape Regex Special Characters
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* =================================================
   ADMIN USER MANAGEMENT
================================================= */

// GET: Fetch All Users with Search, Role & Pagination
app.get("/admin/users", verifyAdmin, async (req, res) => {
  try {
    const {
      search = "",
      accountType = "",
      role = "",
      page = 1,
      limit = 10,
    } = req.query;

    const currentPage = Math.max(1, Number(page) || 1);
    const pageLimit = Math.min(50, Math.max(1, Number(limit) || 10));

    const filter = {};

    // Role Filter (accept both accountType and role, admin is by user ID list)
    const requestedType = accountType || role;

    if (requestedType === "admin") {
      filter._id = {
        $in: adminUserIds
          .filter((id) => ObjectId.isValid(id))
          .map((id) => new ObjectId(id)),
      };
    } else if (requestedType) {
      filter.accountType = requestedType;
    }

    // Search by Name or Email
    if (search.trim()) {
      const regex = new RegExp(escapeRegex(search.trim()), "i");

      filter.$or = [{ name: regex }, { email: regex }];
    }

    // Fetch Users and Total Count
    const [users, total] = await Promise.all([
      usersCollection
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((currentPage - 1) * pageLimit)
        .limit(pageLimit)
        .toArray(),

      usersCollection.countDocuments(filter),
    ]);

    // Format User Data
    const data = users.map((user) => ({
      ...safeUser(user),
      isAdmin: adminUserIds.includes(String(user._id || user.id)),
    }));

    res.json({
      success: true,
      data: {
        users: data,
        total,
        page: currentPage,
        limit: pageLimit,
        totalPages: Math.ceil(total / pageLimit),
      },
    });
  } catch (error) {
    console.error("Admin Users Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch users",
    });
  }
});

// GET: Fetch Single User Details
app.get("/admin/users/:id", verifyAdmin, async (req, res) => {
  try {
    const user = await usersCollection.findOne(getIdFilter(req.params.id));

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.json({
      success: true,
      data: {
        ...safeUser(user),
        isAdmin: adminUserIds.includes(String(user._id || user.id)),
      },
    });
  } catch (error) {
    console.error("User Details Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch user details",
    });
  }
});

// PATCH: Block User
app.patch("/admin/users/:id/block", verifyAdmin, async (req, res) => {
  try {
    const user = await usersCollection.findOne(getIdFilter(req.params.id));

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const targetId = String(user._id || user.id);

    if (adminUserIds.includes(targetId)) {
      return res.status(403).json({
        success: false,
        message: "Admin cannot be blocked",
      });
    }

    // User-কে Block করা
    await usersCollection.updateOne(
      { _id: user._id },
      {
        $set: {
          banned: true,
          banReason: "Blocked by administrator",
          updatedAt: new Date(),
        },
      },
    );

    // আগের Login Session বাতিল করা
    await db.collection("session").deleteMany({
      userId: targetId,
    });

    res.json({
      success: true,
      message: "User blocked successfully",
    });
  } catch (error) {
    console.error("Block User Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to block user",
      error: error.message,
    });
  }
});

// PATCH: Unblock User
app.patch("/admin/users/:id/unblock", verifyAdmin, async (req, res) => {
  try {
    const user = await usersCollection.findOne(getIdFilter(req.params.id));

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const targetId = String(user._id || user.id);

    if (adminUserIds.includes(targetId)) {
      return res.status(403).json({
        success: false,
        message: "Invalid operation",
      });
    }

    await usersCollection.updateOne(
      { _id: user._id },
      {
        $set: {
          banned: false,
          updatedAt: new Date(),
        },
        $unset: {
          banReason: "",
          banExpires: "",
        },
      },
    );

    res.json({
      success: true,
      message: "User unblocked successfully",
    });
  } catch (error) {
    console.error("Unblock User Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to unblock user",
      error: error.message,
    });
  }
});

/* =================================================
   ADMIN SERVICE MANAGEMENT
================================================= */

// GET: Fetch All Services with Search & Status Filter
app.get("/admin/services", verifyAdmin, async (req, res) => {
  try {
    const { search = "", status = "" } = req.query;

    const filter = {};

    // Status Filter
    if (status) {
      filter.$or = [
        { approvalStatus: status },
        {
          approvalStatus: { $exists: false },
          status,
        },
      ];
    }

    // Search Services
    if (search.trim()) {
      const regex = new RegExp(escapeRegex(search.trim()), "i");

      const searchFilter = {
        $or: [
          { serviceName: regex },
          { title: regex },
          { category: regex },
          { location: regex },
        ],
      };

      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, searchFilter];

        delete filter.$or;
      } else {
        Object.assign(filter, searchFilter);
      }
    }

    // Fetch Services
    const services = await servicesCollection
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    // Attach Vendor Information
    const data = await Promise.all(
      services.map(async (service) => {
        const vendor = service.vendorId
          ? await usersCollection.findOne(getIdFilter(String(service.vendorId)))
          : null;

        return {
          ...service,
          id: String(service._id),
          vendorName: vendor?.name || "Unknown Vendor",
          vendorEmail: vendor?.email || "",
          approvalStatus: service.approvalStatus || service.status || "pending",
        };
      }),
    );

    res.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("========== ADMIN SERVICES ERROR ==========");
    console.error("Error Message:", error.message);
    console.error("Error Stack:", error.stack);
    console.error("===========================================");

    res.status(500).json({
      success: false,
      message: "Failed to fetch services",
      error: error.message,
    });
  }
});

// PATCH: Approve Service
app.patch("/admin/services/:id/approve", verifyAdmin, async (req, res) => {
  try {
    const result = await servicesCollection.updateOne(
      getIdFilter(req.params.id),
      {
        $set: {
          approvalStatus: "approved",
          status: "approved",
          isActive: true,
          updatedAt: new Date(),
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      message: "Service approved successfully",
    });
  } catch (error) {
    console.error("Approve Service Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to approve service",
    });
  }
});

// PATCH: Reject Service
app.patch("/admin/services/:id/reject", verifyAdmin, async (req, res) => {
  try {
    const result = await servicesCollection.updateOne(
      getIdFilter(req.params.id),
      {
        $set: {
          approvalStatus: "rejected",
          status: "rejected",
          isActive: false,
          updatedAt: new Date(),
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      message: "Service rejected successfully",
    });
  } catch (error) {
    console.error("Reject Service Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to reject service",
    });
  }
});

// PATCH: Activate / Deactivate Service
app.patch("/admin/services/:id/status", verifyAdmin, async (req, res) => {
  try {
    const { isActive } = req.body;

    if (typeof isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "Valid isActive value is required",
      });
    }

    const result = await servicesCollection.updateOne(
      getIdFilter(req.params.id),
      {
        $set: {
          isActive,
          updatedAt: new Date(),
        },
      },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      message: `Service ${isActive ? "activated" : "deactivated"} successfully`,
    });
  } catch (error) {
    console.error("Service Status Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to update service status",
    });
  }
});

// DELETE: Delete Service
app.delete("/admin/services/:id", verifyAdmin, async (req, res) => {
  try {
    const result = await servicesCollection.deleteOne(
      getIdFilter(req.params.id),
    );

    if (!result.deletedCount) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.json({
      success: true,
      message: "Service deleted successfully",
    });
  } catch (error) {
    console.error("Delete Service Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to delete service",
    });
  }
});

// =================================================
// ADMIN DASHBOARD OVERVIEW
// =================================================

app.get("/admin/overview", verifyAdmin, async (req, res) => {
  try {
    // Registered users
    const totalUsers = await usersCollection.countDocuments();

    // Vendors
    const totalVendors = await usersCollection.countDocuments({
      accountType: "vendor",
    });

    // Customers
    const totalCustomers = await usersCollection.countDocuments({
      accountType: "user",
    });

    // Services
    const totalServices = await servicesCollection.countDocuments();

    // Pending services
    const pendingServices = await servicesCollection.countDocuments({
      approvalStatus: "pending",
    });

    // Total transactions (all statuses)
    const totalTransactions = await transactionsCollection.countDocuments();

    // Total successfully received payment amount
    const transactionStats = await transactionsCollection
      .aggregate([
        {
          $match: {
            status: "paid",
            currency: "usd",
          },
        },
        {
          $group: {
            _id: null,
            totalAmount: {
              $sum: "$amount",
            },
          },
        },
      ])
      .toArray();

    const totalTransactionAmount = transactionStats[0]?.totalAmount || 0;

    return res.status(200).json({
      success: true,
      overview: {
        totalUsers,
        totalVendors,
        totalCustomers,
        totalServices,
        pendingServices,
        totalTransactions,
        totalTransactionAmount,
      },
    });
  } catch (error) {
    console.error("Admin Overview Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to load admin overview",
    });
  }
});

// =====================================================
// Admin Transactions
// =====================================================

app.get("/admin/transactions", verifyAdmin, async (req, res) => {
  try {
    const { search = "", status = "", plan = "" } = req.query;

    const pipeline = [
      {
        $lookup: {
          from: "user",
          let: { vendorId: "$vendorId" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $eq: [{ $toString: "$_id" }, "$$vendorId"],
                },
              },
            },
            {
              $project: {
                name: 1,
                email: 1,
                image: 1,
                role: 1,
                subscriptionPlan: 1,
                subscriptionStatus: 1,
              },
            },
          ],
          as: "vendor",
        },
      },
      {
        $unwind: {
          path: "$vendor",
          preserveNullAndEmptyArrays: true,
        },
      },
    ];

    // Search Filter
    if (search.trim()) {
      const regex = new RegExp(
        search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );

      pipeline.push({
        $match: {
          $or: [
            { vendorEmail: regex },
            { vendorId: regex },
            { stripeSessionId: regex },
            { stripePaymentIntent: regex },
            { plan: regex },
            { status: regex },
            { "vendor.name": regex },
            { "vendor.email": regex },
          ],
        },
      });
    }

    // Status Filter
    if (status) {
      pipeline.push({
        $match: { status },
      });
    }

    // Plan Filter
    if (plan) {
      pipeline.push({
        $match: { plan },
      });
    }

    // Latest transactions first
    pipeline.push({
      $sort: { createdAt: -1 },
    });

    const transactions = await transactionsCollection
      .aggregate(pipeline)
      .toArray();

    const formattedTransactions = transactions.map((transaction) => ({
      id: transaction._id.toString(),

      vendorId: transaction.vendorId,

      vendorName: transaction.vendor?.name || "Unknown Vendor",

      vendorEmail:
        transaction.vendor?.email || transaction.vendorEmail || "Unknown Email",

      vendorImage: transaction.vendor?.image || null,

      vendorRole: transaction.vendor?.role || null,

      subscriptionPlan: transaction.vendor?.subscriptionPlan || null,

      subscriptionStatus: transaction.vendor?.subscriptionStatus || null,

      plan: transaction.plan,

      amount: transaction.amount,

      currency: transaction.currency,

      status: transaction.status,

      stripeSessionId: transaction.stripeSessionId,

      stripePaymentIntent: transaction.stripePaymentIntent || null,

      createdAt: transaction.createdAt,

      paidAt: transaction.paidAt || null,
    }));

    return res.status(200).json({
      success: true,
      total: formattedTransactions.length,
      data: formattedTransactions,
    });
  } catch (error) {
    console.error("Admin Transactions Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transactions",
    });
  }
});

/* =================================================
   END ADMIN ROUTES
================================================= */

// ?===============================================
// STRIPE checkout
// ?===============================================
// Create Stripe Checkout Session

app.post("/payments/create-checkout-session", async (req, res) => {
  try {
    // 1. Verify internal request
    const secret = req.headers["x-internal-secret"];
    const userId = req.headers["x-user-id"];

    if (
      !process.env.INTERNAL_API_SECRET ||
      secret !== process.env.INTERNAL_API_SECRET
    ) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized request",
      });
    }

    // 2. Validate user ID
    if (!userId || !ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID",
      });
    }

    // 3. Find vendor
    const vendor = await usersCollection.findOne({
      _id: new ObjectId(userId),
    });

    if (!vendor || vendor.accountType !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Vendor not found",
      });
    }

    // 4. Check blocked status
    if (vendor.isBlocked === true || vendor.banned === true) {
      return res.status(403).json({
        success: false,
        message: "Your account is blocked",
      });
    }

    // 5. Check existing Premium
    if (
      vendor.subscriptionPlan === "premium" &&
      vendor.subscriptionStatus === "active"
    ) {
      return res.status(400).json({
        success: false,
        message: "You already have Premium access",
      });
    }

    // 6. Count vendor services
    // Supports both string and ObjectId vendorId
    const totalServices = await servicesCollection.countDocuments({
      vendorId: {
        $in: [userId, new ObjectId(userId)],
      },
    });

    if (totalServices < 3) {
      return res.status(403).json({
        success: false,
        message: "You can add 3 free services first",
      });
    }

    // 7. Validate CLIENT_URL
    const clientUrl = process.env.CLIENT_URL?.trim().replace(/\/+$/, "");

    if (!clientUrl) {
      throw new Error("CLIENT_URL is missing in backend .env");
    }

    let parsedClientUrl;

    try {
      parsedClientUrl = new URL(clientUrl);
    } catch {
      throw new Error(
        `Invalid CLIENT_URL: ${clientUrl}. Please include http:// or https://`,
      );
    }

    if (
      parsedClientUrl.protocol !== "http:" &&
      parsedClientUrl.protocol !== "https:"
    ) {
      throw new Error("CLIENT_URL must use HTTP or HTTPS");
    }

    // 8. Create Stripe Checkout Session
    const checkoutSession = await stripe.checkout.sessions.create({
      mode: "payment",

      customer_email: vendor.email,

      client_reference_id: userId,

      metadata: {
        userId: userId.toString(),
        plan: "premium",
      },

      line_items: [
        {
          price_data: {
            currency: "usd",

            product_data: {
              name: "Wedding Plan Premium Membership",
              description: "Unlimited additional service listings",
            },

            unit_amount: 19900,
          },

          quantity: 1,
        },
      ],

      success_url: `${clientUrl}/vendor/payment/success?session_id={CHECKOUT_SESSION_ID}`,

      cancel_url: `${clientUrl}/vendor/upgrade`,
    });
    console.log("CHECKOUT SESSION CREATED:", {
      sessionId: checkoutSession.id,
      userId: checkoutSession.metadata?.userId,
      plan: checkoutSession.metadata?.plan,
      clientReferenceId: checkoutSession.client_reference_id,
      amount: checkoutSession.amount_total,
      currency: checkoutSession.currency,
    });

    // 9. Save pending transaction
    await transactionsCollection.updateOne(
      {
        stripeSessionId: checkoutSession.id,
      },
      {
        $setOnInsert: {
          vendorId: userId,
          vendorEmail: vendor.email,
          plan: "premium",
          amount: 199,
          currency: "usd",
          stripeSessionId: checkoutSession.id,
          status: "pending",
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );

    // 10. Send Stripe URL
    return res.status(200).json({
      success: true,
      url: checkoutSession.url,
      sessionId: checkoutSession.id,
    });
  } catch (error) {
    console.error("========== STRIPE CHECKOUT ERROR ==========");
    console.error("Error Message:", error.message);
    console.error("Error Type:", error.type);
    console.error("Error Code:", error.code);
    console.error("Full Error:", error);
    console.error("============================================");

    return res.status(500).json({
      success: false,
      message: "Could not create checkout session",
      debug: error.message,
    });
  }
});

// ?=====================================================

app.post("/stripe/verify-payment", verifyInternalRequest, async (req, res) => {
  try {
    const { sessionId } = req.body;

    const userId = req.headers["x-user-id"];

    if (!sessionId || !userId || !ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment information",
      });
    }

    // STEP 1: Retrieve Checkout Session from Stripe
    const checkoutSession = await stripe.checkout.sessions.retrieve(sessionId);

    // STEP 2: Verify Payment
    if (
      checkoutSession.mode !== "payment" ||
      checkoutSession.payment_status !== "paid" ||
      checkoutSession.amount_total !== 19900 ||
      checkoutSession.currency !== "usd" ||
      checkoutSession.metadata?.plan !== "premium" ||
      checkoutSession.metadata?.userId !== userId
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment verification failed",
      });
    }

    // STEP 3: Find Transaction
    const transaction = await transactionsCollection.findOne({
      stripeSessionId: sessionId,
      vendorId: userId,
      plan: "premium",
      amount: 199,
      currency: "usd",
    });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found",
      });
    }

    // STEP 4: Already Paid Check
    if (transaction.status === "paid") {
      return res.status(200).json({
        success: true,
        message: "Premium already activated",
      });
    }

    if (transaction.status !== "pending") {
      return res.status(409).json({
        success: false,
        message: "Transaction is already being processed",
      });
    }

    // STEP 5: Atomically Claim Transaction
    const claimResult = await transactionsCollection.updateOne(
      {
        _id: transaction._id,
        status: "pending",
      },
      {
        $set: {
          status: "processing",
          processingAt: new Date(),
        },
      },
    );

    if (claimResult.modifiedCount !== 1) {
      return res.status(409).json({
        success: false,
        message: "Transaction is already being processed",
      });
    }

    try {
      // STEP 6: Activate Vendor Premium
      const updateResult = await usersCollection.updateOne(
        {
          _id: new ObjectId(userId),
          accountType: "vendor",
        },
        {
          $set: {
            subscriptionPlan: "premium",
            subscriptionStatus: "active",
            premiumActivatedAt: new Date(),
            stripeCustomerId: checkoutSession.customer || null,
          },
        },
      );

      if (updateResult.matchedCount !== 1) {
        throw new Error("Vendor not found");
      }

      // STEP 7: Mark Transaction Paid
      const transactionUpdate = await transactionsCollection.updateOne(
        {
          _id: transaction._id,
          status: "processing",
        },
        {
          $set: {
            status: "paid",
            stripePaymentIntent: checkoutSession.payment_intent || null,
            paidAt: new Date(),
          },
          $unset: {
            processingAt: "",
          },
        },
      );

      if (transactionUpdate.modifiedCount !== 1) {
        throw new Error("Transaction update failed");
      }

      return res.status(200).json({
        success: true,
        message: "Premium activated successfully",
      });
    } catch (processingError) {
      console.error("Premium Activation Error:", processingError);

      await transactionsCollection.updateOne(
        {
          _id: transaction._id,
          status: "processing",
        },
        {
          $set: {
            status: "pending",
          },
          $unset: {
            processingAt: "",
          },
        },
      );

      throw processingError;
    }
  } catch (error) {
    console.error("Payment Verification Error:", error);

    return res.status(500).json({
      success: false,
      message: "Payment verification failed",
    });
  }
});

// ?=====================================================

// Notify the customer after a vendor accepts/rejects their booking
const emitBookingUpdated = async (bookingId) => {
  if (!io) return;
  const booking = await bookingsCollection.findOne({
    _id: new ObjectId(bookingId),
  });
  if (!booking) return;
  io.to("user:" + booking.userId).emit("booking:updated", {
    booking: {
      _id: String(booking._id),
      serviceName: booking.serviceName,
      status: booking.status,
    },
    customerId: booking.userId,
    vendorId: booking.vendorId,
  });
};

// =========================================
// CREATE BOOKING
// =========================================

app.post("/bookings", verifyInternalRequest, async (req, res) => {
  try {
    const { serviceId, eventDate } = req.body;

    const userId = req.headers["x-user-id"];
    const userEmail = req.headers["x-user-email"];

    // 1. Validate required information
    if (!serviceId || !eventDate || !userId || !userEmail) {
      return res.status(400).json({
        success: false,
        message: "Missing required booking information.",
      });
    }

    if (!ObjectId.isValid(serviceId) || !ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user or service ID.",
      });
    }

    // 2. Validate event date
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return res.status(400).json({
        success: false,
        message: "Invalid event date.",
      });
    }

    const parsedDate = new Date(`${eventDate}T00:00:00.000Z`);

    if (
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== eventDate
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid event date.",
      });
    }

    // 3. Find customer
    const user = await usersCollection.findOne({
      _id: new ObjectId(userId),
      email: userEmail,
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User account not found.",
      });
    }

    // Support both Better Auth role fields
    const accountRole = user.accountType || user.role;

    if (accountRole !== "user") {
      return res.status(403).json({
        success: false,
        message: "Only customers can book services.",
      });
    }

    // 4. Find approved service
    const service = await servicesCollection.findOne({
      _id: new ObjectId(serviceId),
      status: "approved",
      approvalStatus: "approved",
      isActive: true,
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found or unavailable.",
      });
    }

    // 5. Prevent booking own service
    if (service.vendorId?.toString() === userId.toString()) {
      return res.status(403).json({
        success: false,
        message: "You cannot book your own service.",
      });
    }

    // 6. Prevent duplicate service booking
    const existingBooking = await bookingsCollection.findOne({
      userId: userId.toString(),
      serviceId: service._id.toString(),
    });

    if (existingBooking) {
      return res.status(409).json({
        success: false,
        errorType: "DUPLICATE_SERVICE",
        message: "You have already booked this service.",
      });
    }

    // 7. Create booking
    const booking = {
      serviceId: service._id.toString(),

      serviceName: service.serviceName,
      serviceCategory: service.category,
      servicePrice: service.price,
      serviceImage: service.images?.[0] || "",
      eventLocation: service.location || "",

      vendorId: service.vendorId?.toString(),
      vendorName: service.vendorName,
      vendorEmail: service.vendorEmail,

      userId: userId.toString(),
      userName: user.name || userEmail,
      userEmail,

      eventDate: parsedDate,
      eventDateKey: eventDate,

      status: "pending",

      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await bookingsCollection.insertOne(booking);

    // Realtime notification to the vendor: new booking request
    if (io) {
      io.to("user:" + booking.vendorId).emit("booking:new", {
        booking: { ...booking, _id: String(result.insertedId) },
      });
    }

    return res.status(201).json({
      success: true,
      message: "Booking request submitted successfully!",
      bookingId: result.insertedId,
      booking: {
        ...booking,
        _id: result.insertedId,
      },
    });
  } catch (error) {
    console.error("========== BOOKING ERROR ==========");
    console.error(error);
    console.error("===================================");

    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        errorType: "DUPLICATE_SERVICE",
        message: "You have already booked this service.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Unable to process booking. Please try again.",
    });
  }
});

// ==============================================
// GET VENDOR BOOKINGS
// ==============================================

app.get("/vendor/bookings", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const accountType = req.headers["x-user-account-type"];

    console.log("========== VENDOR BOOKING DEBUG ==========");
    console.log("Vendor ID:", vendorId);
    console.log("Account Type:", accountType);
    console.log("==========================================");

    if (!vendorId || accountType !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Vendor access denied",
        vendorId,
        accountType,
      });
    }

    const { status = "all" } = req.query;

    const allowedStatuses = ["all", "pending", "accepted", "rejected"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid status",
      });
    }

    const query = { vendorId };

    if (status !== "all") {
      query.status = status;
    }

    const bookings = await bookingsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    const [pending, accepted, rejected] = await Promise.all([
      bookingsCollection.countDocuments({
        vendorId,
        status: "pending",
      }),
      bookingsCollection.countDocuments({
        vendorId,
        status: "accepted",
      }),
      bookingsCollection.countDocuments({
        vendorId,
        status: "rejected",
      }),
    ]);

    return res.status(200).json({
      success: true,
      bookings,
      counts: {
        pending,
        accepted,
        rejected,
      },
    });
  } catch (error) {
    console.error("Vendor Bookings Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch bookings",
    });
  }
});

// ==============================================
// VENDOR PROFILE
// ==============================================
const vendorProfileFields = [
  "name",
  "businessName",
  "phone",
  "location",
  "image",
];

const toVendorProfile = (user) => ({
  name: user.name || "",
  email: user.email || "",
  image: user.image || "",
  businessName: user.businessName || "",
  phone: user.phone || "",
  location: user.location || "",
});

app.get("/api/vendor/profile", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const accountType = req.headers["x-user-account-type"];

    if (!vendorId || !ObjectId.isValid(vendorId)) {
      return res.status(401).json({
        success: false,
        message: "Vendor authentication required",
      });
    }

    if (accountType !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can access this profile",
      });
    }

    const vendor = await usersCollection.findOne({
      _id: new ObjectId(vendorId),
    });

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    return res.status(200).json({
      success: true,
      profile: toVendorProfile(vendor),
    });
  } catch (error) {
    console.error("Get Vendor Profile Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch vendor profile",
    });
  }
});

app.patch("/api/vendor/profile", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const accountType = req.headers["x-user-account-type"];

    if (!vendorId || !ObjectId.isValid(vendorId)) {
      return res.status(401).json({
        success: false,
        message: "Vendor authentication required",
      });
    }

    if (accountType !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can update this profile",
      });
    }

    const updates = {};

    for (const field of vendorProfileFields) {
      if (field in req.body) {
        const value = req.body[field];

        if (typeof value !== "string") {
          return res.status(400).json({
            success: false,
            message: `Invalid ${field}`,
          });
        }

        updates[field] = value.trim();
      }
    }

    if ("name" in updates && !updates.name) {
      return res.status(400).json({
        success: false,
        message: "Name is required",
      });
    }

    if (updates.image && !/^https?:\/\//i.test(updates.image)) {
      return res.status(400).json({
        success: false,
        message: "Invalid profile image",
      });
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No profile fields to update",
      });
    }

    updates.updatedAt = new Date();

    const result = await usersCollection.updateOne(
      { _id: new ObjectId(vendorId) },
      { $set: updates },
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    const vendor = await usersCollection.findOne({
      _id: new ObjectId(vendorId),
    });

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      profile: toVendorProfile(vendor),
    });
  } catch (error) {
    console.error("Update Vendor Profile Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update vendor profile",
    });
  }
});

// ==============================================
// VENDOR DASHBOARD STATS
// ==============================================
app.get("/vendor/dashboard", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const accountType = req.headers["x-user-account-type"];

    if (!vendorId || !ObjectId.isValid(vendorId)) {
      return res.status(401).json({
        success: false,
        message: "Vendor authentication required",
      });
    }

    if (accountType !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can access this dashboard",
      });
    }

    const vendor = await usersCollection.findOne({
      _id: new ObjectId(vendorId),
    });

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    const [totalServices, activeServices, pendingBookings, acceptedBookings] =
      await Promise.all([
        servicesCollection.countDocuments({ vendorId }),
        servicesCollection.countDocuments({
          vendorId,
          approvalStatus: "approved",
          isActive: true,
        }),
        bookingsCollection.countDocuments({ vendorId, status: "pending" }),
        bookingsCollection.countDocuments({ vendorId, status: "accepted" }),
      ]);

    return res.status(200).json({
      success: true,
      data: {
        totalServices,
        activeServices,
        pendingBookings,
        acceptedBookings,
        subscriptionPlan: vendor.subscriptionPlan?.toLowerCase() || "free",
      },
    });
  } catch (error) {
    console.error("Vendor Dashboard Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to load vendor dashboard",
    });
  }
});

// ==============================================
// booking id
// ==============================================
app.patch("/bookings/:id/accept", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const vendorRole = req.headers["x-user-account-type"];

    if (vendorRole !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can accept bookings",
      });
    }

    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const result = await bookingsCollection.updateOne(
      {
        _id: new ObjectId(id),
        vendorId,
        status: "pending",
      },
      {
        $set: {
          status: "accepted",
          updatedAt: new Date(),
        },
      },
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Pending booking not found",
      });
    }

    await emitBookingUpdated(id);

    res.status(200).json({
      success: true,
      message: "Booking accepted successfully",
    });
  } catch (error) {
    console.error("Accept Booking Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to accept booking",
    });
  }
});
// ==============================================
// booking rejecte
// =============================================

app.patch("/bookings/:id/reject", verifyInternalRequest, async (req, res) => {
  try {
    const vendorId = req.headers["x-user-id"];
    const vendorRole = req.headers["x-user-account-type"];

    if (vendorRole !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can reject bookings",
      });
    }

    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const result = await bookingsCollection.updateOne(
      {
        _id: new ObjectId(id),
        vendorId,
        status: "pending",
      },
      {
        $set: {
          status: "rejected",
          updatedAt: new Date(),
        },
      },
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Pending booking not found",
      });
    }

    await emitBookingUpdated(id);

    res.status(200).json({
      success: true,
      message: "Booking rejected successfully",
    });
  } catch (error) {
    console.error("Reject Booking Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to reject booking",
    });
  }
});

// ==========================================
// my-bookings
// =========================================

app.get("/my-bookings", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    const userRole = req.headers["x-user-account-type"];

    // Authentication check
    if (!userId || userRole !== "user") {
      return res.status(403).json({
        success: false,
        message: "Only authenticated users can access their bookings",
      });
    }

    // Fetch bookings belonging to this user
    const bookings = await bookingsCollection
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      totalBookings: bookings.length,
      bookings,
    });
  } catch (error) {
    console.error("My Bookings Backend Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch bookings",
    });
  }
});

// ============================================
// user dashboard
// =============================================

app.get("/user/dashboard", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User authentication required",
      });
    }

    const bookingsCollection = db.collection("bookings");
    const favoritesCollection = db.collection("favorites");

    // Get all bookings of logged-in user
    const bookings = await bookingsCollection
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray();

    // Booking statistics
    const totalBookings = bookings.length;

    const pendingBookings = bookings.filter(
      (booking) => booking.status === "pending",
    ).length;

    const confirmedBookings = bookings.filter(
      (booking) => booking.status === "accepted",
    ).length;

    const rejectedBookings = bookings.filter(
      (booking) => booking.status === "rejected",
    ).length;

    const cancelledBookings = bookings.filter(
      (booking) => booking.status === "cancelled",
    ).length;

    // Favorite vendors count
    const totalFavorites = await favoritesCollection.countDocuments({
      userId,
    });

    // Recent bookings
    const recentBookings = bookings.slice(0, 5);

    // Upcoming accepted events
    const now = new Date();

    const upcomingEvent =
      bookings
        .filter((booking) => {
          return (
            booking.status === "accepted" && new Date(booking.eventDate) >= now
          );
        })
        .sort((a, b) => new Date(a.eventDate) - new Date(b.eventDate))[0] ||
      null;

    return res.status(200).json({
      success: true,

      stats: {
        totalBookings,
        pendingBookings,
        confirmedBookings,
        rejectedBookings,
        cancelledBookings,
        totalFavorites,
      },

      recentBookings,
      upcomingEvent,
    });
  } catch (error) {
    console.error("User dashboard error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to load dashboard data",
    });
  }
});

// ============================================
// Home services card
// ============================================

app.get("/services/approved", async (req, res) => {
  try {
    const { sort = "newest" } = req.query;

    const sortOptions = {
      newest: { createdAt: -1 },
      lowToHigh: { price: 1 },
      highToLow: { price: -1 },
    };

    const sortQuery = sortOptions[sort] || sortOptions.newest;

    const approvedServices = await servicesCollection
      .find({
        status: "approved",
        approvalStatus: "approved",
        isActive: true,
      })
      .sort(sortQuery)
      .limit(10)
      .toArray();

    res.status(200).json({
      success: true,
      totalServices: approvedServices.length,
      services: approvedServices,
    });
  } catch (error) {
    console.error("Approved Services Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch approved services",
    });
  }
});

// ================================================
// all services page
// =============================================

app.get("/services/all-approved", async (req, res) => {
  try {
    const { sort = "newest" } = req.query;

    const sortOptions = {
      newest: { createdAt: -1 },
      lowToHigh: { price: 1 },
      highToLow: { price: -1 },
    };

    const sortQuery = sortOptions[sort] || sortOptions.newest;

    // Fetch ALL approved and active services
    // No limit here

    const approvedServices = await servicesCollection
      .find({
        status: "approved",
        approvalStatus: "approved",
        isActive: true,
      })
      .sort(sortQuery)
      .toArray();

    res.status(200).json({
      success: true,
      totalServices: approvedServices.length,
      services: approvedServices,
    });
  } catch (error) {
    console.error("All Approved Services Error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch all approved services",
    });
  }
});

// Get Single Service by ID
app.get("/services/:id", verifyInternalRequest, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const service = await db
      .collection("services")
      .findOne({ _id: new ObjectId(id) });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    return res.status(200).json({
      success: true,
      service,
    });
  } catch (error) {
    console.error("Service Details Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch service",
    });
  }
});

// ============================================

// ============================================
// VENDOR TRANSACTION HISTORY
// ============================================

app.get(
  "/api/vendor/dashboard/subscription",
  verifyInternalRequest,
  async (req, res) => {
    try {
      const vendorId = req.headers["x-user-id"];

      if (!vendorId) {
        return res.status(401).json({
          success: false,
          message: "Vendor authentication required",
        });
      }

      const limit = Math.min(Math.max(Number(req.query.limit) || 3, 1), 10);

      // 1. Get vendor information from usersCollection
      const user = await usersCollection.findOne(
        { _id: new ObjectId(vendorId) },
        {
          projection: {
            password: 0,
          },
        },
      );

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "Vendor not found",
        });
      }

      // 2. Get latest successful payment to determine current plan
      const latestPayment = await transactionsCollection.findOne(
        {
          vendorId,
          status: "paid",
        },
        {
          sort: {
            paidAt: -1,
            createdAt: -1,
          },
        },
      );

      // 3. Get premium payment history
      const transactions = await transactionsCollection
        .find({
          vendorId,
          plan: "premium",
          status: "paid",
        })
        .sort({
          paidAt: -1,
          createdAt: -1,
        })
        .limit(limit)
        .project({
          vendorId: 0,
          vendorEmail: 0,
        })
        .toArray();

      // 4. Prepare subscription information
      const subscription = {
        plan: latestPayment?.plan?.toLowerCase() || "free",
        status: user.subscriptionStatus || "inactive",
        expiryDate: user.subscriptionExpiry || null,
        expiresAt: user.subscriptionExpiry || null,
      };

      const plans = [
        {
          name: "Free",
          price: 0,
          features: [
            "Up to 3 service listings",
            "Appear in customer search",
            "Receive booking requests",
          ],
        },
        {
          name: "Premium",
          price: 199,
          features: [
            "Unlimited service publishing",
            "Showcase all your wedding services",
            "Reach more potential customers",
            "Lifetime premium membership",
            "No monthly or yearly subscription",
          ],
        },
      ];

      return res.status(200).json({
        success: true,
        subscription,
        plans,
        totalTransactions: transactions.length,
        transactions,
      });
    } catch (error) {
      console.error("Vendor Subscription Error:", error);

      return res.status(500).json({
        success: false,
        message: "Failed to load subscription",
      });
    }
  },
);

// =============================================
// MESSAGING (free user <-> vendor chat + realtime)
// =============================================
const getUserByIdForChat = async (id) => {
  if (!id || !ObjectId.isValid(id)) return null;
  return usersCollection.findOne({ _id: new ObjectId(id) });
};

const resolveChatPair = async (requesterId, otherId) => {
  const [requester, other] = await Promise.all([
    getUserByIdForChat(requesterId),
    getUserByIdForChat(otherId),
  ]);
  if (!requester || !other) return null;
  const requesterType = requester.accountType || requester.role;
  const otherType = other.accountType || other.role;
  if (requesterType === "user" && otherType === "vendor") {
    return { customerId: String(requesterId), vendorId: String(otherId) };
  }
  if (requesterType === "vendor" && otherType === "user") {
    return { customerId: String(otherId), vendorId: String(requesterId) };
  }
  return null;
};

const findOrCreateChatConversation = async (customerId, vendorId, serviceId) => {
  let conversation = await conversationsCollection.findOne({ customerId, vendorId });
  if (conversation) return { conversation, created: false };
  const now = new Date();
  const doc = {
    customerId,
    vendorId,
    participants: [customerId, vendorId],
    startedFromServiceId:
      serviceId && ObjectId.isValid(serviceId) ? String(serviceId) : null,
    lastMessagePreview: "",
    lastMessageAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const result = await conversationsCollection.insertOne(doc);
  return { conversation: { ...doc, _id: result.insertedId }, created: true };
};

const formatChatMessage = (doc) => ({
  _id: String(doc._id),
  id: String(doc._id),
  conversationId: doc.conversationId,
  senderId: doc.senderId,
  receiverId: doc.receiverId,
  senderAccountType: doc.senderAccountType,
  body: doc.body,
  isRead: doc.isRead,
  createdAt: doc.createdAt,
});

const toChatConversation = async (conv, viewerId) => {
  const otherId =
    conv.customerId === viewerId ? conv.vendorId : conv.customerId;
  const other = await getUserByIdForChat(otherId);
  const unreadCount = await messagesCollection.countDocuments({
    conversationId: String(conv._id),
    receiverId: viewerId,
    isRead: false,
  });
  return {
    _id: String(conv._id),
    id: String(conv._id),
    customerId: conv.customerId,
    vendorId: conv.vendorId,
    otherUser: {
      id: String(otherId),
      name: other?.name || "User",
      image: other?.image || "",
      accountType: otherId === conv.vendorId ? "vendor" : "user",
    },
    startedFromServiceId: conv.startedFromServiceId || null,
    lastMessagePreview: conv.lastMessagePreview || "",
    lastMessageAt: conv.lastMessageAt || conv.createdAt,
    unreadCount,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  };
};

const saveChatMessage = async (conversation, senderId, body) => {
  const receiverId =
    senderId === conversation.customerId
      ? conversation.vendorId
      : conversation.customerId;
  const doc = {
    conversationId: String(conversation._id),
    customerId: conversation.customerId,
    vendorId: conversation.vendorId,
    senderId: String(senderId),
    receiverId: String(receiverId),
    senderAccountType: senderId === conversation.customerId ? "user" : "vendor",
    body,
    isRead: false,
    createdAt: new Date(),
  };
  const result = await messagesCollection.insertOne(doc);
  const preview = body.length > 80 ? body.slice(0, 80) + "..." : body;
  await conversationsCollection.updateOne(
    { _id: conversation._id },
    {
      $set: {
        lastMessagePreview: preview,
        lastMessageAt: doc.createdAt,
        updatedAt: doc.createdAt,
      },
    },
  );
  return formatChatMessage({ ...doc, _id: result.insertedId });
};

const emitChatMessage = (message, clientTempId) => {
  if (!io) return;
  const payload = {
    message: { ...message, clientTempId: clientTempId || null },
    conversationId: message.conversationId,
  };
  io.to("user:" + message.senderId).emit("message:new", payload);
  io.to("user:" + message.receiverId).emit("message:new", payload);
  io.to("user:" + message.senderId).emit("conversation:updated", {
    conversationId: message.conversationId,
  });
  io.to("user:" + message.receiverId).emit("conversation:updated", {
    conversationId: message.conversationId,
  });
};

const verifySocketTicket = (ticket) => {
  try {
    if (!ticket || typeof ticket !== "string" || !process.env.INTERNAL_API_SECRET) return null;
    const parts = ticket.split(".");
    if (parts.length !== 2) return null;
    const [data, signature] = parts;
    const expected = createHmac("sha256", process.env.INTERNAL_API_SECRET)
      .update(data)
      .digest("base64url");
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!payload.userId || !payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
};

const getChatConversationForUser = async (conversationId, userId) => {
  if (!conversationId || !ObjectId.isValid(conversationId)) return null;
  const conv = await conversationsCollection.findOne({
    _id: new ObjectId(conversationId),
  });
  if (!conv) return null;
  if (conv.customerId !== String(userId) && conv.vendorId !== String(userId)) {
    return "forbidden";
  }
  return conv;
};

const validateChatBody = (body) => {
  if (typeof body !== "string") return null;
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  return trimmed;
};

app.post("/conversations", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    const receiverId = req.body?.receiverId;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    if (!receiverId || !ObjectId.isValid(receiverId)) {
      return res.status(400).json({ success: false, message: "Invalid receiver" });
    }
    if (String(receiverId) === String(userId)) {
      return res.status(400).json({ success: false, message: "You cannot message yourself" });
    }

    const pair = await resolveChatPair(String(userId), String(receiverId));
    if (!pair) {
      return res.status(400).json({
        success: false,
        message: "Messaging is only available between a customer and a vendor",
      });
    }

    const { conversation, created } = await findOrCreateChatConversation(
      pair.customerId,
      pair.vendorId,
      req.body?.serviceId,
    );
    const data = await toChatConversation(conversation, String(userId));

    return res.status(created ? 201 : 200).json({
      success: true,
      created,
      conversation: data,
    });
  } catch (error) {
    console.error("Create Conversation Error:", error);
    return res.status(500).json({ success: false, message: "Failed to open conversation" });
  }
});

app.get("/conversations", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    const conversations = await conversationsCollection
      .find({
        $or: [{ customerId: String(userId) }, { vendorId: String(userId) }],
      })
      .sort({ updatedAt: -1 })
      .toArray();

    const data = await Promise.all(
      conversations.map((conv) => toChatConversation(conv, String(userId))),
    );

    return res.status(200).json({ success: true, conversations: data });
  } catch (error) {
    console.error("List Conversations Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load conversations" });
  }
});

app.get("/conversations/:id/messages", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    const conv = await getChatConversationForUser(req.params.id, userId);
    if (!conv) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    if (conv === "forbidden") {
      return res.status(403).json({ success: false, message: "Not a participant of this conversation" });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const query = { conversationId: String(conv._id) };
    if (req.query.before) {
      const before = new Date(req.query.before);
      if (!Number.isNaN(before.getTime())) query.createdAt = { $lt: before };
    }

    const docs = await messagesCollection
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    const unreadCount = await messagesCollection.countDocuments({
      conversationId: String(conv._id),
      receiverId: String(userId),
      isRead: false,
    });

    return res.status(200).json({
      success: true,
      messages: docs.reverse().map(formatChatMessage),
      unreadCount,
    });
  } catch (error) {
    console.error("List Messages Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load messages" });
  }
});

app.post("/conversations/:id/messages", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    const conv = await getChatConversationForUser(req.params.id, userId);
    if (!conv) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    if (conv === "forbidden") {
      return res.status(403).json({ success: false, message: "Not a participant of this conversation" });
    }

    const body = validateChatBody(req.body?.body);
    if (!body) {
      return res.status(400).json({
        success: false,
        message: "Message must be between 1 and 1000 characters",
      });
    }

    const message = await saveChatMessage(conv, String(userId), body);
    emitChatMessage(message, null);

    return res.status(201).json({ success: true, message });
  } catch (error) {
    console.error("Send Message Error:", error);
    return res.status(500).json({ success: false, message: "Failed to send message" });
  }
});

app.patch("/conversations/:id/messages/read", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    const conv = await getChatConversationForUser(req.params.id, userId);
    if (!conv) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    if (conv === "forbidden") {
      return res.status(403).json({ success: false, message: "Not a participant of this conversation" });
    }

    const result = await messagesCollection.updateMany(
      {
        conversationId: String(conv._id),
        receiverId: String(userId),
        isRead: false,
      },
      { $set: { isRead: true, readAt: new Date() } },
    );

    if (io) {
      const otherId =
        String(userId) === conv.customerId ? conv.vendorId : conv.customerId;
      io.to("user:" + otherId).emit("message:read", {
        conversationId: String(conv._id),
        readerId: String(userId),
      });
    }

    return res.status(200).json({
      success: true,
      modifiedCount: result.modifiedCount,
    });
  } catch (error) {
    console.error("Mark Messages Read Error:", error);
    return res.status(500).json({ success: false, message: "Failed to mark messages as read" });
  }
});

app.get("/messages/unread-count", verifyInternalRequest, async (req, res) => {
  try {
    const userId = req.headers["x-user-id"];
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    const unreadCount = await messagesCollection.countDocuments({
      receiverId: String(userId),
      isRead: false,
    });
    return res.status(200).json({ success: true, unreadCount });
  } catch (error) {
    console.error("Unread Count Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load unread count" });
  }
});

// =============================================
// 9. HOME ROUTE
// =============================================

// Backend Server সচল আছে কিনা পরীক্ষা
app.get("/", (req, res) => {
  res.send("Hello World!");
});

// =============================================
// 10. GLOBAL ERROR HANDLER
// =============================================

// Multer এবং অন্যান্য Middleware-এর Error Handle
app.use((error, req, res, next) => {
  console.error("GLOBAL ERROR:", error);

  // Multer Error Handle
  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }

  // অন্য Middleware Error
  return res.status(400).json({
    success: false,
    message: error.message || "Something went wrong",
  });
});

// =============================================
// SOCKET.IO REALTIME CHAT SERVER
// =============================================
const httpServer = createServer(app);

io = new Server(httpServer, {
  cors: {
    origin: process.env.CLIENT_URL
      ? process.env.CLIENT_URL.replace(/\/+$/, "")
      : "*",
    methods: ["GET", "POST"],
  },
});

io.use((socket, next) => {
  const payload = verifySocketTicket(socket.handshake.auth?.ticket);
  if (!payload) return next(new Error("Unauthorized"));
  socket.userId = String(payload.userId);
  socket.accountType = payload.accountType;
  next();
});

io.on("connection", (socket) => {
  socket.join("user:" + socket.userId);

  socket.on("message:send", async (payload) => {
    const { conversationId, receiverId, body, clientTempId } = payload || {};
    try {
      const text = validateChatBody(body);
      if (!text) {
        socket.emit("message:error", {
          clientTempId: clientTempId || null,
          message: "Message must be between 1 and 1000 characters",
        });
        return;
      }

      let conversation = null;

      if (conversationId && ObjectId.isValid(conversationId)) {
        const found = await getChatConversationForUser(conversationId, socket.userId);
        if (found === "forbidden") {
          socket.emit("message:error", {
            clientTempId: clientTempId || null,
            message: "Not a participant of this conversation",
          });
          return;
        }
        conversation = found;
      }

      if (!conversation) {
        if (!receiverId || !ObjectId.isValid(receiverId)) {
          socket.emit("message:error", {
            clientTempId: clientTempId || null,
            message: "Invalid receiver",
          });
          return;
        }
        const pair = await resolveChatPair(socket.userId, String(receiverId));
        if (!pair) {
          socket.emit("message:error", {
            clientTempId: clientTempId || null,
            message: "Messaging is only available between a customer and a vendor",
          });
          return;
        }
        conversation = (
          await findOrCreateChatConversation(pair.customerId, pair.vendorId, null)
        ).conversation;
      }

      const message = await saveChatMessage(conversation, socket.userId, text);
      emitChatMessage(message, clientTempId || null);
    } catch (error) {
      console.error("Socket Send Message Error:", error);
      socket.emit("message:error", {
        clientTempId: clientTempId || null,
        message: "Failed to send message",
      });
    }
  });

  socket.on("message:read", async (payload) => {
    try {
      const conv = await getChatConversationForUser(
        payload?.conversationId,
        socket.userId,
      );
      if (!conv || conv === "forbidden") return;

      await messagesCollection.updateMany(
        {
          conversationId: String(conv._id),
          receiverId: socket.userId,
          isRead: false,
        },
        { $set: { isRead: true, readAt: new Date() } },
      );

      const otherId =
        socket.userId === conv.customerId ? conv.vendorId : conv.customerId;
      io.to("user:" + otherId).emit("message:read", {
        conversationId: String(conv._id),
        readerId: socket.userId,
      });
    } catch (error) {
      console.error("Socket Mark Read Error:", error);
    }
  });

  socket.on("disconnect", () => {});
});


// =============================================
// 11. CONNECT DATABASE AND START SERVER
// =============================================

// MongoDB Connection সফল হওয়ার পর Express Server চালু
// এখানে startServer() ব্যবহার করা হচ্ছে না

client
  .connect()
  .then(() => {
    console.log("Successfully connected to MongoDB!");

    httpServer.listen(port, () => {
      console.log(`Server listening on port ${port}`);
    });
  })
  .catch((error) => {
    console.error("MongoDB connection failed:", error);
  });

export default app;
