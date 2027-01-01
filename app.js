/* VCP Watchlist PWA - Client-side Alpaca IEX Quote Viewer */
"use strict";

const STORAGE_KEY = "vcp_alpaca_settings_v1";
const DATA_BASE_URL = "https://data.alpaca.markets";
const INDEX_SYMBOLS = ["DIA", "QQQ", "SPY"];
const REQUEST_TIMEOUT_MS = 10000;
const LEVELS_PATH = "output/vcp_candidates.json";
const JLAW_LEVELS_PATH = "data/jlaw_signals.json";
const POSITIONS_PATH = "data/my_positions.json";
const LEVELS_TTL_MS = 5 * 60 * 1000;
const POSITIONS_TTL_MS = 60 * 1000;
const LEVELS_RETRY_MS = 60 * 1000;
const LEVELS_STALE_DAYS = 4;

const DEFAULT_SETTINGS = {
  apiKey: "",
  secretKey: "",
  watchlistName: "VCP",
  baseUrl: "https://paper-api.alpaca.markets",
  refreshSec: 10,
  colorMode: "cn", // "cn" = 紅升綠跌, "us" = 綠升紅跌
  ghToken: "", // read-only GitHub token for the private vcp_auto_bot repo (optional)
  ghRepo: "4w7k59m5b6-ship-it/vcp_auto_bot",
  jlawGhRepo: "4w7k59m5b6-ship-it/jlaw_quant_bot", // optional JLaw signals merge source
  accountUsd: 0, // 本金 (USD)，0 表示隱藏入市量建議
  riskPct: 1.0, // 單筆最大止損風險 %
  maxPosPct: 20.0, // 單一持倉佔本金上限 %
};

/**
 * Pure helper functions (also exported for Node unit verification)
 */
function computeRowMetrics(asset, snapshot) {
  const symbol = String(asset.symbol || "").toUpperCase();
  const rawName = String(asset.name || symbol).trim();
  const name = rawName.length > 26 ? rawName.slice(0, 26) + "…" : rawName;

  if (!snapshot) {
    return {
      symbol,
      name,
      price: null,
      prevClose: null,
      changePct: null,
      volume: null,
      dailyBarT: null,
      avgVolume: null,
      volRatio: null,
    };
  }

  const tradePrice = snapshot.latestTrade && typeof snapshot.latestTrade.p === "number"
    ? snapshot.latestTrade.p
    : null;
  const dailyClose = snapshot.dailyBar && typeof snapshot.dailyBar.c === "number"
    ? snapshot.dailyBar.c
    : null;
  const prevClose = snapshot.prevDailyBar && typeof snapshot.prevDailyBar.c === "number"
    ? snapshot.prevDailyBar.c
    : null;

  const price = tradePrice ?? dailyClose ?? prevClose;
  const changePct =
    price !== null && prevClose !== null && prevClose > 0
      ? ((price - prevClose) / prevClose) * 100
      : null;

  const volume = snapshot.dailyBar && typeof snapshot.dailyBar.v === "number"
    ? snapshot.dailyBar.v
    : null;
  const dayHigh = snapshot.dailyBar && typeof snapshot.dailyBar.h === "number"
    ? snapshot.dailyBar.h
    : null;
  const dayLow = snapshot.dailyBar && typeof snapshot.dailyBar.l === "number"
    ? snapshot.dailyBar.l
    : null;

  const dailyBarT = snapshot.dailyBar && snapshot.dailyBar.t ? snapshot.dailyBar.t : null;
  return {
    symbol,
    name,
    price,
    prevClose,
    changePct,
    volume,
    dayHigh,
    dayLow,
    dailyBarT,
    avgVolume: null,
    volRatio: null,
    volSource: volume !== null ? "IEX" : null,
  };
}

/** ET calendar date (YYYY-MM-DD) for a given instant. */
function etDateString(now) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Empirical US regular-session (09:30-16:00 ET) cumulative volume curve (U-shaped).
 * Returns 1 when the latest daily bar is not today's live session (pre-market,
 * after close, weekend, holiday) and null during the noisy first 15 minutes.
 */
const INTRADAY_VOL_CURVE = [
  [0, 0.0],
  [15, 0.11],
  [30, 0.19],
  [60, 0.30],
  [120, 0.46],
  [180, 0.58],
  [240, 0.69],
  [300, 0.80],
  [360, 0.90],
  [390, 1.0],
];

function getSessionFraction(dailyBarT, now = new Date()) {
  if (!dailyBarT || String(dailyBarT).slice(0, 10) !== etDateString(now)) return 1;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const pick = (t) => parseInt(parts.find((p) => p.type === t).value, 10);
  const hour = pick("hour") % 24;
  const mins = hour * 60 + pick("minute");
  const OPEN = 570;
  const CLOSE = 960;
  if (mins < OPEN || mins >= CLOSE) return 1;
  const elapsed = mins - OPEN;
  if (elapsed < 15) return null;
  for (let i = 1; i < INTRADAY_VOL_CURVE.length; i++) {
    const [t1, f1] = INTRADAY_VOL_CURVE[i];
    if (elapsed <= t1) {
      const [t0, f0] = INTRADAY_VOL_CURVE[i - 1];
      return f0 + ((elapsed - t0) / (t1 - t0)) * (f1 - f0);
    }
  }
  return 1;
}

/** Mean daily volume of the last maxDays completed bars (excluding the live day). */
function avgVolumeFromBars(bars, excludeDate, maxDays = 30, minDays = 5) {
  if (!Array.isArray(bars)) return null;
  const vols = bars
    .filter((b) => b && typeof b.v === "number" && String(b.t).slice(0, 10) !== excludeDate)
    .map((b) => b.v)
    .slice(-maxDays);
  if (vols.length < minDays) return null;
  return vols.reduce((a, b) => a + b, 0) / vols.length;
}

/** Time-adjusted relative volume: today / (avg * sessionFraction). */
function computeVolRatio(volume, avgVolume, fraction) {
  if (volume === null || avgVolume === null || fraction === null) return null;
  if (!(avgVolume > 0) || !(fraction > 0)) return null;
  return volume / (avgVolume * fraction);
}

function formatRatio(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return `${val.toFixed(1)}x`;
}

function formatPrice(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return Number(val).toFixed(2);
}

function formatChangePct(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

function formatVolume(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  if (val >= 1e8) return `${(val / 1e8).toFixed(2)}億`;
  if (val >= 1e4) {
    const wan = val / 1e4;
    return wan >= 100 ? `${wan.toFixed(1)}萬` : `${wan.toFixed(2)}萬`;
  }
  return Math.round(val).toLocaleString("en-US");
}

function getRowAiScore(row) {
  if (typeof row.aiScore === "number" && Number.isFinite(row.aiScore)) return row.aiScore;
  const lv = row.levels;
  if (lv && typeof lv.aiScore === "number" && Number.isFinite(lv.aiScore)) return lv.aiScore;
  return null;
}

function getRowJlawScore(row) {
  if (typeof row.jlawScore === "number" && Number.isFinite(row.jlawScore)) return row.jlawScore;
  const jl = row.levels && row.levels.jlaw;
  if (jl && typeof jl.scoreTotal === "number" && Number.isFinite(jl.scoreTotal)) return jl.scoreTotal;
  return null;
}

function compareJlawScoreFallback(a, b) {
  const ja = getRowJlawScore(a);
  const jb = getRowJlawScore(b);
  if (ja !== null && jb !== null && ja !== jb) return jb - ja;
  if (ja === null && jb !== null) return 1;
  if (ja !== null && jb === null) return -1;
  return a.symbol.localeCompare(b.symbol);
}

function sortRows(rows, sortKey, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === "symbol") {
      return a.symbol.localeCompare(b.symbol) * dir;
    }
    if (sortKey === "aiScore") {
      const va = getRowAiScore(a);
      const vb = getRowAiScore(b);
      if (va === null && vb === null) return compareJlawScoreFallback(a, b);
      if (va === null) return 1;
      if (vb === null) return -1;
      if (va !== vb) return (va - vb) * dir;
      return compareJlawScoreFallback(a, b);
    }
    const va = a[sortKey];
    const vb = b[sortKey];
    const aMissing = va === null || va === undefined || Number.isNaN(va);
    const bMissing = vb === null || vb === undefined || Number.isNaN(vb);
    if (aMissing && bMissing) return a.symbol.localeCompare(b.symbol);
    if (aMissing) return 1;
    if (bMissing) return -1;
    if (va === vb) return a.symbol.localeCompare(b.symbol);
    return (va - vb) * dir;
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeLevelSymbol(ticker) {
  return String(ticker || "").trim().toUpperCase().replace(/-/g, ".");
}

function positiveNumOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

const SECTOR_LABELS_ZH = {
  Technology: "科技",
  Healthcare: "醫療保健",
  "Financial Services": "金融",
  Industrials: "工業",
  "Consumer Cyclical": "非必需消費",
  "Consumer Defensive": "必需消費",
  "Communication Services": "通訊服務",
  Energy: "能源",
  "Basic Materials": "原物料",
  "Real Estate": "房地產",
  Utilities: "公用事業",
};

function cleanSectorText(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const lo = s.toLowerCase();
  if (lo === "unknown" || lo === "none" || lo === "n/a") return "";
  return s;
}

function formatSectorZh(sector) {
  const s = cleanSectorText(sector);
  if (!s) return "";
  return SECTOR_LABELS_ZH[s] || s;
}

const JLAW_EDGE_LABELS = {
  BOL_FLIP_SUPPORT: "前高互換(BOL)",
  MA_ZONE_SUPPORT: "均線支持帶(10/20EMA)",
  LOW_VOL_PULLBACK: "低量拉回",
  RS_LINE_RESONANCE: "RS線60日新高",
  EARNINGS_OR_GAP_CATALYST: "業績/跳空催化",
};

function formatVolCompact(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(Math.round(n));
}

/** Build {SYMBOL: {a, b, pivot, stop, chaseA, chaseB, aiScore, jlaw}} from jlaw_signals.json. */
function parseJlawLevels(json) {
  const map = {};
  if (!json || typeof json !== "object") return map;
  for (const list of [json.actionable_setups, json.watchlist_vcp]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const sym = normalizeLevelSymbol(item && item.ticker);
      if (!sym || map[sym]) continue;
      const entry = positiveNumOrNull(item.entry_price);
      const pivot = positiveNumOrNull(item.pivot_price);
      const stop = positiveNumOrNull(item.stop_loss);
      const cl = item && typeof item.intraday_checklist === "object" ? item.intraday_checklist : null;
      const pp = item && typeof item.position_plan === "object" ? item.position_plan : null;
      const tlBreak = cl ? positiveNumOrNull(cl.trendline_break_price) : null;
      const tlCap = cl ? positiveNumOrNull(cl.trendline_max_chase) : null;
      const pivCap = cl ? positiveNumOrNull(cl.pivot_max_chase) : (pivot ? Math.round(pivot * 1.02 * 100) / 100 : null);
      const isBreakout = String(item.setup_type || "").includes("BREAKOUT");
      const bTrigger = tlBreak || pivot;
      const bChase = tlBreak ? tlCap : pivCap;
      map[sym] = {
        a: entry,
        b: bTrigger && bTrigger !== entry ? bTrigger : null,
        pivot,
        stop,
        chaseA: entry && isBreakout ? Math.round(entry * 1.02 * 100) / 100 : null,
        chaseB: bTrigger && bTrigger !== entry ? bChase : null,
        aiScore: positiveNumOrNull(item.ai_score),
        sector: cleanSectorText(item.sector),
        industryGroup: cleanSectorText(item.industry_group),
        source: "jlaw",
        jlaw: {
          setupType: String(item.setup_type || ""),
          scoreTotal: positiveNumOrNull(item.score_total),
          rsRating: positiveNumOrNull(item.rs_rating),
          fundamentalStatus: item.fundamental_status ? String(item.fundamental_status) : "",
          daysToEarnings: typeof item.days_to_earnings === "number" && Number.isFinite(item.days_to_earnings)
            ? Math.round(item.days_to_earnings)
            : null,
          edgesHit: Array.isArray(item.edges_hit) ? item.edges_hit.map(String) : [],
          stopPct: typeof item.stop_pct === "number" && Number.isFinite(item.stop_pct) ? item.stop_pct : null,
          aiVerdict: item.ai_verdict ? String(item.ai_verdict) : "",
          aiStatus: item.ai_status ? String(item.ai_status) : "",
          checklist: cl
            ? {
                ema10: positiveNumOrNull(cl.ema10),
                ema20: positiveNumOrNull(cl.ema20),
                pullbackLow: positiveNumOrNull(cl.pullback_zone_low),
                pullbackHigh: positiveNumOrNull(cl.pullback_zone_high),
                pivotPrice: positiveNumOrNull(cl.pivot_price) || pivot,
                pivotMaxChase: pivCap,
                trendlineBreak: tlBreak,
                trendlineMaxChase: tlCap,
                avgVol50d: positiveNumOrNull(cl.avg_vol_50d),
                prevVol: positiveNumOrNull(cl.prev_vol),
                breakoutVolMin: positiveNumOrNull(cl.breakout_vol_min),
                pullbackVolMax: positiveNumOrNull(cl.pullback_vol_max),
              }
            : null,
          plan: pp
            ? {
                shares: typeof pp.shares === "number" && Number.isFinite(pp.shares) ? Math.round(pp.shares) : null,
                positionPct: typeof pp.position_pct === "number" && Number.isFinite(pp.position_pct) ? pp.position_pct : null,
                riskDollars: positiveNumOrNull(pp.risk_dollars),
                gapLossDollars: positiveNumOrNull(pp.gap_loss_dollars),
                beTrigger: positiveNumOrNull(pp.breakeven_trigger_price),
                beStop: entry ? Math.round(entry * 1.005 * 100) / 100 : null,
                target4r: positiveNumOrNull(pp.target_4r_price),
                target5r: positiveNumOrNull(pp.target_5r_price),
              }
            : null,
        },
      };
    }
  }
  return map;
}

