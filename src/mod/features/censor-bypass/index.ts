import { toast } from "sonner";

import { onYandexApiResponse } from "~/mod/features/utils/utils";

const DATA_URL = "https://raw.githubusercontent.com/fcensor-data/FkCensorData/main/list_v2.json";
const STORAGE_KEY = "censor-bypass/disabled-tracks";
const DATA_REFRESH_MS = 10 * 60 * 1_000;
const MENU_SELECTOR = '[data-test-id="TRACK_CONTEXT_MENU"], [data-test-id="VIBE_CONTEXT_MENU"]';

type Replacement = {
  url: string;
  durationMs?: number;
};

type ReplacementList = Record<string, Replacement>;

let replacements: ReplacementList = {};
let disabledTrackIds = new Set<string>();
let dataPromise: Promise<void> | null = null;
let lastDataLoad = 0;
let menuObserver: MutationObserver | null = null;
let initialized = false;

function normalizedTrackId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const id = (String(value).split(":")[0] ?? "").trim();
  return id || null;
}

function toHttpsUrl(value: unknown, template?: string): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;

  const raw = String(value);
  const url = raw.includes("://") ? raw : template?.replace("%%", raw);
  if (!url) return null;
  return url.startsWith("http://") ? `https://${url.slice("http://".length)}` : url.startsWith("https://") ? url : `https://${url}`;
}

function withVersion(url: string, version: unknown): string {
  if (version === undefined || version === null || version === "") return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(String(version))}`;
}

function addReplacement(target: ReplacementList, trackId: unknown, value: any, template?: string): void {
  const id = normalizedTrackId(trackId);
  if (!id || target[id]) return;

  const isObject = value && typeof value === "object";
  const rawUrl = isObject ? value.url : value;
  const url = toHttpsUrl(rawUrl, template);
  if (!url) return;

  target[id] = {
    url: isObject ? withVersion(url, value.v) : url,
    durationMs: isObject && typeof value.durationMs === "number" ? value.durationMs : undefined,
  };
}

function parseReplacementData(data: any): ReplacementList {
  const result: ReplacementList = {};
  const storages: any[] = [];

  for (const source of data?.sources ?? []) {
    for (const [trackId, value] of Object.entries(source.tracks ?? {})) {
      const customAudio = (value as any)?.__fckCensor?.audio;
      if (customAudio) addReplacement(result, trackId, customAudio);
    }

    if (Array.isArray(source.tracksStorages)) {
      storages.unshift(...source.tracksStorages);
    }
  }

  for (const storage of storages) {
    const template = typeof storage.urlTemplate === "string" ? storage.urlTemplate : undefined;

    for (const [trackId, value] of Object.entries(storage.tracks ?? {})) {
      addReplacement(result, trackId, value, template);
    }

    for (const item of storage.trackIds ?? []) {
      const id = typeof item === "object" && item !== null ? item.id : item;
      addReplacement(result, id, id, template);

      const normalizedId = normalizedTrackId(id);
      if (normalizedId && typeof item === "object" && item !== null && typeof item.durationMs === "number") {
        result[normalizedId] = { ...(result[normalizedId] || { url: "" }), durationMs: item.durationMs };
      }
    }
  }

  return result;
}

async function loadReplacementData(force = false): Promise<void> {
  if (!force && replacements && Date.now() - lastDataLoad < DATA_REFRESH_MS) return;
  if (dataPromise) return dataPromise;

  dataPromise = (async () => {
    try {
      const response = await fetch(`${DATA_URL}?v=${Math.floor(Date.now() / DATA_REFRESH_MS)}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      replacements = parseReplacementData(await response.json());
      lastDataLoad = Date.now();
      refreshMenus();
      refreshBadges();
      restartCurrentAutoReplacement();
      console.info(`[CensorBypass] Загружено замен: ${Object.keys(replacements).length}`);
    } catch (error) {
      console.warn("[CensorBypass] Не удалось загрузить базу замен", error);
    } finally {
      dataPromise = null;
    }
  })();

  return dataPromise;
}

function loadDisabledTrackIds(): void {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (Array.isArray(value)) disabledTrackIds = new Set(value.map(normalizedTrackId).filter(Boolean) as string[]);
  } catch {
    disabledTrackIds = new Set();
  }
}

function saveDisabledTrackIds(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...disabledTrackIds]));
}

function isEnabled(trackId: string): boolean {
  return Boolean(replacements[trackId]) && !disabledTrackIds.has(trackId);
}

function getTrackIdFromFiber(element: Element | null): string | null {
  if (!element) return null;
  const fiberKey = Object.keys(element).find((key) => key.startsWith("__reactFiber$"));
  let fiber = fiberKey ? (element as any)[fiberKey] : null;

  for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
    const props = fiber.memoizedProps;
    if (props?.objectType === "track" && props.objectId !== undefined) return normalizedTrackId(props.objectId);
  }

  return null;
}

