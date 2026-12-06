import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySnapshotBatch, comparePublishedAt } from "./snapshot-order.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist-gh-pages");
const repoName = process.env.GITHUB_PAGES_BASE ?? "xrw-album";
const normalizedRepoName = repoName.replace(/^\/+|\/+$/g, "");
const basePath = normalizedRepoName ? `/${normalizedRepoName}` : "";
const snapshotDir = process.env.SNAPSHOT_DATA_DIR
  ? path.resolve(rootDir, process.env.SNAPSHOT_DATA_DIR)
  : "";
const githubImageBase = String(process.env.GIMG_PUBLIC_BASE || "").replace(/\/+$/g, "");
const jsonFallbackBase = String(process.env.JSON_FALLBACK_BASE || "").replace(/\/+$/g, "");
const externalDataSources = String(process.env.EXTERNAL_DATA_SOURCES || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => {
    const separator = value.indexOf("=");
    if (separator < 1) throw new Error(`Invalid external data source: ${value}`);
    const id = value.slice(0, separator).trim();
    const base = value.slice(separator + 1).trim().replace(/\/+$/g, "");
    const parsed = new URL(base);
    if (parsed.protocol !== "https:") throw new Error(`External data source must use HTTPS: ${id}`);
    return { id, base };
  });
const viewsPath = process.env.UMAMI_VIEWS_FILE
  ? path.resolve(rootDir, process.env.UMAMI_VIEWS_FILE)
  : path.join(rootDir, "data/views.json");

function rewriteGitHubImageUrl(value) {
  if (!githubImageBase || typeof value !== "string" || value === "") return value;
  try {
    const source = new URL(value);
    if (source.hostname.toLowerCase() !== "telegra.ph" || !source.pathname.startsWith("/file/")) return value;
    return `${githubImageBase}/telegraph${source.pathname}`;
  } catch {
    return value;
  }
}

function rewriteGalleryImages(gallery) {
  return {
    ...gallery,
    cover: rewriteGitHubImageUrl(gallery.cover),
    photos: Array.isArray(gallery.photos)
      ? gallery.photos.map((photo) => ({ ...photo, url: rewriteGitHubImageUrl(photo.url) }))
      : gallery.photos
  };
}

async function copyFile(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target);
}

async function copyDir(source, target) {
  await fs.mkdir(target, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyDir(sourcePath, targetPath);
    } else if (entry.isFile()) {
      await copyFile(sourcePath, targetPath);
    }
  }
}

// 10 albums per detail shard keeps one album's payload near 130 KB (25 gave ~320 KB).
const PHOTO_SHARD_SIZE = 10;
// Covers are the bulk of the catalog (6.3 MB of opaque URLs), so they live in chunk files
// addressed by catalog position. 10 per chunk keeps random/hot grids cheap: 72 scattered
// albums read 72 chunks of ~1.3 KB instead of 72 chunks of 12 KB.
const COVER_CHUNK = 10;
// Absolute origin used for canonical/og:url of the pre-rendered album pages.
const SITE_URL = (process.env.SITE_URL || "https://album.mtcacg.top").replace(/\/+$/, "");

function photoShardKey(id) {
  if (id.startsWith("veil-")) {
    const galleryId = Number(id.slice("veil-".length));
    if (Number.isFinite(galleryId)) return `veil-${Math.floor(galleryId / PHOTO_SHARD_SIZE).toString().padStart(5, "0")}`;
  }
  return id.slice(0, 3);
}

function normalizedTags(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map((tag) => String(tag || "").trim())
    .filter(Boolean))];
}

