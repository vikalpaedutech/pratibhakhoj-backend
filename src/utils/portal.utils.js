import crypto from "crypto";

export const generateSlipId = (name, srn) => {
  const letters = String(name || "").replace(/[^a-zA-Z]/g, "").slice(0, 2).toUpperCase().padEnd(2, "0");
  const digits = String(srn || "").replace(/\\D/g, "").slice(-4).padStart(4, "0");
  const milliseconds = String(Date.now()).slice(-4).padStart(4, "0");
  return `${letters}-${digits}-${milliseconds}`;
};

export const hashOtp = (otp) => crypto.createHash("sha256").update(String(otp)).digest("hex");
