/**
 * Penulis otomatis artikel blog (dwibahasa: Indonesia + Inggris).
 *
 * Dipakai oleh `.github/workflows/blog-autopilot.yml` (jadwal harian), tetapi
 * bisa juga dijalankan manual:
 *
 *   pnpm tsx --env-file=.env.local scripts/blog-autopilot.ts --dry-run
 *   pnpm tsx --env-file=.env.local scripts/blog-autopilot.ts --topic "tren sepatu lokal"
 *   pnpm tsx --env-file=.env.local scripts/blog-autopilot.ts --sync
 *
 * Alur: pilih topik (tren Google Trends Indonesia, kalau tidak ada pakai rotasi
 * pilar) -> minta model menulis dua versi -> validasi ketat -> tulis berkas MDX
 * + catatan rilis harian + registri topik. Skrip TIDAK melakukan commit;
 * commit/push dikerjakan workflow setelah verifikasi build lolos.
 */

import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getActiveAiConfig, getFallbackAiConfig } from "../src/lib/ai-config";
import {
    AiGatewayError,
    buildGatewayHeaders,
    fetchGatewayWithTimeout,
    getGatewayEnvConfig,
    getGatewayModels,
    iterateOpenAISseStream,
    mapGatewayHttpError,
    resolveCloudflareCredentials,
    resolveErAiRestCredentials,
    resolveGatewayUrls,
} from "../src/lib/ai-gateway";

const ROOT = process.cwd();
const BLOG_DIR = join(ROOT, "content/blog");
const RELEASES_DIR = join(ROOT, "releases");
const PIPELINE_DIR = join(ROOT, "scripts/blog-pipeline");
const SKILL_DIR = join(ROOT, ".agents/skills/blog-writer");

const ACTIVITY_API = "https://ajoroby.is-a.dev/api/activities";

const MIN_WORDS = 700;
const MAX_WORDS = 2200;
const MIN_LINKS = 3;
const MAX_TITLE = 70;

const DEFAULT_ER_MODELS = [
    "free-combo",
    "vps-home-hermes-combo",
    "openrouter/openrouter/free",
    "cf/@cf/zai-org/glm-4.7-flash",
    "gemini/gemini-3-flash-preview",
];

const DEFAULT_CF_MODELS = [
    "@cf/zai-org/glm-4.7-flash",
    "@cf/openai/gpt-oss-20b",
    "@cf/google/gemma-4-26b-a4b-it",
];

const BANNED_PHRASES = [
    "dalam dunia yang serba cepat",
    "di era digital yang terus berkembang",
    "mari kita selami",
    "tak dapat dipungkiri",
    "perlu dicatat bahwa",
    "sebagai kesimpulan",
    "pada akhirnya, perlu",
    "in today's fast-paced world",
    "delve into",
    "tapestry of",
    "game-changer",
    "game changer",
    "unlock the power",
    "it's worth noting",
    "let's dive in",
    "revolutionize the",
];

const BANNED_IDENTITIES = [
    "anish",
    "shobith",
    "royal challengers",
    "rcb",
];

interface Pillar {
    id: string;
    label: string;
    angle: string;
}

interface NewsItem {
    title: string;
    url: string;
    source: string;
    publishedAt: string;
}

interface Pipeline {
    news: { sources: { name: string; url: string }[]; lexicon: string[] };
    pillars: Pillar[];
}

interface Published {
    slugs: string[];
    titles: string[];
    topics: string[];
    lastPublishedDate: string | null;
}

interface Article {
    title: string;
    description: string;
    lines?: string[];
    body: string;
}

interface Draft {
    slug: string;
    tags: string[];
    id: Omit<Article, "body"> & { body?: string };
    en: Omit<Article, "body"> & { body?: string };
}

interface Generated {
    slug: string;
    tags: string[];
    id: Article;
    en: Article;
}

function log(message: string): void {
    console.log(`[blog-autopilot] ${message}`);
}

function fail(message: string): never {
    throw new Error(message);
}

function readJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf8")) as T;
}

function readText(path: string): string {
    if (!existsSync(path)) return "";
    return readFileSync(path, "utf8");
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
    const args: Record<string, string | boolean> = {};
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (!token.startsWith("--")) continue;
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
            args[key] = next;
            i += 1;
        } else {
            args[key] = true;
        }
    }
    return args;
}

function todayISO(): string {
    // Tanggal menurut zona waktu Indonesia (WIB), bukan UTC: pukul 00:00-07:00
    // WIB masih terbaca sebagai hari kemarin bila memakai UTC.
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jakarta",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date());
}

function decodeXml(value: string): string {
    return value
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&")
        .trim();
}

function slugify(value: string): string {
    return value
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60)
        .replace(/-+$/g, "");
}

function countWords(markdown: string): number {
    const stripped = markdown
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[#>*_`|-]/g, " ");
    return stripped.split(/\s+/).filter(Boolean).length;
}

function extractLinks(markdown: string): string[] {
    const links = new Set<string>();
    for (const match of markdown.matchAll(/\(\s*(https?:\/\/[^\s)]+)\s*\)/g)) {
        links.add(match[1]);
    }
    for (const match of markdown.matchAll(/href=["'](https?:\/\/[^\s"']+)["']/g)) {
        links.add(match[1]);
    }
    return [...links];
}

