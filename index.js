// index.js
require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const axios = require('axios');
const twilio = require('twilio');

const PORT = process.env.PORT || 3000;
const app = express();

// Twilio setup
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM; // e.g. "whatsapp:+14155238886"
if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_WHATSAPP_FROM) {
    console.warn('⚠️ Twilio env variables missing. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM in .env');
}
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// ---------- Safe Twilio send helpers (add below your twilioClient) ----------
async function sendSafeTextAndLog(toPhone, text, meta = {}) {
    // Block or replace useless one-word replies
    const unsafe = (s) => !s || /^\s*(ok|okay|k)\s*$/i.test(s);
    let body = (text || '').trim();
    if (unsafe(body)) {
        console.warn('Blocked unsafe one-word reply, replacing with clarification.');
        body = "I didn't understand that. Please reply with: brochure, pricing, catalog, terms, or sample.";
    }

    // Save outbound message for history
    await Messages.save({
        from: TWILIO_WHATSAPP_FROM,
        to: toPhone,
        body,
        direction: 'outbound',
        createdAt: new Date(),
        meta: { ...meta, type: 'text' }
    });

    try {
        const resp = await twilioClient.messages.create({
            from: TWILIO_WHATSAPP_FROM,
            to: toPhone,
            body
        });
        console.log('Twilio send (text) OK:', { sid: resp.sid, to: toPhone, body });
        return resp;
    } catch (err) {
        console.error('Twilio send (text) ERROR:', err?.message || err);
    }
}

async function sendMediaAndLog(toPhone, mediaUrls = [], meta = {}) {
    await Messages.save({
        from: TWILIO_WHATSAPP_FROM,
        to: toPhone,
        body: '',
        direction: 'outbound',
        createdAt: new Date(),
        meta: { ...meta, type: 'media', mediaUrls }
    });

    try {
        const resp = await twilioClient.messages.create({
            from: TWILIO_WHATSAPP_FROM,
            to: toPhone,
            mediaUrl: mediaUrls
        });
        console.log('Twilio send (media) OK:', { sid: resp.sid, to: toPhone, mediaUrls });
        return resp;
    } catch (err) {
        console.error('Twilio send (media) ERROR:', err?.message || err);
    }
}


// Body parsing: Twilio sends form-encoded for webhook
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// Serve static files in /public (so PDFs at /pdfs/<file> are accessible)
app.use(express.static(path.join(__dirname, 'public')));

// --- PDF map: edit these filenames to match files you placed in public/pdfs/ ---
const pdfMap = {
    brochure: 'brochure.pdf',
    pricing: 'pricing.pdf',
    catalog: 'catalog.pdf',
    terms: 'terms.pdf',
    sample: 'sample.pdf'
};
const pdfFilenames = Object.values(pdfMap);

// Confidence threshold (0.0 - 1.0). Can override via .env
const CONFIDENCE_THRESHOLD = Number(process.env.CONFIDENCE_THRESHOLD || 0.6);

// PUBLIC_BASE_URL: optional. If set, used to build PDF URLs (useful when testing with ngrok)
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';

// -------------------
// Storage (MongoDB optional, fallback in-memory)
// -------------------
let Messages;
let useMongo = false;
if (process.env.MONGO_URI) {
    try {
        const mongoose = require('mongoose');
        mongoose.connect(process.env.MONGO_URI)
            .then(() => {
                console.log('✅ Connected to MongoDB');
                useMongo = true;
            })
            .catch(err => {
                console.error('MongoDB connection error, falling back to in-memory:', err.message || err);
                useMongo = false;
            });

        const msgSchema = new mongoose.Schema({
            from: String,
            to: String,
            body: String,
            direction: String,
            createdAt: { type: Date, default: Date.now },
            meta: Object
        });
        const MsgModel = mongoose.model('Message', msgSchema);

        Messages = {
            async save(msg) {
                const m = new MsgModel(msg);
                return m.save();
            },
            async list(limit = 50) {
                return MsgModel.find().sort({ createdAt: -1 }).limit(limit).lean();
            }
        };
    } catch (err) {
        console.error('Mongo init error, falling back to in-memory:', err);
        Messages = null;
    }
}

