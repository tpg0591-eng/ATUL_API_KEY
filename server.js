import express from "express";
import cors from "cors";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// शुरुआती मॉडल लिस्ट
let cachedGroqModels = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "gemma2-9b-it"
];

let cachedGeminiModels = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash"
];

const SYSTEM_PROMPT = `
तुम एक वीडियो एडिटिंग प्लानर हो। यूज़र के प्रॉम्प्ट से सिर्फ़ साफ़ JSON लौटाओ, कोई अतिरिक्त वाक्य या markdown नहीं।
फॉर्मेट:
{
  "hookText": "",
  "zoom": 1.0,
  "brightness": 100,
  "contrast": 100,
  "trimStart": 0,
  "trimEnd": null
}
नियम: zoom 1.0 से 1.6 के बीच, brightness और contrast 70 से 140 के बीच रखें।
`;

function parseJsonSafe(rawText) {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("Empty model response");
  }
  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

// 1. Groq के लाइव API से खुद ताज़ा चालू मॉडल्स खोजने वाला फंक्शन
async function fetchLiveGroqModels() {
  const res = await fetch("[https://api.groq.com/openai/v1/models](https://api.groq.com/openai/v1/models)", {
    headers: { "Authorization": `Bearer ${GROQ_API_KEY}` }
  });
  if (!res.ok) throw new Error(`Groq models list failed: ${res.status}`);
  const data = await res.json();
  const ids = (data.data || [])
    .map((m) => m.id)
    .filter((id) => id && !id.includes("whisper") && !id.includes("guard") && !id.includes("tts"));
  if (ids.length > 0) {
    cachedGroqModels = [...new Set([...ids, ...cachedGroqModels])];
  }
  return cachedGroqModels;
}

// 2. Google Gemini के लाइव API से खुद ताज़ा चालू मॉडल्स खोजने वाला फंक्शन
async function fetchLiveGeminiModels() {
  const url = `[https://generativelanguage.googleapis.com/v1beta/models?key=$](https://generativelanguage.googleapis.com/v1beta/models?key=$){GEMINI_API_KEY}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gemini models list failed: ${res.status}`);
  const data = await res.json();
  const ids = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((id) => id.includes("gemini") && !id.includes("embedding") && !id.includes("image"));
  if (ids.length > 0) {
    cachedGeminiModels = [...new Set([...ids, ...cachedGeminiModels])];
  }
  return cachedGeminiModels;
}

async function callSingleGroqModel(model, prompt) {
  const res = await fetch("[https://api.groq.com/openai/v1/chat/completions](https://api.groq.com/openai/v1/chat/completions)", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${GROQ_API_KEY}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt }
      ]
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq [${model}] ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const plan = parseJsonSafe(data.choices?.[0]?.message?.content);
  // सफल मॉडल को सबसे ऊपर रख लें
  cachedGroqModels = [model, ...cachedGroqModels.filter((m) => m !== model)];
  return { plan, modelUsed: model };
}

async function planWithGroqSelfHeal(prompt) {
  if (!GROQ_API_KEY) throw new Error("GROQ_API_KEY missing in .env");

  for (const model of cachedGroqModels) {
    try {
      return await callSingleGroqModel(model, prompt);
    } catch (err) {
      console.warn(`Groq [${model}] failed, trying next...`);
    }
  }

  // अगर सारे पुराने मॉडल फेल हों, तो लाइव API से नए मॉडल खोजकर फिर कोशिश करें
  const freshModels = await fetchLiveGroqModels();
  let lastError = null;
  for (const model of freshModels) {
    try {
      return await callSingleGroqModel(model, prompt);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("No working Groq model found");
}

async function callSingleGeminiModel(model, prompt) {
  const url = `[https://generativelanguage.googleapis.com/v1beta/models/$](https://generativelanguage.googleapis.com/v1beta/models/$){encodeURIComponent(model)}:generateContent?key=${GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        { role: "user", parts: [{ text: `${SYSTEM_PROMPT}\n\nप्रॉम्प्ट: ${prompt}` }] }
      ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json"
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini [${model}] ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  const plan = parseJsonSafe(text);
  // सफल मॉडल को सबसे ऊपर रख लें
  cachedGeminiModels = [model, ...cachedGeminiModels.filter((m) => m !== model)];
  return { plan, modelUsed: model };
}

async function planWithGeminiSelfHeal(prompt) {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY missing in .env");

  for (const model of cachedGeminiModels) {
    try {
      return await callSingleGeminiModel(model, prompt);
    } catch (err) {
      console.warn(`Gemini [${model}] failed, trying next...`);
    }
  }

  // अगर सारे पुराने मॉडल फेल हों, तो लाइव API से नए मॉडल खोजकर फिर कोशिश करें
  const freshModels = await fetchLiveGeminiModels();
  let lastError = null;
  for (const model of freshModels) {
    try {
      return await callSingleGeminiModel(model, prompt);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("No working Gemini model found");
}

// हेल्थ और लाइव मॉडल चेक रूट
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    keysLoaded: {
      groq: Boolean(GROQ_API_KEY),
      gemini: Boolean(GEMINI_API_KEY)
    },
    activeModelPriority: {
      groq: cachedGroqModels[0],
      gemini: cachedGeminiModels[0]
    }
  });
});

// मैन्युअल या ऑटो मॉडल लिस्ट रिफ्रेश करने के लिए
app.get("/api/refresh-models", async (req, res) => {
  const result = {};
  if (GROQ_API_KEY) {
    try {
      result.groq = await fetchLiveGroqModels();
    } catch (e) {
      result.groqError = e.message;
    }
  }
  if (GEMINI_API_KEY) {
    try {
      result.gemini = await fetchLiveGeminiModels();
    } catch (e) {
      result.geminiError = e.message;
    }
  }
  res.json({ ok: true, models: result });
});

app.post("/api/plan-edit", async (req, res) => {
  const { prompt } = req.body || {};
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "कृपया प्रॉम्प्ट लिखें।" });
  }

  const cleanPrompt = prompt.trim();

  try {
    const result = await planWithGroqSelfHeal(cleanPrompt);
    return res.json({
      ok: true,
      provider: "groq",
      model: result.modelUsed,
      plan: result.plan
    });
  } catch (groqErr) {
    try {
      const result = await planWithGeminiSelfHeal(cleanPrompt);
      return res.json({
        ok: true,
        provider: "gemini",
        model: result.modelUsed,
        plan: result.plan
      });
    } catch (geminiErr) {
      return res.status(502).json({
        ok: false,
        error: "Groq और Gemini के किसी भी मॉडल से प्लान नहीं बन सका।",
        groqError: groqErr.message,
        geminiError: geminiErr.message
      });
    }
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
