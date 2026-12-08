import { authHeaders as sessionAuthHeaders } from "@/lib/authClient";
import { tr } from "./lang.ts";
import { markTranslationPending } from "./pageCache.ts";

// Vibe-Research 后端 API 客户端。/api → vite 代理到本地 FastAPI（默认 8900）。
// 后端未启动或数据源异常时抛 ApiError，页面据此优雅降级。

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

// 生产托管前端可以通过 VITE_API_URL 指向本机或远端 FastAPI；
// 未配置时返回相对路径，继续交给 Vite 开发代理处理。
const API_BASE = String(import.meta.env.VITE_API_URL || "").replace(/\/+$/, "");

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const apiPath = normalized === "/api" || normalized.startsWith("/api/")
    ? normalized
    : `/api${normalized}`;
  return `${API_BASE}${apiPath}`;
}

// 后端访问密钥（对应后端部署时的 VR_API_KEY，公网部署防蹭用）。只存本地浏览器。
const ACCESS_KEY = "vr-access-key";

export function loadAccessKey(): string {
  try {
    return localStorage.getItem(ACCESS_KEY) || "";
  } catch {
    return "";
  }
}

export function saveAccessKey(key: string) {
  try {
    if (key) localStorage.setItem(ACCESS_KEY, key);
    else localStorage.removeItem(ACCESS_KEY);
  } catch {
    /* 隐私模式等场景 localStorage 不可用 */
  }
}

export function authHeaders(method = "GET"): Record<string, string> {
  const k = loadAccessKey();
  return { ...sessionAuthHeaders(method), ...(k ? { Authorization: `Bearer ${k}` } : {}) };
}

export interface MyReport {
  id: string; name: string; industry: string; size: number; ext: string; ts: number;
}