async function loadSnapshotGalleries() {
  if (!snapshotDir) return { galleries: [], removedIDs: new Set() };
  try {
    const files = (await fs.readdir(snapshotDir)).filter((file) => file.endsWith(".json")).sort();
    const galleries = new Map();
    const removedIDs = new Set();
    const revisions = new Map();
    for (const file of files) {
      const batch = JSON.parse(await fs.readFile(path.join(snapshotDir, file), "utf8"));
      if (!Array.isArray(batch.galleries)) throw new Error(`Invalid snapshot batch: ${file}`);
      if (batch.removed_ids !== undefined && !Array.isArray(batch.removed_ids)) {
        throw new Error(`Invalid snapshot removals: ${file}`);
      }
      for (const id of batch.removed_ids || []) {
        if (typeof id !== "string" || id === "") throw new Error(`Invalid removed gallery in ${file}`);
      }
      for (const gallery of batch.galleries) {
        if (!gallery?.id || !Array.isArray(gallery.photos) || gallery.photos.length !== gallery.count) {
          throw new Error(`Invalid snapshot gallery in ${file}: ${gallery?.id || "unknown"}`);
        }
      }
      applySnapshotBatch(batch, file, galleries, removedIDs, revisions, rewriteGalleryImages);
    }
    return { galleries: [...galleries.values()].sort(comparePublishedAt), removedIDs };
  } catch (error) {
    if (error.code === "ENOENT") return { galleries: [], removedIDs: new Set() };
    throw error;
  }
}

async function writePhotoShards(snapshotGalleries, removedIDs) {
  const photosDir = path.join(rootDir, "data/photos");
  const shardDir = path.join(outDir, "data/photo-shards");
  const files = await fs.readdir(photosDir);
  const shards = new Map();
  const coverSizes = new Map();

  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -".json".length);
    if (removedIDs.has(id)) continue;
    const shard = photoShardKey(id);
    if (!shards.has(shard)) shards.set(shard, {});
    const gallery = JSON.parse(await fs.readFile(path.join(photosDir, file), "utf8"));
    shards.get(shard)[id] = rewriteGalleryImages(gallery);
    const coverPhoto = gallery.photos?.[0];
    if (Number(coverPhoto?.width) > 0 && Number(coverPhoto?.height) > 0) {
      coverSizes.set(id, { coverWidth: Number(coverPhoto.width), coverHeight: Number(coverPhoto.height) });
    }
  }

  for (const gallery of snapshotGalleries) {
    const shard = photoShardKey(gallery.id);
    if (!shards.has(shard)) shards.set(shard, {});
    shards.get(shard)[gallery.id] = {
      id: gallery.id,
      title: gallery.title,
      count: gallery.count,
      cover: gallery.cover,
      tags: normalizedTags(gallery.tags),
      photos: gallery.photos
    };
    const coverPhoto = gallery.photos?.[0];
    if (Number(coverPhoto?.width) > 0 && Number(coverPhoto?.height) > 0) {
      coverSizes.set(gallery.id, { coverWidth: Number(coverPhoto.width), coverHeight: Number(coverPhoto.height) });
    }
  }

  await fs.mkdir(shardDir, { recursive: true });
  for (const [shard, details] of shards) {
    await fs.writeFile(path.join(shardDir, `${shard}.json`), `${JSON.stringify(details)}\n`);
  }
  return {
    albumDetailCount: [...shards.values()].reduce((count, shard) => count + Object.keys(shard).length, 0),
    shardCount: shards.size,
    coverSizes
  };
}

function countUniqueSnapshotTags(snapshotGalleries) {
  const unique = new Set();
  for (const gallery of snapshotGalleries) {
    if (!Array.isArray(gallery.tags)) continue;
    for (const tag of gallery.tags) {
      const name = String(tag || "").trim();
      if (name) unique.add(name.toLocaleLowerCase());
    }
  }
  return unique.size;
}

async function loadAlbumViews() {
  const empty = { albums: new Map(), visitors: 0, pageviews: 0 };
  try {
    const raw = JSON.parse(await fs.readFile(viewsPath, "utf8"));
    const entries = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.albums)
        ? raw.albums
        : Object.entries(raw || {}).map(([id, views]) => ({ id, views }));
    const albums = new Map();
    for (const entry of entries) {
      const id = String(entry?.id || "").trim();
      const count = Number(entry?.views);
      if (id && Number.isFinite(count) && count > 0) albums.set(id, count);
    }
    return {
      albums,
      visitors: Number(raw?.visitors) || 0,
      pageviews: Number(raw?.pageviews) || 0
    };
  } catch (error) {
    // 缺文件是正常情况（没配 Umami 分享链接），此时前端「热度」退化成纯随机。
    if (error.code !== "ENOENT") console.warn(`Album views unavailable: ${error.message}`);
    return empty;
  }
}

