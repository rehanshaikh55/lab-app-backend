import mongoose from "mongoose";
import LedgerEntry from "../models/ledgerEntry.js";
import Statement from "../models/statement.js";

// The ledger's unique {booking, type} index is what stops a lab being billed twice for one
// booking. Mongoose's autoIndex fails silently, so build it explicitly and refuse to start
// without it.
const ensureCriticalIndexes = async () => {
  try {
    await LedgerEntry.createIndexes();
  } catch (err) {
    throw new Error(`Failed to build LedgerEntry indexes; refusing to start: ${err.message}`, { cause: err });
  }
  // Statement's unique {lab, periodStart} index is what stops a week being billed twice.
  try {
    await Statement.createIndexes();
  } catch (err) {
    throw new Error(`Failed to build Statement indexes; refusing to start: ${err.message}`, { cause: err });
  }
};

let cached = global.__mongooseConn;
if (!cached) cached = global.__mongooseConn = { conn: null, promise: null };

export const connectDB = async (uri) => {
  if (cached.conn) return cached.conn;
  if (!uri) throw new Error("MONGO_URI is not set");
  if (!cached.promise) {
    cached.promise = mongoose
      .connect(uri, { bufferCommands: false })
      .then(async (m) => {
        console.log("database connected ✅");
        await ensureCriticalIndexes();
        return m;
      })
      .catch((err) => {
        cached.promise = null;
        throw err;
      });
  }
  cached.conn = await cached.promise;
  return cached.conn;
};