function yamlString(value: string): string {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function stripWrapper(body: string): string {
    let clean = body.trim();
    const fence = clean.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (fence) clean = fence[1].trim();
    clean = clean.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
    return clean;
}

async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchNews(
    sources: { name: string; url: string }[],
    attempt = 0,
): Promise<NewsItem[]> {
    const items: NewsItem[] = [];
    for (const source of sources) {
        try {
            const response = await fetchWithTimeout(
                source.url,
                { headers: { "user-agent": "robyajo-portfolio-blog-bot" } },
                15_000,
            );
            if (!response.ok) continue;
            const xml = await response.text();
            const blocks = xml.split("<item>").slice(1);
            for (const block of blocks.slice(0, 20)) {
                const title = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "";
                const url = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? "";
                const pubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? "";
                const cleaned = decodeXml(title).replace(/<!\[CDATA\[|\]\]>/g, "").trim();
                if (cleaned.length > 3 && url) {
                    items.push({
                        title: cleaned,
                        url: url.trim(),
                        source: source.name,
                        publishedAt: pubDate,
                    });
                }
            }
        } catch {
            continue;
        }
    }
    if (items.length === 0 && attempt < 2) {
        await sleep(2_000 * (attempt + 1));
        return fetchNews(sources, attempt + 1);
    }
    return items;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickTopic(
    news: NewsItem[],
    pipeline: Pipeline,
    published: Published,
    forced?: string,
): { topic: string; pillar: Pillar; origin: string; sourceUrl?: string } {
    const pillar =
        pipeline.pillars[published.topics.length % pipeline.pillars.length];
    if (forced) return { topic: forced, pillar, origin: "manual" };

    const used = new Set(published.topics.map((t) => t.toLowerCase()));
    const lexicon = pipeline.news.lexicon.map((k) => k.toLowerCase());
    const matched = news.find((item) => {
        const title = item.title.toLowerCase();
        if (used.has(title)) return false;
        return lexicon.some((keyword) => title.includes(keyword));
    });
    if (matched) {
        return {
            topic: matched.title,
            pillar,
            origin: "berita",
            sourceUrl: matched.url,
        };
    }

    return { topic: pillar.label, pillar, origin: "pilar" };
}

function buildSystemPrompt(
    facts: string,
    pillar: Pillar,
): string {
    return [
        "Kamu menulis artikel blog untuk situs pribadi seorang developer asal",
        "Pekanbaru, Indonesia. Kamu menulis SEBAGAI pemilik situs, orang pertama,",
        "dan tulisannya harus terasa ditulis manusia: santai, jujur, kadang",
        "bercanda, tidak rapi berlebihan, dan tidak pernah terdengar seperti mesin.",
        "Fokus utama situs ini adalah teknologi dan kecerdasan buatan (AI).",
        "",
        "=== PANDUAN SUARA & GAYA PENULISAN ===",
        "- Gaya: orang pertama ('saya'), hangat, jujur soal pengalaman/debugging, kalimat pendek-sedang.",
        "- Pembuka: 2-3 paragraf langsung masuk ke cerita/observasi konkret (bukan pengantar klise).",
        "- Isi: setiap subjudul `##` membahas satu ide utuh, diikuti alasan kenapa hal itu penting bagi pembaca.",
        "- Konsisten pada istilah teknis (TypeScript, Next.js, AI, SaaS, dsb.) tanpa terdengar seperti brosur.",
        "",
        "=== FAKTA YANG BOLEH DIPAKAI ===",
        facts,
        "",
        "=== ATURAN KERAS ===",
        "1. Balas HANYA JSON valid. Tanpa penjelasan, tanpa pagar kode.",
        "2. Bentuk JSON:",
        '   {"slug":"kebab-case","tags":["..."],"id":{"title":"...","description":"...","lines":["baris 1","baris 2"]},"en":{"title":"...","description":"...","lines":["line 1","line 2"]}}',
        "   PENTING: isi artikel ditulis sebagai ARRAY baris teks (`lines`), satu",
        "   elemen per baris markdown. Jangan memakai karakter baris baru di dalam",
        "   satu elemen string. Baris kosong ditulis sebagai string kosong \"\".",
        "3. `id` = Bahasa Indonesia (versi utama, wajib paling hidup dan santai).",
        "   `en` = Bahasa Inggris yang ditulis ulang secara natural, bukan terjemahan harfiah.",
        `4. Setiap versi minimal ${MIN_WORDS} kata, idealnya 900-1500 kata.`,
        `   Jangan melebihi ${MAX_WORDS} kata. Judul maksimal ${MAX_TITLE} karakter,`,
        "   description 110-155 karakter, tanpa titik di akhir description.",
        `5. Setiap versi WAJIB memuat minimal ${MIN_LINKS} tautan sumber nyata dalam bentuk`,
        "   Markdown [nama sumber](https://...) (kurung siku + kurung biasa).",
        "   Tautan akan DIPERIKSA OTOMATIS: teks media polos ('TechCrunch') atau",
        "   URL polos tanpa kurung ('https://...') TIDAK DIHITUNG, dan URL karangan",
        "   langsung ditolak. Bila ragu pada URL artikel panjang, tautkan halaman",
        "   beranda resmi sumbernya dalam format Markdown, misalnya:",
        "   [Hacker News](https://news.ycombinator.com/),",
        "   [TechCrunch](https://techcrunch.com/), [Ars Technica](https://arstechnica.com/),",
        "   dan [The Verge](https://www.theverge.com/). Semua angka wajib bertautan.",
        "6. Struktur: 2-3 paragraf pembuka (mulai dari kejadian/observasi konkret),",
        "   3-5 subjudul `##`, lalu penutup pendek yang mengajak berpikir. Jangan menulis",
        '   bagian berjudul "Kesimpulan".',
        "7. Boleh memakai <TypographyMark>teks</TypographyMark> (maksimal 4 kali) dan",
        "   <TypographyMuted as='span'>catatan</TypographyMuted> (maksimal 2 kali).",
        "   Untuk atribut WAJIB memakai tanda kutip tunggal, dan jangan memakai tanda",
        "   kutip ganda (\") di dalam isi artikel sama sekali.",
        "   Dilarang memakai impor, gambar, emoji, tombol, atau komponen lain.",
        "   Hanya boleh memakai blok kode, daftar, tabel (maksimal satu), dan kutipan.",
        "8. Di dalam paragraf jangan memakai karakter <, >, {, } kecuali pada komponen",
        "   yang diizinkan di poin 7 (agar file tetap valid).",
        "9. Dilarang: emoji, frasa klise mesin seperti 'dalam dunia yang serba cepat',",
        "   'di era digital yang terus berkembang', 'mari kita selami', 'delve',",
        "   'game-changer', superlatif kosong, dan judul clickbait.",
        "10. Dilarang mengarang pengalaman pribadi, angka, kolaborasi merek, atau",
        "    perjalanan. Opini dan selera pribadi boleh. Semua fakta pribadi hanya dari",
        "    bagian FAKTA YANG BOLEH DIPAKAI. Boleh menuliskan pengamatan umum dengan",
        "    bahasa kebiasaan ('sering', 'banyak orang', 'belakangan ini'), tetapi",
        "    dilarang menciptakan kejadian spesifik yang terkesan nyata: tanggal atau",
        "    hari tertentu, jumlah orang, jumlah uang, atau nama teman. Semua angka",
        "    wajib berasal dari sumber yang ditautkan.",
        "11. Dilarang memakai identitas pemilik template lama (Anish Shobith P S, RCB,",
        "    konteks India). Penulis adalah orang Pekanbaru, Indonesia.",
        "",
        "=== PILAR YANG DIPAKAI HARI INI ===",
        `Pilar: ${pillar.id} — ${pillar.label}`,
    ].join("\n");
}

function buildUserPrompt(
    topic: string,
    origin: string,
    pillar: Pillar,
    avoid: string[],
    sourceUrl?: string,
): string {
    return [
        `Topik hari ini: "${topic}" (asal: ${origin}).`,
        sourceUrl
            ? `Tautan sumber berita utama yang BOLEH ditautkan langsung: [sumber berita](${sourceUrl})`
            : "",
        `Sudut pandang pilar "${pillar.label}": ${pillar.angle}`,
        "",
        "Tulisan wajib bertema TEKNOLOGI dan AI (perangkat lunak, kecerdasan buatan,",
        "gadget, keamanan siber, alat developer, teknologi kehidupan sehari-hari)",
        "dengan sudut pandang relevan untuk orang Indonesia. Kalau berita di atas",
        "tampak sangat teknis, tetap cari jembatannya ke kehidupan sehari-hari",
        "(misalnya: bagaimana ini mengubah cara orang bekerja, belajar, atau berbisnis).",
        "Jangan menulis artikel berita olahraga, hiburan, atau politik semata.",
        "",
        avoid.length > 0
            ? `Jangan mengulang topik berikut: ${avoid.slice(-25).join("; ")}.`
            : "",
        "",
        "Checklist singkat sebelum menjawab:",
        `- Panjang judul id dan judul en MASING-MASING maksimal ${MAX_TITLE} karakter (singkat & padat).`,
        "- Deskripsi id dan en masing-masing 110-155 karakter, tanpa titik di akhir.",
        `- Isi id dan en MASING-MASING wajib 950-1400 kata (minimal ${MIN_WORDS} kata — tulis 4-5 bagian ##, tiap bagian 2-3 paragraf penuh @ 90-140 kata, jangan terlalu ringkas), memuat minimal ${MIN_LINKS} tautan markdown [nama sumber](https://...) dari >= 2 domain berbeda.`,
        "- FORMAT TAUTAN WAJIB: selalu tulis [nama sumber](https://...), BUKAN teks biasa 'TechCrunch' dan BUKAN URL polos 'https://...' atau '<https://...>'. Pakai tautan sumber berita di atas atau beranda resmi seperti [Hacker News](https://news.ycombinator.com/), [Ars Technica](https://arstechnica.com/), [TechCrunch](https://techcrunch.com/), [The Verge](https://www.theverge.com/), [GitHub](https://github.com/), atau [MDN](https://developer.mozilla.org/).",
        "Tulis sekarang. Ingat: JSON valid saja.",
    ]
        .filter(Boolean)
        .join("\n");
}

interface ProviderTarget {
    providerId: string;
    providerName: string;
    baseUrl: string;
    apiKey: string;
    models: string[];
}

async function resolveModelsForTarget(
    baseUrl: string,
    apiKey: string,
    providerId: string,
    preferredModel?: string,
): Promise<string[]> {
    const specifiedModels =
        providerId === "cloudflare"
            ? (process.env.BLOG_CF_MODEL ?? process.env.CF_GATEWAY_MODEL)
            : (process.env.BLOG_LLM_MODEL ?? process.env.LLM_MODELS);
    if (specifiedModels && specifiedModels.trim().length > 0) {
        return specifiedModels.split(",").map((m) => m.trim()).filter(Boolean);
    }

    const defaultList = providerId === "cloudflare" ? DEFAULT_CF_MODELS : DEFAULT_ER_MODELS;
    const resolved: string[] = [];

    if (
        preferredModel &&
        !preferredModel.includes("qwen3-30b-a3b-fp8") &&
        !resolved.includes(preferredModel)
    ) {
        resolved.push(preferredModel);
    }

    if (apiKey) {
        try {
            if (providerId === "cloudflare") {
                const { modelsUrl } = resolveGatewayUrls(baseUrl);
                const response = await fetchGatewayWithTimeout(
                    modelsUrl,
                    { headers: buildGatewayHeaders(apiKey) },
                    5_000,
                );
                if (response.ok) {
                    const data = (await response.json()) as { data?: { id: string }[] };
                    const ids = (data.data ?? [])
                        .map((m) => m.id)
                        .filter((id) => !id.includes("qwen3-30b-a3b-fp8"));
                    for (const id of ids) {
                        if (!resolved.includes(id)) resolved.push(id);
                    }
                    if (ids.length > 0) {
                        log(`model server terdeteksi pada ${providerId}: ${ids.slice(0, 5).join(", ")}`);
                    }
                }
            } else {
                const live = await getGatewayModels({
                    baseUrl,
                    apiKey,
                    timeoutMs: 5_000,
                });
                const routerIds = live.models
                    .filter((m) => {
                        const lower = m.id.toLowerCase();
                        if (
                            lower.includes("gguf") ||
                            lower.includes("0.8b") ||
                            m.provider === "llamacpp" ||
                            m.provider === "agy"
                        ) {
                            return false;
                        }
                        return (
                            m.id === "free-combo" ||
                            m.id === "vps-home-hermes-combo" ||
                            m.id.startsWith("cf/") ||
                            m.id.startsWith("nvidia/") ||
                            m.id.startsWith("gemini/") ||
                            m.id.startsWith("openrouter/")
                        );
                    })
                    .map((m) => m.id);
                const ids =
                    routerIds.length > 0
                        ? routerIds
                        : live.models.map((m) => m.id);
                for (const id of ids.slice(0, 5)) {
                    if (!resolved.includes(id)) resolved.push(id);
                }
                if (live.source !== "fallback" && ids.length > 0) {
                    log(`model server terdeteksi pada ${providerId} (${live.source}): ${ids.slice(0, 5).join(", ")}`);
                }
            }
        } catch (err) {
            log(`verifikasi model ${providerId} dilewati (${(err as Error).message}), memakai model default.`);
        }
    }

    for (const d of defaultList) {
        if (!resolved.includes(d)) resolved.push(d);
    }

    return resolved.slice(0, 6);
}

async function getProviderTargets(): Promise<ProviderTarget[]> {
    const targets: ProviderTarget[] = [];

    // 1. Target utama (berdasarkan DB setting aktif atau fallback env)
    let primary = await getActiveAiConfig("blog");

    // Jika DATABASE_URL tidak diset di environment lokal/CI, sinkronkan pilihan admin dari endpoint /api/ai/active-config
    if (!process.env.DATABASE_URL) {
        const rawUrl =
            process.env.NEXT_PUBLIC_BASE_URL ||
            process.env.VERCEL_PROJECT_PRODUCTION_URL ||
            "https://ajoroby.is-a.dev";
        const baseUrl = (rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`).replace(/\/+$/, "");
        try {
            const res = await fetchWithTimeout(`${baseUrl}/api/ai/active-config?task=blog`, {}, 8_000);
            if (res.ok) {
                const json = (await res.json()) as {
                    success: boolean;
                    isDbDriven: boolean;
                    providerId: string;
                    providerName: string;
                    modelId: string;
                    endpointUrl: string;
                };
                if (json.success && json.isDbDriven) {
                    const apiKey =
                        json.providerId === "cloudflare"
                            ? resolveCloudflareCredentials({ providerBaseUrl: json.endpointUrl }).apiKey
                            : resolveErAiRestCredentials({
                                  providerBaseUrl: json.endpointUrl,
                                  modelId: json.modelId,
                              }).apiKey;

                    primary = {
                        task: "blog",
                        providerId: json.providerId,
                        providerName: json.providerName,
                        modelId: json.modelId,
                        endpointUrl: json.endpointUrl,
                        apiKey,
                        enableThinking: false,
                        reasoningEffort: "medium",
                        temperature: 0.95,
                        maxTokens: 8192,
                        isDbDriven: true,
                    };
                    log(`konfigurasi blog sinkron dari admin: provider=${json.providerId}, model=${json.modelId}`);
                }
            }
        } catch (e) {
            log(`pemeriksaan config aktif API dilewati: ${(e as Error).message}`);
        }
    }
    const primaryCleanBase = resolveGatewayUrls(primary.endpointUrl).apiBase;
    const primaryModels = await resolveModelsForTarget(
        primaryCleanBase,
        primary.apiKey,
        primary.providerId,
        primary.modelId,
    );

    targets.push({
        providerId: primary.providerId,
        providerName: primary.providerName,
        baseUrl: primaryCleanBase,
        apiKey: primary.apiKey,
        models: primaryModels,
    });

    // 2. Target cadangan (failover otomatis antar provider bila terjadi HTTP 502/down)
    const fallback = await getFallbackAiConfig(primary);
    if (fallback && fallback.providerId !== primary.providerId) {
        const fallbackCleanBase = resolveGatewayUrls(fallback.endpointUrl).apiBase;
        const fallbackModels = await resolveModelsForTarget(
            fallbackCleanBase,
            fallback.apiKey,
            fallback.providerId,
            fallback.modelId,
        );

        targets.push({
            providerId: fallback.providerId,
            providerName: fallback.providerName,
            baseUrl: fallbackCleanBase,
            apiKey: fallback.apiKey,
            models: fallbackModels,
        });
    }

    return targets;
}

async function callSingleProvider(
    messages: { role: string; content: string }[],
    target: ProviderTarget,
): Promise<Generated> {
    const { apiKey, baseUrl, models, providerName } = target;
    if (!apiKey) {
        throw new Error(`Kunci API untuk provider ${providerName} tidak diset`);
    }

    const { chatCompletionsUrl } = resolveGatewayUrls(baseUrl);
    const defaultModel = getGatewayEnvConfig().defaultModel;
    const orderedModels = models.length > 0 ? models : [defaultModel];

    let lastError = "";
    for (const model of orderedModels) {
        try {
            const buildPayload = (disableThinking: boolean) =>
                JSON.stringify({
                    model,
                    messages,
                    temperature: 0.95,
                    max_tokens: 8192,
                    stream: true,
                    ...(disableThinking
                        ? {
                              enable_thinking: false,
                              thinking: false,
                              chat_template_kwargs: { enable_thinking: false },
                          }
                        : {}),
                });

            let response = await fetchGatewayWithTimeout(
                chatCompletionsUrl,
                {
                    method: "POST",
                    headers: buildGatewayHeaders(apiKey),
                    body: buildPayload(true),
                },
                120_000,
            );
            if (!response.ok) {
                let raw = await response.text().catch(() => "");
                if (
                    response.status === 400 &&
                    /reasoning is mandatory/i.test(raw)
                ) {
                    response = await fetchGatewayWithTimeout(
                        chatCompletionsUrl,
                        {
                            method: "POST",
                            headers: buildGatewayHeaders(apiKey),
                            body: buildPayload(false),
                        },
                        120_000,
                    );
                    if (!response.ok) {
                        raw = await response.text().catch(() => "");
                    }
                }
                if (!response.ok) {
                    const mapped = mapGatewayHttpError(response.status, raw, chatCompletionsUrl);
                    lastError = `${model}: ${mapped.message}${mapped.detail ? ` (${mapped.detail.slice(0, 120)})` : ""}`;
                    log(`[${providerName}] ${lastError}`);
                    if (mapped.status === 401 || mapped.status === 403) {
                        throw mapped;
                    }
                    await sleep(1_500);
                    continue;
                }
            }

            let content = "";
            for await (const delta of iterateOpenAISseStream(response)) {
                if (delta.content) {
                    content += delta.content;
                }
            }

            if (!content) {
                lastError = `${model}: balasan kosong`;
                log(`[${providerName}] ${lastError}`);
                continue;
            }

            try {
                const parsed = parseGenerated(content);
                log(`model terpakai: ${model} (${providerName})`);
                return parsed;
            } catch (parseErr) {
                lastError = `${model}: ${(parseErr as Error).message}`;
                log(`[${providerName}] ${lastError}, mencoba model berikutnya...`);
                continue;
            }
        } catch (error) {
            if (
                error instanceof AiGatewayError &&
                (error.status === 401 || error.status === 403)
            ) {
                throw error;
            }
            lastError = `${model}: ${(error as Error).message}`;
            log(`[${providerName}] ${lastError}`);
            await sleep(1_500);
        }
    }

    throw new Error(`semua model pada ${providerName} gagal (${lastError})`);
}

async function callModel(
    messages: { role: string; content: string }[],
    targets: ProviderTarget[],
): Promise<Generated> {
    let lastError = "";
    for (const target of targets) {
        try {
            log(`memanggil model lewat ${target.providerName}...`);
            return await callSingleProvider(messages, target);
        } catch (err) {
            lastError = (err as Error).message;
            log(`percobaan pada ${target.providerName} gagal: ${lastError}`);
            if (targets.indexOf(target) < targets.length - 1) {
                log(`beralih otomatis ke provider cadangan (failover)...`);
            }
        }
    }
    fail(`gagal memanggil semua provider AI (${lastError})`);
}

function repairJson(text: string): string {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        if (escaped) {
            out += char;
            escaped = false;
            continue;
        }
        if (char === "\\") {
            out += char;
            escaped = true;
            continue;
        }
        if (inString && char === "\n") {
            out += "\\n";
            continue;
        }
        if (inString && char === "\r") continue;
        if (inString && char === "\t") {
            out += "\\t";
            continue;
        }
        if (char === '"') {
            if (!inString) {
                inString = true;
                out += char;
                continue;
            }
            let j = i + 1;
            while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
            const next = text[j] ?? "";
            const closes = next === "" || next === "\n" || ",:}]".includes(next);
            if (closes) {
                inString = false;
                out += char;
            } else {
                out += '\\"';
            }
            continue;
        }
        out += char;
    }
    return out;
}

function balanceJsonDelimiters(text: string): string {
    const stack: ("{" | "[")[] = [];
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        if (inString) {
            out += char;
            if (escaped) {
                escaped = false;
            } else if (char === "\\") {
                escaped = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
            out += char;
            continue;
        }
        if (char === "{" || char === "[") {
            stack.push(char);
            out += char;
            continue;
        }
        if (char === "}") {
            while (stack.length > 0 && stack[stack.length - 1] === "[") {
                stack.pop();
                out += "]";
            }
            if (stack[stack.length - 1] === "{") {
                stack.pop();
                out += "}";
            }
            continue;
        }
        if (char === "]") {
            while (stack.length > 0 && stack[stack.length - 1] === "{") {
                stack.pop();
                out += "}";
            }
            if (stack[stack.length - 1] === "[") {
                stack.pop();
                out += "]";
            }
            continue;
        }
        out += char;
    }
    if (inString) out += '"';
    while (stack.length > 0) {
        const open = stack.pop();
        out += open === "[" ? "]" : "}";
    }
    return out;
}

function stripTrailingCommas(text: string): string {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        if (inString) {
            out += char;
            if (escaped) {
                escaped = false;
            } else if (char === "\\") {
                escaped = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
            out += char;
            continue;
        }
        if (char === ",") {
            let j = i + 1;
            while (j < text.length && /\s/.test(text[j])) j += 1;
            if (text[j] === "}" || text[j] === "]") {
                continue;
            }
        }
        out += char;
    }
    return out;
}

function extractBalancedObjectFrom(text: string, braceStart: number): string {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = braceStart; i < text.length; i += 1) {
        const char = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (char === "\\") {
                escaped = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
            continue;
        }
        if (char === "{") {
            depth += 1;
        } else if (char === "}") {
            depth -= 1;
            if (depth === 0) {
                return text.slice(braceStart, i + 1);
            }
        }
    }
    return text.slice(braceStart);
}

function parseArticleSection(text: string, key: "id" | "en"): Draft["id"] | null {
    const pattern = new RegExp(
        `(?:["']?\\b${key}["']?)\\s*:\\s*\\{\\s*"(?:title|description|lines|body|content)"`,
    );
    const match = text.match(pattern);
    if (!match || match.index === undefined) return null;
    const braceStart = text.indexOf("{", match.index);
    if (braceStart < 0) return null;
    const slice = extractBalancedObjectFrom(text, braceStart);
    const wrappedLines = slice.replace(/"lines"\s*:\s*\[(?!\[)/g, '"lines":[[');
    const variants = [slice, wrappedLines];
    for (const variant of variants) {
        const candidates = [
            variant,
            repairJson(variant),
            balanceJsonDelimiters(repairJson(variant)),
            stripTrailingCommas(balanceJsonDelimiters(repairJson(variant))),
        ];
        for (const candidate of candidates) {
            try {
                const parsed = JSON.parse(candidate) as Draft["id"];
                if (parsed && typeof parsed === "object") return parsed;
            } catch {
                continue;
            }
        }
    }
    return null;
}

function flattenLines(lines: unknown): string {
    if (!Array.isArray(lines)) return "";
    const out: string[] = [];
    for (const entry of lines) {
        if (typeof entry === "string") {
            out.push(entry);
        } else if (Array.isArray(entry)) {
            out.push(flattenLines(entry));
        }
    }
    return out.join("\n");
}

function parseGenerated(content: string): Generated {
    const clean = content
        .trim()
        .replace(/^```[a-zA-Z]*\n/, "")
        .replace(/\n```$/, "")
        .trim();

    const attempt = (text: string): Draft | null => {
        try {
            return JSON.parse(text) as Draft;
        } catch {
            return null;
        }
    };

    const firstBrace = clean.indexOf("{");
    const lastBrace = clean.lastIndexOf("}");
    const bounded =
        firstBrace >= 0 && lastBrace > firstBrace
            ? clean.slice(firstBrace, lastBrace + 1)
            : firstBrace >= 0
              ? clean.slice(firstBrace)
              : clean;
    const repairedBounded = balanceJsonDelimiters(repairJson(bounded));
    const tailFromBrace = firstBrace >= 0 ? clean.slice(firstBrace) : clean;

    let draft =
        attempt(clean) ??
        attempt(repairJson(clean)) ??
        attempt(repairedBounded) ??
        attempt(stripTrailingCommas(repairedBounded)) ??
        attempt(stripTrailingCommas(balanceJsonDelimiters(repairJson(tailFromBrace))));

    if (draft?.id && !draft.en) {
        const nestedEn = (draft.id as Record<string, unknown>).en;
        if (nestedEn && typeof nestedEn === "object") {
            draft.en = nestedEn as Draft["en"];
        }
    }

    if (!draft?.id || !draft?.en) {
        const recoveredId = draft?.id ?? parseArticleSection(clean, "id");
        const recoveredEn = draft?.en ?? parseArticleSection(clean, "en");
        if (recoveredId && recoveredEn) {
            const slugMatch = clean.match(/"slug"\s*:\s*"([^"]+)"/)?.[1];
            const tagsMatch = clean.match(/"tags"\s*:\s*(\[[^\]]*\])/)?.[1];
            let tags: string[] = [];
            if (tagsMatch) {
                try {
                    const parsedTags = JSON.parse(tagsMatch);
                    if (Array.isArray(parsedTags)) {
                        tags = parsedTags.map(String);
                    }
                } catch {
                    tags = [];
                }
            }
            draft = {
                slug: draft?.slug ?? slugMatch ?? "",
                tags: draft?.tags ?? tags,
                id: recoveredId,
                en: recoveredEn,
            };
        }
    }

    if (!draft?.id || !draft?.en) {
        const dump = join("/tmp", "blog-autopilot-raw.txt");
        writeFileSync(dump, content);
        fail(
            `bentuk JSON tidak sesuai (id/en hilang). Balasan mentah: ${dump} (${content.length} karakter)`,
        );
    }

    const normalize = (
        article: Draft["id"],
        fallbackTitle: string,
    ): Article => {
        const record = article as Record<string, unknown>;
        const rawBody =
            typeof article.body === "string" && article.body.trim()
                ? article.body
                : flattenLines(article.lines) ||
                  (typeof record.content === "string" && record.content.trim()
                      ? record.content
                      : flattenLines(record.paragraphs));
        const body = stripWrapper(rawBody);
        if (!body) {
            writeFileSync(join("/tmp", "blog-autopilot-raw.txt"), content);
            fail("artikel tidak punya isi (lines/body kosong)");
        }
        return {
            title: article.title?.trim() || fallbackTitle,
            description: article.description?.trim() ?? "",
            body,
        };
    };

    return {
        slug: draft.slug ?? "",
        tags: Array.isArray(draft.tags) ? draft.tags.slice(0, 5) : [],
        id: normalize(draft.id, draft.slug ?? ""),
        en: normalize(draft.en, draft.slug ?? ""),
    };
}

async function linkIsBroken(url: string): Promise<boolean> {
    try {
        const response = await fetchWithTimeout(
            url,
            { method: "GET", redirect: "follow" },
            10_000,
        );
        return response.status === 404 || response.status === 410;
    } catch {
        return false;
    }
}

function containsPhrase(haystack: string, needle: string): boolean {
    const pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${pattern}\\b`, "i").test(haystack);
}

async function collectProblems(
    data: Generated,
    existingSlugs: Set<string>,
    checkLinks: boolean,
): Promise<string[]> {
    const problems: string[] = [];

    const slug = slugify(data.slug ?? data.id.title);
    if (!slug) problems.push("slug kosong");
    if (existingSlugs.has(slug)) problems.push(`slug sudah dipakai: ${slug}`);

    for (const [lang, article] of [
        ["id", data.id],
        ["en", data.en],
    ] as const) {
        const words = countWords(article.body);
        if (article.title.length > MAX_TITLE) {
            problems.push(`${lang}: judul ${article.title.length} karakter (>${MAX_TITLE})`);
        }
        if (!article.description?.trim()) {
            problems.push(`${lang}: description kosong`);
        }
        if (article.description && article.description.length > 170) {
            problems.push(
                `${lang}: description terlalu panjang (${article.description.length} karakter, maks 170, ideal 110-155)`,
            );
        }
        if (words < MIN_WORDS) problems.push(`${lang}: hanya ${words} kata (min ${MIN_WORDS})`);
        if (words > MAX_WORDS) problems.push(`${lang}: ${words} kata (maks ${MAX_WORDS})`);

        const links = extractLinks(article.body);
        if (links.length < MIN_LINKS) {
            const hasBareUrl = /(?<![(\["'=])https?:\/\/[^\s)>"']+/.test(article.body);
            problems.push(
                `${lang}: hanya ${links.length} tautan markdown [teks](https://...) (min ${MIN_LINKS}${hasBareUrl ? "; terdeteksi URL polos — wajib dibungkus [nama](https://...)" : ""})`,
            );
        }
        const host = new Set<string>();
        let invalidUrlCount = 0;
        for (const url of links) {
            try {
                host.add(new URL(url).hostname);
            } catch {
                invalidUrlCount += 1;
            }
        }
        if (invalidUrlCount > 0) {
            problems.push(`${lang}: terdapat ${invalidUrlCount} URL tidak valid`);
        }
        if (host.size < 2) problems.push(`${lang}: sumber terlalu sedikit ragam`);

        if (/\p{Extended_Pictographic}/u.test(article.body)) {
            problems.push(`${lang}: memuat emoji`);
        }
        if (/\bimport\s+\{|require\(/.test(article.body)) {
            problems.push(`${lang}: memuat impor`);
        }
        const bodyWithoutCode = article.body
            .replace(/```[\s\S]*?```/g, " ")
            .replace(/`[^`]+`/g, " ");
        const badTagMatch = bodyWithoutCode.match(
            /<(?!\/?(?:TypographyMark|TypographyMuted)\b)[^\s>]*/,
        );
        if (badTagMatch) {
            problems.push(
                `${lang}: memuat tag/simbol '<' di luar komponen yang diizinkan (${badTagMatch[0]})`,
            );
        }

        const haystack = `${article.title}\n${article.body}`.toLowerCase();
        for (const phrase of BANNED_PHRASES) {
            if (containsPhrase(haystack, phrase)) {
                problems.push(`${lang}: frasa klise "${phrase}"`);
            }
        }
        for (const identity of BANNED_IDENTITIES) {
            if (containsPhrase(haystack, identity)) {
                problems.push(`${lang}: menyebut identitas lama "${identity}"`);
            }
        }

        if (checkLinks) {
            const broken: string[] = [];
            for (const url of links.slice(0, 6)) {
                if (await linkIsBroken(url)) broken.push(url);
            }
            if (broken.length >= 2) {
                problems.push(
                    `${lang}: terlalu banyak tautan mati (${broken.join(", ")})`,
                );
            } else if (broken.length === 1) {
                log(`peringatan: satu tautan mati di versi ${lang}: ${broken[0]}`);
            }
        }
    }

    if (problems.length > 0) {
        log(`validasi menemukan ${problems.length} masalah: ${problems.join(" | ")}`);
    }
    return problems;
}

function renderPost(
    data: Generated,
    lang: "id" | "en",
    date: string,
    sibling: string,
): string {
    const article = data[lang];
    const slug = slugify(data.slug ?? data.id.title);
    const tags = data.tags.length > 0 ? data.tags : ["Teknologi", "AI"];
    const frontmatter = [
        "---",
        `title: ${yamlString(article.title.trim())}`,
        `description: ${yamlString(article.description.trim())}`,
        `date: ${date}`,
        "tags:",
        ...tags.map((tag) => `    - ${yamlString(tag)}`),
        `lang: ${lang}`,
        `translation: ${yamlString(sibling)}`,
        `author: autopilot`,
        "---",
        "",
    ];
    return `${frontmatter.join("\n")}${article.body.trim()}\n`;
}

function updateRelease(
    data: Generated,
    date: string,
    slug: string,
    titleOverrideId?: string,
): string {
    if (!existsSync(RELEASES_DIR)) mkdirSync(RELEASES_DIR, { recursive: true });

    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL ?? "https://ajoroby.is-a.dev";
    const url = `${baseUrl}/blogs/${slug}`;
    const existing = readdirSync(RELEASES_DIR).find(
        (file) =>
            (file === `${date}.json` || file.startsWith(`${date}-`)) &&
            file.endsWith(".json"),
    );

    const item = {
        type: "new",
        id: `Tulisan baru: "${data.id.title}". Selengkapnya di ${url}`,
        en: `New article: "${data.en.title}". Read it at ${url}`,
    };

    if (existing) {
        const path = join(RELEASES_DIR, existing);
        const payload = JSON.parse(readFileSync(path, "utf8")) as {
            items?: unknown[];
            title?: { id?: string; en?: string };
            body?: { id?: string; en?: string };
        };
        payload.items = [...(payload.items ?? []), item];
        if (payload.body) {
            const extraId = ` Artikel terbaru: "${data.id.title}".`;
            const extraEn = ` Latest article: "${data.en.title}".`;
            payload.body.id = `${payload.body.id ?? ""}${extraId}`.trim();
            payload.body.en = `${payload.body.en ?? ""}${extraEn}`.trim();
        }
        writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
        log(`catatan rilis diperbarui: releases/${existing} (${payload.items.length} butir)`);
        return path;
    }

    const titleId = titleOverrideId ?? `Artikel baru: ${data.id.title}`;
    const titleEn = `New article: ${data.en.title}`;
    const trim = (value: string) =>
        value.length > 80 ? `${value.slice(0, 77).trimEnd()}…` : value;
    const payload = {
        date,
        type: "feature",
        status: "published",
        title: {
            id: trim(titleId),
            en: trim(titleEn),
        },
        body: {
            id: `Satu tulisan baru ditambahkan ke blog: "${data.id.title}". Tulisannya membahas ${data.id.description.toLowerCase()}`,
            en: `A new article was added to the blog: "${data.en.title}". It covers ${data.en.description.toLowerCase()}`,
        },
        items: [item],
    };
    const shortSlug =
        slug.length <= 48 ? slug : `${slug.slice(0, 48).replace(/-[^-]*$/, "")}`;
    const fileName = `${date}-${shortSlug}.json`;
    const path = join(RELEASES_DIR, fileName);
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
    log(`catatan rilis dibuat: releases/${fileName}`);
    return path;
}

function readEnvValue(name: string): string {
    const candidates = [
        join(SKILL_DIR, "..", "activity-sync/.ACTIVITY_PROJECT_KEYS"),
        join(ROOT, ".env.local"),
    ];
    for (const file of candidates) {
        const line = readText(file)
            .split("\n")
            .find((entry) => entry.startsWith(`${name}=`));
        if (line) return line.slice(name.length + 1).trim();
    }
    return "";
}

async function syncActivities(): Promise<void> {
    const raw = process.env.ACTIVITY_PROJECT_KEYS ?? readEnvValue("ACTIVITY_PROJECT_KEYS");
    if (!raw) {
        log("ACTIVITY_PROJECT_KEYS tidak ada; sinkronisasi dilewati");
        return;
    }
    const key = raw.split(",")[0].split(":")[0].trim();
    if (!key) {
        log("kunci kegiatan tidak terbaca; sinkronisasi dilewati");
        return;
    }

    const date = todayISO();
    const file = readdirSync(RELEASES_DIR).find(
        (name) =>
            (name === `${date}.json` || name.startsWith(`${date}-`)) &&
            name.endsWith(".json"),
    );
    if (!file) {
        log(`berkas rilis ${date} tidak ditemukan; sinkronisasi dilewati`);
        return;
    }

    const payload = readFileSync(join(RELEASES_DIR, file), "utf8");
    const response = await fetchWithTimeout(
        ACTIVITY_API,
        {
            method: "POST",
            headers: { "content-type": "application/json", "X-project": key },
            body: payload,
        },
        30_000,
    );
    const text = await response.text();
    log(`sinkronisasi kegiatan: HTTP ${response.status} ${text.slice(0, 200)}`);
    if (!response.ok) fail(`sinkronisasi kegiatan gagal (HTTP ${response.status})`);
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));

    if (args.sync) {
        await syncActivities();
        return;
    }

    if (typeof args["parse-file"] === "string") {
        const raw = readText(args["parse-file"] as string);
        const parsed = parseGenerated(raw);
        log(`berhasil diurai: ${parsed.id.title} / ${parsed.en.title}`);
        return;
    }

    const pipeline = readJson<Pipeline>(join(PIPELINE_DIR, "pillars.json"), {
        news: {
            sources: [{ name: "Hacker News", url: "https://hnrss.org/frontpage" }],
            lexicon: [],
        },
        pillars: [],
    });
    if (pipeline.pillars.length === 0) fail("pillars.json kosong");
    const published = readJson<Published>(join(PIPELINE_DIR, "published.json"), {
        slugs: [],
        titles: [],
        topics: [],
        lastPublishedDate: null,
    });
    const facts = readText(join(PIPELINE_DIR, "facts.md"));
    const today = (args.date as string) ?? todayISO();

    if (published.lastPublishedDate === today && !args.force && !args["dry-run"]) {
        log(`sudah ada tulisan untuk ${today}; dilewati`);
        return;
    }

    const existingSlugs = new Set(
        readdirSync(BLOG_DIR)
            .filter((file) => file.endsWith(".mdx"))
            .map((file) => file.replace(/\.mdx$/, "")),
    );
    for (const slug of published.slugs) existingSlugs.add(slug);

    const news = args.topic ? [] : await fetchNews(pipeline.news.sources);
    if (news.length > 0) log(`berita diambil: ${news.length} item`);

    const chosen = pickTopic(
        news,
        pipeline,
        published,
        typeof args.topic === "string" ? args.topic : undefined,
    );
    log(`topik: "${chosen.topic}" (${chosen.origin}) | pilar: ${chosen.pillar.id}`);

    const systemPrompt = buildSystemPrompt(facts, chosen.pillar);
    const userPrompt = buildUserPrompt(
        chosen.topic,
        chosen.origin,
        chosen.pillar,
        published.topics,
        chosen.sourceUrl,
    );

    const targets = await getProviderTargets();
    log(`target provider siap: ${targets.map((t) => `${t.providerName} [${t.models.slice(0, 3).join(", ")}]`).join(" -> ")}`);

    let data = await callModel(
        [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ],
        targets,
    );
    let problems = await collectProblems(
        data,
        existingSlugs,
        !args["no-link-check"],
    );
    let attempts = 0;
    while (problems.length > 0 && attempts < 3) {
        attempts += 1;
        log(`mencoba ulang (${attempts}/3) dengan catatan perbaikan…`);
        const needsMoreWords = problems.some((p) => p.includes("kata (min"));
        const needsLinks = problems.some((p) => p.includes("tautan"));
        const hasBadTag = problems.some((p) => p.includes("tag/simbol '<'"));
        const previousDraftSummary = JSON.stringify({
            slug: data.slug,
            tags: data.tags,
            id: {
                title: data.id.title,
                description: data.id.description,
                lines: data.id.body.split("\n"),
            },
            en: {
                title: data.en.title,
                description: data.en.description,
                lines: data.en.body.split("\n"),
            },
        });
        const feedback = [
            "Draf sebelumnya ditolak oleh validator karena masalah berikut:",
            ...problems.map((problem) => `- ${problem}`),
            "",
            "Perbaiki SEMUA masalah di atas secara langsung pada JSON LENGKAP:",
            needsMoreWords
                ? `- KRITIS (JUMLAH KATA KURANG): Perpanjang isi id dan en secara signifikan menjadi 950-1300 kata per bahasa (WAJIB >= ${MIN_WORDS} kata)! Tambahkan 1-2 subjudul ## baru dan perluas setiap paragraf dengan analisis teknis, dampak bisnis, dan contoh nyata.`
                : `- WAJIB: Pertahankan seluruh panjang artikel! Masing-masing versi id dan en HARUS minimal ${MIN_WORDS} kata (target 950-1300 kata). JANGAN diringkas!`,
            needsLinks
                ? `- KRITIS (TAUTAN KURANG / FORMAT SALAH): Draf sebelumnya kurang tautan Markdown! JANGAN hanya menulis nama media ('TechCrunch') atau URL polos ('https://...') atau <https://...> — keduanya TIDAK dihitung! Di dalam paragraf id DAN en masing-masing WAJIB sisipkan minimal ${MIN_LINKS} tautan Markdown [nama sumber](https://...) dari minimal 2 domain berbeda, contoh siap pakai: [Hacker News](https://news.ycombinator.com/), [TechCrunch](https://techcrunch.com/), [The Verge](https://www.theverge.com/), [Ars Technica](https://arstechnica.com/)${chosen.sourceUrl ? `, dan [sumber utama](${chosen.sourceUrl})` : ""}.`
                : `- Pastikan masing-masing versi id dan en memiliki minimal ${MIN_LINKS} tautan markdown [teks](https://...) dari minimal 2 domain berbeda, HANYA memakai URL sumber nyata atau beranda resmi yang pasti hidup (contoh: [Hacker News](https://news.ycombinator.com/), [Ars Technica](https://arstechnica.com/), [TechCrunch](https://techcrunch.com/), [The Verge](https://www.theverge.com/)).`,
            hasBadTag
                ? "- KRITIS (TAG/SIMBOL '<'): Hapus semua tag HTML/autolink (<br>, <a>, <https://...>) atau tanda '<' bebas di kalimat (ganti dengan 'kurang dari' / 'less than'). Hanya <TypographyMark>...</TypographyMark> dan <TypographyMuted as='span'>...</TypographyMuted> yang diizinkan."
                : "",
            `- Pastikan judul id & en masing-masing maksimal ${MAX_TITLE} karakter.`,
            "- Jangan memakai tanda kutip ganda (\") di dalam isi teks artikel.",
            "- Balas HANYA JSON valid lengkap dengan format yang sama (id dan en).",
        ]
            .filter(Boolean)
            .join("\n");
        const activeTargets =
            attempts === 3 && targets.length > 1 ? [...targets.slice(1), targets[0]] : targets;
        const hasZeroLinks =
            extractLinks(data.id.body).length === 0 ||
            extractLinks(data.en.body).length === 0;
        const tooShortForEdit =
            countWords(data.id.body) < 350 || countWords(data.en.body) < 350;
        const retryMessages =
            hasZeroLinks || tooShortForEdit
                ? [
                      { role: "system", content: systemPrompt },
                      {
                          role: "user",
                          content: `${userPrompt}\n\n=== CATATAN PENOLAKAN VALIDATOR (PERBAIKI LANGSUNG DI HASIL BARU) ===\n${feedback}`,
                      },
                  ]
                : [
                      { role: "system", content: systemPrompt },
                      { role: "user", content: userPrompt },
                      { role: "assistant", content: previousDraftSummary },
                      { role: "user", content: feedback },
                  ];
        data = await callModel(retryMessages, activeTargets);
        problems = await collectProblems(
            data,
            existingSlugs,
            !args["no-link-check"],
        );
    }
    if (problems.length > 0) {
        fail(`validasi gagal setelah percobaan ulang:\n - ${problems.join("\n - ")}`);
    }

    const slug = slugify(data.slug || data.id.title);
    data.slug = slug;

    const wordsId = countWords(data.id.body);
    const wordsEn = countWords(data.en.body);
    log(`draft lolos validasi: ${wordsId} kata (id) / ${wordsEn} kata (en)`);

    if (args["dry-run"]) {
        const out = join("/tmp", "blog-autopilot-dryrun.json");
        writeFileSync(out, JSON.stringify(data, null, 2));
        log(`dry-run: hasil lengkap di ${out}`);
        log(`judul id: ${data.id.title}`);
        log(`judul en: ${data.en.title}`);
        return;
    }

    const idPath = join(BLOG_DIR, `${slug}.mdx`);
    const enPath = join(BLOG_DIR, `${slug}-en.mdx`);
    writeFileSync(idPath, renderPost(data, "id", today, `${slug}-en`));
    writeFileSync(enPath, renderPost(data, "en", today, slug));
    log(`ditulis: content/blog/${slug}.mdx + ${slug}-en.mdx`);

    if (!args["no-release"]) {
        updateRelease(data, today, slug);
    }

    published.slugs.push(slug);
    published.titles.push(data.id.title);
    published.topics.push(chosen.topic);
    published.lastPublishedDate = today;
    writeFileSync(
        join(PIPELINE_DIR, "published.json"),
        `${JSON.stringify(published, null, 2)}\n`,
    );
    log("registri topik diperbarui");
}

main().catch((error: unknown) => {
    console.error(`[blog-autopilot] GAGAL: ${(error as Error).message}`);
    process.exitCode = 1;
});