// The index the browser loads on every visit keeps only what browsing, search and sorting
// need. Covers are the single largest field (6.3 MB of opaque URLs), so they are split into
// COVER_CHUNK-sized files addressed by catalog position. albums.json is still written for one
// release so browsers holding the previous app.js keep working.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A static host can only answer 200 for a URL that exists as a file. One directory index per
// album gives every deep link a real page: crawlers get the album's own title, description and
// cover without running JavaScript, and the app still takes over on load.
async function writeAlbumPages(albums, shellHtml) {
  if (process.env.PRERENDER_ALBUM_PAGES === "0") return { pages: 0, bytes: 0 };
  const titleMark = "<title>绮影志 · VELVET ARCHIVE</title>";
  const descriptionMark = '<meta name="description" content="绮影志 · VELVET ARCHIVE：按发布顺序归档的图集与图片资料，支持标签浏览、搜索与灯箱看图。">';
  const ogTitleMark = '<meta property="og:title" content="绮影志 · VELVET ARCHIVE">';
  const ogDescriptionMark = '<meta property="og:description" content="绮影志 · VELVET ARCHIVE：按发布顺序归档的图集与图片资料，支持标签浏览、搜索与灯箱看图。">';
  const twitterCardMark = '<meta name="twitter:card" content="summary">';
  for (const mark of [titleMark, descriptionMark, ogTitleMark, ogDescriptionMark, twitterCardMark]) {
    if (!shellHtml.includes(mark)) throw new Error(`Album page shell is missing: ${mark}`);
  }

  let bytes = 0;
  // One directory per album: writing them one by one costs minutes, so fan out with a small pool.
  let cursor = 0;
  const worker = async () => {
    while (cursor < albums.length) {
      const album = albums[cursor];
      cursor += 1;
      const pageUrl = `${SITE_URL}/album/${encodeURIComponent(album.id)}/`;
      const pageTitle = `${album.title} · 绮影志`;
      const pageDescription = `${album.title} － ${Number(album.count) || 0} 张图片，绮影志 VELVET ARCHIVE。`;
      const cover = album.cover ? String(album.cover) : "";
      const extra = [
      `<meta property="og:url" content="${escapeHtml(pageUrl)}">`,
      `<link rel="canonical" href="${escapeHtml(pageUrl)}">`,
      cover ? `<meta property="og:image" content="${escapeHtml(cover)}">` : "",
      cover ? `<meta name="twitter:image" content="${escapeHtml(cover)}">` : ""
      ].filter(Boolean).join("\n    ");
      const html = shellHtml
      .replace(titleMark, `<title>${escapeHtml(pageTitle)}</title>`)
      .replace(descriptionMark, `<meta name="description" content="${escapeHtml(pageDescription)}">`)
      .replace(ogTitleMark, `<meta property="og:title" content="${escapeHtml(pageTitle)}">`)
      .replace(ogDescriptionMark, `<meta property="og:description" content="${escapeHtml(pageDescription)}">`)
      .replace(twitterCardMark, `<meta name="twitter:card" content="${cover ? "summary_large_image" : "summary"}">`)
      .replace("</head>", `    ${extra}\n  </head>`);
      const dir = path.join(outDir, "album", album.id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "index.html"), html);
      bytes += Buffer.byteLength(html);
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, albums.length) }, worker));
  return { pages: albums.length, bytes };
}

