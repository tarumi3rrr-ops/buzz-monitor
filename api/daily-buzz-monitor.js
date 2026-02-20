import googleTrends from "google-trends-api";

export default async function handler(req, res) {
  try {
    if (req.method !== "GET") {
      return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    }

    const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL;
    const openaiKey = process.env.OPENAI_API_KEY;
    const model = process.env.OPENAI_MODEL || "gpt-5.2";
    const wordsRaw = process.env.BUZZ_WORDS || "";
    const minScore = Number(process.env.MIN_TRENDS_SCORE || "20");

    if (!slackWebhookUrl) return res.status(400).json({ ok: false, error: "SLACK_WEBHOOK_URL is missing" });
    if (!openaiKey) return res.status(400).json({ ok: false, error: "OPENAI_API_KEY is missing" });

    const words = wordsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (words.length === 0) return res.status(400).json({ ok: false, error: "BUZZ_WORDS is empty" });

    const todayJst = getJstDateString(new Date());
    const results = [];

    for (const keyword of words) {
      const series = await fetchDailyTrendsJP(keyword);
      const { today, yesterday } = pickLatestTwoDays(series);

      const spike = judgeSpike({ today, yesterday, minScore });

      if (!spike.isSpike) continue;

      const analysis = await analyzeWithOpenAI({
        openaiKey,
        model,
        keyword,
        todayJst,
        todayValue: today?.value ?? null,
        yesterdayValue: yesterday?.value ?? null,
        ratio: spike.ratio
      });

      results.push({
        keyword,
        todayValue: today?.value ?? null,
        yesterdayValue: yesterday?.value ?? null,
        ratio: spike.ratio,
        analysis
      });
    }

    const message = buildSlackMessage({ todayJst, results, wordsCount: words.length });
    await postToSlack(slackWebhookUrl, message);

    return res.status(200).json({ ok: true, date: todayJst, flagged: results.length });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}

async function fetchDailyTrendsJP(keyword) {
  const json = await googleTrends.interestOverTime({
    keyword,
    geo: "JP",
    timeframe: "today 1-m"
  });

  const parsed = JSON.parse(json);
  const timeline = parsed?.default?.timelineData || [];

  return timeline
    .map((t) => {
      const timeMs = Number(t.time) * 1000;
      const value = Array.isArray(t.value) ? t.value[0] : null;
      const dateJst = getJstDateString(new Date(timeMs));
      return { dateJst, value: Number(value ?? 0) };
    })
    .reduce((acc, cur) => {
      const prev = acc.get(cur.dateJst) ?? 0;
      acc.set(cur.dateJst, Math.max(prev, cur.value));
      return acc;
    }, new Map());

  // Map返しだと扱いづらいので、最後に配列にして返す
}

function pickLatestTwoDays(mapOrUndefined) {
  const m = mapOrUndefined instanceof Map ? mapOrUndefined : new Map();
  const keys = Array.from(m.keys()).sort(); // YYYY-MM-DDなのでソートでOK
  const last = keys[keys.length - 1];
  const prev = keys[keys.length - 2];

  const today = last ? { dateJst: last, value: m.get(last) } : null;
  const yesterday = prev ? { dateJst: prev, value: m.get(prev) } : null;

  return { today, yesterday };
}

function judgeSpike({ today, yesterday, minScore }) {
  const t = Number(today?.value ?? 0);
  const y = Number(yesterday?.value ?? 0);

  // 足切り（今日の絶対量が小さすぎる誤検知を防ぐ）
  if (t < minScore) return { isSpike: false, ratio: null };

  // 昨日が0の場合は、急増扱いにしつつ、誤爆を避けるため今日がminScore以上の時だけ許可
  if (y <= 0) return { isSpike: true, ratio: Infinity };

  const ratio = t / y;
  return { isSpike: ratio >= 1.5, ratio };
}

async function analyzeWithOpenAI({ openaiKey, model, keyword, todayJst, todayValue, yesterdayValue, ratio }) {
  const prompt = [
    "あなたは検索ワードのスパイク原因を推定する分析AIです。",
    "入力はGoogle Trends（日本）の前日比スパイク検知結果です。",
    "外部検索はできない前提で、起こりやすい原因を仮説としてランキングしてください。",
    "",
    "出力ルール:",
    "・原因分類はA メディア露出 / B インフルエンサー / C 炎上・ネガティブ / D 商品リリース / E 外部イベント の5分類",
    "・仮説は1位〜3位、各50〜80文字程度で簡潔に",
    "・確率%を必ず付ける（合計100でなくてよい）",
    "・最後に追加で確認すべき検索語を3つ出す",
    "",
    "入力:",
    `・対象ワード: ${keyword}`,
    `・日付: ${todayJst}`,
    `・今日スコア: ${todayValue}`,
    `・昨日スコア: ${yesterdayValue}`,
    `・前日比: ${ratio === Infinity ? "Inf" : (Math.round(ratio * 100) / 100).toString()}`
  ].join("\n");

  const resp = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${openaiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      input: prompt
    })
  });

  if (!resp.ok) {
    const t = await resp.text();
    throw new Error(`OpenAI API error: ${resp.status} ${t}`);
  }

  const data = await resp.json();
  const text = extractTextFromResponses(data);
  return text || "分析結果の取得に失敗しました。";
}

function extractTextFromResponses(data) {
  try {
    const output = data.output || [];
    let all = "";
    for (const item of output) {
      const content = item.content || [];
      for (const c of content) {
        if (c.type === "output_text" && typeof c.text === "string") all += c.text;
      }
      if (all) all += "\n";
    }
    return all.trim();
  } catch {
    return "";
  }
}

function buildSlackMessage({ todayJst, results, wordsCount }) {
  if (!results.length) {
    return [
      `日次バズ監視レポート ${todayJst}`,
      `監視ワード数: ${wordsCount}`,
      "本日はスパイク検知なし。"
    ].join("\n");
  }

  const lines = [];
  lines.push(`日次バズ監視レポート ${todayJst}`);
  lines.push(`監視ワード数: ${wordsCount}`);
  lines.push(`検知: ${results.length}件`);
  lines.push("");

  results.forEach((r, i) => {
    const ratioStr = r.ratio === Infinity ? "Inf" : `${Math.round(r.ratio * 100)}%`;
    lines.push(`${i + 1}. ${r.keyword}（前日比: ${ratioStr} / 今日: ${r.todayValue} / 昨日: ${r.yesterdayValue}）`);
    lines.push(r.analysis);
    lines.push("");
  });

  return lines.join("\n").trim();
}

async function postToSlack(webhookUrl, text) {
  const resp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text })
  });
  if (!resp.ok) {
    const t = await resp.text();
    throw new Error(`Slack webhook error: ${resp.status} ${t}`);
  }
}

function getJstDateString(date) {
  const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(jst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
