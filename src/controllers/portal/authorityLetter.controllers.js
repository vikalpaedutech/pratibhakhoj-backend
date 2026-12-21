import fs from "fs/promises";
import path from "path";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { db } from "../../db/index.js";
import { asyncHandler } from "../../utils/async-handler.js";

const TEMPLATE_PATH = path.join(process.cwd(), "public", "template", "AuthorityLetterMB.pdf");
const TOKEN_PURPOSE = "mb-authority-letter-download";
const attemptsByIp = new Map();

const normalizeContact = (value) => String(value ?? "").replace(/\D/g, "").slice(-10);
const getRateLimit = (ip) => {
  const now = Date.now();
  const current = attemptsByIp.get(ip);
  if (!current || now - current.startedAt > 15 * 60 * 1000) {
    const fresh = { startedAt: now, count: 0 };
    attemptsByIp.set(ip, fresh);
    return fresh;
  }
  return current;
};

const formatExamDate = (value) => {
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (!match) return raw;
  const [, day, month, year] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(date.getTime())) return raw;
  return `${Number(day)} ${date.toLocaleString("en-IN", { month: "long" })} ${year}`;
};

const wrapText = (text, font, size, maxWidth) => {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth || !line) line = candidate;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
};

const drawWrapped = (page, text, { x, top, width, font, size, lineHeight = size + 3, color = rgb(0.12, 0.12, 0.12) }) => {
  const lines = wrapText(text, font, size, width);
  lines.forEach((line, index) => {
    page.drawText(line, { x, y: page.getHeight() - top - size - index * lineHeight, size, font, color, maxWidth: width });
  });
  return top + lines.length * lineHeight;
};

const drawField = (page, label, value, top, fonts, options = {}) => {
  const x = 64;
  const width = 484;
  const size = 10.5;
  const labelWidth = fonts.bold.widthOfTextAtSize(label, size) + 5;
  page.drawText(label, {
    x,
    y: page.getHeight() - top - size,
    size,
    font: fonts.bold,
    color: rgb(0.12, 0.12, 0.12),
  });
  const lines = wrapText(value || "", fonts.regular, size, width - labelWidth);
  lines.forEach((line, index) => {
    page.drawText(line, {
      x: x + labelWidth,
      y: page.getHeight() - top - size - index * 13,
      size,
      font: fonts.regular,
      color: rgb(0.12, 0.12, 0.12),
      maxWidth: width - labelWidth,
    });
  });
  return top + Math.max(18, lines.length * 13 + 4);
};