// 下载/预览研报：带鉴权头 fetch → blob → 触发浏览器下载（<a download> 无法带 Authorization，故走 blob）。
export async function downloadReport(id: string, name: string): Promise<void> {
  const resp = await fetch(apiUrl(`/myreports/file/${id}`), { headers: authHeaders() });
  if (!resp.ok) throw new ApiError(tr(`下载失败 HTTP ${resp.status}`, `Download failed (HTTP ${resp.status})`), resp.status);
  const blob = await resp.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function request<T>(path: string, method: "GET" | "POST" | "PATCH" | "DELETE" = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  let resp: Response;
  const headers: Record<string, string> = { ...sessionAuthHeaders(method), ...authHeaders() };
  const opts: RequestInit = { method, signal, credentials: "include" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  if (Object.keys(headers).length > 0) opts.headers = headers;
  try {
    resp = await fetch(apiUrl(path), opts);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw new ApiError(tr("连接不到后端，请先启动 backend（uvicorn app:app --port 8900）", "Unable to reach the backend service. Please make sure the server is running."), 0);
  }
  markTranslationPending(path, resp.headers?.get?.("X-FT-Translation-Pending") === "1");
  let payload: any = null;
  try {
    payload = await resp.json();
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    /* 非 JSON 响应 */
  }
  if (!resp.ok) {
    if (resp.status === 401) {
      throw new ApiError(tr("后端开启了访问鉴权（VR_API_KEY）：请在「接入 AI」页底部填写后端访问密钥", "Backend authentication is enabled (VR_API_KEY). Please enter the access key in Settings."), 401);
    }
    const retryAfterSeconds = Number(resp.headers.get("Retry-After"));
    throw new ApiError(payload?.detail || `HTTP ${resp.status}`, resp.status,
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1_000 : undefined);
  }
  return (payload?.data ?? payload) as T;
}

const get = <T>(path: string) => request<T>(path, "GET");

export interface Quote {
  name: string; price: number; last_close: number; change_pct: number;
  open: number; high: number; low: number; change_amt: number; volume: number;
  amount_wan: number; amplitude_pct: number; float_mcap_yi: number; vol_ratio: number;
  pe_ttm: number; pb: number; mcap_yi: number; turnover_pct: number;
  limit_up: number; limit_down: number;
}

export interface CompanyProfile {
  code: string; shortName: string; fullName: string; englishName: string;
  market: string; industry: string; legalRepresentative: string;
  registeredCapitalWan: number | null; establishedDate: string; listedDate: string;
  website: string; email: string; phone: string; registeredAddress: string;
  officeAddress: string; mainBusiness: string; businessScope: string;
  companyHistory: string; source: string; fetchedAt: string; stale: boolean; partial: boolean;
}

export interface AiStatus {
  configured: boolean;
  model: string;
  base_url: string;
  key_present: boolean;
}

export interface StockSearchResult { code: string; name: string }

export interface Valuation {
  name: string; code: string; price: number; mcap_yi: number;
  pe_ttm: number; pb: number;
  eps_26e: number | null; eps_27e: number | null; pe_26e: number | null;
  cagr_pct: number | null; peg: number | null; digest_years: number | null;
  analyst_count: number; forecast_note?: string;
}

export interface Report {
  title: string; publishDate: string; orgSName: string;
  emRatingName?: string; indvInduName?: string; pdfUrl?: string | null;
}

export interface ValMetric {
  current: number; percentile: number; min: number; max: number;
  p20: number; p50: number; p80: number; n: number;
}
export interface ValPercentile {
  period: string; metrics: { pe_ttm?: ValMetric; pb?: ValMetric };
}

export interface Announcement {
  date: string; title: string; type: string; url: string;
}

export interface Financials {
  period: string | null;
  revenue: string | null; revenue_yoy: string | null;
  net_profit: string | null; net_profit_yoy: string | null;
  eps: string | null; bvps: string | null; roe: string | null;
  gross_margin: string | null; net_margin: string | null; op_cf_ps: string | null;
}

export interface NewsItem {
  新闻标题?: string; 发布时间?: string; 文章来源?: string; 新闻链接?: string;
}

export interface IndexQuote {
  code: string;
  name: string; price: number; change_pct: number; change_amt: number;
}

export type ChartPeriod = "intraday" | "five_day" | "daily" | "weekly" | "monthly";
export interface ChartPoint {
  time: string; open: number; high: number; low: number; close: number;
  average: number | null; volume: number; amount: number;
}
export interface MarketChart {
  asset: "stock" | "index" | "global_index"; code: string; name: string; period: ChartPeriod;
  adjust: "qfq" | "hfq" | ""; source: string; fetchedAt: string; stale: boolean;
  quote: {
    price: number; change: number; changePct: number; open: number; high: number;
    low: number; prevClose: number; volume: number; amount: number;
  };
  points: ChartPoint[];
  history: { complete: boolean; earliestTime: string | null; latestTime: string | null };
}

export interface MarketSentiment {
  up: number; down: number; flat: number; zt: number; zt_real: number; dt: number; dt_real: number;
  active: string; breadth: string; speculation: string; date: string;
}
export interface SectorFlow {
  name: string; pct: number; net: number; inflow: number; outflow: number; firms: number;
}
export interface MarketOverview {
  sentiment: MarketSentiment; sectors: SectorFlow[]; updated: string;
}

// 短线情绪：连板梯队 / 最高连板 / 炸板率 / 封板率 / 晋级率 / 涨跌停家数 + 连板股清单（客观公开榜单）
export interface EmotionTier { boards: number; count: number; plus: boolean }
export interface LianbanStock {
  code: string; name: string; boards: number;
  price: number; pct: number; amount: number | null; float_cap: number | null; industry: string;
}
export interface ShortTermEmotion {
  date: string;
  zt_count: number; dt_count: number; zb_count: number;
  max_boards: number; lianban_count: number;
  ladder: EmotionTier[];
  lianban_stocks: LianbanStock[];
  seal_rate: number | null; break_rate: number | null; promotion_rate: number | null;
  yzt_count: number;
}

// 全市场成交额榜（客观公开榜单）
export interface TurnoverStock {
  code: string; name: string;
  price: number | null; pct: number | null;
  amount: number | null; mcap: number | null; float_cap: number | null; industry: string;
}
export interface TurnoverTop { stocks: TurnoverStock[]; updated: string }

export interface MarketReviewIndex {
  code: string; name: string; price: number; change: number | null; changePct: number | null;
  source: string; updatedAt: string; stale: boolean;
}
export interface MarketChangeDistribution {
  downOver10: number; down7To10: number; down5To7: number; down3To5: number; down0To3: number;
  flat: number;
  up0To3: number; up3To5: number; up5To7: number; up7To10: number; upOver10: number;
}
export interface MarketReviewBreadth {
  up: number | null; down: number | null; upRatio: number | null; downRatio: number | null;
  limitUp: number | null; limitDown: number | null;
  distribution: MarketChangeDistribution | null;
}
export interface MarketReviewLiquidity {
  todayAmountYuan: number | null; previousAmountYuan: number | null;
  changeAmountYuan: number | null; changePct: number | null;
  direction: "expanded" | "contracted" | "unchanged" | null;
}
export interface MarketReviewBrief {
  text: string; status: "pending" | "generated" | "unavailable" | "missing";
  generatedAt: string | null; promptVersion: string;
}
export interface MarketReview {
  refreshing?: boolean;
  tradingDate: string; generatedAt: string; final: boolean; stale: boolean; partial: boolean;
  sources: Array<{ name: string; status: "fresh" | "stale" | "missing" | "error"; fetchedAt: string | null; detail: string }>;
  indices: MarketReviewIndex[]; breadth: MarketReviewBreadth; liquidity: MarketReviewLiquidity;
  shortTermEmotion: ShortTermEmotion; turnoverTop: TurnoverStock[]; sectors: SectorFlow[];
  brief: MarketReviewBrief;
}

export interface RadarItem {
  title: string; url: string; time: string; source: string; summary?: string; zh?: string;
}
export interface Industry {
  key: string; name: string; accent: string; total: number; items: RadarItem[];
}
export interface RadarData {
  generated_at: string | null; recent_days: number; industries: Industry[];
  stats: { industries: number; total_sources: number; failed_sources?: number };
}

export interface FinancialNewsReport {
  id: string; title: string; summary: string; publishedAt: string | null;
  source: string; originalUrl: string; category: string; sourceTier?: number; sourceLevel?: string;
}
export interface FinancialNewsImpactBreakdown {
  marketReaction: number; sectorSpread: number; causalRelation: number; authority: number; timeliness: number;
}
export interface FinancialNewsMarketEvidence {
  status?: string; observedAt?: string; stocks?: Array<Record<string, unknown>>;
  sectors?: Array<Record<string, unknown>>; reverseChecks?: Record<string, Record<string, unknown>>;
  verifiedStocks?: string[]; verifiedSectors?: string[]; error?: string;
}
export interface FinancialNewsTransmissionPath {
  catalyst: string; industry: string; aShareSectors: string[]; relatedStocks: string[];
  marketEvidence: string[]; verified: boolean;
}
export interface FinancialNewsSourceTimeline {
  title?: string; source: string; publishedAt: string | null; originalUrl: string; independent: boolean;
}
export interface FinancialNewsItem extends FinancialNewsReport {
  displayTitle?: string;
  sourceTier: number; sourceLevel?: string; urgencyScore: number; hotScore: number;
  scoreReasons: string[]; urgencyReasons?: string[]; hotReasons?: string[];
  relatedSourceCount: number; relatedSources: string[];
  relatedStocks: string[]; reports?: FinancialNewsReport[]; firstReportAt?: string;
  latestAt?: string; status?: string; aiDigest?: string; impactTags?: string[]; stale: boolean;
  aiImportance?: number; aiRelatedEventIds?: string[];
  independentSourceCount?: number; independentSources?: string[]; sourceTimeline?: FinancialNewsSourceTimeline[];
  aShareImpactScore?: number; impactBreakdown?: FinancialNewsImpactBreakdown; impactReasons?: string[];
  marketEvidence?: FinancialNewsMarketEvidence; transmissionPath?: FinancialNewsTransmissionPath;
  confidence?: "high" | "medium" | "low"; mainBoardEligible?: boolean; candidate?: boolean;
  globalObservation?: boolean; globalScore?: number; globalScoreBreakdown?: Record<string, number>;
  globalScoreReasons?: string[]; substantiveUpdate?: boolean; recheckDueAt?: Record<string, string>;
}
export interface FinancialNewsSourceStatus {
  source?: string; id?: string; name?: string; ok?: boolean; configured?: boolean; enabled?: boolean;
  count?: number; fetchedAt?: string; lastSuccessAt?: string | null; lastFailure?: string | null;
  cache?: "fresh" | "stale" | "missing"; error?: string;
}
export interface FinancialNewsAiReview {
  status: string; reason: string; lastCheckedAt?: string | null; lastAiReviewAt?: string | null;
  nextReviewAt?: string | null; candidateCount?: number; modelInvoked?: boolean;
}
export interface FinancialHotRankPlacement {
  sourceId: "cls" | "sina" | "ths" | "eastmoney" | string;
  sourceName: string; listKind: "popularity" | "editorial"; sourceRank: number;
  title?: string; summary?: string; publishedAt?: string | null; originalUrl: string; fetchedAt?: string;
}
export interface FinancialHotRankItem {
  id: string; rank: number; title: string; platformCount: number; rankScore: number;
  bestSourceRank: number; publishedAt: string | null; originalUrl?: string;
  placements: FinancialHotRankPlacement[]; aiDigest?: string;
  aiDigestStatus: "ready" | "pending" | "unavailable"; stale: boolean;
}
export interface FinancialNewsRefreshResponse {
  refreshing: boolean; outcome: "started" | "already_running";
}
export interface FinancialNewsOverview {
  generatedAt: string | null; stale: boolean; refreshing?: boolean; urgent: FinancialNewsItem[];
  staleComponents?: { quick: boolean; rss: boolean };
  freshness?: {
    quick?: { lastSuccessAt?: string | null; attemptedAt?: string | null };
    rss?: { lastSuccessAt?: string | null; attemptedAt?: string | null };
  };
  hot: FinancialNewsItem[]; aShareHot?: FinancialNewsItem[]; candidates?: FinancialNewsItem[];
  globalObservation?: FinancialNewsItem[]; globalHighlights?: FinancialNewsItem[];
  feed?: FinancialNewsItem[]; sourceStatus: FinancialNewsSourceStatus[];
  eventLibraryHours?: number; aiReview?: FinancialNewsAiReview;
  hotRank?: FinancialHotRankItem[]; hotRankGeneratedAt?: string | null;
  hotRankSourceStatus?: FinancialNewsSourceStatus[];
}
export interface FinancialNewsStatus {
  quickIntervalSeconds: number; rssIntervalSeconds: number; officialIntervalSeconds?: number;
  aiReviewMinIntervalSeconds?: number; aiReviewSafetyIntervalSeconds?: number; aiReviewCoalesceSeconds?: number;
  eventLibraryHours?: number; generatedAt: string | null;
  stale: boolean; staleComponents?: { quick: boolean; rss: boolean };
  freshness?: FinancialNewsOverview["freshness"]; sources: FinancialNewsSourceStatus[]; sourceAttempts?: FinancialNewsSourceStatus[];
  sourceRegistry?: { total: number; valid: number; invalid: number; tiers: Record<string, number> };
  marketProbe?: { configured: boolean; recheckMinutes: number[] };
  aiReview?: FinancialNewsAiReview;
}
export interface FinancialCalendarEvent {
  id: string; title: string; category: string; date: string; startsAt: string | null;
  precision: "date" | "time"; sourceTimezone: string; originalUrl: string;
  source: string; status: string; stale: boolean; fetchedAt?: string;
}
export interface FinancialCalendarResponse {
  items: FinancialCalendarEvent[]; generatedAt: string | null; windowStart: string; windowEnd: string;
  timezone: string; stale: boolean; partial: boolean; refreshIntervalSeconds: number;
  sources: {id:string;name:string;url:string;ok:boolean;lastSuccessAt:string|null;error:string|null;count:number}[];
}
export interface FinancialCalendarRefreshResponse {
  calendar: FinancialCalendarResponse; outcome: "updated" | "partial" | "cooldown"; retryAfter: number;
}

export interface FinancialNewsFollowingItem {
  id: string; code: string; name: string; title: string; summary?: string;
  publishedAt: string | null; originalUrl?: string; kind: string;
  relationType: "个股" | "行业" | "强关联概念"; evidence: string;
  relatedCodes?: string[]; relatedSources?: string[];
}
export interface FinancialNewsFollowingResponse {
  items: FinancialNewsFollowingItem[]; page: number; pageSize: number;
  hasMore: boolean; total: number;
}

export interface FinancialDailyMarketItem {
  name: string; value: string; change: string; direction: "up" | "down" | "flat";
}
export interface FinancialDailyStoryCard {
  reportKey: string;
  storyId: string;
  milestoneId?: string;
  milestoneCount: number;
  reportCount: number;
  bucket: string;
  sectionCode?: string;
  sectionName?: string;
  title: string;
  originalTitle?: string;
  summary: string;
  bodyMode?: "full" | "summary";
  marketChart?: { asset: "index" | "global_index"; code: string; name: string } | null;
  tags?: string[];
  sourceName: string;
  sourceTierGrade?: string;
  official?: boolean;
  publishedAt: string | null;
  timeLabel?: string;
  relativeTime?: string;
  originalUrl: string;
  independentCount?: number;
}
export interface FinancialDailyPick {
  reportKey: string;
  storyId: string;
  sectionCode: string;
  sectionName: string;
  title: string;
  summary: string;
}
export interface FinancialDailySection {
  key: string;
  code: string;
  name: string;
  note: string;
  items: FinancialDailyStoryCard[];
}
export interface FinancialDailyEdition {
  editionKey: string;
  promptVersion?: string;
  editionDate: string;
  editionType: "morning" | "evening";
  editionTag: string;
  publishTimeLabel: string;
  dateLabel: string;
  dayNumber: string;
  generatedAt: string;
  overview?: string;
  marketStrip?: {
    title: string;
    note: string;
    items: FinancialDailyMarketItem[];
    partial?: boolean;
  } | null;
  urgentBanner?: {
    reportKey: string;
    storyId: string;
    title: string;
    sourceName: string;
    time: string;
  } | null;
  lead: FinancialDailyStoryCard | null;
  keyPicks: FinancialDailyPick[];
  sections: FinancialDailySection[];
  calendar?: FinancialCalendarResponse;
  storyCount?: number;
  editorialEngine?: "glm" | "rule";
  coverage?: {
    activeSources: number;
    totalSources: number;
    rawReports: number;
    trackedStories: number;
    selectedCount: number;
    editorialEngine?: "glm" | "rule";
    sources: Array<{ name: string; ok: boolean; count: number; cache: string; error?: string | null }>;
  };
  refreshing?: boolean;
  initializing?: boolean;
  refreshOutcome?: "started" | "already_running";
  requestedEditionPending?: {
    editionType: "morning" | "evening";
    message: string;
  } | null;
}
export interface FinancialDailyEditionSummary {
  editionKey: string;
  editionDate: string;
  editionType: "morning" | "evening";
  publishTimeLabel: string;
  leadTitle: string;
  updatedAt: string;
}
export interface FinancialReportFollowup {
  reportKey: string;
  milestoneId?: string;
  title: string;
  sourceName: string;
  publishedAt: string | null;
  timeLabel?: string;
  relativeTime: string;
  originalUrl: string;
  role: string;
}
export interface FinancialOutlineEntry {
  id: string;
  text: string;
  level: number;
}
export interface FinancialReportDetail {
  reportKey: string;
  title: string;
  originalTitle?: string;
  summary: string;
  bodyMode?: "full" | "summary";
  bodyMarkdown?: string;
  outline?: FinancialOutlineEntry[];
  marketChart?: { asset: "index" | "global_index"; code: string; name: string } | null;
  publishedAt: string | null;
  timeLabel: string;
  relativeTime: string;
  sourceName: string;
  sourceTier: string;
  originalUrl: string;
  bucket: string;
  bucketName: string;
  tags?: string[];
  relatedStocks?: string[];
  eventSummary?: {
    storyId: string;
    title: string;
    reportCount: number;
    milestoneCount: number;
  } | null;
  followups: FinancialReportFollowup[];
  sameNodeReports?: Array<{
    reportKey: string;
    title: string;
    sourceName: string;
    timeLabel?: string;
    originalUrl?: string | null;
  }>;
}
export interface FinancialTrackedEventReport {
  reportKey: string;
  title: string;
  sourceName: string;
  sourceTier: string;
  publishedAt: string | null;
  timeLabel: string;
  relativeTime?: string;
  originalUrl: string;
}
export interface FinancialTrackedEventMilestone {
  milestoneId: string;
  title: string;
  occurredAt: string;
  timeLabel: string;
  reportCount: number;
  sourceSummary: string;
  marketNote?: string;
  representativeReportKey: string;
  reports: FinancialTrackedEventReport[];
}
export interface FinancialTrackedEvent {
  storyId: string;
  title: string;
  bucket: string;
  bucketName: string;
  statusTag: string;
  reportCount: number;
  sourceCount: number;
  firstReportLabel: string;
  latestUpdateLabel: string;
  overview: {
    paragraphs: string[];
    latestMilestoneSummary?: string;
    generatedBy?: string;
  };
  milestones: FinancialTrackedEventMilestone[];
  reports: FinancialTrackedEventReport[];
  whyHot: {
    heatIndex: number;
    participants48h: number;
    newParticipants6h: number;
    officialCount: number;
    headline: string;
    detail: string;
    badges: string[];
  };
  heatSeries: Array<{ label: string; value: number; participants?: number; milestone?: string }>;
  tags: string[];
  recordMeta: { firstAt: string; latestAt: string; nodeCount: number };
}

// 产业信号 · GPU 租金
export interface GpuSpot {
  gpu: string; median?: number; asof_ts?: number;
  available_gpus?: number | null; total_gpus?: number | null;
  unavailable?: boolean; note?: string; err?: string;
  stale?: boolean; fetch_error?: string; observed_at?: string | null;
}
export interface GpuHistSeries {
  gpu: string; n_points?: number; points?: [number, number][]; latest?: number;
  unavailable?: boolean; note?: string; err?: string;
  stale?: boolean; fetch_error?: string; observed_at?: string | null;
}
export interface ForwardRung { strike: number; p_above: number; open_interest: number | null }
export interface DistBin { label: string; lo: number | null; hi: number | null; p: number }
export interface ImpliedMedian { value: number; bound: "exact" | "above" | "below" }
export interface ForwardMonth {
  month: string; close_date: string; rungs: ForwardRung[];
  lowest_strike: number; p_below_lowest: number;
  implied_median: ImpliedMedian | null;
  distribution: DistBin[]; most_likely: DistBin;
}
export interface SettledMonth { month: string; lo: number | null; hi: number | null }
export interface GpuForward {
  months?: ForwardMonth[]; n_contracts?: number; n_months?: number;
  settled?: SettledMonth[]; settled_error?: string | null;
  unavailable?: boolean; note?: string; err?: string;
  stale?: boolean; fetch_error?: string; observed_at?: string | null;
}
export interface GpuRentData {
  generated_at: string | null;
  how_to_read: string[];
  spot_source: string; history_source: string; forward_source: string;
  spot: { gpus: GpuSpot[] };
  history: { gpus: GpuHistSeries[]; days: number };
  forward: GpuForward | null;
  errors: string[] | null;
}

export interface Holding {
  code: string; name: string; price: number; shares: number; cost: number;
  market_value: number; pnl: number; pnl_pct: number;
}
export interface ClosedPosition {
  code: string; name: string; date: string; price: number; shares: number; cost: number;
  pnl: number; pnl_pct: number;
}
export interface PortfolioData {
  holdings: Holding[];
  totals: { market_value: number; cost: number; pnl: number; pnl_pct: number };
  closed: ClosedPosition[];
  realized_pnl: number;
  updated: string; last_refresh: string | null;
}

// 资金面 / 筹码 / 信号（v3.3 并入，均为「用户查的那只股」的公开数据）
export interface MarginRow { date: string; rzye: number; rzmre: number; rzche: number; rqye: number; rqmcl: number; rzrqye: number }
export interface BlockTradeRow { date: string; price: number; close: number; premium_pct: number; vol: number; amount: number; buyer: string; seller: string }
export interface HolderRow { date: string; holder_num: number; change_ratio: number; avg_shares: number }
export interface DividendRow { date: string; bonus_rmb: number; transfer_ratio: number; bonus_ratio: number | null; plan: string }
export interface FundFlowRow { date: string; main_net: number; small_net: number; mid_net: number; large_net: number; super_net: number }
export interface DtSeat { name: string; buy_amt: number; sell_amt: number; net: number }
export interface DragonTiger {
  records: { date: string; reason: string; net_buy: number; turnover: number }[];
  seats: { buy: DtSeat[]; sell: DtSeat[] };
  institution: { buy_amt: number; sell_amt: number; net_amt: number };
}
export interface LockupRow { date: string; type: string; shares: number; able_shares: number; ratio: number }
export interface Lockup { history: LockupRow[]; upcoming: LockupRow[] }
export interface Board { name: string; code: string; change_pct: number | string; lead_stock: string }
export interface Blocks { total: number; boards: Board[]; concept_tags: string[] }
export interface HotConcept { concept: string; bk: string; hit: number }
export interface QaRow { company: string; question: string; answer: string | null; answerer: string; ask_time: string }
export interface IndustryRow { rank: number; name: string; change_pct: number; code: string; up_count: number; down_count: number }
export interface IndustryData { top: IndustryRow[]; bottom: IndustryRow[]; total: number }

// 全球市场（美股 / 港股，移植自 global-stock-data · 东财域内源）
export interface GlobalIndex {
  key: string; name: string; region: string;
  price: number | null; change_pct: number | null;
  updatedAt?: string | null; stale?: boolean; source?: string; status?: "fresh" | "stale" | "unavailable";
}
export interface GlobalQuote {
  code: string; name: string;
  price: number | null; open: number | null; high: number | null; low: number | null;
  prev_close: number | null; amount: number | null; mcap: number | null; change_pct: number | null;
}
export interface GlobalMetrics {
  report_date: string;
  revenue: number | null; revenue_yoy: number | null; net_profit: number | null;
  eps: number | null; roe: number | null; gross_margin: number | null;
  net_margin: number | null; debt_ratio: number | null;
}
export interface GlobalStock {
  code: string; name: string; market: string;
  quote: GlobalQuote; metrics: GlobalMetrics | null;
}
export interface HkCashflowItem { amount: number | null; yoy: number | null }
export interface HkCashflowPeriod {
  report_date: string; report: string | null;
  currency: string | null; account_standard: string | null;
  items: Record<string, HkCashflowItem>;
}
export interface HkCashflow {
  code: string; name: string; market: string;
  currency: string | null; item_order: string[]; periods: HkCashflowPeriod[];
}

export const api = {
  health: () => get<{ ok: boolean }>("/health"),
  aiStatus: () => get<AiStatus>("/ai/status"),
  indices: () => get<IndexQuote[]>("/indices"),
  marketOverview: () => get<MarketOverview>("/market/overview"),
  emotion: () => get<ShortTermEmotion>("/market/emotion"),
  turnoverTop: () => get<TurnoverTop>("/market/turnover-top"),
  marketReview: (refresh = false) => get<MarketReview>(`/market/review${refresh ? "?refresh=true" : ""}`),
  globalIndices: () => get<GlobalIndex[]>("/global/indices"),
  globalStock: (symbol: string) => get<GlobalStock>(`/global/stock?symbol=${encodeURIComponent(symbol)}`),
  hkCashflow: (symbol: string) => get<HkCashflow>(`/global/hk/cashflow?symbol=${encodeURIComponent(symbol)}`),
  radar: () => get<RadarData>("/radar"),
  radarRefresh: () => request<RadarData>("/radar/refresh", "POST"),
  financialNewsOverview: (signal?: AbortSignal) => request<FinancialNewsOverview>("/finance/news/overview?compact=true", "GET", undefined, signal),
  financialNewsRefresh: (signal?: AbortSignal) => request<FinancialNewsRefreshResponse>("/finance/news/refresh", "POST", undefined, signal),
  financialNewsCalendar: (signal?: AbortSignal) => request<FinancialCalendarResponse>("/finance/news/calendar", "GET", undefined, signal),
  financialNewsCalendarRefresh: (signal?: AbortSignal) => request<FinancialCalendarRefreshResponse>("/finance/news/calendar/refresh", "POST", undefined, signal),
  financialNewsFeed: (category = "all", limit = 60) => get<FinancialNewsItem[]>(`/finance/news/feed?category=${encodeURIComponent(category)}&limit=${limit}`),
  financialNewsEvent: (eventId: string, signal?: AbortSignal) =>
    request<FinancialNewsItem | FinancialHotRankItem>(`/finance/news/events/${encodeURIComponent(eventId)}`, "GET", undefined, signal),
  financialNewsStatus: () => get<FinancialNewsStatus>("/finance/news/status"),
  financialNewsFollowing: (codes: string[], page = 1, pageSize = 20, signal?: AbortSignal) =>
    request<FinancialNewsFollowingResponse>("/finance/news/following", "POST", { codes, page, pageSize }, signal),
  financialDailyEditions: (signal?: AbortSignal) => request<FinancialDailyEditionSummary[]>("/finance/daily/editions", "GET", undefined, signal),
  financialDailyLatest: (edition?: "morning" | "evening", signal?: AbortSignal) =>
    request<FinancialDailyEdition>(`/finance/daily/latest${edition ? `?edition=${edition}` : ""}`, "GET", undefined, signal),
  financialDailyEdition: (editionKey: string, signal?: AbortSignal) =>
    request<FinancialDailyEdition>(`/finance/daily/${encodeURIComponent(editionKey)}`, "GET", undefined, signal),
  financialDailyRefresh: (edition?: "morning" | "evening", signal?: AbortSignal) =>
    request<FinancialDailyEdition>(`/finance/daily/refresh${edition ? `?edition=${edition}` : ""}`, "POST", undefined, signal),
  financialNewsReportDetail: (reportKey: string, signal?: AbortSignal) =>
    request<FinancialReportDetail>(`/finance/news/reports/${encodeURIComponent(reportKey)}`, "GET", undefined, signal),
  financialNewsTrackedEvent: (storyId: string, signal?: AbortSignal) =>
    request<FinancialTrackedEvent>(`/finance/news/tracked-events/${encodeURIComponent(storyId)}`, "GET", undefined, signal),
  gpuRent: () => get<GpuRentData>("/signals/gpu-rent"),
  gpuRentRefresh: () => request<GpuRentData>("/signals/gpu-rent/refresh", "POST"),
  portfolio: () => get<PortfolioData>("/portfolio"),
  addHolding: (code: string, shares: number, cost: number) => request<PortfolioData>("/portfolio/holding", "POST", { code, shares, cost }),
  removeHolding: (code: string) => request<PortfolioData>(`/portfolio/holding?code=${code}`, "DELETE"),
  refreshPortfolio: () => request<PortfolioData>("/portfolio/refresh", "POST"),
  closePosition: (code: string, date: string, price: number, shares: number, cost: number) =>
    request<PortfolioData>("/portfolio/close", "POST", { code, date, price, shares, cost }),
  removeClosed: (index: number) => request<PortfolioData>(`/portfolio/close?index=${index}`, "DELETE"),
  valuation: (code: string) => get<Valuation>(`/valuation?code=${code}`),
  stockSearch: (query: string, limit = 10, signal?: AbortSignal) =>
    request<StockSearchResult[]>(`/stock/search?q=${encodeURIComponent(query)}&limit=${limit}`, "GET", undefined, signal),
  percentile: (code: string) => get<ValPercentile>(`/valuation/percentile?code=${code}`),
  financials: (code: string) => get<Financials>(`/financials?code=${code}`),
  announcements: (code: string) => get<Announcement[]>(`/announcements?code=${code}`),
  companyInfo: (code: string) => get<CompanyProfile>(`/info?code=${code}`),
  quote: (codes: string) => get<Record<string, Quote>>(`/quote?codes=${codes}`),
  marketChart: (asset: "stock" | "index" | "global_index", code: string, period: ChartPeriod, adjust: "qfq" | "hfq" | "" = "qfq", force = false, scope: "recent" | "full" = "recent") =>
    get<MarketChart>(`/market/chart?asset=${asset}&code=${encodeURIComponent(code)}&period=${period}&adjust=${adjust}&scope=${scope}${force ? "&refresh=true" : ""}`),
  reports: (code: string) => get<Report[]>(`/reports?code=${code}`),
  news: (code: string) => get<NewsItem[]>(`/news?code=${code}`),
  margin: (code: string) => get<MarginRow[]>(`/margin?code=${code}`),
  blockTrade: (code: string) => get<BlockTradeRow[]>(`/block-trade?code=${code}`),
  holders: (code: string) => get<HolderRow[]>(`/holders?code=${code}`),
  dividend: (code: string) => get<DividendRow[]>(`/dividend?code=${code}`),
  fundFlow: (code: string) => get<FundFlowRow[]>(`/fund-flow?code=${code}`),
  dragonTiger: (code: string) => get<DragonTiger>(`/dragon-tiger?code=${code}`),
  lockup: (code: string) => get<Lockup>(`/lockup?code=${code}`),
  blocks: (code: string) => get<Blocks>(`/blocks?code=${code}`),
  hotConcepts: (code: string) => get<HotConcept[]>(`/hot-concepts?code=${code}`),
  investorQa: (code: string) => get<QaRow[]>(`/investor-qa?code=${code}`),
  industry: (top = 20) => get<IndustryData>(`/industry?top=${top}`),
  myReports: () => get<MyReport[]>("/myreports"),
  uploadReport: (name: string, contentB64: string) =>
    request<MyReport>("/myreports", "POST", { name, content_b64: contentB64 }),
  deleteReport: (id: string) => request<{ ok: boolean }>(`/myreports/${id}`, "DELETE"),
};