/** Compute live U-curve projected EOD volume and JLaw breakout/pullback signal badge. */
function computeJlawIntradaySignal(row, levels, sessionFraction) {
  if (!row || !levels || levels.source !== "jlaw" || !levels.jlaw) return null;
  if (sessionFraction === null) {
    return {
      code: "early",
      text: "⏳ 開市頭15m量能未穩（暫不判定放量/縮量）",
      cls: "jlaw-pill-neutral",
      projectedVol: null,
      ratio: null,
    };
  }
  const cl = levels.jlaw.checklist;
  const frac = typeof sessionFraction === "number" && sessionFraction > 0 ? sessionFraction : 1;
  const volPrefix = frac < 1 ? "預估全日" : "收市量";
  const projectedVol = typeof row.volume === "number" && row.volume > 0 ? row.volume / frac : null;
  const avgRef = (cl && cl.avgVol50d) || row.avgVolume;
  const ratio = projectedVol !== null && avgRef > 0 ? projectedVol / avgRef : row.volRatio;
  const volSummary = projectedVol !== null && ratio !== null
    ? `（${volPrefix} ${formatVolCompact(projectedVol)} / ${ratio.toFixed(1)}x）`
    : "";

  const price = row.price;
  if (typeof price !== "number" || !(price > 0)) {
    return volSummary
      ? { code: "vol_only", text: volSummary.slice(1, -1), cls: "jlaw-pill-neutral", projectedVol, ratio }
      : null;
  }

  if (levels.stop !== null && price <= levels.stop) {
    return { code: "stop", text: `🔴 跌穿止損 $${levels.stop.toFixed(2)}${volSummary}`, cls: "jlaw-pill-warn", projectedVol, ratio };
  }

  const breakRef = (cl && cl.trendlineBreak) || (cl && cl.pivotPrice) || levels.pivot;
  if (breakRef !== null && price >= breakRef) {
    if (ratio !== null && ratio >= 1.4) {
      return { code: "breakout_ok", text: `🔥 突破放量達標${volSummary}`, cls: "jlaw-pill-hot", projectedVol, ratio };
    }
    if (ratio !== null && ratio < 1.0) {
      return { code: "breakout_low_vol", text: `⚠️ 破位但量不足${volSummary}`, cls: "jlaw-pill-warn", projectedVol, ratio };
    }
    return { code: "breakout_watch", text: `🟡 破位觀察量能${volSummary}`, cls: "jlaw-pill-neutral", projectedVol, ratio };
  }

  if (cl && cl.pullbackLow !== null && cl.pullbackHigh !== null && price >= cl.pullbackLow * 0.995 && price <= cl.pullbackHigh * 1.005) {
    if (ratio !== null && ratio < 0.75) {
      if (frac < 0.58) {
        return { code: "pullback_early", text: `🟡 暫縮量待尾市確認${volSummary}`, cls: "jlaw-pill-neutral", projectedVol, ratio };
      }
      return { code: "pullback_ok", text: `🟢 回踩縮量達標${volSummary}`, cls: "jlaw-pill-ok", projectedVol, ratio };
    }
    if (ratio !== null && ratio >= 1.2) {
      return { code: "pullback_heavy", text: `⚠️ 回踩放量留意${volSummary}`, cls: "jlaw-pill-warn", projectedVol, ratio };
    }
    return { code: "pullback_zone", text: `🔵 位於回踩區${volSummary}`, cls: "jlaw-pill-neutral", projectedVol, ratio };
  }

  if (volSummary) {
    return { code: "watch", text: `📊 ${volPrefix} ${formatVolCompact(projectedVol)} (${ratio.toFixed(1)}x)`, cls: "jlaw-pill-neutral", projectedVol, ratio };
  }
  return null;
}

/** Render concise HTML checklist panel for JLaw-sourced rows (XSS-escaped, graceful on legacy JSON). */
function formatJlawChecklistHtml(levels, isStale, row = null) {
  if (!levels || levels.source !== "jlaw" || !levels.jlaw) return "";
  const j = levels.jlaw;
  const rows = [];

  if (row) {
    const liveSig = computeJlawIntradaySignal(row, levels, row.sessionFraction);
    if (liveSig && liveSig.text) {
      rows.push(`<div class="jlaw-row"><span class="jlaw-live-pill ${liveSig.cls}">${escapeHtml(liveSig.text)}</span></div>`);
    }
  }

  const metaParts = [];
  if (j.setupType) metaParts.push(`<span class="jlaw-tag">${escapeHtml(j.setupType)}</span>`);
  if (levels.industryGroup) metaParts.push(escapeHtml(levels.industryGroup));
  if (typeof j.scoreTotal === "number") metaParts.push(`評分 <b>${j.scoreTotal.toFixed(1)}</b>`);
  if (typeof j.rsRating === "number") metaParts.push(`RS ${Math.round(j.rsRating)}`);
  if (j.fundamentalStatus) metaParts.push(`基本面 ${escapeHtml(j.fundamentalStatus)}`);
  if (typeof j.daysToEarnings === "number") {
    const warn = j.daysToEarnings >= 0 && j.daysToEarnings <= 5 ? "⚠️" : "";
    metaParts.push(`${warn}財報 ${j.daysToEarnings}d`);
  }
  if (typeof levels.aiScore === "number") {
    const verd = j.aiVerdict ? `(${escapeHtml(j.aiVerdict)})` : "";
    metaParts.push(`AI <b>${levels.aiScore.toFixed(1)}</b>${verd}`);
  }
  if (metaParts.length) rows.push(`<div class="jlaw-row jlaw-meta">${metaParts.join(" · ")}</div>`);

  if (j.edgesHit && j.edgesHit.length) {
    const labels = j.edgesHit.map((e) => JLAW_EDGE_LABELS[e] || e).map(escapeHtml);
    rows.push(`<div class="jlaw-row">優勢(${labels.length})：${labels.join(" ＋ ")}</div>`);
  }

  const cl = j.checklist;
  if (cl) {
    const pbParts = [];
    if (typeof cl.pullbackLow === "number" && typeof cl.pullbackHigh === "number") {
      pbParts.push(`🅰 回踩 <b>$${cl.pullbackLow.toFixed(2)}–$${cl.pullbackHigh.toFixed(2)}</b>`);
    }
    if (typeof cl.ema10 === "number" && typeof cl.ema20 === "number") {
      pbParts.push(`(10E ${cl.ema10.toFixed(2)} / 20E ${cl.ema20.toFixed(2)})`);
    }
    if (typeof cl.pullbackVolMax === "number") {
      const avgTxt = typeof cl.avgVol50d === "number" ? ` / 50D ${formatVolCompact(cl.avgVol50d)}` : "";
      pbParts.push(`縮量 &lt;<b>${formatVolCompact(cl.pullbackVolMax)}</b>${avgTxt}`);
    }
    if (pbParts.length) rows.push(`<div class="jlaw-row">${pbParts.join(" · ")}</div>`);

    const boParts = [];
    if (typeof cl.trendlineBreak === "number") {
      const cap = typeof cl.trendlineMaxChase === "number" ? ` (≤${cl.trendlineMaxChase.toFixed(2)})` : "";
      boParts.push(`斜線 <b>$${cl.trendlineBreak.toFixed(2)}</b>${cap}`);
    }
    if (typeof cl.pivotPrice === "number") {
      const cap = typeof cl.pivotMaxChase === "number" ? ` (≤${cl.pivotMaxChase.toFixed(2)})` : "";
      boParts.push(`Pivot <b>$${cl.pivotPrice.toFixed(2)}</b>${cap}`);
    }
    if (typeof cl.breakoutVolMin === "number") {
      const prevTxt = typeof cl.prevVol === "number" ? ` / 昨量 ${formatVolCompact(cl.prevVol)}` : "";
      boParts.push(`放量 &gt;<b>${formatVolCompact(cl.breakoutVolMin)}</b>${prevTxt}`);
    }
    if (boParts.length) rows.push(`<div class="jlaw-row">🅱 突破 ${boParts.join(" · ")}</div>`);
  }

  const pp = j.plan;
  if (pp && (pp.shares || pp.beTrigger || pp.target4r)) {
    const riskParts = [];
    if (pp.shares) {
      const pctTxt = typeof pp.positionPct === "number" ? ` (${(pp.positionPct * 100).toFixed(1)}%)` : "";
      riskParts.push(`建議 <b>${pp.shares}股</b>${pctTxt}`);
    }
    if (typeof pp.riskDollars === "number") riskParts.push(`止損虧 $${Math.round(pp.riskDollars)}`);
    if (typeof pp.gapLossDollars === "number") riskParts.push(`跳空 $${Math.round(pp.gapLossDollars)}`);
    if (typeof pp.beTrigger === "number" && typeof pp.beStop === "number") {
      riskParts.push(`+10%見 $${pp.beTrigger.toFixed(2)} 保本 $${pp.beStop.toFixed(2)}`);
    }
    if (typeof pp.target4r === "number" && typeof pp.target5r === "number") {
      riskParts.push(`4R–5R <b>$${pp.target4r.toFixed(2)}–$${pp.target5r.toFixed(2)}</b>`);
    }
    if (riskParts.length) rows.push(`<div class="jlaw-row jlaw-risk">${riskParts.join(" · ")}</div>`);
  }

  if (j.aiStatus) {
    rows.push(`<div class="jlaw-row jlaw-ai-note">↳ ${escapeHtml(j.aiStatus)}</div>`);
  }
  if (!rows.length) return "";
  return `<div class="jlaw-checklist${isStale ? " stale" : ""}">${rows.join("")}</div>`;
}