const buildAuthorityLetter = async (record) => {
  const templateBytes = await fs.readFile(TEMPLATE_PATH);
  const pdf = await PDFDocument.load(templateBytes);
  const page = pdf.getPages()[0];
  const fonts = {
    regular: await pdf.embedFont(StandardFonts.TimesRoman),
    bold: await pdf.embedFont(StandardFonts.TimesRomanBold),
  };
  const ink = rgb(0.12, 0.12, 0.12);
  const x = 64;
  const width = 484;
  let top = 214;

  page.drawText("To Whomsoever It May Concern", {
    x, y: page.getHeight() - top - 11, size: 11, font: fonts.bold, color: ink,
  });
  top = 254;
  top = drawWrapped(
    page,
    "Subject: Authorization for Examination Duty – Mission Buniyaad Level 1 Examination (Session 2027–29)",
    { x, top, width, font: fonts.bold, size: 10.8, lineHeight: 14, color: ink },
  ) + 8;

  const certificationLine1 = "This is to certify that the person named below has been deputed to perform";
  const certificationLine2Prefix = "examination-related duties for the ";
  const certificationEmphasis = "Mission Buniyaad Level 1 Examination (2027–29).";
  const certificationSize = 10.2;
  page.drawText(certificationLine1, {
    x, y: page.getHeight() - top - certificationSize, size: certificationSize,
    font: fonts.regular, color: ink,
  });
  const secondLineY = page.getHeight() - top - certificationSize - 14;
  page.drawText(certificationLine2Prefix, {
    x, y: secondLineY, size: certificationSize, font: fonts.regular, color: ink,
  });
  page.drawText(certificationEmphasis, {
    x: x + fonts.regular.widthOfTextAtSize(certificationLine2Prefix, certificationSize),
    y: secondLineY, size: certificationSize, font: fonts.bold, color: ink,
  });
  top += 28 + 15;

  const fields = [
    ["Name:", record.name],
    ["Father Name:", record.father],
    ["Aadhar Card Number:", record.aadhar],
    ["Designation:", record.designation],
    ["Examination Centre:", record.examCenter],
    ["District:", record.district],
    ["Examination Date:", formatExamDate(record.examDate)],
  ];
  for (const [label, value] of fields) top = drawField(page, label, String(value ?? "").trim(), top, fonts);
  top += 5;

  const paragraphs = [
    "The above-named individual is authorized to visit the assigned examination centre and perform examination-related duties, including monitoring, coordination and providing necessary support to ensure the smooth and fair conduct of the Mission Buniyaad Level 1 Examination.",
    "The individual shall coordinate with the concerned examination authorities and follow all examination-related instructions and guidelines during the assigned duty period.",
    "This letter serves as official authorization for performing the above-mentioned examination duties and as the holder's identity card for the period stated above.",
  ];
  for (const paragraph of paragraphs) {
    top = drawWrapped(page, paragraph, {
      x, top, width, font: fonts.regular, size: 10.1, lineHeight: 15, color: ink,
    }) + 5;
  }

  return pdf.save();
};

export const lookupAuthorityLetter = asyncHandler(async (req, res) => {
  const contact1 = normalizeContact(req.body?.contact1);
  if (contact1.length !== 10) {
    return res.status(400).json({ success: false, message: "Please enter a valid 10-digit contact number." });
  }

  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const limiter = getRateLimit(ip);
  limiter.count += 1;
  if (limiter.count > 10) {
    return res.status(429).json({ success: false, message: "Too many attempts. Please try again after 15 minutes." });
  }

  const record = await db.collection("authorityletters").findOne({ contact1 });
  if (!record) {
    return res.status(404).json({ success: false, message: "No authority letter was found for this contact number." });
  }
  if (!process.env.ACCESS_TOKEN_SECRET) {
    throw new Error("ACCESS_TOKEN_SECRET is not configured");
  }

  const downloadToken = jwt.sign(
    { purpose: TOKEN_PURPOSE, recordId: String(record._id) },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "10m" },
  );
  res.set("Cache-Control", "no-store");
  return res.json({ success: true, data: { downloadToken } });
});

export const downloadAuthorityLetter = asyncHandler(async (req, res) => {
  const token = String(req.body?.downloadToken || "");
  if (!token) return res.status(400).json({ success: false, message: "Please verify your contact number first." });

  let payload;
  try {
    payload = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET);
  } catch {
    return res.status(401).json({ success: false, message: "Verification expired. Please enter your contact number again." });
  }
  if (payload?.purpose !== TOKEN_PURPOSE || !payload?.recordId) {
    return res.status(401).json({ success: false, message: "Invalid authority letter verification." });
  }

  if (!mongoose.Types.ObjectId.isValid(payload.recordId)) {
    return res.status(401).json({ success: false, message: "Invalid authority letter verification." });
  }
  const record = await db.collection("authorityletters").findOne({ _id: new mongoose.Types.ObjectId(payload.recordId) });
  if (!record) return res.status(404).json({ success: false, message: "Authority letter record was not found." });

  const bytes = await buildAuthorityLetter(record);
  const safeName = String(record.name || "Authority-Letter").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "");
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="Authority-Letter-${safeName || "MB"}.pdf"`,
    "Content-Length": String(bytes.length),
    "Cache-Control": "no-store",
  });
  return res.status(200).send(Buffer.from(bytes));
});