function getTrackIdFromMenu(menu: Element): string | null {
  const labelledBy = menu.closest("[aria-labelledby]")?.getAttribute("aria-labelledby");
  const trigger = labelledBy ? document.getElementById(labelledBy) : null;
  const scope = trigger?.closest('[class*="CommonTrack_root__"], [class*="CommonLayout_playerBar__"], [class*="FullscreenPlayer"]') ?? trigger;
  const link = scope?.querySelector<HTMLAnchorElement>('a[href*="trackId="]');

  if (link) {
    try {
      return normalizedTrackId(new URL(link.href).searchParams.get("trackId"));
    } catch {
      // Fallback to React metadata below.
    }
  }

  return getTrackIdFromFiber(trigger || menu.querySelector('[role="menuitem"]'));
}

function closeContextMenu(): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
}

function replaceMenuLabel(item: HTMLElement, text: string): void {
  const label = item.querySelector<HTMLElement>("span") || item;
  if (label.textContent?.trim() === text) return;

  const icon = label.querySelector("svg");
  while (label.firstChild) label.removeChild(label.firstChild);
  if (icon) label.appendChild(icon);
  label.appendChild(document.createTextNode(text));
}

function setMenuIcon(item: HTMLElement, replaced: boolean): void {
  const svg = item.querySelector<SVGElement>("svg");
  if (!svg) return;

  const icon = `/icons/sprite.svg#${replaced ? "close" : "edit"}_xxs`;
  const currentUse = svg.querySelector<SVGUseElement>("use");
  const currentIcon = currentUse?.getAttribute("href") || currentUse?.getAttribute("xlink:href");
  if (currentUse && currentIcon === icon && svg.childNodes.length === 1) return;

  const use = currentUse || document.createElementNS("http://www.w3.org/2000/svg", "use");
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  svg.appendChild(use);

  use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", icon);
  use.setAttribute("href", icon);
}

function refreshMenus(): void {
  document.querySelectorAll(MENU_SELECTOR).forEach((menu) => {
    const trackId = getTrackIdFromMenu(menu);
    if (!trackId || !replacements[trackId]) return;

    const replaced = isEnabled(trackId);
    const existing = menu.querySelector<HTMLElement>(`[data-censor-bypass-item="${trackId}"]`);
    if (existing) {
      replaceMenuLabel(existing, replaced ? "Вернуть оригинальную версию" : "Подменить трек");
      setMenuIcon(existing, replaced);
      return;
    }

    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const template = items[0];
    if (!template) return;

    const item = template.cloneNode(true) as HTMLElement;
    item.removeAttribute("data-test-id");
    item.setAttribute("data-censor-bypass-item", trackId);
    item.tabIndex = 0;
    replaceMenuLabel(item, replaced ? "Вернуть оригинальную версию" : "Подменить трек");
    setMenuIcon(item, replaced);

    item.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeContextMenu();
        toggleTrack(trackId);
      },
      true,
    );

    const insertionPoint = items[2] || null;
    if (insertionPoint?.parentElement) insertionPoint.parentElement.insertBefore(item, insertionPoint);
    else template.parentElement?.appendChild(item);
  });
}

function addBadge(target: Element, trackId: string): void {
  if (!isEnabled(trackId) || target.querySelector(":scope > [data-censor-bypass-badge]")) return;

  const badge = document.createElement("span");
  badge.setAttribute("data-censor-bypass-badge", trackId);
  badge.setAttribute("aria-label", "Версия без цензуры");
  badge.title = "Версия без цензуры";
  badge.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "justify-content:center",
    "width:18px",
    "height:18px",
    "margin-left:6px",
    "line-height:1",
    "vertical-align:middle",
  ].join(";");

  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  icon.setAttribute("width", "18");
  icon.setAttribute("height", "18");
  icon.setAttribute("aria-hidden", "true");
  use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "/icons/sprite.svg#edit_xxs");
  use.setAttribute("href", "/icons/sprite.svg#edit_xxs");
  icon.appendChild(use);
  badge.appendChild(icon);
  target.appendChild(badge);
}

function refreshBadges(): void {
  document.querySelectorAll<HTMLAnchorElement>('a[href*="trackId="]').forEach((link) => {
    let trackId: string | null = null;
    try {
      trackId = normalizedTrackId(new URL(link.href).searchParams.get("trackId"));
    } catch {
      return;
    }

    if (!trackId || !replacements[trackId]) return;
    const target = link.parentElement || link;
    const badge = target.querySelector<HTMLElement>("[data-censor-bypass-badge]");
    if (isEnabled(trackId)) addBadge(target, trackId);
    else badge?.remove();
  });
}