/** Build {SYMBOL: {a, b, pivot, stop, chaseA, chaseB, aiScore}} from vcp_candidates.json or jlaw_signals.json. */
function parseLevels(json) {
  const map = {};
  if (!json || typeof json !== "object") return map;
  if (json.spec_version === "v2" || Array.isArray(json.actionable_setups) || Array.isArray(json.watchlist_vcp)) {
    return parseJlawLevels(json);
  }
  for (const list of [json.tier1, json.tier2, json.all_reviewed]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const sym = normalizeLevelSymbol(item && item.ticker);
      if (!sym || map[sym]) continue;
      map[sym] = {
        a: positiveNumOrNull(item.entry_a_price),
        b: positiveNumOrNull(item.entry_b_price),
        pivot: positiveNumOrNull(item.pivot_price),
        stop: positiveNumOrNull(item.stop_price),
        chaseA: positiveNumOrNull(item.chase_a_price),
        chaseB: positiveNumOrNull(item.chase_b_price),
        aiScore: positiveNumOrNull(item.ai_score),
        sector: cleanSectorText(item.sector),
        industryGroup: cleanSectorText(item.industry_group || item.industry),
      };
    }
  }
  return map;
}

/** Match vcp_auto_bot VIX exposure ceiling: VIX >= 25 -> 50%, >= 20 -> 75%, else 100%. */
function parseExposureCeiling(json) {
  const raw = json && json.market_filter ? json.market_filter.vix_str : "";
  const vix = parseFloat(String(raw || ""));
  if (!Number.isFinite(vix) || vix <= 0) return 100;
  if (vix >= 25) return 50;
  if (vix >= 20) return 75;
  return 100;
}

/** Match gha-utils get_vcp_rating_band multiplier (ai_score on 0-10 scale). */
function getRatingMultiplier(aiScore) {
  if (aiScore === null || aiScore === undefined) return 1.0;
  const s100 = aiScore * 10;
  if (s100 >= 90) return 1.75;
  if (s100 >= 80) return 1.0;
  if (s100 >= 70) return 0.75;
  return 0.0;
}

/**
 * Position sizing matching gha-utils compute_breakout_position_plan.
 * planMult = 0.5 for Plan A (pilot half-size) and 1.0 for Plan B (full confirmation).
 */
function computePositionShares(entry, stop, worstEntry, opts) {
  const accountUsd = Number(opts && opts.accountUsd);
  const riskPct = Number(opts && opts.riskPct);
  const maxPosPct = Number(opts && opts.maxPosPct);
  const exposureCeilingPct = Number(opts && opts.exposureCeilingPct != null ? opts.exposureCeilingPct : 100);
  const planMult = Number(opts && opts.planMult != null ? opts.planMult : 1.0);
  const maxStopRiskPct = 8.0;

  if (
    !entry || !stop || entry <= 0 || stop <= 0 || entry <= stop ||
    !(accountUsd > 0) || !(riskPct > 0) || !(maxPosPct > 0) ||
    !(exposureCeilingPct > 0) || !(planMult > 0)
  ) {
    return null;
  }

  const consEntry = worstEntry && worstEntry >= entry ? worstEntry : entry;
  const riskPerShare = consEntry - stop;
  if (!(riskPerShare > 0)) return null;

  const stopDistPct = (riskPerShare / consEntry) * 100;
  if (stopDistPct > maxStopRiskPct) {
    return { shares: 0, valueUsd: 0, reason: "stop_wide", stopDistPct };
  }

  const ratingMult = getRatingMultiplier(opts ? opts.aiScore : null);
  const scale = Math.min(1, Math.max(0, exposureCeilingPct / 100));
  const effRiskPct = riskPct * ratingMult * scale * planMult;
  if (!(effRiskPct > 0)) return null;

  const effMaxPosPct = Math.min(maxPosPct, exposureCeilingPct) * planMult;
  const sharesByRisk = Math.floor((accountUsd * (effRiskPct / 100)) / riskPerShare);
  const sharesByCap = Math.floor((accountUsd * (effMaxPosPct / 100)) / consEntry);
  const shares = Math.max(0, Math.min(sharesByRisk, sharesByCap));
  const valueUsd = shares * consEntry;
  const reason = shares === 0 ? "cap_zero" : (sharesByCap < sharesByRisk ? "cap" : "risk");

  return { shares, valueUsd, reason, stopDistPct };
}

function formatUsdShort(val) {
  if (!Number.isFinite(val) || val <= 0) return "$0";
  if (val >= 1000) return `$${(val / 1000).toFixed(1)}k`;
  return `$${Math.round(val)}`;
}

function formatOnePlanSize(label, plan) {
  if (!plan) return "";
  if (plan.reason === "stop_wide") return `${label} 0股(止損>8%)`;
  if (plan.shares === 0) return `${label} 0股(超上限)`;
  return `${label} ${plan.shares}股 (${formatUsdShort(plan.valueUsd)})`;
}

function formatSizingLine(levels, opts) {
  if (!levels || !opts || !(Number(opts.accountUsd) > 0) || levels.stop === null) return "";
  const baseOpts = {
    accountUsd: opts.accountUsd,
    riskPct: opts.riskPct,
    maxPosPct: opts.maxPosPct,
    exposureCeilingPct: opts.exposureCeilingPct,
    aiScore: levels.aiScore,
  };
  const parts = [];
  if (levels.a !== null) {
    const planA = computePositionShares(levels.a, levels.stop, levels.chaseA, { ...baseOpts, planMult: 0.5 });
    const txtA = formatOnePlanSize("A(半倉)", planA);
    if (txtA) parts.push(txtA);
  }
  if (levels.b !== null) {
    const planB = computePositionShares(levels.b, levels.stop, levels.chaseB, { ...baseOpts, planMult: 1.0 });
    const txtB = formatOnePlanSize("B(標準)", planB);
    if (txtB) parts.push(txtB);
  }
  return parts.length > 0 ? `倉位：${parts.join(" · ")}` : "";
}

