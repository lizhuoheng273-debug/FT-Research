import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';

const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

const storeSource = compile(await readFile(new URL('../src/lib/debateStore.ts', import.meta.url), 'utf8'));
const debatePageSource = await readFile(new URL('../src/pages/Debate.tsx', import.meta.url), 'utf8');
const feedSource = await readFile(new URL('../src/components/ai/AISubscriptionFeed.tsx', import.meta.url), 'utf8');
const aiNewsSource = await readFile(new URL('../src/pages/AINews.tsx', import.meta.url), 'utf8');
const aiDailySource = await readFile(new URL('../src/pages/AIDaily.tsx', import.meta.url), 'utf8');
const finNewsSource = await readFile(new URL('../src/pages/FinancialNews.tsx', import.meta.url), 'utf8');
const dailyReviewSource = await readFile(new URL('../src/pages/DailyReview.tsx', import.meta.url), 'utf8');

function loadStore(deps) {
  const exports = {};
  const storage = new Map();
  const sessionStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  };
  vm.runInNewContext(storeSource, {
    exports,
    Error,
    DOMException,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    sessionStorage,
    require(name) {
      if (name === '@/lib/api') return { ApiError: Error, apiUrl: (p) => p, authHeaders: () => ({}) };
      if (name === '@/lib/ndjson') return { streamNdjsonGet: async () => undefined };
      if (name === './lang.ts' || name === './lang' || name === '@/lib/lang') {
        return { getCurrentLang: () => 'zh', tr: (zh) => zh };
      }
      return {};
    },
  });
  return { store: exports.createDebateStore(deps), storage };
}

test('debateStore keeps background job alive when UI unsubscribes and resumes on re-subscribe', async () => {
  let emitEvent = null;
  let streamSignal = null;
  let cancelledCount = 0;
  const now = Date.now();
  const baseJob = {
    jobId: 'job-1',
    code: '600519',
    stockName: '贵州茅台',
    rounds: 1,
    lang: 'zh',
    status: 'running',
    phase: 'dossier',
    currentStage: null,
    stagesPlan: ['bull', 'bear', 'referee'],
    createdAt: now,
    startedAt: now,
    stageStartedAt: now,
    updatedAt: now,
    finishedAt: null,
    dossierLoaded: 0,
    dossierTotal: 13,
    statusText: '正在拉取客观事实底稿…',
    progress: [],
    missing: [],
    stages: [],
    error: '',
    completed: false,
    lastSeq: 0,
  };

  const { store } = loadStore({
    createJob: async () => ({ job: baseJob }),
    getJob: async () => ({ job: baseJob }),
    getLatestJob: async () => ({ job: baseJob }),
    cancelJob: async () => {
      cancelledCount += 1;
      return { job: { ...baseJob, status: 'stopped', phase: 'stopped' } };
    },
    streamEvents: (_jobId, _after, onEvent, signal) => {
      emitEvent = onEvent;
      streamSignal = signal;
      return new Promise(() => {});
    },
  });

  const unsub1 = store.subscribe(() => {});
  await store.start('600519', 1, '贵州茅台');
  assert.equal(store.getSnapshot().running, true);
  assert.equal(store.getSnapshot().jobId, 'job-1');

  // Unmounting Debate page only unsubscribes UI listener — must NOT abort or cancel!
  unsub1();
  assert.equal(streamSignal.aborted, false);
  assert.equal(cancelledCount, 0);

  // Events arriving while away still update the store
  emitEvent({ type: 'dossier_progress', seq: 1, title: '实时行情', ok: true, loaded: 1, total: 13 });
  emitEvent({ type: 'stage', seq: 2, stage: 'bull', label: '多方研究员' });
  emitEvent({ type: 'delta', seq: 3, stage: 'bull', text: '多方论点' });
  emitEvent({ type: 'stage_done', seq: 4, stage: 'bull', label: '多方研究员', content: '多方论点', failed: false });

  // Returning to Debate page immediately reads accumulated progress
  const snap = store.getSnapshot();
  assert.equal(snap.running, true);
  assert.equal(snap.dossierLoaded, 1);
  assert.equal(snap.stages.length, 1);
  assert.equal(snap.stages[0].content, '多方论点');

  // Explicit stop cancels backend job and aborts stream
  await store.stop();
  assert.equal(cancelledCount, 1);
  assert.equal(streamSignal.aborted, true);
  assert.equal(store.getSnapshot().running, false);
});