if (!Messages) {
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

// Health and simple message listing
app.get('/', (req, res) => res.send('WhatsApp PDF-bot running.'));
app.get('/api/messages', async (req, res) => {
    const list = await Messages.list(100);
    res.json({ ok: true, messages: list });
});

// ------------------------
// Improved OpenAI classifier
// ------------------------
async function choosePdfWithOpenAI(pdfList, userText) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
        console.warn('OpenAI key missing. Set OPENAI_API_KEY in .env if you want AI-driven matching.');
        return null;
    }

    // Strong system instruction: strict classifier, JSON-only, return file:null when no match
    const system = `You are a strict classifier. Given a short user message and a list of candidate PDF filenames, select the single best matching filename. Output ONLY valid JSON with keys: "file" (exact filename from the list, or null if none match) and "confidence" (a number between 0.0 and 1.0). DO NOT output any other text, explanation, or commentary. If none of the files match, return {"file": null, "confidence": 0.0}. Do NOT reply with 'ok' or short greetings.`;

    // Short examples to bias mapping
    const examples = `EXAMPLES:
"How much does a lamp cost?" -> pricing.pdf
"Show me the product catalogue" -> catalog.pdf
"Where can I read terms?" -> terms.pdf
"Do you have a brochure?" -> brochure.pdf
"Can I see a sample?" -> sample.pdf
`;

    const user = `FILES: ${pdfList.join(', ')}
${examples}

USER MESSAGE: "${userText}"`;

    try {
        const resp = await axios.post('https://api.openai.com/v1/chat/completions', {
            model: process.env.OPENAI_MODEL || 'gpt-3.5-turbo',
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user }
            ],
            max_tokens: 80,
            temperature: 0.0
        }, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            timeout: 15000
        });

        const text = resp.data?.choices?.[0]?.message?.content?.trim();
        if (!text) {
            console.warn('OpenAI returned empty text for classifier.');
            return null;
        }

        // Extract the first {...} block if any
        const firstBrace = text.indexOf('{');
        const lastBrace = text.lastIndexOf('}');
        const jsonText = (firstBrace >= 0 && lastBrace >= 0) ? text.slice(firstBrace, lastBrace + 1) : text;

        let parsed;
        try {
            parsed = JSON.parse(jsonText);
        } catch (parseErr) {
            console.error('Failed to parse JSON from OpenAI response:', text);
            return null;
        }

        if (!('file' in parsed) || typeof parsed.confidence !== 'number') {
            console.warn('OpenAI returned JSON but missing required fields:', parsed);
            return null;
        }

        return { file: parsed.file, confidence: parsed.confidence };
    } catch (err) {
        console.error('Error calling OpenAI classifier:', err.response?.data || err.message);
        return null;
    }
}

// Helper: build the public URL for a PDF file
function buildPdfUrl(req, filename) {
    const base = PUBLIC_BASE_URL || (req.protocol + '://' + req.get('host'));
    return `${base.replace(/\/$/, '')}/pdfs/${encodeURIComponent(filename)}`;
}

// ------------------------
// Webhook handler (with greeting detection, classifier, fallback)
// ------------------------
app.post('/webhook', async (req, res) => {
    try {
        // Twilio sends form-encoded fields: From, To, Body
        const from = req.body.From || '';
        const to = req.body.To || '';
        const rawText = (req.body.Body || '').trim();
        const body = rawText;

        console.log('📥 Incoming:', { from, to, body });

        // Save inbound message record
        const inbound = await Messages.save({
            from, to, body, direction: 'inbound', createdAt: new Date()
        });

        // If empty body or media-only, return
        if (!body) {
            console.log('Empty body or media-only message — no action taken.');
            return res.sendStatus(200);
        }

        // 1) Greeting detection (simple)
        const greetingRegex = /\b(hi|hii|hello|hey|hiya|good morning|good afternoon|good evening)\b/i;
        if (greetingRegex.test(body)) {
            console.log('Detected greeting. Sending greeting text.');

            // Save outbound greeting record
            await Messages.save({
                from: to,
                to: from,
                body: "Hello! 👋 I can send you our brochure, pricing, catalog, terms, or a sample. Which one would you like?",
                direction: 'outbound',
                createdAt: new Date(),
                meta: { type: 'greeting', replyTo: inbound._id || inbound._id }
            });

            // Send greeting text
            await sendSafeTextAndLog(from,
                "Hello! 👋 I can send you our brochure, pricing, catalog, terms, or a sample. Which one would you like?",
                { reason: 'greeting' }
            );



            return res.sendStatus(200);
        }

        // 2) Ask OpenAI classifier which PDF best fits the message
        const choice = await choosePdfWithOpenAI(pdfFilenames, body);
        console.log('📊 Model choice:', choice);

        // 3) If confident enough, send PDF (media-only)
        if (choice && choice.file && choice.confidence >= CONFIDENCE_THRESHOLD && pdfFilenames.includes(choice.file)) {
            const pdfUrl = buildPdfUrl(req, choice.file);
            console.log('📤 Sending PDF:', choice.file, 'url:', pdfUrl, 'confidence:', choice.confidence);

            // Save outbound record (media-only)
            await Messages.save({
                from: to,
                to: from,
                body: '',
                direction: 'outbound',
                createdAt: new Date(),
                meta: { type: 'pdf', file: choice.file, url: pdfUrl, confidence: choice.confidence, replyTo: inbound._id || inbound._id }
            });

            await sendMediaAndLog(from, [pdfUrl], { reason: 'pdf' });


            return res.sendStatus(200);
        }

        // 4) No confident match — send a short clarifying question (better UX than "ok")
        console.log('No confident PDF match. Choice:', choice, 'Threshold:', CONFIDENCE_THRESHOLD);

        await Messages.save({
            from: to,
            to: from,
            body: "I couldn't confidently find the right file. Do you want brochure, pricing, catalog, terms, or a sample?",
            direction: 'outbound',
            createdAt: new Date(),
            meta: { type: 'clarify', choice, replyTo: inbound._id || inbound._id }
        });

        await sendSafeTextAndLog(from,
            "I couldn't confidently find the right file. Do you want brochure, pricing, catalog, terms, or a sample?",
            { reason: 'clarify' }
        );


        return res.sendStatus(200);

    } catch (err) {
        console.error('Webhook error:', err.response?.data || err.message || err);
        return res.status(500).send('error');
    }
});

// Start server
app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log('Make sure you placed PDFs in public/pdfs/, e.g. public/pdfs/pricing.pdf');
    console.log(`PDF filenames used: ${pdfFilenames.join(', ')}`);
    console.log(`Confidence threshold: ${CONFIDENCE_THRESHOLD}`);
});
