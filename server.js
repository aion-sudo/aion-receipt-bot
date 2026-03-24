const express = require("express");
const multer = require("multer");
const fetch = require("node-fetch");
const twilio = require("twilio");
const { google } = require("googleapis");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const upload = multer();

// ── Config from environment variables ──────────────────────────
const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  ANTHROPIC_API_KEY,
  GOOGLE_SHEET_ID,
  GOOGLE_SERVICE_ACCOUNT_EMAIL,
  GOOGLE_PRIVATE_KEY,
} = process.env;

const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// ── Google Sheets auth ──────────────────────────────────────────
async function getSheetsClient() {
  const auth = new google.auth.JWT(
    GOOGLE_SERVICE_ACCOUNT_EMAIL,
    null,
    GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    ["https://www.googleapis.com/auth/spreadsheets"]
  );
  return google.sheets({ version: "v4", auth });
}

// ── Append expense row to Google Sheet ─────────────────────────
async function logToSheet(expense) {
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: "Transactions!A:I",
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [[
        expense.date,
        "Receipt",
        "Expense",
        `${expense.vendor}${expense.notes ? " — " + expense.notes : ""}`,
        expense.category,
        `-${expense.amount}`,
        "0",
        expense.notes,
        new Date().toLocaleString("en-US", { month: "short", year: "numeric" }),
      ]],
    },
  });
}

// ── Download image from Twilio URL ─────────────────────────────
async function fetchImageAsBase64(mediaUrl) {
  const response = await fetch(mediaUrl, {
    headers: {
      Authorization:
        "Basic " +
        Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64"),
    },
  });
  const buffer = await response.buffer();
  return buffer.toString("base64");
}

// ── Call Claude to read the receipt ────────────────────────────
async function scanReceiptWithAI(imageBase64) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 500,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: imageBase64 },
            },
            {
              type: "text",
              text: `Extract expense info from this receipt. Respond ONLY with valid JSON, no markdown:
{"date":"YYYY-MM-DD","vendor":"store name","amount":0.00,"category":"Packaging|Shipping|Advertising|Inventory|Software|Platform Fees|Office Supplies|Other","notes":"brief description"}
Today: ${new Date().toISOString().split("T")[0]}`,
            },
          ],
        },
      ],
    }),
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Claude API error");
  const text = data.content[0].text.replace(/```json|```/g, "").trim();
  return JSON.parse(text);
}

// ── Send WhatsApp reply via Twilio ──────────────────────────────
async function sendReply(to, from, message) {
  await twilioClient.messages.create({ from, to, body: message });
}

// ── Main webhook endpoint ───────────────────────────────────────
app.post("/webhook", async (req, res) => {
  // Acknowledge Twilio immediately
  res.set("Content-Type", "text/xml");
  res.send("<Response></Response>");

  const from = req.body.From;
  const to = req.body.To;
  const numMedia = parseInt(req.body.NumMedia || "0");
  const mediaUrl = req.body.MediaUrl0;
  const incomingText = (req.body.Body || "").trim().toLowerCase();

  try {
    // ── No image sent ──
    if (numMedia === 0) {
      if (incomingText === "help") {
        await sendReply(from, to,
          `*AiON Receipt Bot* 🧾\n\nSend me a photo of any business receipt and I'll log it automatically.\n\n*Commands:*\n• Photo → logs expense\n• "help" → shows this message`
        );
      } else {
        await sendReply(from, to,
          `Hey! Send me a photo of a receipt and I'll log it to your expense sheet. 📸`
        );
      }
      return;
    }

    // ── Image received — process it ──
    await sendReply(from, to, "📸 Got it! Reading your receipt...");

    const imageBase64 = await fetchImageAsBase64(mediaUrl);
    const expense = await scanReceiptWithAI(imageBase64);
    await logToSheet(expense);

    const confirmMsg =
      `✅ *Expense logged!*\n\n` +
      `🏪 *Vendor:* ${expense.vendor}\n` +
      `💰 *Amount:* $${parseFloat(expense.amount).toFixed(2)}\n` +
      `📁 *Category:* ${expense.category}\n` +
      `📅 *Date:* ${expense.date}\n` +
      `${expense.notes ? `📝 *Notes:* ${expense.notes}\n` : ""}` +
      `\n_Added to your AiON expense sheet._`;

    await sendReply(from, to, confirmMsg);

  } catch (err) {
    console.error("Error:", err.message);
    await sendReply(from, to,
      `⚠️ Something went wrong reading that receipt. Please try again with a clearer photo.`
    );
  }
});

// ── Health check ────────────────────────────────────────────────
app.get("/", (req, res) => res.send("AiON Receipt Bot is running ✅"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