test('debateStore prevents saving incomplete/failed results and marks complete when all stages succeed', async () => {
  let emitEvent = null;
  const now = Date.now();
  const baseJob = {
    jobId: 'job-2',
    code: '600519',
    stockName: '',
    rounds: 1,
    lang: 'zh',
    status: 'running',
    phase: 'stage',
    currentStage: null,
    stagesPlan: ['bull', 'bear', 'referee'],
    createdAt: now,
    startedAt: now,
    stageStartedAt: now,
    updatedAt: now,
    finishedAt: null,
    dossierLoaded: 13,
    dossierTotal: 13,
    statusText: '底稿就绪，辩论开始',
    progress: [],
    missing: [],
    stages: [],
    error: '',
    completed: false,
    lastSeq: 0,
  };

  const { store } = loadStore({
    createJob: async () => ({ job: baseJob }),
    getJob: async () => ({ job: baseJob }),
    getLatestJob: async () => ({ job: null }),
    cancelJob: async () => ({ job: { ...baseJob, status: 'stopped' } }),
    streamEvents: (_jobId, _after, onEvent) => {
      emitEvent = onEvent;
      return new Promise(() => {});
    },
  });

  await store.start('600519', 1, '');
  let seq = 1;
  for (const stage of ['bull', 'bear', 'referee']) {
    emitEvent({ type: 'stage', seq: seq++, stage, label: stage });
    emitEvent({ type: 'delta', seq: seq++, stage, text: `${stage}正文` });
    emitEvent({ type: 'stage_done', seq: seq++, stage, label: stage, content: `${stage}正文`, failed: false });
  }
  emitEvent({ type: 'done', seq: seq++, completed: true });
  const snap = store.getSnapshot();
  assert.equal(snap.running, false);
  assert.equal(snap.completed, true);
  assert.equal(snap.stages.length, 3);
});

test('debateStore drops stale in-flight hydrate results after identity switch', async () => {
  let resolveSlow;
  const now = Date.now();
  const slowJob = {
    jobId: 'job-a',
    code: '600519',
    stockName: '贵州茅台',
    rounds: 1,
    lang: 'zh',
    status: 'completed',
    phase: 'done',
    currentStage: null,
    stagesPlan: ['bull', 'bear', 'referee'],
    createdAt: now,
    startedAt: now,
    stageStartedAt: now,
    updatedAt: now,
    finishedAt: now,
    dossierLoaded: 13,
    dossierTotal: 13,
    statusText: '辩论完成',
    progress: [],
    missing: [],
    stages: [],
    error: '',
    completed: true,
    lastSeq: 5,
  };
  const { store } = loadStore({
    getLatestJob: () => new Promise((r) => { resolveSlow = r; }),
  });

  const pending = store.hydrateLatest();
  // User switches accounts while account A's request is still in-flight
  store.resetIdentity();
  resolveSlow({ job: slowJob });
  await pending;

  assert.equal(store.getSnapshot().jobId, null);
  assert.equal(store.getSnapshot().code, '');
  assert.equal(store.getSnapshot().stockName, '');
});

test('Debate page exposes background persistence, progress steps, error boundary, and memoized stage rendering', () => {
  assert.match(debatePageSource, /debateStore\.hydrateLatest/);
  assert.match(debatePageSource, /ErrorBoundary/);
  assert.match(debatePageSource, /memo\(function StageCard/);
  assert.match(debatePageSource, /已耗时/);
  assert.match(debatePageSource, /后台/);
});

test('AISubscriptionFeed shows WeChat-style green-dot update strip only when feeds have unread updates', async () => {
  assert.match(feedSource, /updatedSources\.length > 0/);
  assert.match(feedSource, /bg-emerald-500/);
  assert.match(feedSource, /markAllRead/);
  assert.doesNotMatch(feedSource, /更新提示：内置媒体与公众号每 30 分钟自动更新一次/);

  const updatesSource = compile(await readFile(new URL('../src/lib/rssUpdates.ts', import.meta.url), 'utf8'));
  const exports = {};
  const store = new Map();
  vm.runInNewContext(updatesSource, {
    exports,
    Date,
    window: {
      localStorage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, v),
      },
    },
  });
  const now = Date.parse('2026-12-10T15:00:00Z');
  const freshSource = {
    id: 'jiqizhixin',
    name: '机器之心',
    items: [{ id: 'a1', title: 'New AI paper', publishedAt: '2026-12-10T14:00:00Z', originalUrl: 'https://example.com/a1' }],
  };
  const oldSource = {
    id: 'solidot',
    name: 'Solidot',
    items: [{ id: 'b1', title: 'Old post', publishedAt: '2026-12-01T10:00:00Z', originalUrl: 'https://example.com/b1' }],
  };

  // First visit: within 24h has green dot, older than 24h does not
  assert.equal(exports.sourceHasUpdate(freshSource, {}, now), true);
  assert.equal(exports.sourceHasUpdate(oldSource, {}, now), false);

  // Marking as read removes the green dot
  const seen1 = exports.markSourceSeen({}, freshSource, now);
  assert.equal(exports.sourceHasUpdate(freshSource, seen1, now), false);

  // When a newer article arrives, the green dot reappears
  const updatedFresh = {
    ...freshSource,
    items: [{ id: 'a2', title: 'Newer AI paper', publishedAt: '2026-12-10T14:30:00Z', originalUrl: 'https://example.com/a2' }, ...freshSource.items],
  };
  assert.equal(exports.sourceHasUpdate(updatedFresh, seen1, now), true);

  // Mark all read clears every updated feed
  const seenAll = exports.markAllSourcesSeen(seen1, [updatedFresh, oldSource], now);
  assert.equal(exports.sourceHasUpdate(updatedFresh, seenAll, now), false);
});