function currentPlayerTrackId(): string | null {
  const link = document.querySelector<HTMLAnchorElement>('[class*="CommonLayout_playerBar__"] a[data-test-id="TRACK_TITLE"], [data-test-id="VIBE_PLAYERBAR"] a[href*="trackId="]');
  if (!link) return null;

  try {
    return normalizedTrackId(new URL(link.href).searchParams.get("trackId"));
  } catch {
    return null;
  }
}

function restartCurrentAudio(trackId: string): void {
  if (currentPlayerTrackId() !== trackId) return;

  const audio = Array.from(document.querySelectorAll<HTMLAudioElement>("audio")).find((element) => !element.paused) || document.querySelector<HTMLAudioElement>("audio");
  const replacement = replacements[trackId];
  if (!audio || !replacement) return;

  const wasPlaying = !audio.paused;
  const position = audio.currentTime;
  audio.src = replacement.url;
  audio.load();
  audio.currentTime = position;
  if (wasPlaying) void audio.play().catch(() => undefined);
}

function toggleTrack(trackId: string): void {
  if (isEnabled(trackId)) {
    disabledTrackIds.add(trackId);
    toast.info("Оригинальная версия восстановлена", { description: "Перезапустите трек, чтобы применить изменение" });
  } else {
    disabledTrackIds.delete(trackId);
    toast.success("Версия без цензуры включена", { description: "Подмена будет применяться к этому треку" });
    restartCurrentAudio(trackId);
  }

  saveDisabledTrackIds();
  refreshMenus();
  refreshBadges();
}

function restartCurrentAutoReplacement(): void {
  const trackId = currentPlayerTrackId();
  if (trackId && isEnabled(trackId)) restartCurrentAudio(trackId);
}

function replacementInfo(info: any, requestedTrackId?: string): any | null {
  const infoTrackId = normalizedTrackId(info?.trackId ?? info?.realId ?? requestedTrackId);
  if (!infoTrackId || !isEnabled(infoTrackId)) return null;

  const replacement = replacements[infoTrackId];
  if (!replacement) return null;
  const next = { ...(info || {}) };
  delete next.key;
  next.trackId = info?.trackId ?? infoTrackId;
  next.realId = info?.realId ?? infoTrackId;
  next.codec = "mp3";
  next.bitrate = 320;
  next.transport = "raw";
  next.gain = false;
  next.urls = [replacement.url];
  next.url = replacement.url;
  return next;
}

function patchFileInfoValue(value: any, requestedTrackId?: string): boolean {
  if (!value || typeof value !== "object") return false;
  let changed = false;

  for (const field of ["downloadInfo", "fileInfo"]) {
    if (value[field]) {
      const patched = replacementInfo(value[field], requestedTrackId);
      if (patched) {
        value[field] = patched;
        changed = true;
      }
    }
  }

  for (const field of ["downloadInfos", "fileInfos"]) {
    if (Array.isArray(value[field])) {
      value[field] = value[field].map((item: any) => replacementInfo(item) || item);
      changed = value[field].some((item: any, index: number) => item !== value[field][index]) || changed;
    }
  }

  const direct = replacementInfo(value, requestedTrackId);
  if (direct) {
    Object.assign(value, direct);
    changed = true;
  }

  return changed;
}

function patchFileInfoResponse(url: string, data: any): any {
  let requestedTrackId: string | undefined;
  try {
    requestedTrackId = normalizedTrackId(new URL(url).searchParams.get("trackId")) || undefined;
  } catch {
    requestedTrackId = undefined;
  }

  const walk = (value: any, depth = 0): boolean => {
    if (!value || typeof value !== "object" || depth > 8) return false;
    if (Array.isArray(value)) return value.some((item) => walk(item, depth + 1));

    let changed = patchFileInfoValue(value, requestedTrackId);
    for (const child of Object.values(value)) changed = walk(child, depth + 1) || changed;
    return changed;
  };

  return walk(data) ? data : data;
}

export function initCensorBypass(): void {
  if (initialized) return;
  initialized = true;
  loadDisabledTrackIds();

  onYandexApiResponse("/get-file-info", async ({ url, data }: { url: string; data: any }) => patchFileInfoResponse(url, data));
  onYandexApiResponse("/resources/v2/file-info", async ({ url, data }: { url: string; data: any }) => patchFileInfoResponse(url, data));

  void loadReplacementData(true);
  const startDomIntegration = () => {
    if (!document.body || menuObserver) return;
    menuObserver = new MutationObserver(() => {
      refreshMenus();
      refreshBadges();
    });
    menuObserver.observe(document.body, { childList: true, subtree: true });
    refreshMenus();
    refreshBadges();
  };

  if (document.body) startDomIntegration();
  else document.addEventListener("DOMContentLoaded", startDomIntegration, { once: true });
}
