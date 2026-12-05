import Anthropic from "@anthropic-ai/sdk";
import { Env, errorMessage, getItemWatches, ItemWatch } from "../shared";
import { AdapterListing, Condition } from "./types";
import { BrowserBinding } from "../websearch";

export interface SiteBlueprint {
  id: string;
  name: string;
  baseUrl: string;
  sampleItemUrl?: string | null;
  requiresJs?: boolean;
  paginationPattern?: string | null; // e.g. "{url}?page={page}" or null
  maxPages?: number;
  listItemSelector: string;
  titleSelector?: string | null;
  priceSelector?: string | null;
  linkSelector?: string | null;
  detailFetch: boolean; // true when list pages lack full price/body/location (like airsoft-salg.dk)
  detailTitleSelector?: string | null;
  detailBodySelector?: string | null;
  detailImageSelector?: string | null;
  detailLocationRegex?: string | null;
  excludeTypes?: string[]; // e.g. ["Køb"]
  createdAt: number;
  updatedAt: number;
}

export interface SiteRadarProfile extends ItemWatch {
  adapter: "siteradar";
  blueprintId: string;
  query?: string | null;
  modelFilter?: string | null;
  locationFilter?: string | null;
  onlySalg?: boolean;
}

export interface SiteRadarCandidate extends AdapterListing {
  location?: string | null;
  seller?: string | null;
  postType?: string | null;
  imageUrl?: string | null;
  bodySnippet?: string | null;
}

const MAX_HTML_SAMPLE = 28_000;
const MAX_DETAIL_FETCHES = 200;
const DETAIL_BATCH_SIZE = 6;

type BrowserEnv = Env & { BROWSER?: BrowserBinding };

function stripHtmlForHaiku(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "[svg]")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+(?:class|style|data-[a-z0-9_-]+)="[^"]*"/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_HTML_SAMPLE);
}

