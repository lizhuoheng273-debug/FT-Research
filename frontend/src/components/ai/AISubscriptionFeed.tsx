import { useEffect, useMemo, useRef, useState } from "react";
import { closestCenter, DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragCancelEvent, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Check, Loader2, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import { RssSortableCard, RssSortableCardOverlay } from "@/components/ai/RssSortableCard";
import { RssTrashDialog } from "@/components/ai/RssTrashDialog";
import { apiUrl, authHeaders } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { restoreFocusOnNextFrame } from "@/lib/rssInteractions";
import { addCustomSubscription, customSubscriptionIds, moveSubscription, orderRssSources, readRssSubscriptionState, removeCustomSource, resetSubscriptions, restoreAllSubscriptions, restoreSubscriptions, trashSubscriptions, toggleSubscriptionFlag, writeRssSubscriptionState, type RssSource, type RssSubscriptionState } from "@/lib/rssSubscriptions";
import { markAllSourcesSeen, markSourceSeen, readRssSeenState, sourceHasUpdate, sourceInitials, writeRssSeenState, type RssSeenState } from "@/lib/rssUpdates";

interface Props {
  sources: RssSource[];
  loading?: boolean;
  error?: string | null;
  refreshingIds?: string[];
  refreshMessages?: Record<string, string>;
  onRefreshSource?: (source: RssSource) => void;
  onSourcesChanged?: (source: RssSource, state: RssSubscriptionState) => void;
  onSubscriptionSourcesChanged?: (state: RssSubscriptionState, change?: { removedSourceIds?: string[] }) => void | Promise<void>;
}

function readableError(value?: string | null) {
  if (!value) return null;
  if (value.trim().toLowerCase() === ["not", "found"].join(" ") || /\b404\b/.test(value)) return tr("媒体订阅接口尚未连接，请重启本地后端后刷新。", "Media subscription API is not connected. Restart the backend and refresh.");
  return value;
}

export function AISubscriptionFeed({ sources, loading = false, error, refreshingIds = [], refreshMessages = {}, onRefreshSource, onSourcesChanged, onSubscriptionSourcesChanged }: Props) {
  const { t } = useI18n();
  const [subscriptionState, setSubscriptionState] = useState<RssSubscriptionState>(() => readRssSubscriptionState());
  const [seenState, setSeenState] = useState<RssSeenState>(() => readRssSeenState());
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [addUrl, setAddUrl] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [previewSource, setPreviewSource] = useState<RssSource | null>(null);
  const [managing, setManaging] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashSelectedIds, setTrashSelectedIds] = useState<string[]>([]);
  const trashButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { writeRssSubscriptionState(subscriptionState); }, [subscriptionState]);
  useEffect(() => { writeRssSeenState(seenState); }, [seenState]);
  useEffect(() => {
    if (!showAdd) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setShowAdd(false); };
    document.addEventListener("keydown", closeOnEscape);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", closeOnEscape); document.body.style.overflow = previousOverflow; };
  }, [showAdd]);

  const visibleSources = useMemo(() => orderRssSources(sources, subscriptionState), [sources, subscriptionState]);
  const customIds = useMemo(() => new Set(subscriptionState.custom.map((source) => source.id)), [subscriptionState.custom]);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const updateState = (next: RssSubscriptionState) => setSubscriptionState(next);

  const beginBatchManagement = () => { setManaging(true); setSelectedIds([]); };
  const cancelBatchManagement = () => { setManaging(false); setSelectedIds([]); };
  const moveSelectedToTrash = () => {
    if (selectedIds.length === 0) return;
    updateState(trashSubscriptions(subscriptionState, selectedIds));
    cancelBatchManagement();
  };
  const openTrash = () => { setTrashSelectedIds([]); setTrashOpen(true); };
  const closeTrash = () => {
    setTrashOpen(false);
    restoreFocusOnNextFrame(trashButtonRef.current);
  };
  const restoreSelectedTrash = () => {
    if (trashSelectedIds.length === 0) return;
    const nextState = restoreSubscriptions(subscriptionState, trashSelectedIds);
    updateState(nextState);
    void onSubscriptionSourcesChanged?.(nextState);
    setTrashSelectedIds([]);
  };
  const restoreAllTrash = () => {
    if (subscriptionState.trash.length === 0) return;
    const nextState = restoreAllSubscriptions(subscriptionState);
    updateState(nextState);
    void onSubscriptionSourcesChanged?.(nextState);
    setTrashSelectedIds([]);
  };

  const focusSource = (source: RssSource, markRead = false) => {
    if (markRead) setSeenState((current) => markSourceSeen(current, source));
    else setQuery(source.name);
    requestAnimationFrame(() => document.getElementById(`rss-source-${source.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    setHighlightedId(source.id);
    window.setTimeout(() => setHighlightedId((current) => current === source.id ? null : current), 1800);
  };
  const markRead = (source: RssSource) => setSeenState((current) => markSourceSeen(current, source));
  const markAllRead = () => setSeenState((current) => markAllSourcesSeen(current, visibleSources));
  const move = (sourceId: string, direction: -1 | 1) => updateState(moveSubscription(subscriptionState, sourceId, direction));
  const handleDragStart = ({ active }: DragStartEvent) => setActiveId(String(active.id));
  const handleDragCancel = (_event: DragCancelEvent) => setActiveId(null);
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    const sourceId = String(active.id);
    const targetId = over ? String(over.id) : null;
    if (targetId && sourceId !== targetId) {
      setSubscriptionState((current) => {
        const sourceIndex = current.order.indexOf(sourceId);
        const targetIndex = current.order.indexOf(targetId);
        if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return current;
        return { ...current, order: arrayMove(current.order, sourceIndex, targetIndex) };
      });
    }
    setActiveId(null);
  };
  const openAdd = () => { setShowAdd(true); setAddError(null); setPreviewSource(null); };
  const closeAdd = () => { if (adding) return; setShowAdd(false); setPreviewSource(null); setAddError(null); };

  const testRss = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setAdding(true); setAddError(null); setPreviewSource(null);
    try {
      const response = await fetch(apiUrl("/ai/rss/resolve"), { method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ url: addUrl.trim() }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || t("RSS 地址暂不可用", "RSS feed URL is unavailable"));
      setPreviewSource(body.source as RssSource);
    } catch (e) { setAddError(e instanceof Error ? e.message : t("RSS 地址暂不可用", "RSS feed URL is unavailable")); }
    finally { setAdding(false); }
  };
  const saveRss = () => {
    if (!previewSource) return;
    const nextState = addCustomSubscription(subscriptionState, { id: previewSource.id, name: previewSource.name, url: previewSource.url || addUrl.trim() });
    updateState(nextState);
    onSourcesChanged?.(previewSource, nextState);
    setAddUrl(""); closeAdd();
  };

  const restore = () => {
    if (!window.confirm(t("确定恢复默认 RSS 设置吗？这会重置本机排序、置顶、自定义订阅和回收站。", "Reset RSS settings to default? This clears local ordering, pins, custom feeds, and the recycle bin."))) return;
    const removedSourceIds = customSubscriptionIds(subscriptionState);
    const nextState = resetSubscriptions();
    updateState(nextState);
    void onSubscriptionSourcesChanged?.(nextState, { removedSourceIds });
    cancelBatchManagement();
    setTrashSelectedIds([]);
  };

  const searchMatches = query.trim() ? visibleSources.filter((source) => source.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).slice(0, 6) : [];
  const filtered = query.trim() ? visibleSources.filter((source) => source.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) : visibleSources;
  const feedError = readableError(error);
  const refreshing = new Set(refreshingIds);
  const activeSource = activeId ? visibleSources.find((source) => source.id === activeId) : null;
  const updatedSourceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const source of visibleSources) {
      if (sourceHasUpdate(source, seenState)) ids.add(source.id);
    }
    return ids;
  }, [visibleSources, seenState]);
  const updatedSources = useMemo(
    () => visibleSources.filter((source) => updatedSourceIds.has(source.id)),
    [visibleSources, updatedSourceIds],
  );

  return (
    <section aria-labelledby="my-ai-subscriptions" className={`mt-6 ${managing ? "pb-24" : ""}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-primary">MY AI SOURCES</p>
          <h2 id="my-ai-subscriptions" className="mt-1 text-lg font-semibold">{t("我的 AI 科技订阅", "My AI Tech Feeds")}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{t("默认展示国内媒体；排序、置顶和隐藏仅保存在本机浏览器。", "Custom ordering, pins, and hidden feeds are saved locally in your browser.")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <label className="relative block">
              <span className="sr-only">{t("搜索订阅媒体", "Search subscribed feeds")}</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("搜索媒体", "Search feeds")} className="h-10 w-36 rounded-full border border-border bg-input py-2 pl-8 pr-3 text-sm leading-none text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary" />
            </label>
            {searchMatches.length > 0 && <div role="listbox" aria-label={t("匹配的订阅媒体", "Matching feeds")} className="absolute right-0 z-20 mt-1 w-48 overflow-hidden rounded-lg border border-border bg-background shadow-xl">{searchMatches.map((source) => <button type="button" role="option" key={source.id} onClick={() => focusSource(source)} className="block w-full px-3 py-2 text-left text-sm hover:bg-muted/50">{source.name}</button>)}</div>}
          </div>
          <button type="button" onClick={openAdd} className="inline-flex h-10 items-center gap-1 rounded-full bg-primary px-4 text-sm font-medium leading-none text-primary-foreground shadow-[0_8px_20px_hsl(var(--primary)/0.2)]"><Plus className="h-4 w-4" />{t("添加 RSS", "Add RSS")}</button>
          <button type="button" onClick={restore} className="inline-flex h-10 items-center gap-1 rounded-full border border-border px-4 text-sm leading-none text-muted-foreground hover:text-foreground"><RotateCcw className="h-4 w-4" />{t("恢复默认", "Reset")}</button>
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={managing ? cancelBatchManagement : beginBatchManagement} className="inline-flex h-10 items-center gap-1 rounded-full border border-border px-4 text-sm text-muted-foreground hover:text-foreground">{managing ? t("退出管理", "Done") : t("批量管理", "Manage")}</button>
        <button ref={trashButtonRef} type="button" onClick={openTrash} className="inline-flex h-10 items-center gap-1 rounded-full border border-border px-4 text-sm text-muted-foreground hover:text-foreground"><Trash2 className="h-4 w-4" />{t("回收站", "Trash")}{subscriptionState.trash.length > 0 ? t(`（${subscriptionState.trash.length}）`, ` (${subscriptionState.trash.length})`) : ""}</button>
      </div>

      {!loading && updatedSources.length > 0 && (
        <div
          aria-label={t("有更新的订阅号", "Feeds with new updates")}
          className="mb-4 rounded-2xl border border-border/60 bg-card/50 px-4 py-3"
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
              {t("近期更新", "Recently Updated")}
            </span>
            <button
              type="button"
              onClick={markAllRead}
              className="text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {t("全部已读", "Mark all read")}
            </button>
          </div>
          <div className="flex gap-4 overflow-x-auto pb-1">
            {updatedSources.map((source) => (
              <button
                key={source.id}
                type="button"
                onClick={() => focusSource(source, true)}
                title={source.items[0]?.title ? `${source.name}：${source.items[0].title}` : source.name}
                className="group flex w-16 shrink-0 flex-col items-center gap-1.5 text-center focus-visible:outline-none"
              >
                <span className="relative flex h-11 w-11 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-xs font-semibold text-foreground transition-colors group-hover:border-emerald-500/60 group-hover:bg-emerald-500/10 group-focus-visible:ring-2 group-focus-visible:ring-emerald-500">
                  {sourceInitials(source.name)}
                </span>
                <span className="flex max-w-full items-center justify-center gap-1 text-[11px] text-muted-foreground transition-colors group-hover:text-foreground">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
                  <span className="truncate">{source.name}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {showAdd && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]" onMouseDown={(event) => { if (event.target === event.currentTarget) closeAdd(); }}><div role="dialog" aria-modal="true" aria-labelledby="add-rss-title" onKeyDown={(event) => { if (event.key === "Escape") closeAdd(); }} className="max-h-[min(760px,calc(100vh-2rem))] w-full max-w-2xl overflow-y-auto rounded-[26px] border border-border bg-card p-5 shadow-2xl sm:p-7"><div className="flex items-start justify-between gap-4"><div className="flex items-center gap-3"><span className="h-8 w-1.5 rounded-full bg-primary" /><div><h2 id="add-rss-title" className="text-xl font-semibold">{t("添加信源", "Add Feed Source")}</h2><p className="mt-1 text-sm text-muted-foreground">{t("验证 RSS / Atom 地址，确认预览后保存到本机。", "Verify an RSS / Atom feed URL, preview it, and save locally.")}</p></div></div><button type="button" onClick={closeAdd} aria-label={t("关闭添加信源", "Close add feed dialog")} className="rounded-full border border-border p-2 text-muted-foreground hover:text-foreground"><X className="h-5 w-5" /></button></div><form onSubmit={testRss} className="mt-6 space-y-4"><label className="block"><span className="mb-1.5 block text-sm font-medium">{t("名称", "Name")} <span className="text-primary">*</span></span><input value={previewSource?.name || ""} readOnly placeholder={t("测试连接后自动识别", "Auto-detected after testing connection")} className="h-11 w-full rounded-xl border border-border bg-muted/20 px-3 text-sm outline-none placeholder:text-muted-foreground/70 focus:border-primary" /></label><label className="block"><span className="mb-1.5 block text-sm font-medium">{t("类型", "Type")}</span><select value="rss" disabled className="h-11 w-full appearance-none rounded-xl border border-border bg-muted/20 px-3 text-sm outline-none disabled:cursor-not-allowed disabled:opacity-100"><option value="rss">{t("RSS（完整订阅地址）", "RSS (Full Feed URL)")}</option></select></label><label className="block"><span className="mb-1.5 block text-sm font-medium">{t("订阅地址", "Feed URL")} <span className="text-primary">*</span></span><input id="rss-url" type="url" required value={addUrl} onChange={(event) => { setAddUrl(event.target.value); setPreviewSource(null); }} placeholder="https://example.com/feed" className="h-11 w-full rounded-xl border border-border bg-muted/20 px-3 text-sm outline-none focus:border-primary" /><span className="mt-1.5 block text-xs text-muted-foreground">{t("填写完整 RSS/Atom 地址，服务端会自动识别媒体名称。", "Enter the full RSS/Atom URL; the server will automatically detect the publication name.")}</span></label>{previewSource && <div className="rounded-xl border border-success/30 bg-success/5 p-3"><p className="text-sm font-medium text-success">{t("连接成功 · 最新三条预览", "Connected · Latest 3 items")}</p><div className="mt-2 space-y-1.5">{previewSource.items.slice(0, 3).map((item) => <p key={item.id} className="truncate text-sm text-muted-foreground">{item.title}</p>)}</div></div>}{addError && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{addError}</p>}<div className="flex flex-wrap justify-end gap-2 border-t border-border/60 pt-5"><button type="button" onClick={closeAdd} className="h-10 rounded-full border border-border px-5 text-sm">{t("取消", "Cancel")}</button><button type="submit" disabled={adding || !addUrl.trim()} className="h-10 rounded-full border border-primary/40 px-5 text-sm text-primary hover:bg-primary/10 disabled:opacity-40">{adding ? <><Loader2 className="mr-1 inline h-4 w-4 animate-spin" />{t("测试中", "Testing…")}</> : t("测试连接", "Test Feed")}</button><button type="button" onClick={saveRss} disabled={!previewSource || adding} className="h-10 rounded-full bg-primary px-5 text-sm text-primary-foreground disabled:opacity-40">{t("保存并刷新", "Save & Refresh")}</button></div></form></div></div>}

      {feedError && <p className="mb-3 rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm text-muted-foreground">{feedError}</p>}
      {loading ? <div className="space-y-3" aria-label={t("正在加载媒体订阅", "Loading media subscriptions")}><div className="h-36 animate-pulse rounded-xl bg-muted/40" /><div className="h-36 animate-pulse rounded-xl bg-muted/40" /></div> : filtered.length === 0 ? <div className="rounded-xl border border-dashed border-border p-6 text-sm text-muted-foreground"><p>{feedError ? t("暂时没有载入媒体内容。", "No media articles loaded yet.") : t("没有匹配的订阅媒体。", "No matching subscribed feeds.")}</p><button type="button" onClick={openAdd} className="mt-3 text-primary hover:underline">{t("添加一个 RSS 信源", "Add an RSS source")}</button></div> : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} autoScroll={activeId !== null} onDragStart={handleDragStart} onDragCancel={handleDragCancel} onDragEnd={handleDragEnd}>
          <SortableContext items={filtered.map((source) => source.id)} strategy={verticalListSortingStrategy}>
            <div className="space-y-3">
              {filtered.map((source, index) => <RssSortableCard key={source.id} source={source} index={index} total={filtered.length} isCustom={customIds.has(source.id)} isRefreshing={refreshing.has(source.id)} isPinned={subscriptionState.pinned.includes(source.id)} hasUpdate={updatedSourceIds.has(source.id)} managing={managing} selected={selectedIds.includes(source.id)} refreshMessage={refreshMessages[source.id]} highlighted={highlightedId === source.id} dragDisabled={managing} onSelectedChange={() => setSelectedIds((current) => current.includes(source.id) ? current.filter((id) => id !== source.id) : [...current, source.id])} onMarkRead={() => markRead(source)} onRefresh={() => onRefreshSource?.(source)} onMove={(direction) => move(source.id, direction)} onTogglePinned={() => updateState(toggleSubscriptionFlag(subscriptionState, "pinned", source.id))} onRemove={() => updateState(customIds.has(source.id) ? removeCustomSource(subscriptionState, source.id) : toggleSubscriptionFlag(subscriptionState, "hidden", source.id))} />)}
            </div>
          </SortableContext>
          <DragOverlay dropAnimation={null}>{activeSource ? <RssSortableCardOverlay source={activeSource} /> : null}</DragOverlay>
        </DndContext>
      )}

      {managing && <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border/80 bg-background/95 px-4 py-3 shadow-[0_-8px_30px_hsl(var(--foreground)/0.08)] backdrop-blur sm:px-6"><div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3"><span className="text-sm text-muted-foreground">{t(`已选择 ${selectedIds.length} 个订阅`, `${selectedIds.length} selected`)}</span><div className="flex flex-wrap items-center gap-2"><button type="button" onClick={cancelBatchManagement} className="h-10 rounded-full border border-border px-4 text-sm">{t("取消", "Cancel")}</button><button type="button" onClick={moveSelectedToTrash} disabled={selectedIds.length === 0} className="h-10 rounded-full bg-destructive px-4 text-sm text-destructive-foreground disabled:cursor-not-allowed disabled:opacity-40">{t("移入回收站", "Move to Trash")}</button></div></div></div>}
      <RssTrashDialog open={trashOpen} entries={subscriptionState.trash} sources={sources} selectedIds={trashSelectedIds} onSelectedIdsChange={setTrashSelectedIds} onClose={closeTrash} onRestoreSelected={restoreSelectedTrash} onRestoreAll={restoreAllTrash} />
      {query && filtered.length === 1 && <button type="button" onClick={() => { setQuery(""); setHighlightedId(null); }} className="mt-2 text-xs text-muted-foreground hover:text-foreground"><X className="mr-1 inline h-3 w-3" />{t("清除搜索", "Clear search")}</button>}
      <p className="mt-3 text-xs text-muted-foreground"><Check className="mr-1 inline h-3 w-3 text-success" />{managing ? t("批量管理中：勾选需要移入回收站的订阅。", "Batch mode: select feeds to move to Trash.") : t("拖动卡片头部或空白区域可排序；也可使用每张卡片的上移/下移按钮。", "Drag a card to reorder, or use the up/down buttons on each card.")}</p>
    </section>
  );
}
