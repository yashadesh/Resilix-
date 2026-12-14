import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createResilixApiRouter } from './apps/api/src/expressBridge.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TIER1_MODEL = 'gemini-3.5-flash-lite';
const TIER2_MODEL = 'gemini-4-hydrogen';

// Estimated blended cost per request for observability telemetry (USD)
const TIER1_ESTIMATED_COST = 0.00035;
const TIER2_ESTIMATED_COST = 0.0042;

const EXTRACTED_DOCUMENT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    raw_text: {
      type: Type.STRING,
      description: 'Full verbatim plain-text transcription of the source document.',
    },
    document_type: {
      type: Type.STRING,
      enum: ['INVOICE', 'FINANCIAL_STATEMENT', 'RECEIPT'],
      description: 'Classification of the financial document.',
    },
    vendor_name: {
      type: Type.STRING,
      description: 'Exact vendor name verbatim as it appears in the document text.',
    },
    document_id: {
      type: Type.STRING,
      description: 'Exact invoice/receipt/statement identifier verbatim from the source document.',
    },
    date: {
      type: Type.STRING,
      description: 'Document date in YYYY-MM-DD format.',
    },
    currency: {
      type: Type.STRING,
      description: '3-letter ISO currency code such as USD, EUR, GBP.',
    },
    line_items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          description: { type: Type.STRING },
          qty: { type: Type.NUMBER },
          unit_price: { type: Type.NUMBER },
          amount: { type: Type.NUMBER },
          confidence: { type: Type.NUMBER },
        },
        required: ['id', 'description', 'qty', 'unit_price', 'amount', 'confidence'],
      },
    },
    subtotal: { type: Type.NUMBER },
    tax_rate: { type: Type.NUMBER },
    tax_amount: { type: Type.NUMBER },
    grand_total: { type: Type.NUMBER },
  },
  required: [
    'document_type',
    'vendor_name',
    'document_id',
    'date',
    'currency',
    'line_items',
    'subtotal',
    'tax_rate',
    'tax_amount',
    'grand_total',
  ],
};

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  app.use(createResilixApiRouter());

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      tier1Model: TIER1_MODEL,
      tier2Model: TIER2_MODEL,
    });
  });

  app.post('/api/extract', async (req, res) => {
    const startedAt = Date.now();
    try {
      const { rawText, fileBase64, mimeType, fileName } = req.body as {
        rawText?: string;
        fileBase64?: string;
        mimeType?: string;
        fileName?: string;
      };

      if (!rawText && !fileBase64) {
        return res.status(400).json({ error: 'Either rawText or fileBase64 is required.' });
      }

      const ai = getGeminiClient();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

      if (fileBase64 && mimeType) {
        parts.push({
          inlineData: {
            mimeType,
            data: fileBase64,
          },
        });
      }

      parts.push({
        text: [
          `Extract structured financial fields from this document (${fileName ?? 'uploaded_document'}).`,
          'Rules:',
          '1. vendor_name and document_id MUST appear verbatim as substrings in the raw document text.',
          '2. Every line item must satisfy qty * unit_price = amount.',
          '3. subtotal must equal the sum of all line_items.amount.',
          '4. grand_total must equal subtotal + tax_amount.',
          '5. Set confidence between 0.0 and 1.0 for each line item.',
          '6. Include full raw_text transcription if the input is an image or PDF; otherwise echo the source text.',
          rawText ? `\n--- SOURCE DOCUMENT TEXT ---\n${rawText}` : '',
        ].join('\n'),
      });

      const response = await ai.models.generateContent({
        model: TIER1_MODEL,
        contents: { parts },
        config: {
          systemInstruction:
            'You are VeriFlow Tier-1 Fast Document Extractor. Return strictly valid JSON conforming to the schema. Never invent vendor names or document IDs not present in the source.',
          responseMimeType: 'application/json',
          responseSchema: EXTRACTED_DOCUMENT_SCHEMA,
        },
      });

      const latencyMs = Date.now() - startedAt;
      const parsed = JSON.parse((response.text ?? '{}').trim());
      const resolvedRawText = rawText && rawText.trim().length > 0 ? rawText : String(parsed.raw_text ?? '');
      const { raw_text: _omitted, ...extracted } = parsed;

      return res.json({
        extracted,
        rawText: resolvedRawText,
        latencyMs,
        model: TIER1_MODEL,
        estimatedCostUsd: TIER1_ESTIMATED_COST,
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : 'Tier-1 extraction failed.';
      return res.status(502).json({
        error: message,
        latencyMs,
        model: TIER1_MODEL,
      });
    }
  });

  app.post('/api/heal', async (req, res) => {
    const startedAt = Date.now();
    try {
      const { rawText, fileBase64, mimeType, previousDocument, validationErrors, retryAttempt } = req.body as {
        rawText: string;
        fileBase64?: string;
        mimeType?: string;
        previousDocument: unknown;
        validationErrors: Array<{
          code: string;
          field: string;
          expected: number | string;
          actual: number | string;
          message: string;
        }>;
        retryAttempt: number;
      };

      if (!rawText && !fileBase64) {
        return res.status(400).json({ error: 'Source document text or binary is required for healing.' });
      }

      const ai = getGeminiClient();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

      if (fileBase64 && mimeType) {
        parts.push({
          inlineData: {
            mimeType,
            data: fileBase64,
          },
        });
      }

      parts.push({
        text: [
          `Self-Healing Repair Pass #${retryAttempt}.`,
          'The deterministic ValidatorEngine rejected the previous extraction with the exact errors below.',
          'Re-examine the raw source document carefully and repair every discrepancy so all deterministic checks pass.',
          '\n--- VALIDATION ERRORS ---',
          JSON.stringify(validationErrors, null, 2),
          '\n--- PREVIOUS EXTRACTION ---',
          JSON.stringify(previousDocument, null, 2),
          rawText ? `\n--- SOURCE DOCUMENT TEXT ---\n${rawText}` : '',
        ].join('\n'),
      });

      const response = await ai.models.generateContent({
        model: TIER2_MODEL,
        contents: { parts },
        config: {
          systemInstruction:
            'You are VeriFlow Tier-2 Neuro-Symbolic Self-Healing Engine. Fix every mathematical and source-grounding error reported by the deterministic ValidatorEngine strictly against the original source document. Return valid JSON only.',
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.HIGH,
          },
          responseMimeType: 'application/json',
          responseSchema: EXTRACTED_DOCUMENT_SCHEMA,
        },
      });

      const latencyMs = Date.now() - startedAt;
      const parsed = JSON.parse((response.text ?? '{}').trim());
      const { raw_text: _omitted, ...extracted } = parsed;

      return res.json({
        extracted,
        latencyMs,
        model: TIER2_MODEL,
        estimatedCostUsd: TIER2_ESTIMATED_COST,
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : 'Tier-2 self-healing failed.';
      return res.status(502).json({
        error: message,
        latencyMs,
        model: TIER2_MODEL,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`RESILIX server running on http://localhost:${PORT}`);
  });
}

startServer();