// Pre-rendered album pages only help if crawlers can find them: one sitemap lists every URL.
async function writeSitemap(albums) {
  const urls = [`${SITE_URL}/`].concat(albums.map((album) => `${SITE_URL}/album/${encodeURIComponent(album.id)}/`));
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `  <url><loc>${escapeHtml(url)}</loc></url>`),
    "</urlset>",
    ""
  ].join("\n");
  await fs.writeFile(path.join(outDir, "sitemap.xml"), body);
  const robots = ["User-agent: *", "Allow: /", `Sitemap: ${SITE_URL}/sitemap.xml`, ""].join("\n");
  await fs.writeFile(path.join(outDir, "robots.txt"), robots);
  return { urls: urls.length, bytes: Buffer.byteLength(body) };
}

async function writeCatalogIndex(albums) {
  const index = albums.map((album) => [
    album.id,
    album.title,
    album.count,
    album.order,
    Number(album.views) || 0,
    Array.isArray(album.tags) ? album.tags : [],
    album.publishedAt || ""
  ]);
  const indexJson = `${JSON.stringify(index)}\n`;
  await fs.writeFile(path.join(outDir, "data/index-all.json"), indexJson);

  const coverDir = path.join(outDir, "data/covers");
  await fs.mkdir(coverDir, { recursive: true });
  let coverBytes = 0;
  for (let start = 0; start < albums.length; start += COVER_CHUNK) {
    const chunk = albums.slice(start, start + COVER_CHUNK).map((album) => [
      album.cover || "",
      Number(album.coverWidth) || 0,
      Number(album.coverHeight) || 0
    ]);
    const chunkJson = `${JSON.stringify(chunk)}\n`;
    coverBytes += Buffer.byteLength(chunkJson);
    await fs.writeFile(path.join(coverDir, `${String(start / COVER_CHUNK).padStart(3, "0")}.json`), chunkJson);
  }
  return {
    indexBytes: Buffer.byteLength(indexJson),
    coverBytes,
    coverChunks: Math.ceil(albums.length / COVER_CHUNK)
  };
}

async function writeAlbumsAndManifest(snapshotGalleries, removedIDs, coverSizes, analytics) {
  const views = analytics.albums;
  const baseAlbums = JSON.parse(await fs.readFile(path.join(rootDir, "data/albums.json"), "utf8"));
  const albums = new Map(baseAlbums.filter((album) => !removedIDs.has(album.id)).map((album) => [album.id, {
    ...album,
    cover: rewriteGitHubImageUrl(album.cover),
    ...coverSizes.get(album.id)
  }]));
  for (const gallery of snapshotGalleries) {
    albums.set(gallery.id, {
      id: gallery.id,
      title: gallery.title,
      count: gallery.count,
      cover: gallery.cover,
      ...coverSizes.get(gallery.id),
      href: gallery.href || `/album/${gallery.id}`,
      tags: normalizedTags(gallery.tags),
      ...(gallery.publishedAt ? { publishedAt: gallery.publishedAt } : {})
    });
  }
  const combined = [...albums.values()]
    .sort(comparePublishedAt)
    .map((album, order) => (views.has(album.id)
      ? { ...album, order, views: views.get(album.id) }
      : { ...album, order }));
  const baseManifest = JSON.parse(await fs.readFile(path.join(rootDir, "data/manifest.json"), "utf8"));
  const manifest = {
    ...baseManifest,
    builtAt: new Date().toISOString(),
    albumCount: combined.length,
    photoCount: combined.reduce((count, album) => count + album.count, 0),
    maxPhotosPerAlbum: combined.reduce((maximum, album) => Math.max(maximum, album.count), 0),
    snapshotAlbumCount: snapshotGalleries.length,
    tagCount: countUniqueSnapshotTags(snapshotGalleries),
    ...(analytics.visitors > 0 ? { visitors: analytics.visitors, pageviews: analytics.pageviews } : {})
  };
  await fs.writeFile(path.join(outDir, "data/albums.json"), `${JSON.stringify(combined)}\n`);
  await fs.writeFile(path.join(outDir, "data/manifest.json"), `${JSON.stringify(manifest)}\n`);
  await fs.writeFile(path.join(outDir, "data/sources.json"), `${JSON.stringify({
    version: 1,
    sources: externalDataSources
  })}\n`);
  const catalog = await writeCatalogIndex(combined);
  return { ...catalog, albums: combined };
}