async function fetchPageHtml(url: string, env: Env, useBrowser = false): Promise<string> {
  const browser = (env as BrowserEnv).BROWSER;
  if (useBrowser && browser) {
    const res = await browser.quickAction("markdown", { url });
    if (!res.ok) throw new Error(`Browser rendering fejlede (${res.status}) på ${url}`);
    return await res.text();
  }
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; DBA-Gold-SiteRadar/1.0; +https://jeppesen.cc)",
      "Accept-Language": "da-DK,da;q=0.9,en;q=0.8",
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ved hentning af ${url}`);
  return await response.text();
}

function extractFirstLink(html: string, baseUrl: string): string | null {
  const hrefMatches = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)];
  for (const m of hrefMatches) {
    const raw = m[1];
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:")) continue;
    if (/\/posts\/view\/|\/item\/|\/annonce\/|\/produkt\/|\/product\//i.test(raw)) {
      try {
        const resolved = new URL(raw, baseUrl);
        if (resolved.protocol === "https:" || resolved.protocol === "http:") return resolved.toString();
      } catch {
        // ignore invalid href
      }
    }
  }
  return null;
}

export async function discoverSiteBlueprint(
  targetUrl: string,
  name: string,
  env: Env,
): Promise<SiteBlueprint> {
  const parsed = new URL(targetUrl.trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Kun http/https URL'er understøttes.");
  }

  let listHtml = await fetchPageHtml(parsed.toString(), env, false);
  let requiresJs = false;
  const strippedList = stripHtmlForHaiku(listHtml);
  if (strippedList.length < 400 && (env as BrowserEnv).BROWSER) {
    requiresJs = true;
    listHtml = await fetchPageHtml(parsed.toString(), env, true);
  }

  const firstItemUrl = extractFirstLink(listHtml, parsed.toString());
  let sampleDetailHtml = "";
  if (firstItemUrl) {
    try {
      const rawDetail = await fetchPageHtml(firstItemUrl, env, requiresJs);
      sampleDetailHtml = stripHtmlForHaiku(rawDetail);
    } catch {
      sampleDetailHtml = "";
    }
  }

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const promptPayload = [
    `Target URL: ${parsed.toString()}`,
    `Suggested Name: ${name || parsed.hostname}`,
    `Sample Detail URL: ${firstItemUrl ?? "none"}`,
    `\n--- LIST PAGE HTML (stripped) ---\n${stripHtmlForHaiku(listHtml)}`,
    sampleDetailHtml ? `\n--- SAMPLE DETAIL PAGE HTML (stripped) ---\n${sampleDetailHtml}` : "",
  ].join("\n");

  const response = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 900,
    system: `You inspect a webpage's HTML structure and output a reusable scraping blueprint JSON for Danish marketplaces, classifieds, or shops.
Rules:
- Only use selectors/patterns supported by the provided HTML. Do not invent non-existent classes or attributes.
- If prices are written in free text (like "699kr" or "950 kr") rather than a dedicated price element, set priceSelector to null so the deterministic price extractor parses text.
- If a classifieds/forum site has "Salg" vs "Køb" posts and wants only for-sale posts, set excludeTypes to ["Køb"].
- Keep paginationPattern null unless a clear ?page= or /page/ pattern is visible.
Return ONLY valid JSON matching the requested shape.`,
    tools: [{
      name: "save_site_blueprint",
      description: "Save a structured site scraping blueprint.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string" },
          paginationPattern: { type: ["string", "null"] },
          maxPages: { type: "number" },
          listItemSelector: { type: "string" },
          titleSelector: { type: ["string", "null"] },
          priceSelector: { type: ["string", "null"] },
          linkSelector: { type: ["string", "null"] },
          detailFetch: { type: "boolean" },
          detailTitleSelector: { type: ["string", "null"] },
          detailBodySelector: { type: ["string", "null"] },
          detailImageSelector: { type: ["string", "null"] },
          detailLocationRegex: { type: ["string", "null"] },
          excludeTypes: { type: "array", items: { type: "string" } },
        },
        required: ["name", "listItemSelector", "detailFetch"],
        additionalProperties: false,
      },
    }],
    tool_choice: { type: "tool", name: "save_site_blueprint" },
    messages: [{ role: "user", content: promptPayload }],
  });

  const toolUse = response.content.find(b => b.type === "tool_use" && b.name === "save_site_blueprint");
  const raw = (toolUse && toolUse.type === "tool_use" ? toolUse.input : {}) as Record<string, unknown>;
  const now = Date.now();

  return {
    id: crypto.randomUUID(),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : (name || parsed.hostname),
    baseUrl: parsed.toString(),
    sampleItemUrl: firstItemUrl,
    requiresJs,
    paginationPattern: typeof raw.paginationPattern === "string" ? raw.paginationPattern : null,
    maxPages: typeof raw.maxPages === "number" && raw.maxPages > 0 && raw.maxPages <= 10 ? Math.round(raw.maxPages) : 4,
    listItemSelector: typeof raw.listItemSelector === "string" && raw.listItemSelector.trim() ? raw.listItemSelector.trim() : "a[href]",
    titleSelector: typeof raw.titleSelector === "string" ? raw.titleSelector : null,
    priceSelector: typeof raw.priceSelector === "string" ? raw.priceSelector : null,
    linkSelector: typeof raw.linkSelector === "string" ? raw.linkSelector : null,
    detailFetch: Boolean(raw.detailFetch),
    detailTitleSelector: typeof raw.detailTitleSelector === "string" ? raw.detailTitleSelector : null,
    detailBodySelector: typeof raw.detailBodySelector === "string" ? raw.detailBodySelector : null,
    detailImageSelector: typeof raw.detailImageSelector === "string" ? raw.detailImageSelector : null,
    detailLocationRegex: typeof raw.detailLocationRegex === "string" ? raw.detailLocationRegex : null,
    excludeTypes: Array.isArray(raw.excludeTypes) ? raw.excludeTypes.filter((x): x is string => typeof x === "string") : ["Køb"],
    createdAt: now,
    updatedAt: now,
  };
}

export function extractDkkPriceFromText(text: string): number | null {
  if (!text) return null;
  const patterns = [
    /(?:pris|prisen er|sælges for|kun|bud modtages)\s*[:=-]?\s*(\d{1,2}[.,]?\d{3}|\d{2,4})\s*(?:kr\.?|dkk|\.-)?/gi,
    /(\d{1,2}[.,]?\d{3}|\d{2,4})\s*(?:kr\.?|dkk|\.-)/gi,
  ];
  for (const pat of patterns) {
    for (const m of text.matchAll(pat)) {
      const cleaned = m[1].replace(/\./g, "").replace(/,/g, "");
      const num = Number(cleaned);
      if (Number.isFinite(num) && num >= 50 && num <= 100000 && ![1911, 2024, 2025, 2026].includes(num)) {
        return Math.round(num);
      }
    }
  }
  return null;
}

function hashListingId(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) hash = ((hash << 5) + hash + input.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

function parseDetailFields(html: string, baseUrl: string): {
  title: string;
  body: string;
  price: number | null;
  location: string | null;
  seller: string | null;
  postType: string;
  imageUrl: string | null;
} {
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const titleText = h1Match ? h1Match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";

  const plainText = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\n+/g, "\n");

  const postType = /\bKøb\b/i.test(titleText) && !/\bSalg\b/i.test(titleText) ? "Køb" : "Salg";
  const locMatch = plainText.match(/Handler fra:\s*([^\n]+)/i);
  const location = locMatch ? locMatch[1].trim().slice(0, 80) : null;
  const sellerMatch = plainText.match(/\/users\/view\/[^"'\s]+["'][^>]*>([^<]+)</i);
  const seller = sellerMatch ? sellerMatch[1].trim().slice(0, 80) : null;

  const imgMatch = html.match(/<img\b[^>]*src=["']([^"']*\/files\/uploads\/[^"']+)["']/i);
  let imageUrl: string | null = null;
  if (imgMatch) {
    try {
      imageUrl = new URL(imgMatch[1], baseUrl).toString();
    } catch {
      imageUrl = null;
    }
  }

  const cleanBody = plainText
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith("Airsoft-Salg.dk") && l !== "Skriv kommentar" && l !== "Privatlivsinfo")
    .join("\n")
    .slice(0, 1200);

  const title = titleText || cleanBody.split("\n")[0]?.slice(0, 120) || "Uden titel";
  const price = extractDkkPriceFromText(`${title}\n${cleanBody}`);

  return { title, body: cleanBody, price, location, seller, postType, imageUrl };
}

export async function scrapeWithBlueprint(
  blueprint: SiteBlueprint,
  watch: SiteRadarProfile,
  env: Env,
  maxFetches = MAX_DETAIL_FETCHES,
): Promise<SiteRadarCandidate[]> {
  const pagesToFetch: string[] = [blueprint.baseUrl];
  const maxPages = Math.min(blueprint.maxPages ?? 3, 6);
  if (blueprint.paginationPattern && maxPages > 1) {
    for (let p = 2; p <= maxPages; p++) {
      pagesToFetch.push(
        blueprint.paginationPattern
          .replace("{page}", String(p))
          .replace("{url}", blueprint.baseUrl),
      );
    }
  }

  const candidateUrls: { url: string; label: string }[] = [];
  const seenUrls = new Set<string>();
  const effectiveMaxFetches = Math.max(1, Math.min(maxFetches, 250));

  for (const pageUrl of pagesToFetch) {
    try {
      const html = await fetchPageHtml(pageUrl, env, Boolean(blueprint.requiresJs));
      for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const href = m[1];
        if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
        if (!/\/posts\/view\/|\/item\/|\/annonce\/|\/produkt\/|\/product\//i.test(href)) continue;
        let absUrl: string;
        try {
          absUrl = new URL(href, pageUrl).toString();
        } catch {
          continue;
        }
        if (seenUrls.has(absUrl)) continue;
        seenUrls.add(absUrl);
        const label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        candidateUrls.push({ url: absUrl, label });
        if (candidateUrls.length >= effectiveMaxFetches) break;
      }
    } catch (err) {
      console.error(JSON.stringify({ event: "siteradar_list_failed", pageUrl, error: errorMessage(err) }));
    }
    if (candidateUrls.length >= effectiveMaxFetches) break;
  }

  const results: SiteRadarCandidate[] = [];
  const modelTerms = (watch.modelFilter ?? "")
    .split(/[|,]/)
    .map(s => s.trim().toLocaleLowerCase("da-DK"))
    .filter(Boolean);
  const locTerms = (watch.locationFilter ?? "")
    .split(/[|,]/)
    .map(s => s.trim().toLocaleLowerCase("da-DK"))
    .filter(Boolean);
  const freeQuery = (watch.query ?? "").trim().toLocaleLowerCase("da-DK");

  for (let offset = 0; offset < candidateUrls.length; offset += DETAIL_BATCH_SIZE) {
    const batch = candidateUrls.slice(offset, offset + DETAIL_BATCH_SIZE);
    const batchResults = await Promise.all(batch.map(async entry => {
      let title = entry.label || entry.url;
      let body = "";
      let price: number | null = extractDkkPriceFromText(entry.label);
      let location: string | null = null;
      let seller: string | null = null;
      let postType = "Salg";
      let imageUrl: string | null = null;

      if (blueprint.detailFetch) {
        try {
          const detailHtml = await fetchPageHtml(entry.url, env, Boolean(blueprint.requiresJs));
          const parsed = parseDetailFields(detailHtml, blueprint.baseUrl);
          title = parsed.title || title;
          body = parsed.body;
          price = parsed.price ?? price;
          location = parsed.location;
          seller = parsed.seller;
          postType = parsed.postType;
          imageUrl = parsed.imageUrl;
        } catch {
          // fallback to list label if detail fetch fails
        }
      }

      if (watch.onlySalg !== false && postType.toLocaleLowerCase("da-DK") === "køb") return null;
      if (blueprint.excludeTypes?.some(ex => postType.toLocaleLowerCase("da-DK") === ex.toLocaleLowerCase("da-DK"))) return null;
      if (price === null || price <= 0) return null;
      if (watch.maxPrice !== null && price > watch.maxPrice) return null;

      const haystack = `${title} ${body}`.toLocaleLowerCase("da-DK");
      if (modelTerms.length > 0 && !modelTerms.some(t => haystack.includes(t))) return null;
      if (freeQuery && !haystack.includes(freeQuery) && !(location ?? "").toLocaleLowerCase("da-DK").includes(freeQuery)) return null;

      const locHaystack = `${location ?? ""} ${body}`.toLocaleLowerCase("da-DK");
      if (locTerms.length > 0 && !locTerms.some(t => locHaystack.includes(t))) return null;

      return {
        id: hashListingId(`${new URL(entry.url).hostname}|${entry.url}`),
        name: title.slice(0, 180),
        price,
        originalPrice: null,
        currency: "DKK",
        condition: "used" as Condition,
        url: entry.url,
        location,
        seller,
        postType,
        imageUrl,
        bodySnippet: body.slice(0, 260),
      } satisfies SiteRadarCandidate;
    }));

    for (const item of batchResults) {
      if (item) results.push(item);
    }
  }

  return results;
}

export async function runSiteRadarWatch(watch: SiteRadarProfile, env: Env): Promise<SiteRadarCandidate[]> {
  const allWatches = await getItemWatches(env);
  const matched = allWatches.find(w => w.id === watch.id) as SiteRadarProfile | undefined;
  const effective = matched ?? watch;
  const rawBlueprints = await env.DBA_GOLD_DATA.get("siteradar:blueprints", "json") as SiteBlueprint[] | null;
  const blueprint = rawBlueprints?.find(b => b.id === effective.blueprintId);
  if (!blueprint) {
    throw new Error("Site-blueprint blev ikke fundet. Kør Fase 1 (Site Discovery) igen.");
  }
  const scanLimit = effective.interval === ("manual" as string) ? 200 : MAX_DETAIL_FETCHES;
  return scrapeWithBlueprint(blueprint, effective, env, scanLimit);
}
