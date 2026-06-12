import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

// Ensure the Gemini API Client is initialized correctly
const apiKey = process.env.GEMINI_API_KEY;
let aiClient: any = null;

if (apiKey) {
  aiClient = new GoogleGenAI({
    apiKey: apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '10mb' }));

// Health Check API
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    apiConfigured: !!apiKey,
    timestamp: new Date().toISOString()
  });
});

// Real Custom & Gemini API Translate Route
app.post('/api/translate', async (req, res) => {
  try {
    const { subtitles, mappings, contextPrompt, provider, apiKeys } = req.body;

    if (!subtitles || !Array.isArray(subtitles)) {
      return res.status(400).json({ error: 'Payload subtitles list is required and must be an array.' });
    }

    const selectedProvider = provider || 'gemini';

    // Format the mapping rules for the instructions
    const mappingExplanation = mappings && Object.keys(mappings).length > 0
      ? `You MUST strictly respect and apply these specific terminology and character name translation rules:
${Object.entries(mappings).map(([key, val]) => `- "${key}" MUST be translated precisely as "${val}"`).join('\n')}`
      : 'No special terminology mapping instructions specified.';

    const systemInstruction = `You are an expert cinematic subtitle translator with decades of professional film localization experience between Chinese, English, and Vietnamese.
Your task is to take a list of subtitles (each containing an ID and the original text 'zh') and translate them into natural, idiomatic, cinematic, and screen-fitted Vietnamese.

Here are the guidelines:
1. Translate accurately, matching the emotional tone, subtext, and context of the scenes.
2. Ensure the resulting translation is appropriately sized for a video subtitle overlay (concise, tight, easy to read in 2-3 seconds).
3. Do not over-translate or use robotic word-for-word translation. Speak like a real character in an emotional movie.
4. ${mappingExplanation}
5. Extra translator parameters or stylistic constraints specified by the user: "${contextPrompt || 'Translate beautifully and naturally'}"

Return the translation STRICTLY as a raw JSON array containing objects with the exact 'id' matching the input and its localized Vietnamese translation under 'vi'. Example format: [{"id": 1, "vi": "Bản dịch vế thứ nhất"}, {"id": 2, "vi": "Bản dịch vế thứ hai"}]
No markdown wrappers, no conversational filler, just pure valid JSON array.`;

    const customSystemInstruction = `You are an expert cinematic subtitle translator with decades of professional film localization experience between Chinese, English, and Vietnamese.
Your task is to take a list of subtitles (each containing an ID and the original text 'zh') and translate them into natural, idiomatic, cinematic, and screen-fitted Vietnamese.

Here are the guidelines:
1. Translate accurately, matching the emotional tone, subtext, and context of the scenes.
2. Ensure the resulting translation is appropriately sized for a video subtitle overlay (concise, tight, easy to read in 2-3 seconds).
3. Do not over-translate or use robotic word-for-word translation. Speak like a real character in an emotional movie.
4. ${mappingExplanation}
5. Extra translator parameters or stylistic constraints specified by the user: "${contextPrompt || 'Translate beautifully and naturally'}"

Return the translation STRICTLY as a raw JSON object containing a "translations" key mapped to an array of translated items. Example format:
{
  "translations": [
    {"id": 1, "vi": "Bản dịch vế thứ nhất"},
    {"id": 2, "vi": "Bản dịch vế thứ hai"}
  ]
}
No markdown wrappers, no conversational filler, just pure valid JSON object.`;

    // 1. ChatGPT, Grok, & DeepSeek Handler
    if (selectedProvider !== 'gemini') {
      const selectedKey = apiKeys?.[selectedProvider] || (
        selectedProvider === 'chatgpt' ? process.env.OPENAI_API_KEY :
        selectedProvider === 'grok' ? process.env.XAI_API_KEY || process.env.GROK_API_KEY :
        selectedProvider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : ''
      );

      if (!selectedKey) {
        return res.status(400).json({
          success: false,
          error: `Chưa cấu hình API Key cho ${selectedProvider.toUpperCase()}. Vui lòng nhấp vào Bánh răng Cài đặt ở góc dưới phải để nhập Key.`,
        });
      }

      let endpointUrl = '';
      let modelName = '';
      if (selectedProvider === 'chatgpt') {
        endpointUrl = 'https://api.openai.com/v1/chat/completions';
        modelName = 'gpt-4o-mini';
      } else if (selectedProvider === 'grok') {
        endpointUrl = 'https://api.x.ai/v1/chat/completions';
        modelName = 'grok-beta';
      } else if (selectedProvider === 'deepseek') {
        endpointUrl = 'https://api.deepseek.com/v1/chat/completions';
        modelName = 'deepseek-chat';
      }

      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${selectedKey}`
      };

      const requestBody = {
        model: modelName,
        messages: [
          { role: 'system', content: customSystemInstruction },
          { role: 'user', content: JSON.stringify(subtitles.map(sub => ({ id: sub.id, zh: sub.zh, currentVi: sub.vi }))) }
        ],
        temperature: 0.3,
        response_format: (selectedProvider === 'chatgpt' || selectedProvider === 'deepseek') ? { type: 'json_object' } : undefined
      };

      const apiRes = await fetch(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody)
      });

      if (!apiRes.ok) {
        const errorText = await apiRes.text();
        let errorData;
        try {
          errorData = JSON.parse(errorText);
        } catch {
          errorData = { error: { message: errorText } };
        }
        const errorMsg = errorData?.error?.message || errorData?.message || errorText;
        const status = apiRes.status;

        // Detect exhausted token or credit limits
        const isQuotaExceeded = status === 429 || status === 402 || 
          errorMsg.toLowerCase().includes('quota') || 
          errorMsg.toLowerCase().includes('insufficient') ||
          errorMsg.toLowerCase().includes('credit') ||
          errorMsg.toLowerCase().includes('token') ||
          errorMsg.toLowerCase().includes('limit') ||
          errorMsg.toLowerCase().includes('exhausted');

        return res.status(status).json({
          success: false,
          quotaExceeded: isQuotaExceeded,
          error: isQuotaExceeded 
            ? `Tài khoản ${selectedProvider.toUpperCase()} đã hết token hoặc vượt quá giới hạn định danh (Quota/Token Exceeded). Vui lòng nạp thêm credit hoặc đổi API Key.`
            : `Lỗi kết nối API ${selectedProvider.toUpperCase()}: ${errorMsg}`,
          details: errorMsg
        });
      }

      const apiData: any = await apiRes.json();
      const content = apiData?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('Nội dung trả về rỗng từ API dịch.');
      }

      let cleanedText = content.trim();
      if (cleanedText.startsWith('```')) {
        cleanedText = cleanedText.replace(/^```(json)?/, '').replace(/```$/, '').trim();
      }

      let translatedResults: any[] = [];
      try {
        const parsed = JSON.parse(cleanedText);
        if (Array.isArray(parsed)) {
          translatedResults = parsed;
        } else if (parsed && typeof parsed === 'object') {
          // If the model wrapped it in an object (like {"translations": [...]})
          // find any array property inside the parsed object
          const arrayProp = Object.values(parsed).find(val => Array.isArray(val));
          if (arrayProp && Array.isArray(arrayProp)) {
            translatedResults = arrayProp;
          } else {
            // Fallback to converting object to array if key-value is id-translation
            // (e.g. {"1": "translation 1", "2": "translation 2"})
            translatedResults = Object.entries(parsed).map(([idKey, val]) => {
              const numericId = parseInt(idKey, 10);
              return {
                id: isNaN(numericId) ? idKey : numericId,
                vi: typeof val === 'object' && val !== null ? (val as any).vi || JSON.stringify(val) : String(val)
              };
            });
          }
        }
      } catch (parseErr) {
        console.error("JSON parse error for provider", selectedProvider, ":", parseErr, "Raw output:", cleanedText);
        throw new Error(`Đầu ra từ API ${selectedProvider.toUpperCase()} không đúng định dạng JSON hợp lệ.`);
      }

      return res.json({ success: true, translations: translatedResults });
    }

    // 2. Default Gemini Handler
    if (!process.env.GEMINI_API_KEY || !aiClient) {
      return res.status(503).json({ 
        error: 'Gemini API key is not configured in the workspace configuration yet. Please configure it in your Settings > Secrets panel.' 
      });
    }

    let response;
    let retries = 3;
    let backoffDelay = 1000;
    
    while (retries > 0) {
      try {
        response = await aiClient.models.generateContent({
          model: 'gemini-3.5-flash',
          contents: JSON.stringify(subtitles.map(sub => ({ id: sub.id, zh: sub.zh, currentVi: sub.vi }))),
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.INTEGER, description: 'The absolute index ID of the parsed subtitle block' },
                  vi: { type: Type.STRING, description: 'The newly translated Vietnamese subtitle string' }
                },
                required: ['id', 'vi']
              }
            }
          }
        });
        break; // Success, break out of retry loop
      } catch (err: any) {
        const errMsg = err.message || String(err);
        console.warn(`[Translate Retry] Gemini request failed (retries remaining: ${retries - 1}):`, errMsg);

        const isQuotaExceeded = errMsg.toLowerCase().includes('quota') || 
          errMsg.toLowerCase().includes('resource_exhausted') || 
          errMsg.toLowerCase().includes('429') || 
          errMsg.toLowerCase().includes('exhausted') ||
          errMsg.toLowerCase().includes('limit');

        if (isQuotaExceeded) {
          return res.status(429).json({
            success: false,
            quotaExceeded: true,
            error: 'Hệ thống dịch thuật Gemini hiện đã đạt số lần gọi miễn phí tối đa trên giây/ngày (Gói miễn phí: 20 requests/ngày). Bạn hãy cấu hình ChatGPT/Grok/Deepseek trong phần Cài đặt nhé!',
            details: errMsg
          });
        }

        retries--;
        if (retries === 0) {
          throw err; // Out of retries
        }
        await new Promise(resolve => setTimeout(resolve, backoffDelay));
        backoffDelay *= 2; // Double the backoff delay
      }
    }

    const bodyText = response.text || '[]';
    const translatedResults = JSON.parse(bodyText);
    
    return res.json({ success: true, translations: translatedResults });
  } catch (error: any) {
    console.error('Translation error:', error);
    return res.status(500).json({ 
      error: 'Failed to execute translation due to internal server/API error.', 
      details: error.message || String(error)
    });
  }
});