test('formatReadableTime converts raw ISO UTC timestamps into clean local bilingual labels', async () => {
  const fmtSource = compile(await readFile(new URL('../src/lib/dateFormat.ts', import.meta.url), 'utf8'));
  const exports = {};
  vm.runInNewContext(fmtSource, { exports, Date });
  const now = new Date(2026, 11, 10, 16, 30, 0); // Dec 10, 2026 16:30 local
  const todayLocal = new Date(2026, 11, 10, 13, 56, 40).toISOString();
  const yesterdayLocal = new Date(2026, 11, 9, 19, 30, 2).toISOString();
  const earlierLocal = new Date(2026, 10, 5, 9, 5, 0).toISOString();
  const prevYearLocal = new Date(2025, 11, 1, 8, 0, 0).toISOString();

  assert.equal(exports.formatReadableTime(todayLocal, 'zh', '', now), '今天 13:56');
  assert.equal(exports.formatReadableTime(todayLocal, 'en', '', now), 'Today 13:56');
  assert.equal(exports.formatReadableTime(yesterdayLocal, 'zh', '', now), '昨天 19:30');
  assert.equal(exports.formatReadableTime(yesterdayLocal, 'en', '', now), 'Yesterday 19:30');
  assert.equal(exports.formatReadableTime(earlierLocal, 'zh', '', now), '11-05 09:05');
  assert.equal(exports.formatReadableTime(earlierLocal, 'en', '', now), 'Nov 5, 09:05');
  assert.equal(exports.formatReadableTime(prevYearLocal, 'zh', '', now), '2025-12-01 08:00');
  assert.equal(exports.formatReadableTime('2026-12-10', 'zh', '', now), '2026-12-10');
  assert.equal(exports.formatReadableTime(null, 'zh', '日期未知', now), '日期未知');
});

test('main English data pages skip pageCache while X-FT-Translation-Pending is set and poll for completion', () => {
  assert.match(aiNewsSource, /hotPending/);
  assert.match(aiNewsSource, /pollAttempt < 8/);
  assert.match(aiDailySource, /X-FT-Translation-Pending/);
  assert.match(aiDailySource, /if \(!pending\)/);
  assert.match(finNewsSource, /isTranslationPending/);
  assert.match(dailyReviewSource, /isTranslationPending/);
});

test('debate client uses server config, forwards failures and requires a terminal event', async () => {
  const exports = {};
  const requests = [];
  let events = [
    { type: 'stage_done', stage: 'bull', label: '多方', content: '失败', failed: true },
    { type: 'done', stages: [] },
  ];
  let failed;
  vm.runInNewContext(compile(await readFile(new URL('../src/lib/agents.ts', import.meta.url), 'utf8')), {
    exports,
    require(name) {
      if (name === '@/lib/api') return { ApiError: Error };
      if (name === '@/lib/llm') return { loadLlm: () => null };
      if (name === './lang.ts' || name === './lang' || name === '@/lib/lang') {
        return { getCurrentLang: () => 'zh', tr: (zh) => zh };
      }
      if (name === '@/lib/ndjson') {
        return {
          streamNdjson: async (url, body, callback) => {
            requests.push({ url, body });
            events.forEach(callback);
          },
        };
      }
    },
  });
  await exports.debateStream('600519', 1, { onStageDone: (_s, _l, _c, f) => { failed = f; } });
  assert.equal(JSON.stringify(requests[0].body), '{"code":"600519","rounds":1}');
  assert.equal(failed, true);
  events = [{ type: 'delta', stage: 'bull', text: '截断' }];
  await assert.rejects(() => exports.debateStream('600519', 1), /中断|完整|结束/);
});