function pagesIndex(html) {
  const config = `
    <script>
      window.__XRW_BASE_PATH = ${JSON.stringify(basePath)};
      window.__XRW_STATIC_DATA_BASE = ${JSON.stringify(`${basePath}/data`)};
      window.__XRW_JSON_FALLBACK_BASE = ${JSON.stringify(jsonFallbackBase)};
    </script>`;

  return html
    .replace('href="/favicon.svg?v=1"', `href="${basePath}/favicon.svg?v=1"`)
    .replace('href="/lib/lenis.css?v=1.3.26"', `href="${basePath}/lib/lenis.css?v=1.3.26"`)
    .replace('href="/lib/fancybox.css?v=20260821-1"', `href="${basePath}/lib/fancybox.css?v=20260821-1"`)
    .replace(/href="\/styles\.css\?v=([^"]+)"/, `href="${basePath}/styles.css?v=$1"`)
    .replace('src="/lib/lenis.min.js?v=1.3.26"', `src="${basePath}/lib/lenis.min.js?v=1.3.26"`)
    .replace('src="/lib/fancybox.umd.js?v=20260821-1"', `src="${basePath}/lib/fancybox.umd.js?v=20260821-1"`)
    .replace(/src="\/app\.js\?v=([^"]+)"/, `src="${basePath}/app.js?v=$1"`)
    .replace("  </head>", `${config}\n  </head>`);
}

async function main() {
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });

  await copyDir(path.join(rootDir, "public"), outDir);
  await fs.mkdir(path.join(outDir, "data"), { recursive: true });
  const { galleries: snapshotGalleries, removedIDs } = await loadSnapshotGalleries();
  const analytics = await loadAlbumViews();
  const shardStats = await writePhotoShards(snapshotGalleries, removedIDs);
  const catalogStats = await writeAlbumsAndManifest(snapshotGalleries, removedIDs, shardStats.coverSizes, analytics);

  const indexPath = path.join(outDir, "index.html");
  const html = await fs.readFile(indexPath, "utf8");
  const rendered = pagesIndex(html);
  await fs.writeFile(indexPath, rendered);
  await fs.writeFile(path.join(outDir, "404.html"), rendered);
  await fs.writeFile(path.join(outDir, ".nojekyll"), "");
  const pageStats = await writeAlbumPages(catalogStats.albums, rendered);
  const sitemapStats = await writeSitemap(catalogStats.albums);

  console.log(`Built GitHub Pages static site at ${path.relative(rootDir, outDir)}`);
  console.log(`Base path: ${basePath}`);
  console.log(`Album details: ${shardStats.albumDetailCount}`);
  console.log(`Photo detail shards: ${shardStats.shardCount}`);
  console.log(`Catalog index: ${(catalogStats.indexBytes / 1048576).toFixed(2)} MB`);
  console.log(`Cover chunks: ${catalogStats.coverChunks} (${(catalogStats.coverBytes / 1048576).toFixed(2)} MB)`);
  console.log(`Album pages: ${pageStats.pages} (${(pageStats.bytes / 1048576).toFixed(2)} MB)`);
  console.log(`Sitemap: ${sitemapStats.urls} urls (${(sitemapStats.bytes / 1048576).toFixed(2)} MB)`);
  console.log(`Snapshot albums: ${snapshotGalleries.length}`);
  console.log(`Removed albums: ${removedIDs.size}`);
  console.log(`Unique tags: ${countUniqueSnapshotTags(snapshotGalleries)}`);
  console.log(`GitHub image proxy: ${githubImageBase || "disabled"}`);
  console.log(`External data sources: ${externalDataSources.map((source) => source.id).join(", ") || "none"}`);
  console.log(`Albums with view counts: ${analytics.albums.size}`);
  console.log(`Site visitors: ${analytics.visitors}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