// Advanced High-Quality Cloud Audio Syns (TTS) Route
app.post('/api/tts', async (req, res) => {
  try {
    const { text, engine, voice, apiKeys, rate } = req.body;

    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Nội dung văn bản (text) cần đọc là bắt buộc.' });
    }

    const cleanText = text.trim();
    if (!cleanText) {
      return res.status(400).json({ error: 'Nội dung văn bản trống.' });
    }

    const selectedEngine = engine || 'openai';
    
    // 1. OpenAI TTS Handler
    if (selectedEngine === 'openai') {
      const selectedKey = apiKeys?.chatgpt || process.env.OPENAI_API_KEY;
      if (!selectedKey) {
        return res.status(400).json({
          success: false,
          error: 'Chưa cấu hình API Key của OpenAI. Vui lòng vào Cài đặt (Icon Bánh răng dưới phải) để nhập ChatGPT/OpenAI API Key.'
        });
      }

      // Voice mapping (default to onyx which is elite for movie review)
      let customVoice = 'onyx';
      if (voice) {
        const lowerVoice = voice.toLowerCase();
        if (['onyx', 'alloy', 'echo', 'fable', 'nova', 'shimmer'].includes(lowerVoice)) {
          customVoice = lowerVoice;
        } else if (lowerVoice.includes('lão') || lowerVoice.includes('phú hào') || lowerVoice.includes('sư thầy')) {
          customVoice = 'onyx'; // Deep male voice
        } else if (lowerVoice.includes('phát thanh') || lowerVoice.includes('mc') || lowerVoice.includes('nam')) {
          customVoice = 'echo'; // Strong cinematic male voice
        } else if (lowerVoice.includes('nữ') || lowerVoice.includes('thư ký') || lowerVoice.includes('đêm khuya')) {
          customVoice = 'nova'; // Energetic/youthful female or sweet female
        } else if (lowerVoice.includes('thiếu nhi') || lowerVoice.includes('trẻ thơ') || lowerVoice.includes('nhi đồng')) {
          customVoice = 'alloy'; // Neutral kid-friendly voice
        }
      }

      const decimalRate = rate ? parseFloat(rate) : 1.0;
      // OpenAI supports speed from 0.25 to 4.0
      const finalSpeed = Math.min(Math.max(decimalRate, 0.25), 4.0);

      const response = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${selectedKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'tts-1',
          input: cleanText,
          voice: customVoice,
          response_format: 'mp3',
          speed: finalSpeed
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        let isQuota = response.status === 429 || errText.toLowerCase().includes('quota') || errText.toLowerCase().includes('insufficient_quota') || errText.toLowerCase().includes('credit') || errText.toLowerCase().includes('balance');
        return res.status(response.status).json({
          success: false,
          quotaExceeded: isQuota,
          error: isQuota 
            ? 'Tài khoản OpenAI của bạn đã hết hạn mức (Quota Exceeded / Insufficient Balance). Vui lòng kiểm tra lại số dư hoặc nạp credit.'
            : `Lỗi gọi API OpenAI TTS: ${errText}`,
          details: errText
        });
      }

      // Convert buffer stream to base64
      const arrayBuffer = await response.arrayBuffer();
      const base64Audio = Buffer.from(arrayBuffer).toString('base64');
      return res.json({
        success: true,
        audio: `data:audio/mp3;base64,${base64Audio}`,
        voice: customVoice,
        engine: 'openai'
      });
    }

    // 2. ElevenLabs TTS Handler
    if (selectedEngine === 'elevenlabs') {
      const selectedKey = apiKeys?.elevenlabs || process.env.ELEVENLABS_API_KEY;
      if (!selectedKey) {
        return res.status(400).json({
          success: false,
          error: 'Chưa cấu hình API Key ElevenLabs. Vui lòng vào Cài đặt (Icon Bánh răng dưới phải) để nhập ElevenLabs API Key.'
        });
      }

      // Standard list of quality voices. Let's map key phrases or just use standard voice ID
      // Rachel: 21m00Tcm4TlvDq8ikWAM, Antoni: ErXwobaYiN019PkySvjV, Adam: pNInz6obpgfrZZ6usZ6S, Bella: EXAVITQu4vr4xnSDxMaL
      let voiceId = '21m00Tcm4TlvDq8ikWAM'; // Default Rachel
      if (voice) {
        const lowerVoice = voice.toLowerCase();
        if (lowerVoice.includes('antoni') || lowerVoice.includes('nam') || lowerVoice.includes('sư thầy') || lowerVoice.includes('mc')) {
          voiceId = 'ErXwobaYiN019PkySvjV'; // Antoni (Gentle male)
        } else if (lowerVoice.includes('clyde') || lowerVoice.includes('adam') || lowerVoice.includes('lão') || lowerVoice.includes('phú hào') || lowerVoice === '2ezo5w9y6e4y7zclx9f7') {
          voiceId = 'pNInz6obpgfrZZ6usZ6S'; // Adam (Deep narrator male)
        } else if (lowerVoice.includes('rachel') || lowerVoice.includes('nữ') || lowerVoice.includes('thư ký')) {
          voiceId = '21m00Tcm4TlvDq8ikWAM'; // Rachel (Female)
        } else if (lowerVoice.includes('bella') || lowerVoice.includes('đêm khuya')) {
          voiceId = 'EXAVITQu4vr4xnSDxMaL'; // Bella (Clear female narrator)
        } else if (voice.length > 10) {
          // If user typed/passed an actual ElevenLabs voice ID directly
          if (voice === '2Ezo5W9y6e4Y7ZCLX9f7') {
            voiceId = 'pNInz6obpgfrZZ6usZ6S'; // Fall through retired Clyde to working Adam voice ID
          } else {
            voiceId = voice;
          }
        }
      }

      const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
        method: 'POST',
        headers: {
          'xi-api-key': selectedKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          text: cleanText,
          model_id: 'eleven_multilingual_v2',
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75
          }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        let isQuota = response.status === 429 || errText.toLowerCase().includes('quota') || errText.toLowerCase().includes('limit');
        return res.status(response.status).json({
          success: false,
          quotaExceeded: isQuota,
          error: isQuota
            ? 'Tài khoản ElevenLabs của bạn đã hết hạn mức ký tự (ElevenLabs Character Quota Exceeded).'
            : `Lỗi gọi API ElevenLabs TTS: ${errText}`,
          details: errText
        });
      }

      const arrayBuffer = await response.arrayBuffer();
      const base64Audio = Buffer.from(arrayBuffer).toString('base64');
      return res.json({
        success: true,
        audio: `data:audio/mp3;base64,${base64Audio}`,
        voice: voiceId,
        engine: 'elevenlabs'
      });
    }

    return res.status(400).json({ error: 'Công cụ lồng tiếng không hợp lý.' });
  } catch (err: any) {
    console.error('TTS error:', err);
    return res.status(500).json({
      error: 'Không thể khởi chạy quy trình lồng tiếng đám mây.',
      details: err.message || String(err)
    });
  }
});

// Setup Vite Dev server middleware or static serving
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[FULL-STACK] Subtitle Translator dev server running on http://localhost:${PORT}`);
  });
}

startServer();
