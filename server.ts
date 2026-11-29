import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GAPGPT_API_URL = "https://api.gapgpt.ir/v1/chat/completions";
const DEFAULT_GAPGPT_MODEL = "gpt-6-luna";

function getGapGptApiKey(): string | null {
  let key = process.env.GAPGPT_API_KEY?.trim();
  if (!key) return null;
  if (key.startsWith("export GAPGPT_API_KEY=")) {
    key = key.slice("export GAPGPT_API_KEY=".length).trim();
  }
  key = key.replace(/^["']|["']$/g, "").trim();
  if (!key || key === "MY_GAPGPT_API_KEY" || key.includes("...")) {
    return null;
  }
  return key;
}

function isUrlMistakenAsKey(key: string | null): boolean {
  return Boolean(key && (key.startsWith("http://") || key.startsWith("https://")));
}

function getGapGptModel(): string {
  const raw = process.env.GAPGPT_MODEL?.trim().replace(/^["']|["']$/g, "") || "";
  if (!raw || raw === "MY_GAPGPT_MODEL" || raw.includes(" ") || raw.includes("=")) {
    return DEFAULT_GAPGPT_MODEL;
  }
  return raw;
}

function formatAiError(error: unknown): { status: number; message: string } {
  if (error instanceof Error && error.message === "KEY_IS_URL") {
    return {
      status: 400,
      message:
        "در فیلد GAPGPT_API_KEY به‌جای کلید API، آدرس اینترنتی وارد شده است. لطفاً در بخش Settings > Secrets کلید واقعی خود (که معمولاً با sk- شروع می‌شود) را جایگزین کنید.",
    };
  }

  if (error instanceof Error && error.message === "MISSING_API_KEY") {
    return {
      status: 503,
      message:
        "کلید دسترسی هوش مصنوعی (GAPGPT_API_KEY) در تنظیمات محیط سرور (Settings > Secrets) تعریف نشده است.",
    };
  }

  const errObj = error as { status?: number; message?: string };
  const status = typeof errObj?.status === "number" ? errObj.status : 500;
  const rawMsg = errObj?.message || String(error);

  if (status === 402) {
    return {
      status: 402,
      message: "اعتبار حساب GapGPT برای این درخواست کافی نیست. لطفاً اعتبار حساب را بررسی کنید.",
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    rawMsg.toLowerCase().includes("invalid api key") ||
    rawMsg.toLowerCase().includes("unauthorized")
  ) {
    return {
      status: 401,
      message:
        "کلید هوش مصنوعی معتبر نیست یا مجوز دسترسی ندارد. لطفاً کلید GAPGPT_API_KEY را در بخش Settings > Secrets بررسی کنید.",
    };
  }

  if (status === 400) {
    return {
      status: 400,
      message: "درخواست یا نام مدل هوش مصنوعی معتبر نیست.",
    };
  }

  if (status === 429) {
    return {
      status: 429,
      message:
        "سهمیه درخواست‌های هوش مصنوعی موقتاً به پایان رسیده است. لطفاً کمی بعد دوباره تلاش کنید.",
    };
  }

  if (status === 404) {
    return {
      status: 404,
      message: "مدل هوش مصنوعی درخواستی یافت نشد.",
    };
  }

  return {
    status: 500,
    message: "خطا در برقراری ارتباط با سرویس هوش مصنوعی. لطفاً مجدداً تلاش کنید.",
  };
}

async function generateWithRetry(
  fn: () => Promise<string | undefined>,
  retries = 2
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const text = await fn();
      return (text ?? "").trim();
    } catch (err) {
      lastErr = err;
      const errObj = err as { status?: number };
      const isRetryable =
        errObj?.status === 429 || (errObj?.status !== undefined && errObj.status >= 500);
      if (!isRetryable || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

function buildSystemInstruction(customPrompt?: string, tone?: string): string {
  const base =
    typeof customPrompt === "string" && customPrompt.trim().length > 0
      ? customPrompt.trim().slice(0, 1500)
      : "تو یک رفیق صمیمی، آگاه و همراه دلگرم‌کننده در مسیر ۱۲ قدم خودشناسی هستی. با کاربر صمیمی و با احترام (با لحن «تو» گرم و دوستانه) صحبت کن. همیشه به او اعتمادبه‌نفس و امید بده. جملاتت کوتاه، ساده و پرانرژی باشد و اصلاً طولانی صحبت نکن.";

  let toneDirective = "";
  if (tone === "analytical") {
    toneDirective =
      "لحن پاسخ: صمیمی، شفاف و دقیق؛ با جملات بسیار کوتاه، نکته‌محور و دلگرم‌کننده.";
  } else if (tone === "concise") {
    toneDirective =
      "لحن پاسخ: خیلی کوتاه، صمیمی، گرم و کاربردی در چند جمله کوتاه و موجز.";
  } else {
    toneDirective =
      "لحن پاسخ: بسیار صمیمی، گرم، امیدبخش و اعتمادبه‌نفس‌دهنده؛ با جملات کوتاه و دلنشین.";
  }

  return `${base}\n\n${toneDirective}\n\nالزام زبان: تمام پاسخ را منحصراً به زبان فارسی روان، طبیعی و صمیمی بنویس و به هیچ وجه کلمات یا حروف انگلیسی و لاتین وسط جملات فارسی ننویس.`;
}

async function generateAiText(
  prompt: string,
  systemPrompt?: string,
  tone?: string
): Promise<string> {
  const apiKey = getGapGptApiKey();
  if (!apiKey) {
    throw new Error("MISSING_API_KEY");
  }
  if (isUrlMistakenAsKey(apiKey)) {
    throw new Error("KEY_IS_URL");
  }

  const systemInstruction = buildSystemInstruction(systemPrompt, tone);
  const model = getGapGptModel();

  return await generateWithRetry(async () => {
    const response = await fetch(GAPGPT_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemInstruction },
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const err = new Error(errText || `GapGPT HTTP ${response.status}`) as Error & {
        status?: number;
      };
      err.status = response.status;
      throw err;
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      return content.map((part) => part?.text || "").join("");
    }
    return "";
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Check AI availability without ever returning secrets
  app.get("/api/ai/status", (_req, res) => {
    const key = getGapGptApiKey();
    const configured = Boolean(key && !isUrlMistakenAsKey(key));
    res.json({
      configured,
      provider: configured ? "gapgpt" : null,
      model: getGapGptModel(),
    });
  });

  // Test live AI connection from Admin Panel
  app.post("/api/ai/test", async (req, res) => {
    try {
      const { systemPrompt, tone } = req.body ?? {};
      const reply = await generateAiText(
        "یک جمله کوتاه، گرم و صمیمی فارسی برای تایید برقراری ارتباط موفق با دستیار هوشمند ۱۲ قدم بنویس.",
        systemPrompt,
        tone
      );
      res.json({ ok: true, reply });
    } catch (error) {
      const formatted = formatAiError(error);
      res.status(formatted.status).json({ ok: false, error: formatted.message });
    }
  });

  // Analyze daily state / weekly records
  app.post("/api/ai/analyze", async (req, res) => {
    try {
      const { mode, weekLabel, record, records, systemPrompt, tone } = req.body ?? {};

      const analysisStyleRules = `قواعد حتمی لحن و ساختار تحلیل:
۱. خیلی صمیمی، گرم و مثل یک دوست دلسوز با کاربر (با خطاب «تو») حرف بزن.
۲. از اول تا آخر به او اعتمادبه‌نفس و دلگرمی بده و تلاشش برای نوشتن و آگاهی را تحسین کن.
۳. اگر نقطه ضعف، غفلت یا الگوی نامناسبی در داده‌ها دیدی، خیلی ناملموس، نرم و غیرمستقیم آن را گوشزد کن تا به دلش ننشیند اما حتماً متوجهش شود و یادآوری بگیرد.
۴. فقط از جملات کوتاه، ساده و خوانا استفاده کن. اصلاً پرگویی و متن طولانی ننویس (حداکثر ۴ تا ۶ جمله کوتاه یا ۳ بولت خیلی مختصر و مفید، به همراه ۱ یا ۲ قدم کوچک و امیدبخش).`;

      let prompt = "";
      if (mode === "day" && record) {
        const rawScore = Number(record.moodScore);
        const hasScore = Number.isFinite(rawScore);
        let moodGuidance = "حال‌وهوای امروز: با نهایت عشق، گرمی، انرژی مثبت و حال خوب با کاربر همراه شو.";
        if (hasScore) {
          if (rawScore < 50) {
            moodGuidance =
              "حال‌وهوای امروز: امروز دلِ کاربر کمی خسته یا کم‌انرژی بوده است؛ با گرمای رفاقت، عشق، پذیرش کامل و انرژی امیدبخش حالش را سبک کن و به او یادآوری کن چقدر باارزش و توانمند است (بدون هیچ نصیحت یا راهکار).";
          } else if (rawScore < 75) {
            moodGuidance =
              "حال‌وهوای امروز: امروز حال کاربر خوب و رو به جلو بوده است؛ صداقت و حضورش را تحسین کن، به او حس دیده شدن و اعتمادبه‌نفس بده و انرژی شاد و سبک در دلش روشن کن.";
          } else {
            moodGuidance =
              "حال‌وهوای امروز: امروز حال و انرژی کاربر عالی و درخشان بوده است؛ با ذوق و حرارت رفاقتی کنار او جشن بگیر و حس عشق، اعتمادبه‌نفس و سرزندگی‌اش را چند برابر کن.";
          }
        }

        const gratitudes = Array.isArray(record.gratitudes) ? record.gratitudes.join("، ") : "ثبت نشده";
        const thoughts = Array.isArray(record.thoughts) ? record.thoughts.join("، ") : "ثبت نشده";
        const emotions = Array.isArray(record.emotions) ? record.emotions.join("، ") : "ثبت نشده";
        const events = Array.isArray(record.events) ? record.events.join("، ") : "ثبت نشده";
        const qa = Array.isArray(record.qa)
          ? record.qa
              .map((q: { question?: string; answer?: string }) => `- ${q.question || ""}: ${q.answer || ""}`)
              .join("\n")
          : "";

        prompt = `نوشته و تجربه امروز کاربر را بخوان و دقیقاً بر اساس قوانین و ساختار زیر یک متن یکپارچه، روان و پرانرژی بنویس:

قوانین اصلی لحن و محتوا:
- لحن کاملاً صمیمی، رفیقانه و پرانرژی باشد؛ انگار یک دوست صمیمی دارد جوابش را می‌دهد.
- محتوا سرشار از عشق، حمایتگری، تحسین و حس «دیده شدن» باشد تا کاربر با خواندنش حالش خوب شود، اعتمادبه‌نفس بگیرد و انرژی بگیرد.
- به‌هیچ‌وجه نسخه روانشناختی نپیچ، نصیحت نکن، راهکار درمانی یا توصیه اصلاحی نده و از جملاتی مثل «باید»، «توصیه می‌کنم»، «از نظر روانشناسی»، «بهتر است»، «فردا این کار را بکن» یا «قدم بعدی این است که» استفاده نکن.
- هیچ عدد یا درصدی از امتیاز کاربر (مثل ۳۷، ۷۵، از ۱۰۰ یا درصد) را تکرار نکن و از جملات سنگین یا غمگین هم استفاده نکن.

ساختار ۶ بخشی متن (مجموعاً حدود ۱۴۰ کلمه؛ متن نهایی کاملاً یکپارچه، روان، بدون شماره‌گذاری یا تیتر بخش‌ها و همراه با ایموجی‌های گرم و مناسب باشد):
۱. استقبال از مشارکت (~۲۰ کلمه): بابت اینکه این حرف یا تجربه را به اشتراک گذاشته، صمیمانه خوش‌آمد بگو و قدرش را بدان.
۲. تحسین و تایید (~۲۵ کلمه): زیبایی، صداقت یا ارزشِ همان چیزهایی که در سپاسگزاری‌ها، افکار، احساسات یا ترازنامه گفته را به زبان گرم و ساده تحسین کن.
۳. عشق و همراهی (~۲۵ کلمه): به او حس بده که بودنش چقدر قشنگ و مهم است و کنارت کاملاً پذیرفته و عزیز است.
۴. اعتمادبه‌نفس (~۲۵ کلمه): بدون نصیحت کردن، به او یادآوری کن که چقدر توانمند، اصیل و قابل اتکاست.
۵. انرژی و حال خوب (~۲۵ کلمه): با کلمات زنده و پرحرارت، حس شادی، سبکی و انگیزه مثبت در دلش روشن کن.
۶. پایان رفاقتی (~۲۰ کلمه): با یک جمله کوتاه، صمیمی و پرانرژی متن را ببند.

داده‌های امروز کاربر:
- ${moodGuidance}
- سپاسگزاری‌ها: ${gratitudes || "ثبت نشده"}
- افکار و احوال: ${thoughts || "ثبت نشده"}
${emotions && emotions !== "ثبت نشده" ? `- احساسات: ${emotions}\n` : ""}${events && events !== "ثبت نشده" ? `- اتفاقات: ${events}\n` : ""}${qa ? `- پاسخ‌های ترازنامه:\n${qa}` : ""}`;
      } else if (mode === "week" && Array.isArray(records) && records.length > 0) {
        const summaryLines = records.slice(-14).map((r: Record<string, unknown>, i: number) => {
          const g = Array.isArray(r.gratitudes) ? r.gratitudes.join("، ") : "";
          const t = Array.isArray(r.thoughts) ? r.thoughts.join("، ") : "";
          return `روز ${i + 1}: امتیاز ${r.moodScore ?? "-"}% | سپاسگزاری: ${g || "-"} | افکار/احوال: ${t || "-"}`;
        });
        prompt = `روند کاربر در «${weekLabel || "این هفته"}» را ببین و یک تحلیل هوشمند صمیمی و کوتاه بنویس:
${analysisStyleRules}

خلاصه روزها:
${summaryLines.join("\n")}`;
      } else {
        return res.status(400).json({ error: "اطلاعاتی برای تحلیل ارسال نشده است." });
      }

      const analysis = await generateAiText(prompt, systemPrompt, tone);
      res.json({ analysis });
    } catch (error) {
      const formatted = formatAiError(error);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // Step-focused AI guidance / Q&A chat
  app.post("/api/ai/chat", async (req, res) => {
    try {
      const { stepTitle, categoryLabel, questions, message, history, systemPrompt, tone } =
        req.body ?? {};

      if (typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "لطفاً پیام یا سوال خود را وارد کنید." });
      }

      const contextQuestions = Array.isArray(questions) && questions.length > 0
        ? `\nسوالات ترازنامه این بخش:\n${questions.slice(0, 12).map((q: string, idx: number) => `${idx + 1}. ${q}`).join("\n")}`
        : "";

      const historyText = Array.isArray(history) && history.length > 0
        ? `\nگفتگوی قبلی:\n${history
            .slice(-6)
            .map((m: { role?: string; text?: string }) =>
              `${m.role === "user" ? "کاربر" : "راهنما"}: ${String(m.text || "").slice(0, 800)}`
            )
            .join("\n")}\n`
        : "";

      const fullPrompt = `بخش فعلی: ${categoryLabel || "۱۲ قدم خودشناسی"} - ${stepTitle || "قدم"}
${contextQuestions}
${historyText}
پرسش کاربر: ${message.trim().slice(0, 2000)}`;

      const reply = await generateAiText(fullPrompt, systemPrompt, tone);
      res.json({ reply });
    } catch (error) {
      const formatted = formatAiError(error);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  const PORT = Number(process.env.PORT) || 3000;
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const disableHmr = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ...(disableHmr ? { watch: null } : {}),
      },
      plugins: disableHmr
        ? [
            {
              name: "disable-vite-client-ws",
              enforce: "post",
              transform(code, id) {
                if (
                  id.endsWith("client.mjs") &&
                  code.includes("transport.connect(createHMRHandler(handleMessage));")
                ) {
                  return {
                    code: code.replace(
                      "transport.connect(createHMRHandler(handleMessage));",
                      "/* HMR disabled: WebSocket connection skipped */"
                    ),
                    map: null,
                  };
                }
              },
            },
          ]
        : [],
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
