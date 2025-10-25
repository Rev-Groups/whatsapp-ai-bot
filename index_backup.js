// index.js
require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');
const twilio = require('twilio');

const PORT = process.env.PORT || 3000;
const app = express();
app.use(bodyParser.urlencoded({ extended: false })); // Twilio sends form-encoded
app.use(bodyParser.json());

// Twilio client
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM; // e.g. "whatsapp:+1415...."

// Simple storage: if MONGO_URI set, use MongoDB; otherwise use in-memory array
let Messages = []; // in-memory fallback

// Optional MongoDB setup
let useMongo = false;
if (process.env.MONGO_URI) {
  useMongo = true;
  const mongoose = require('mongoose');
  mongoose.connect(process.env.MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true })
    .then(() => console.log('✅ Connected to MongoDB'))
    .catch(err => {
      console.error('MongoDB connection error, falling back to in-memory:', err.message);
      useMongo = false;
    });

  const msgSchema = new mongoose.Schema({
    from: String,
    to: String,
    body: String,
    direction: String, // inbound / outbound
    replyTo: String, // message id if applicable
    createdAt: { type: Date, default: Date.now },
    meta: Object
  });
  const MsgModel = mongoose.model('Message', msgSchema);

  // wrap persistence functions
  Messages = {
    async save(msg) {
      const m = new MsgModel(msg);
      return m.save();
    },
    async list(limit = 50) {
      return MsgModel.find().sort({ createdAt: -1 }).limit(limit).lean();
    }
  };
} else {
  // in-memory implementation
  Messages = {
    data: [],
    async save(msg) {
      const record = { ...msg, _id: (Date.now() + Math.random()).toString() };
      this.data.push(record);
      return record;
    },
    async list(limit = 50) {
      return this.data.slice(-limit).reverse();
    }
  };
}

// Basic health endpoint
app.get('/', (req, res) => {
  res.send('WhatsApp ChatGPT demo running. POST /webhook for Twilio messages.');
});

// Endpoint to view recent messages (simple)
app.get('/api/messages', async (req, res) => {
  try {
    const list = await Messages.list(100);
    res.json({ ok: true, messages: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Twilio will POST incoming WhatsApp messages (form-encoded).
 * We respond 200 quickly after scheduling work.
 */
app.post('/webhook', async (req, res) => {
  try {
    // Twilio sends fields like From, Body, To
    const from = req.body.From; // e.g. "whatsapp:+91..."
    const to = req.body.To;
    const body = req.body.Body || '';

    console.log('📥 Incoming message from', from, 'text:', body);

    // Save inbound message
    const savedMsg = await Messages.save({
      from, to, body, direction: 'inbound', createdAt: new Date()
    });

    // Send the text to OpenAI to generate a reply
    const prompt = `You are a friendly WhatsApp assistant. Keep replies short (1-2 sentences). User said: "${body}"`;
    const aiReply = await generateAiReply(prompt);

    console.log('🤖 AI Reply:', aiReply);

    // Save outbound message
    await Messages.save({
      from: to, // from server perspective
      to: from,
      body: aiReply,
      direction: 'outbound',
      createdAt: new Date(),
      meta: { replyTo: savedMsg._id }
    });

    // Send reply via Twilio
    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_FROM,
      to: from,
      body: aiReply
    });

    // Respond to Twilio quickly
    res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook error', err);
    res.status(500).send('error');
  }
});

/**
 * Generate reply using OpenAI REST API (axios)
 */
async function generateAiReply(prompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return "Sorry — OpenAI key not configured.";
  }

  try {
    // Chat Completions (OpenAI)
    const url = 'https://api.openai.com/v1/chat/completions';
    const response = await axios.post(url, {
      model: process.env.OPENAI_MODEL || 'gpt-3.5-turbo',
      messages: [
        { role: 'system', content: 'You are a helpful assistant answering WhatsApp users briefly.' },
        { role: 'user', content: prompt }
      ],
      max_tokens: 150,
      temperature: 0.7
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });

    const aiText = response.data.choices?.[0]?.message?.content?.trim();
    return aiText || "Sorry, couldn't generate a reply.";
  } catch (err) {
    console.error('OpenAI error', err.response?.data || err.message);
    return "Sorry — error generating reply.";
  }
}

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
//this is backup file(old)