/** Parse vcp_auto_bot naive HKT ("YYYY-MM-DD HH:MM:SS") or jlaw_quant_bot ISO-8601 timestamps. */
function parseUpdatedAt(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(s);
  if (m) {
    const d = new Date(`${m[1]}T${m[2]}+08:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const iso = new Date(s);
  return Number.isNaN(iso.getTime()) ? null : iso;
}

function isLevelsStale(updatedAt, now = new Date(), maxDays = LEVELS_STALE_DAYS) {
  if (!(updatedAt instanceof Date)) return true;
  return now.getTime() - updatedAt.getTime() > maxDays * 86400000;
}

function formatLevelsLine(levels) {
  if (!levels) return "";
  const parts = [];
  if (levels.a !== null) parts.push(`A ${levels.a.toFixed(2)}`);
  if (levels.b !== null) parts.push(`B ${levels.b.toFixed(2)}`);
  if (levels.pivot !== null && levels.pivot !== levels.b) parts.push(`P ${levels.pivot.toFixed(2)}`);
  if (levels.stop !== null) parts.push(`止損 ${levels.stop.toFixed(2)}`);
  return parts.join(" · ");
}

/** Distance of the live price to the B trigger (falls back to pivot). */
function triggerInfo(price, levels) {
  if (price === null || price === undefined || !levels) return null;
  const useB = levels.b !== null;
  const ref = useB ? levels.b : levels.pivot;
  if (ref === null || ref === undefined) return null;
  const pct = ((price - ref) / ref) * 100;
  return { label: useB ? "B" : "P", pct, broken: price >= ref };
}

function formatTrigger(info) {
  if (!info) return "";
  const sign = info.pct > 0 ? "+" : "";
  return `${info.broken ? "已破" : "距"}${info.label} ${sign}${info.pct.toFixed(1)}%`;
}

/**
 * Row breakout highlight tier:
 * - "b": price >= B (and <= chase limit) and volRatio >= minVolRatio and not fading
 * - "a": price >= A (and <= chase limit) and volRatio >= minVolRatio and not fading
 * - "": no highlight (suppressed when stale, market weak & <2x, over-chased, or upper-wick fade)
 */
function getBreakoutGuardNote(price, volRatio, levels, isStale = false, opts = {}) {
  if (
    isStale ||
    !levels ||
    typeof price !== "number" ||
    Number.isNaN(price) ||
    typeof volRatio !== "number" ||
    Number.isNaN(volRatio)
  ) {
    return null;
  }
  const minVol = opts && opts.marketWeak ? 2.0 : 1.5;
  if (volRatio < minVol) return null;

  const hasRange =
    typeof opts.dayHigh === "number" &&
    typeof opts.dayLow === "number" &&
    opts.dayHigh > opts.dayLow;
  const closePos = hasRange ? (price - opts.dayLow) / (opts.dayHigh - opts.dayLow) : 1.0;

  if (typeof levels.b === "number" && price >= levels.b) {
    const chaseLimB = typeof levels.chaseB === "number" ? levels.chaseB : levels.b * 1.03;
    if (closePos < 0.5) return { code: "fade", text: "⚠️ 衝高回落", cls: "pill-stop" };
    if (price > chaseLimB) return { code: "chase", text: "⚠️ 過追高線", cls: "pill-target" };
    return null;
  }
  if (typeof levels.a === "number" && price >= levels.a) {
    const chaseLimA = typeof levels.chaseA === "number" ? levels.chaseA : levels.a * 1.03;
    if (closePos < 0.5) return { code: "fade", text: "⚠️ 衝高回落", cls: "pill-stop" };
    if (price > chaseLimA) return { code: "chase", text: "⚠️ 過追高線", cls: "pill-target" };
    return null;
  }
  return null;
}

function getBreakoutTier(price, volRatio, levels, isStale = false, opts = {}) {
  if (
    isStale ||
    !levels ||
    typeof price !== "number" ||
    Number.isNaN(price) ||
    typeof volRatio !== "number" ||
    Number.isNaN(volRatio)
  ) {
    return "";
  }
  const minVol = opts && opts.marketWeak ? 2.0 : 1.5;
  if (volRatio < minVol) return "";

  const hasRange =
    typeof opts.dayHigh === "number" &&
    typeof opts.dayLow === "number" &&
    opts.dayHigh > opts.dayLow;
  if (hasRange && (price - opts.dayLow) / (opts.dayHigh - opts.dayLow) < 0.5) {
    return "";
  }

  if (typeof levels.b === "number" && price >= levels.b) {
    const chaseLimB = typeof levels.chaseB === "number" ? levels.chaseB : levels.b * 1.03;
    if (price <= chaseLimB) return "b";
  }
  if (typeof levels.a === "number" && price >= levels.a) {
    const chaseLimA = typeof levels.chaseA === "number" ? levels.chaseA : levels.a * 1.03;
    if (price <= chaseLimA) return "a";
  }
  return "";
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/** Pure UTF-8 <-> Base64 (works in both browsers and headless V8 without TextEncoder/atob). */
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeUtf8Base64(str) {
  const bytes = [];
  const s = unescape(encodeURIComponent(String(str)));
  for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += B64_CHARS[b0 >> 2];
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    out += has1 ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += has2 ? B64_CHARS[b2 & 63] : "=";
  }
  return out;
}

function decodeUtf8Base64(b64) {
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  let bin = "";
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i]);
    const c1 = B64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 3]);
    bin += String.fromCharCode((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) bin += String.fromCharCode(((c1 & 15) << 4) | (c2 >> 2));
    if (c3 >= 0) bin += String.fromCharCode(((c2 & 3) << 6) | c3);
  }
  return decodeURIComponent(escape(bin));
}

function parsePositionsJson(json) {
  const map = {};
  const raw = json && typeof json === "object" && json.positions && typeof json.positions === "object"
    ? json.positions
    : {};
  for (const [rawKey, item] of Object.entries(raw)) {
    if (!item || typeof item !== "object") continue;
    const sym = normalizeLevelSymbol(rawKey);
    const shares = positiveNumOrNull(Number(item.shares));
    const avgCost = positiveNumOrNull(Number(item.avg_cost));
    if (!sym || shares === null || avgCost === null) continue;
    map[sym] = {
      shares,
      avg_cost: round2(avgCost),
      stop_price: positiveNumOrNull(Number(item.stop_price)),
      target_2r: positiveNumOrNull(Number(item.target_2r)),
      target_3r: positiveNumOrNull(Number(item.target_3r)),
      entry_date: String(item.entry_date || "").slice(0, 10),
      note: String(item.note || "").trim().slice(0, 60),
    };
  }
  return map;
}

function computeDefaultTargets(avgCost, stopPrice) {
  const c = positiveNumOrNull(Number(avgCost));
  const s = positiveNumOrNull(Number(stopPrice));
  if (c === null || s === null || c <= s) {
    return { target2r: null, target3r: null };
  }
  const r = c - s;
  return { target2r: round2(c + 2 * r), target3r: round2(c + 3 * r) };
}

function computePositionPnl(price, pos) {
  if (typeof price !== "number" || Number.isNaN(price) || !pos || !(pos.shares > 0) || !(pos.avg_cost > 0)) {
    return null;
  }
  const costVal = pos.shares * pos.avg_cost;
  const marketValue = pos.shares * price;
  const pnlUsd = marketValue - costVal;
  const pnlPct = ((price - pos.avg_cost) / pos.avg_cost) * 100;
  return { pnlUsd, pnlPct, marketValue };
}

function getSellSignal(price, pos) {
  if (typeof price !== "number" || Number.isNaN(price) || !pos) return "";
  if (pos.stop_price !== null && price <= pos.stop_price) return "stop";
  if (pos.target_3r !== null && price >= pos.target_3r) return "3r";
  if (pos.target_2r !== null && price >= pos.target_2r) return "2r";
  return "";
}

function formatSignedUsd(val) {
  if (typeof val !== "number" || Number.isNaN(val)) return "—";
  const sign = val > 0 ? "+" : val < 0 ? "-" : "";
  const abs = Math.abs(val);
  return abs >= 1000 ? `${sign}$${(abs / 1000).toFixed(2)}k` : `${sign}$${abs.toFixed(0)}`;
}

// Export pure functions when running under Node.js for automated verification
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    computeRowMetrics,
    formatPrice,
    formatChangePct,
    formatVolume,
    sortRows,
    formatSectorZh,
    escapeHtml,
    etDateString,
    getSessionFraction,
    avgVolumeFromBars,
    computeVolRatio,
    formatRatio,
    normalizeLevelSymbol,
    parseLevels,
    parseJlawLevels,
    computeJlawIntradaySignal,
    formatJlawChecklistHtml,
    formatVolCompact,
    parseUpdatedAt,
    isLevelsStale,
    formatLevelsLine,
    triggerInfo,
    formatTrigger,
    getBreakoutTier,
    getBreakoutGuardNote,
    parseExposureCeiling,
    getRatingMultiplier,
    computePositionShares,
    formatUsdShort,
    formatSizingLine,
    encodeUtf8Base64,
    decodeUtf8Base64,
    parsePositionsJson,
    computeDefaultTargets,
    computePositionPnl,
    getSellSignal,
    formatSignedUsd,
  };
}

// Browser runtime
if (typeof window !== "undefined" && typeof document !== "undefined") {
  const state = {
    settings: { ...DEFAULT_SETTINGS },
    activeTab: "vcp", // "vcp" | "jlaw" | "positions"
    rows: [],
    jlawRows: [],
    posRows: [],
    sortKey: "changePct",
    sortDir: "desc",
    jlawLegendOpen: false,
    timerId: null,
    isFetching: false,
    barsCache: { key: "", map: {} },
    marketWeak: false,
    levels: { map: {}, jlawMap: {}, jlawActionableSymbols: [], jlawUpdatedAt: null, updatedAt: null, exposureCeilingPct: 100, ts: 0, sig: "", status: "off", error: "" },
    positions: { map: {}, sha: null, ts: 0, sig: "", status: "off", error: "" },
  };

  const els = {
    tabVcpBtn: document.getElementById("tabVcpBtn"),
    tabJlawBtn: document.getElementById("tabJlawBtn"),
    tabPosBtn: document.getElementById("tabPosBtn"),
    watchlistTitle: document.getElementById("watchlistTitle"),
    stockCountBadge: document.getElementById("stockCountBadge"),
    jlawCountBadge: document.getElementById("jlawCountBadge"),
    posCountBadge: document.getElementById("posCountBadge"),
    statusText: document.getElementById("statusText"),
    updatedAt: document.getElementById("updatedAt"),
    listContainer: document.getElementById("listContainer"),
    refreshBtn: document.getElementById("refreshBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    settingsModal: document.getElementById("settingsModal"),
    closeModalBtn: document.getElementById("closeModalBtn"),
    settingsForm: document.getElementById("settingsForm"),
    inputApiKey: document.getElementById("inputApiKey"),
    inputSecretKey: document.getElementById("inputSecretKey"),
    toggleSecretBtn: document.getElementById("toggleSecretBtn"),
    inputWatchlist: document.getElementById("inputWatchlist"),
    inputRefreshSec: document.getElementById("inputRefreshSec"),
    inputColorMode: document.getElementById("inputColorMode"),
    inputBaseUrl: document.getElementById("inputBaseUrl"),
    clearKeysBtn: document.getElementById("clearKeysBtn"),
    inputGhToken: document.getElementById("inputGhToken"),
    inputGhRepo: document.getElementById("inputGhRepo"),
    inputAccountUsd: document.getElementById("inputAccountUsd"),
    inputRiskPct: document.getElementById("inputRiskPct"),
    inputMaxPosPct: document.getElementById("inputMaxPosPct"),
    posModal: document.getElementById("posModal"),
    posModalTitle: document.getElementById("posModalTitle"),
    closePosModalBtn: document.getElementById("closePosModalBtn"),
    posModalErr: document.getElementById("posModalErr"),
    posForm: document.getElementById("posForm"),
    posSymbol: document.getElementById("posSymbol"),
    posShares: document.getElementById("posShares"),
    posAvgCost: document.getElementById("posAvgCost"),
    posStop: document.getElementById("posStop"),
    posTarget2r: document.getElementById("posTarget2r"),
    posTarget3r: document.getElementById("posTarget3r"),
    posNote: document.getElementById("posNote"),
    deletePosBtn: document.getElementById("deletePosBtn"),
    savePosBtn: document.getElementById("savePosBtn"),
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(next) {
    state.settings = { ...DEFAULT_SETTINGS, ...next };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
    applyThemeAndHeader();
  }

  function applyThemeAndHeader() {
    document.body.dataset.colorMode = state.settings.colorMode || "cn";
    els.watchlistTitle.textContent = state.settings.watchlistName || "VCP";
  }

  function setStatus(msg, isError = false) {
    els.statusText.textContent = msg;
    els.statusText.classList.toggle("error", isError);
  }

  async function alpacaFetch(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method: "GET",
        headers: {
          "APCA-API-KEY-ID": state.settings.apiKey,
          "APCA-API-SECRET-KEY": state.settings.secretKey,
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        const err = new Error(`HTTP ${resp.status}${errText ? ": " + errText.slice(0, 80) : ""}`);
        err.status = resp.status;
        throw err;
      }
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function updateIndexBar(snapshots) {
    const pctMap = {};
    for (const sym of INDEX_SYMBOLS) {
      const el = document.getElementById(`idx-${sym}`);
      const m = computeRowMetrics({ symbol: sym, name: sym }, snapshots[sym]);
      pctMap[sym] = m.changePct;
      if (!el) continue;
      el.textContent = formatChangePct(m.changePct);
      el.className = "market-val " + (m.changePct > 0 ? "up" : m.changePct < 0 ? "down" : "flat");
    }
    state.marketWeak =
      typeof pctMap.SPY === "number" &&
      typeof pctMap.QQQ === "number" &&
      pctMap.SPY <= -0.8 &&
      pctMap.QQQ <= -0.8;
  }

  function renderSortArrows() {
    document.querySelectorAll(".sort-btn").forEach((btn) => {
      const key = btn.dataset.sort;
      const active =
        key === state.sortKey || (key === "volume" && state.sortKey === "volRatio");
      btn.classList.toggle("active", active);
      const arrowEl = btn.querySelector(".sort-arrow");
      if (!arrowEl) return;
      if (key === "volume") {
        const lbl = document.getElementById("volLabel");
        if (lbl) lbl.textContent = state.sortKey === "volRatio" ? "量比" : "成交量";
      }
      if (active) {
        arrowEl.textContent = state.sortDir === "desc" ? "↓" : "↑";
      } else {
        arrowEl.textContent = key === "symbol" ? "" : "↕";
      }
    });
  }

  function renderTabs() {
    const isVcp = state.activeTab === "vcp";
    const isJlaw = state.activeTab === "jlaw";
    const isPos = state.activeTab === "positions";
    els.tabVcpBtn.classList.toggle("active", isVcp);
    els.tabVcpBtn.setAttribute("aria-selected", String(isVcp));
    if (els.tabJlawBtn) {
      els.tabJlawBtn.classList.toggle("active", isJlaw);
      els.tabJlawBtn.setAttribute("aria-selected", String(isJlaw));
    }
    els.tabPosBtn.classList.toggle("active", isPos);
    els.tabPosBtn.setAttribute("aria-selected", String(isPos));
    els.stockCountBadge.textContent = String(state.rows.length);
    if (els.jlawCountBadge) els.jlawCountBadge.textContent = String(state.jlawRows.length);
    els.posCountBadge.textContent = String(Object.keys(state.positions.map || {}).length);
  }

  function renderVcpList(mode = "vcp") {
    const isJlaw = mode === "jlaw";
    const targetRows = isJlaw ? state.jlawRows : state.rows;
    if (targetRows.length === 0) {
      els.listContainer.innerHTML = isJlaw
        ? `
        <div class="empty-state">
          <h3>JLAW 暫時未有股票</h3>
          <p>請先喺設定填寫 GitHub 唯讀 Token（讀取 <code>jlaw_quant_bot/data/jlaw_signals.json</code>），或等待下一次 <code>jlaw_quant_bot</code> 排程更新。</p>
        </div>
      `
        : `
        <div class="empty-state">
          <h3>${escapeHtml(state.settings.watchlistName)} 暫時未有股票</h3>
          <p>今日未有符合 AI ≥ 8.0 分嘅 VCP 標的，或者等待下一次 <code>vcp_auto_bot</code> 排程自動更新。</p>
        </div>
      `;
      return;
    }

    const sorted = sortRows(targetRows, state.sortKey, state.sortDir);
    els.listContainer.innerHTML = sorted
      .map((row) => {
        const cls = row.changePct > 0 ? "up" : row.changePct < 0 ? "down" : "flat";
        const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(row.symbol)}`;
        const trig = triggerInfo(row.price, row.levels);
        const trigHtml = trig
          ? `<div class="vol-ratio${trig.broken ? " hot" : ""}">${formatTrigger(trig)}</div>`
          : "";
        const levelsLine = formatLevelsLine(row.levels);
        const levelsHtml = levelsLine
          ? `<div class="levels-line${row.levelsStale ? " stale" : ""}">${escapeHtml(levelsLine)}</div>`
          : "";
        const sizingLine = formatSizingLine(row.levels, {
          accountUsd: state.settings.accountUsd,
          riskPct: state.settings.riskPct,
          maxPosPct: state.settings.maxPosPct,
          exposureCeilingPct: state.levels.exposureCeilingPct,
        });
        const sizingHtml = sizingLine && (!row.levels || row.levels.source !== "jlaw")
          ? `<div class="sizing-line${row.levelsStale ? " stale" : ""}">${escapeHtml(sizingLine)}</div>`
          : "";
        const jlawChecklistHtml = formatJlawChecklistHtml(row.levels, row.levelsStale, row);
        const tierOpts = {
          marketWeak: state.marketWeak,
          dayHigh: row.dayHigh,
          dayLow: row.dayLow,
        };
        const sigTier = getBreakoutTier(row.price, row.volRatio, row.levels, row.levelsStale, tierOpts);
        const guardNote = sigTier ? null : getBreakoutGuardNote(row.price, row.volRatio, row.levels, row.levelsStale, tierOpts);
        const rowCls = sigTier ? `stock-row signal-${sigTier}` : "stock-row";
        const minHotVol = state.marketWeak ? 2.0 : 1.5;
        const pos = state.positions.map[normalizeLevelSymbol(row.symbol)] || null;
        const badges = [];
        if (pos) badges.push(`<span class="pill-badge pill-held">已持倉 ${pos.shares}股</span>`);
        if (guardNote) badges.push(`<span class="pill-badge ${guardNote.cls}">${escapeHtml(guardNote.text)}</span>`);
        const badgesHtml = badges.length ? `<div class="row-badges" style="margin-top:4px;">${badges.join("")}</div>` : "";
        const actionBtn = state.settings.ghToken
          ? `<button class="row-action-btn" type="button" data-action-pos="${escapeHtml(row.symbol)}">${pos ? "✎ 持倉" : "＋ 買入"}</button>`
          : "";
        const subLeft = `${levelsHtml}${sizingHtml}${jlawChecklistHtml}${badgesHtml}`;
        const subRowHtml = subLeft || actionBtn
          ? `<div class="vcp-subrow"><div class="vcp-sub-left">${subLeft}</div>${actionBtn}</div>`
          : "";
        const sectorZh = formatSectorZh(row.levels && row.levels.sector);
        const sectorBadgeHtml = sectorZh
          ? `<span class="sector-badge" title="${escapeHtml(row.levels.industryGroup || row.levels.sector)}">${escapeHtml(sectorZh)}</span>`
          : "";
        return `
          <a class="${rowCls}" href="${tvUrl}" target="_blank" rel="noopener noreferrer">
            <div class="cell-name">
              <div class="company-name">${escapeHtml(row.name)}</div>
              <div class="ticker-sub">
                <span class="us-badge">US</span>
                <span class="ticker-code">${escapeHtml(row.symbol)}</span>
                ${sectorBadgeHtml}
              </div>
            </div>
            <div class="cell-num">${formatPrice(row.price)}${trigHtml}</div>
            <div class="cell-num ${cls}">${formatChangePct(row.changePct)}</div>
            <div class="cell-num cell-vol">${formatVolume(row.volume)}<div class="vol-ratio${row.volRatio !== null && row.volRatio >= minHotVol ? " hot" : ""}">${formatRatio(row.volRatio)}</div></div>
            ${subRowHtml}
          </a>
        `;
      })
      .join("");
    if (isJlaw) {
      els.listContainer.insertAdjacentHTML(
        "beforeend",
        `<details id="jlawLegendDetails" class="jlaw-legend-details"${state.jlawLegendOpen ? " open" : ""}>` +
          '<summary class="jlaw-legend-summary">📖 JLAW 狀態標籤與價位說明（點擊展開）</summary>' +
          '<div class="jlaw-legend-body">' +
            '<div><b>價位代號</b>：A＝參考進場／回踩價　B＝斜線(TL)或 Pivot 突破價　止損＝跌穿即離場（已買入後請存「持倉」鎖死止損，切勿向下移）</div>' +
            '<div><b>🔥 突破放量達標</b>：價 ≥ B 且量 ≥ 1.4x（標準突破買點，勿高於追價上限）</div>' +
            '<div><b>🟡 破位觀察量能</b>：價 ≥ B 但量 1.0x–1.39x（睇盤中／尾市能否補量至 ≥ 1.4x）</div>' +
            '<div><b>⚠️ 破位但量不足</b>：價 ≥ B 但量 &lt; 1.0x（提防假突破，暫勿急追）</div>' +
            '<div><b>🟢 回踩縮量達標</b>：價喺 🅰 回踩區且半日／收市量 &lt; 0.75x（賣壓乾涸，配止跌陽燭可考慮）</div>' +
            '<div><b>🟡 暫縮量待尾市確認</b>：喺 🅰 回踩區暫縮量但未到美股半日，待尾市確認無出貨</div>' +
            '<div><b>🔵 位於回踩區</b>：價喺 🅰 回踩區、量能中性（0.75x–1.19x），觀察企穩</div>' +
            '<div><b>⚠️ 回踩放量留意</b>：回踩時量 ≥ 1.2x（小心機構派貨／接飛刀）</div>' +
            '<div><b>📊 收市量／預估全日</b>：價夾喺回踩區與突破價中間，未觸發買賣訊號，觀望</div>' +
            '<div><b>🔴 跌穿止損</b>：現價 ≤ 止損價（形態失效；已持倉應嚴格止蝕）</div>' +
            '<div><b>⏳ 開市頭15m量能未穩</b>：美股開市頭 15 分鐘（加上免費 SIP 延遲），建議開市 30 分鐘後再睇量比</div>' +
          '</div>' +
        '</details>'
      );
      const legendEl = document.getElementById("jlawLegendDetails");
      if (legendEl) {
        legendEl.addEventListener("toggle", () => {
          state.jlawLegendOpen = legendEl.open;
        });
      }
    } else if (sorted.some((r) => formatLevelsLine(r.levels))) {
      const sizingNote = state.settings.accountUsd > 0
        ? '<br/>倉位：A(半倉)＝50%試倉；B(標準)＝未入A時100%滿倉（已入A則破B補至B股數）'
        : '';
      const volThresholdText = state.marketWeak ? "2.0x（大盤逆風）" : "1.5x";
      els.listContainer.insertAdjacentHTML(
        "beforeend",
        '<div class="levels-legend">' +
          'A＝初級突破買點　B＝前高突破買點　P＝Pivot 樞紐價　止損＝跌破即離場<br/>' +
          '距 B：現價相對 B 價嘅百分比；已破 B：現價 ≥ B 價<br/>' +
          `<span class="legend-swatch sw-a"></span>≥A + ${volThresholdText}量（初級放量）　` +
          `<span class="legend-swatch sw-b"></span>≥B + ${volThresholdText}量（確認放量突破）` +
          sizingNote +
        '</div>'
      );
    }
  }

  function renderPositionsList() {
    if (!state.settings.ghToken) {
      els.listContainer.innerHTML = `
        <div class="empty-state">
          <h3>尚未設定 GitHub Token</h3>
          <p>持倉資料會加密存於你嘅 Private Repo <code>data/my_positions.json</code>（PC 與手機同步）。請先喺 ⚙ 設定貼入具 <code>Contents: Read and write</code> 權限嘅 Token。</p>
          <button id="openSetupPosInline" class="btn-primary" style="max-width:200px;margin:0 auto;">開啟設定</button>
        </div>
      `;
      const btn = document.getElementById("openSetupPosInline");
      if (btn) btn.addEventListener("click", openModal);
      return;
    }

    let totalPnl = 0;
    let totalCost = 0;
    for (const row of state.posRows) {
      if (row.pnl && row.pos) {
        totalPnl += row.pnl.pnlUsd;
        totalCost += row.pos.shares * row.pos.avg_cost;
      }
    }
    const totalPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : null;
    const totalCls = totalPnl > 0 ? "up" : totalPnl < 0 ? "down" : "flat";
    const summaryText = state.posRows.length > 0 && totalPct !== null
      ? `總浮動盈虧：<strong class="${totalCls}">${formatSignedUsd(totalPnl)} (${formatChangePct(totalPct)})</strong>`
      : "私人雲端同步（PC / 手機共用）";

    const toolbarHtml = `
      <div class="pos-toolbar">
        <span>${summaryText}</span>
        <button id="addPosManualBtn" class="row-action-btn" type="button">＋ 手動新增</button>
      </div>
    `;

    if (state.posRows.length === 0) {
      els.listContainer.innerHTML = toolbarHtml + `
        <div class="empty-state">
          <h3>暫時未有持倉記錄</h3>
          <p>可喺 <b>VCP</b> 分頁點「＋ 買入」直接帶入價位，或按右上「＋ 手動新增」記錄你已買入嘅股票同賣出目標。</p>
        </div>
      `;
      return;
    }

    const sorted = sortRows(state.posRows, state.sortKey, state.sortDir);
    const rowsHtml = sorted
      .map((row) => {
        const cls = row.changePct > 0 ? "up" : row.changePct < 0 ? "down" : "flat";
        const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(row.symbol)}`;
        const pos = row.pos;
        const pnl = row.pnl;
        const pnlCls = pnl ? (pnl.pnlUsd > 0 ? "up" : pnl.pnlUsd < 0 ? "down" : "flat") : "flat";
        const pnlStr = pnl ? `${formatSignedUsd(pnl.pnlUsd)} (${formatChangePct(pnl.pnlPct)})` : "—";

        const sig = getSellSignal(row.price, pos);
        let badgeHtml = "";
        let rowCls = "stock-row";
        if (sig === "stop") {
          badgeHtml = '<span class="pill-badge pill-stop">🚨 觸及止損</span>';
          rowCls = "stock-row signal-b";
        } else if (sig === "3r") {
          badgeHtml = '<span class="pill-badge pill-target">🎯 達 3R 目標</span>';
          rowCls = "stock-row signal-a";
        } else if (sig === "2r") {
          badgeHtml = '<span class="pill-badge pill-target">🎯 達 2R 目標</span>';
          rowCls = "stock-row signal-a";
        }

        const targetParts = [];
        if (pos.stop_price !== null) targetParts.push(`止損 ${pos.stop_price.toFixed(2)}`);
        if (pos.target_2r !== null) targetParts.push(`2R ${pos.target_2r.toFixed(2)}`);
        if (pos.target_3r !== null) targetParts.push(`3R ${pos.target_3r.toFixed(2)}`);
        const targetLine = targetParts.length > 0 ? targetParts.join(" · ") : "未設賣出目標";
        const noteStr = pos.note ? ` · ${escapeHtml(pos.note)}` : "";

        const sectorZh = formatSectorZh(row.levels && row.levels.sector);
        const sectorBadgeHtml = sectorZh
          ? `<span class="sector-badge" title="${escapeHtml(row.levels.industryGroup || row.levels.sector)}">${escapeHtml(sectorZh)}</span>`
          : "";
        return `
          <a class="${rowCls}" href="${tvUrl}" target="_blank" rel="noopener noreferrer">
            <div class="cell-name">
              <div class="company-name">${escapeHtml(row.name)}</div>
              <div class="ticker-sub">
                <span class="us-badge">US</span>
                <span class="ticker-code">${escapeHtml(row.symbol)}</span>
                ${sectorBadgeHtml}
              </div>
            </div>
            <div class="cell-num">${formatPrice(row.price)}</div>
            <div class="cell-num ${cls}">${formatChangePct(row.changePct)}</div>
            <div class="cell-num cell-vol">${formatVolume(row.volume)}<div class="vol-ratio${row.volRatio !== null && row.volRatio >= 1.5 ? " hot" : ""}">${formatRatio(row.volRatio)}</div></div>
            <div class="pos-strip">
              <div class="pos-strip-top">
                <span><b>${pos.shares}股</b> @ $${pos.avg_cost.toFixed(2)}</span>
                <span class="${pnlCls}"><b>${pnlStr}</b></span>
              </div>
              <div class="pos-targets">${escapeHtml(targetLine)}${noteStr}</div>
            </div>
            <div class="row-footer">
              <div class="row-badges">${badgeHtml}</div>
              <button class="row-action-btn" type="button" data-action-pos="${escapeHtml(row.symbol)}">✎ 編輯 / 平倉</button>
            </div>
          </a>
        `;
      })
      .join("");

    els.listContainer.innerHTML = toolbarHtml + rowsHtml;
  }

  function renderList() {
    renderSortArrows();
    renderTabs();

    if (!state.settings.apiKey || !state.settings.secretKey) {
      els.listContainer.innerHTML = `
        <div class="empty-state">
          <h3>尚未設定 Alpaca API Key</h3>
          <p>請先輸入你嘅免費 Alpaca Paper API Key。<br/>Key 只會儲存在你部手機瀏覽器本機，安全唔會外洩。</p>
          <button id="openSetupInline" class="btn-primary" style="max-width:200px;margin:0 auto;">立即設定 Key</button>
        </div>
      `;
      const btn = document.getElementById("openSetupInline");
      if (btn) btn.addEventListener("click", openModal);
      return;
    }

    if (state.activeTab === "positions") {
      renderPositionsList();
    } else if (state.activeTab === "jlaw") {
      renderVcpList("jlaw");
    } else {
      renderVcpList("vcp");
    }
  }

  /** 30D average consolidated SIP volume per symbol; cached per (ET date + symbol set). */
  async function loadAvgVolumes(symbols) {
    const key = `${etDateString(new Date())}|${[...symbols].sort().join(",")}`;
    if (state.barsCache.key === key) return state.barsCache.map;
    const map = {};
    try {
      const start = new Date(Date.now() - 70 * 86400000).toISOString();
      const qs = encodeURIComponent(symbols.join(","));
      const data = await alpacaFetch(
        `${DATA_BASE_URL}/v2/stocks/bars?symbols=${qs}&timeframe=1Day&start=${encodeURIComponent(start)}&limit=10000&feed=sip`
      );
      for (const sym of symbols) {
        map[sym] = (data && data.bars && data.bars[sym]) || [];
      }
      state.barsCache = { key, map };
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) throw err;
    }
    return map;
  }

  /** Live consolidated SIP 1Day bar (today's full-market volume + H/L). Never throws. */
  async function loadLiveSipBars(symbols) {
    const map = {};
    if (!symbols || symbols.length === 0) return map;
    try {
      const start = new Date(Date.now() - 5 * 86400000).toISOString();
      const qs = encodeURIComponent(symbols.join(","));
      const data = await alpacaFetch(
        `${DATA_BASE_URL}/v2/stocks/bars?symbols=${qs}&timeframe=1Day&start=${encodeURIComponent(start)}&limit=1000&feed=sip`
      );
      for (const sym of symbols) {
        const list = data && data.bars && data.bars[sym];
        if (Array.isArray(list) && list.length > 0) {
          map[sym] = list[list.length - 1];
        }
      }
    } catch (_) {
      // Degrade gracefully to IEX snapshot volume
    }
    return map;
  }

  /** Read A/B/pivot/stop levels from vcp_auto_bot and best-effort merge jlaw_quant_bot signals. */
  async function loadLevels() {
    const { ghToken, ghRepo, jlawGhRepo } = state.settings;
    if (!ghToken || !ghRepo) {
      state.levels = { map: {}, jlawMap: {}, jlawActionableSymbols: [], jlawUpdatedAt: null, updatedAt: null, ts: 0, sig: "", status: "off", error: "" };
      return;
    }
    const sig = `${ghRepo}|${jlawGhRepo || ""}|${ghToken}`;
    const fresh =
      state.levels.sig === sig &&
      Date.now() - state.levels.ts < (state.levels.status === "error" ? LEVELS_RETRY_MS : LEVELS_TTL_MS);
    if (fresh) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const ghHeaders = {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github.raw+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    try {
      const vcpPromise = fetch(`https://api.github.com/repos/${ghRepo}/contents/${LEVELS_PATH}`, {
        headers: ghHeaders,
        signal: controller.signal,
      });
      const jlawPromise = jlawGhRepo
        ? fetch(`https://api.github.com/repos/${jlawGhRepo}/contents/${JLAW_LEVELS_PATH}`, {
            headers: ghHeaders,
            signal: controller.signal,
          }).catch(() => null)
        : Promise.resolve(null);

      const [resp, jlawResp] = await Promise.all([vcpPromise, jlawPromise]);
      let vcpMap = {};
      let jlawMap = {};
      let jlawActionableSymbols = [];
      let updatedAt = null;
      let jlawUpdatedAt = null;
      let exposureCeilingPct = 100;
      let gotAny = false;

      if (resp.ok) {
        const json = await resp.json();
        if (json && typeof json === "object" && !Array.isArray(json)) {
          vcpMap = { ...parseLevels(json) };
          updatedAt = parseUpdatedAt(json.updated_at || json.updatedAt);
          exposureCeilingPct = parseExposureCeiling(json);
          gotAny = true;
        }
      }
      if (jlawResp && jlawResp.ok) {
        const jlawJson = await jlawResp.json().catch(() => null);
        if (jlawJson && typeof jlawJson === "object" && !Array.isArray(jlawJson)) {
          jlawMap = parseJlawLevels(jlawJson);
          jlawActionableSymbols = Array.isArray(jlawJson.actionable_setups)
            ? jlawJson.actionable_setups.map((x) => normalizeLevelSymbol(x && x.ticker)).filter(Boolean)
            : [];
          jlawUpdatedAt = parseUpdatedAt(jlawJson.updatedAt || jlawJson.updated_at);
          if (!updatedAt) updatedAt = jlawUpdatedAt;
          gotAny = true;
        }
      }
      if (!gotAny) {
        const err = new Error(`HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      state.levels = {
        map: { ...jlawMap, ...vcpMap },
        jlawMap,
        jlawActionableSymbols,
        jlawUpdatedAt,
        updatedAt,
        exposureCeilingPct,
        ts: Date.now(),
        sig,
        status: "ok",
        error: "",
      };
    } catch (err) {
      const reason = err && err.name === "AbortError" ? "逢時" : (err && err.message) || "未知錯誤";
      state.levels = { map: {}, jlawMap: {}, jlawActionableSymbols: [], jlawUpdatedAt: null, updatedAt: null, exposureCeilingPct: 100, ts: Date.now(), sig, status: "error", error: reason };
    } finally {
      clearTimeout(timer);
    }
  }

  function levelsStatusSuffix() {
    const lv = state.levels;
    if (lv.status === "off") return { text: "", isError: false };
    if (lv.status === "error") return { text: " · 價位暫無", isError: false };
    const d = lv.updatedAt;
    const label = d ? `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "未知日期";
    if (isLevelsStale(d)) return { text: ` · ⚠ 價位資料過舊 (${label})`, isError: true };
    return { text: ` · 價位 ${label}`, isError: false };
  }

  /** Read my_positions.json (with sha) from private vcp_auto_bot repo. 404 = empty positions. */
  async function fetchPositionsRemote() {
    const { ghToken, ghRepo } = state.settings;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${POSITIONS_PATH}`, {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: controller.signal,
      });
      if (resp.status === 404) {
        return { map: {}, sha: null };
      }
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const meta = await resp.json();
      const rawStr = meta && meta.content ? decodeUtf8Base64(meta.content) : "{}";
      const parsed = JSON.parse(rawStr);
      return { map: parsePositionsJson(parsed), sha: meta.sha || null };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadPositions(force = false) {
    const { ghToken, ghRepo } = state.settings;
    if (!ghToken || !ghRepo) {
      state.positions = { map: {}, sha: null, ts: 0, sig: "", status: "off", error: "" };
      return;
    }
    const sig = `${ghRepo}|${ghToken}`;
    const fresh = !force && state.positions.sig === sig && Date.now() - state.positions.ts < POSITIONS_TTL_MS;
    if (fresh) return;
    try {
      const res = await fetchPositionsRemote();
      state.positions = { map: res.map, sha: res.sha, ts: Date.now(), sig, status: "ok", error: "" };
    } catch (err) {
      const reason = err && err.name === "AbortError" ? "逾時" : (err && err.message) || "未知錯誤";
      state.positions = { ...state.positions, ts: Date.now(), sig, status: "error", error: reason };
    }
  }

  /** Write my_positions.json via GitHub Contents API with 409 conflict retry & [skip ci]. */
  async function mutatePositionsCloud(mutator) {
    const { ghToken, ghRepo } = state.settings;
    if (!ghToken || !ghRepo) {
      throw new Error("請先於 ⚙ 設定填入 GitHub Token");
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      const current = await fetchPositionsRemote();
      const nextMap = { ...current.map };
      mutator(nextMap);
      const payloadObj = {
        updated_at: new Date().toISOString(),
        positions: nextMap,
      };
      const body = {
        message: "chore: update my_positions.json [skip ci]",
        content: encodeUtf8Base64(JSON.stringify(payloadObj, null, 2) + "\n"),
      };
      if (current.sha) body.sha = current.sha;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${POSITIONS_PATH}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (resp.status === 409 && attempt === 1) {
        continue;
      }
      if (resp.status === 403) {
        throw new Error("權限不足 (HTTP 403)：請到 GitHub 將此 Token 的 Contents 權限改為 Read and write");
      }
      if (!resp.ok) {
        throw new Error(`雲端儲存失敗 (HTTP ${resp.status})`);
      }
      const saved = await resp.json();
      state.positions = {
        map: nextMap,
        sha: saved && saved.content ? saved.content.sha : null,
        ts: Date.now(),
        sig: `${ghRepo}|${ghToken}`,
        status: "ok",
        error: "",
      };
      return;
    }
    throw new Error("同步衝突 (HTTP 409)，請稍後再試");
  }

  async function refreshQuotes() {
    if (state.isFetching) return;
    if (!state.settings.apiKey || !state.settings.secretKey) {
      setStatus("請點擊右上角 ⚙ 設定 Alpaca Key");
      renderList();
      return;
    }

    state.isFetching = true;
    els.refreshBtn.classList.add("spinning");
    try {
      const base = (state.settings.baseUrl || DEFAULT_SETTINGS.baseUrl).replace(/\/+$/, "");
      const watchlists = await alpacaFetch(`${base}/v2/watchlists`);
      const targetName = (state.settings.watchlistName || "VCP").trim();
      const matched = Array.isArray(watchlists)
        ? watchlists.find((w) => String(w.name || "").trim() === targetName)
        : null;
      const matchedJlaw = Array.isArray(watchlists)
        ? watchlists.find((w) => String(w.name || "").trim().toUpperCase() === "JLAW")
        : null;

      let assets = [];
      if (matched && matched.id) {
        const detail = await alpacaFetch(`${base}/v2/watchlists/${matched.id}`);
        assets = Array.isArray(detail.assets) ? detail.assets : [];
      }
      let jlawAssets = [];
      if (matchedJlaw && matchedJlaw.id) {
        const detailJlaw = await alpacaFetch(`${base}/v2/watchlists/${matchedJlaw.id}`);
        jlawAssets = Array.isArray(detailJlaw.assets) ? detailJlaw.assets : [];
      }

      await Promise.all([loadLevels(), loadPositions()]);
      // Fallback: if Alpaca JLAW watchlist is empty, pull live quotes for jlaw_signals.json actionable_setups
      if (jlawAssets.length === 0 && Array.isArray(state.levels.jlawActionableSymbols) && state.levels.jlawActionableSymbols.length > 0) {
        jlawAssets = state.levels.jlawActionableSymbols.map((sym) => ({ symbol: sym, name: sym }));
      }
      const posSymbols = Object.keys(state.positions.map || {});
      const vcpSymbols = assets.map((a) => String(a.symbol || "").toUpperCase()).filter(Boolean);
      const jlawSymbols = jlawAssets.map((a) => String(a.symbol || "").toUpperCase()).filter(Boolean);
      const allStockSymbols = Array.from(new Set([...vcpSymbols, ...jlawSymbols, ...posSymbols]));
      const querySymbols = Array.from(new Set([...allStockSymbols, ...INDEX_SYMBOLS]));

      let snapshots = {};
      if (querySymbols.length > 0) {
        const qs = encodeURIComponent(querySymbols.join(","));
        snapshots = await alpacaFetch(`${DATA_BASE_URL}/v2/stocks/snapshots?symbols=${qs}&feed=iex`);
      }

      updateIndexBar(snapshots || {});
      const [barsMap, liveSipMap] = allStockSymbols.length > 0
        ? await Promise.all([loadAvgVolumes(allStockSymbols), loadLiveSipBars(allStockSymbols)])
        : [{}, {}];
      const levelsStale = isLevelsStale(state.levels.updatedAt);
      const jlawStale = isLevelsStale(state.levels.jlawUpdatedAt || state.levels.updatedAt);
      const nowDate = new Date();
      const assetBySym = {};
      for (const a of assets) {
        const s = String(a.symbol || "").toUpperCase();
        if (s) assetBySym[s] = a;
      }

      function buildRow(assetObj, levelsSource = null, isStaleFlag = levelsStale) {
        const sym = String(assetObj.symbol || "").toUpperCase();
        const row = computeRowMetrics(assetObj, snapshots ? snapshots[sym] : null);
        const sipBar = liveSipMap[sym];
        if (sipBar && typeof sipBar.v === "number") {
          row.volume = sipBar.v;
          row.volSource = "SIP";
          if (sipBar.t) row.dailyBarT = sipBar.t;
          if (typeof sipBar.h === "number") row.dayHigh = sipBar.h;
          if (typeof sipBar.l === "number") row.dayLow = sipBar.l;
        }
        const excludeDate = row.dailyBarT ? String(row.dailyBarT).slice(0, 10) : "";
        const sessionFrac = getSessionFraction(row.dailyBarT, nowDate);
        row.sessionFraction = sessionFrac;
        row.avgVolume = avgVolumeFromBars(barsMap[sym], excludeDate);
        row.volRatio = computeVolRatio(
          row.volume,
          row.avgVolume,
          sessionFrac
        );
        const lvMap = levelsSource || state.levels.map;
        row.levels = lvMap[normalizeLevelSymbol(sym)] || null;
        row.aiScore = getRowAiScore(row);
        row.jlawScore = getRowJlawScore(row);
        row.levelsStale = isStaleFlag;
        return row;
      }

      state.rows = assets.map((a) => buildRow(a, state.levels.map, levelsStale));
      state.jlawRows = jlawAssets.map((a) => buildRow(a, state.levels.jlawMap, jlawStale));
      state.posRows = posSymbols.map((sym) => {
        const assetObj = assetBySym[sym] || { symbol: sym, name: sym };
        const row = buildRow(assetObj, state.levels.map, levelsStale);
        row.pos = state.positions.map[sym];
        row.pnl = computePositionPnl(row.price, row.pos);
        return row;
      });

      const nowStr = new Date().toLocaleTimeString("zh-HK", { hour12: false });
      const hasSip = Object.keys(liveSipMap).length > 0;
      els.updatedAt.textContent = `${hasSip ? "SIP量·IEX價" : "IEX"} ${nowStr}`;
      if (!matched) {
        setStatus(`未搵到名為「${targetName}」嘅 Watchlist`, true);
      } else {
        const sfx = levelsStatusSuffix();
        setStatus(
          `已同步 Alpaca · ${state.settings.refreshSec > 0 ? `每 ${state.settings.refreshSec} 秒` : "手動"}${sfx.text}`,
          sfx.isError
        );
      }
      renderList();
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        stopPolling();
        setStatus("API Key 無效或權限不足 (401/403)，請重新設定", true);
        openModal();
      } else if (err && err.name === "AbortError") {
        setStatus("連線逾時，請稍後重試", true);
      } else {
        setStatus(`更新失敗：${err.message || err}`, true);
      }
    } finally {
      state.isFetching = false;
      els.refreshBtn.classList.remove("spinning");
    }
  }

  function stopPolling() {
    if (state.timerId !== null) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function startPolling() {
    stopPolling();
    const sec = Number(state.settings.refreshSec || 0);
    if (sec > 0 && state.settings.apiKey && state.settings.secretKey && !document.hidden) {
      state.timerId = setInterval(refreshQuotes, sec * 1000);
    }
  }

  function openModal() {
    els.inputApiKey.value = state.settings.apiKey || "";
    els.inputSecretKey.value = state.settings.secretKey || "";
    els.inputWatchlist.value = state.settings.watchlistName || "VCP";
    els.inputRefreshSec.value = String(state.settings.refreshSec ?? 10);
    els.inputColorMode.value = state.settings.colorMode || "cn";
    els.inputBaseUrl.value = state.settings.baseUrl || DEFAULT_SETTINGS.baseUrl;
    els.inputGhToken.value = state.settings.ghToken || "";
    els.inputGhRepo.value = state.settings.ghRepo || DEFAULT_SETTINGS.ghRepo;
    els.inputAccountUsd.value = state.settings.accountUsd > 0 ? String(state.settings.accountUsd) : "";
    els.inputRiskPct.value = String(state.settings.riskPct ?? DEFAULT_SETTINGS.riskPct);
    els.inputMaxPosPct.value = String(state.settings.maxPosPct ?? DEFAULT_SETTINGS.maxPosPct);
    els.settingsModal.classList.remove("hidden");
  }

  function closeModal() {
    els.settingsModal.classList.add("hidden");
  }

  function showPosErr(msg) {
    if (!msg) {
      els.posModalErr.textContent = "";
      els.posModalErr.classList.add("hidden");
    } else {
      els.posModalErr.textContent = msg;
      els.posModalErr.classList.remove("hidden");
    }
  }

  function openPosModal(symbol) {
    showPosErr("");
    const sym = normalizeLevelSymbol(symbol || "");
    const existing = sym ? state.positions.map[sym] : null;
    const row = state.rows.find((r) => normalizeLevelSymbol(r.symbol) === sym)
      || state.posRows.find((r) => normalizeLevelSymbol(r.symbol) === sym);
    const lv = sym ? state.levels.map[sym] : null;

    els.posSymbol.value = sym;
    els.posSymbol.readOnly = Boolean(existing);
    if (existing) {
      els.posModalTitle.textContent = `編輯持倉 · ${sym}`;
      els.posShares.value = String(existing.shares);
      els.posAvgCost.value = String(existing.avg_cost);
      els.posStop.value = existing.stop_price !== null ? String(existing.stop_price) : "";
      els.posTarget2r.value = existing.target_2r !== null ? String(existing.target_2r) : "";
      els.posTarget3r.value = existing.target_3r !== null ? String(existing.target_3r) : "";
      els.posNote.value = existing.note || "";
      els.deletePosBtn.classList.remove("hidden");
    } else {
      els.posModalTitle.textContent = sym ? `記錄買入 · ${sym}` : "手動新增持倉";
      els.posShares.value = "";
      const defaultCost = row && row.price ? round2(row.price) : (lv && lv.a ? lv.a : (lv && lv.b ? lv.b : ""));
      const defaultStop = lv && lv.stop !== null ? lv.stop : "";
      els.posAvgCost.value = defaultCost !== "" ? String(defaultCost) : "";
      els.posStop.value = defaultStop !== "" ? String(defaultStop) : "";
      const t = computeDefaultTargets(defaultCost, defaultStop);
      els.posTarget2r.value = t.target2r !== null ? String(t.target2r) : "";
      els.posTarget3r.value = t.target3r !== null ? String(t.target3r) : "";
      els.posNote.value = "";
      els.deletePosBtn.classList.add("hidden");
    }
    els.posModal.classList.remove("hidden");
  }

  function closePosModal() {
    els.posModal.classList.add("hidden");
  }

  function init() {
    state.settings = loadSettings();
    applyThemeAndHeader();

    els.refreshBtn.addEventListener("click", () => {
      state.positions.ts = 0;
      refreshQuotes();
    });
    els.tabVcpBtn.addEventListener("click", () => {
      state.activeTab = "vcp";
      renderList();
    });
    if (els.tabJlawBtn) {
      els.tabJlawBtn.addEventListener("click", () => {
        state.activeTab = "jlaw";
        state.sortKey = "aiScore";
        state.sortDir = "desc";
        renderList();
      });
    }
    els.tabPosBtn.addEventListener("click", () => {
      state.activeTab = "positions";
      if (state.sortKey === "aiScore") {
        state.sortKey = "changePct";
        state.sortDir = "desc";
      }
      renderList();
    });
    els.listContainer.addEventListener("click", (e) => {
      const actionBtn = e.target.closest("[data-action-pos]");
      if (actionBtn) {
        e.preventDefault();
        e.stopPropagation();
        openPosModal(actionBtn.getAttribute("data-action-pos"));
        return;
      }
      if (e.target.closest("#addPosManualBtn")) {
        e.preventDefault();
        openPosModal("");
      }
    });
    els.closePosModalBtn.addEventListener("click", closePosModal);
    els.posModal.addEventListener("click", (e) => {
      if (e.target === els.posModal) closePosModal();
    });
    const autoFillTargets = () => {
      const t = computeDefaultTargets(els.posAvgCost.value, els.posStop.value);
      if (t.target2r !== null) els.posTarget2r.value = String(t.target2r);
      if (t.target3r !== null) els.posTarget3r.value = String(t.target3r);
    };
    els.posAvgCost.addEventListener("change", autoFillTargets);
    els.posStop.addEventListener("change", autoFillTargets);

    els.posForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showPosErr("");
      const sym = normalizeLevelSymbol(els.posSymbol.value);
      const shares = positiveNumOrNull(Number(els.posShares.value));
      const avgCost = positiveNumOrNull(Number(els.posAvgCost.value));
      if (!sym || shares === null || avgCost === null) {
        showPosErr("請輸入有效股票代號、股數與買入均價");
        return;
      }
      const stopPrice = positiveNumOrNull(Number(els.posStop.value));
      const autoT = computeDefaultTargets(avgCost, stopPrice);
      const t2 = positiveNumOrNull(Number(els.posTarget2r.value)) ?? autoT.target2r;
      const t3 = positiveNumOrNull(Number(els.posTarget3r.value)) ?? autoT.target3r;
      const note = els.posNote.value.trim().slice(0, 60);
      const prev = state.positions.map[sym];
      const entryDate = (prev && prev.entry_date) || etDateString(new Date());

      els.savePosBtn.disabled = true;
      els.savePosBtn.textContent = "儲存中…";
      try {
        await mutatePositionsCloud((map) => {
          map[sym] = {
            shares,
            avg_cost: round2(avgCost),
            stop_price: stopPrice !== null ? round2(stopPrice) : null,
            target_2r: t2 !== null ? round2(t2) : null,
            target_3r: t3 !== null ? round2(t3) : null,
            entry_date: entryDate,
            note,
          };
        });
        closePosModal();
        await refreshQuotes();
      } catch (err) {
        showPosErr(err.message || String(err));
      } finally {
        els.savePosBtn.disabled = false;
        els.savePosBtn.textContent = "儲存至雲端";
      }
    });

    els.deletePosBtn.addEventListener("click", async () => {
      const sym = normalizeLevelSymbol(els.posSymbol.value);
      if (!sym) return;
      showPosErr("");
      els.deletePosBtn.disabled = true;
      els.deletePosBtn.textContent = "平倉中…";
      try {
        await mutatePositionsCloud((map) => {
          delete map[sym];
        });
        closePosModal();
        await refreshQuotes();
      } catch (err) {
        showPosErr(err.message || String(err));
      } finally {
        els.deletePosBtn.disabled = false;
        els.deletePosBtn.textContent = "已賣出（平倉）";
      }
    });
    els.settingsBtn.addEventListener("click", openModal);
    els.closeModalBtn.addEventListener("click", closeModal);
    els.settingsModal.addEventListener("click", (e) => {
      if (e.target === els.settingsModal) closeModal();
    });

    els.toggleSecretBtn.addEventListener("click", () => {
      const isPwd = els.inputSecretKey.type === "password";
      els.inputSecretKey.type = isPwd ? "text" : "password";
      els.toggleSecretBtn.textContent = isPwd ? "隱藏" : "顯示";
    });

    els.clearKeysBtn.addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      state.settings = { ...DEFAULT_SETTINGS };
      state.rows = [];
      stopPolling();
      applyThemeAndHeader();
      renderList();
      setStatus("已清除本機 Key");
      closeModal();
    });

    els.settingsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      saveSettings({
        apiKey: els.inputApiKey.value.trim(),
        secretKey: els.inputSecretKey.value.trim(),
        watchlistName: els.inputWatchlist.value.trim() || "VCP",
        refreshSec: Number(els.inputRefreshSec.value),
        colorMode: els.inputColorMode.value,
        baseUrl: els.inputBaseUrl.value,
        ghToken: els.inputGhToken.value.trim(),
        ghRepo: els.inputGhRepo.value.trim() || DEFAULT_SETTINGS.ghRepo,
        accountUsd: Math.max(0, Number(els.inputAccountUsd.value) || 0),
        riskPct: Number(els.inputRiskPct.value) > 0 ? Number(els.inputRiskPct.value) : DEFAULT_SETTINGS.riskPct,
        maxPosPct: Number(els.inputMaxPosPct.value) > 0 ? Number(els.inputMaxPosPct.value) : DEFAULT_SETTINGS.maxPosPct,
      });
      closeModal();
      refreshQuotes();
      startPolling();
    });

    document.querySelectorAll(".sort-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.sort;
        if (key === "volume") {
          // Tap cycles: volume (desc) -> volume ratio (desc) -> volume (desc)
          state.sortKey = state.sortKey === "volume" ? "volRatio" : "volume";
          state.sortDir = "desc";
        } else if (state.sortKey === key) {
          state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        } else {
          state.sortKey = key;
          state.sortDir = key === "symbol" ? "asc" : "desc";
        }
        renderList();
      });
    });

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopPolling();
      } else {
        refreshQuotes();
        startPolling();
      }
    });

    if (!state.settings.apiKey || !state.settings.secretKey) {
      renderList();
      openModal();
    } else {
      refreshQuotes();
      startPolling();
    }
  }

  init();
}
