/**
 * Move every dish image off Supabase Storage and onto Cloudflare R2.
 *
 * For each dish:
 *   1. download the original (Supabase public URL, falling back to an authenticated download)
 *   2. convert to WebP (max 1536px wide) and upload to R2 as dishes/<md5>.webp
 *   3. rebuild the 12 tiles from it and upload them to R2 (tiles/<id>/...)
 *   4. record the new URL
 *
 * Then it writes migration/update-image-urls.sql, which you paste into the Supabase
 * SQL editor (works even while the API is restricted). With --apply-db it updates the
 * dishes table through the API instead.
 *
 * Resumable: progress is kept in migration/r2-progress.json. Safe to re-run.
 *
 * Usage:
 *   pnpm tsx scripts/migrate-storage-to-r2.ts                 # dishes read via API
 *   pnpm tsx scripts/migrate-storage-to-r2.ts --csv dishes.csv  # dishes from a CSV export (id,image_url)
 *   pnpm tsx scripts/migrate-storage-to-r2.ts --apply-db      # also update image_url via API
 *   pnpm tsx scripts/migrate-storage-to-r2.ts --dry-run       # download+convert only, report sizes
 */
import { config } from "dotenv";
config({ path: ".env.local" });
config({ path: ".env" });

import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { r2Put, tileKey } from "../src/lib/r2";
import { buildTiles } from "../src/lib/tiles";

type Dish = { id: number; image_url: string | null };
type Progress = Record<string, { url: string; bytesBefore: number; bytesAfter: number }>;

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const APPLY_DB = args.includes("--apply-db");
const csvIdx = args.indexOf("--csv");
const CSV_PATH = csvIdx >= 0 ? args[csvIdx + 1] : null;
const CONCURRENCY = 4;

const OUT_DIR = path.resolve("migration");
const PROGRESS_FILE = path.join(OUT_DIR, "r2-progress.json");
const SQL_FILE = path.join(OUT_DIR, "update-image-urls.sql");

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, serviceKey);

function loadProgress(): Progress {
  try {
    return JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function saveProgress(p: Progress) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(p, null, 2));
}

function parseCsv(file: string): Dish[] {
  const lines = fs.readFileSync(file, "utf-8").trim().split(/\r?\n/);
  const header = lines[0].split(",").map((h) => h.trim().replace(/"/g, ""));
  const idCol = header.indexOf("id");
  const urlCol = header.indexOf("image_url");
  if (idCol < 0 || urlCol < 0) throw new Error("CSV needs id and image_url columns");
  return lines.slice(1).map((line) => {
    const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
    return { id: Number(cols[idCol]), image_url: cols[urlCol] || null };
  });
}

async function loadDishes(): Promise<Dish[]> {
  if (CSV_PATH) return parseCsv(CSV_PATH);
  const { data, error } = await supabase
    .from("dishes")
    .select("id, image_url")
    .order("id");
  if (error) {
    throw new Error(
      `Could not read dishes via the API (${error.message}). ` +
        `Export them from the SQL editor with: select id, image_url from dishes order by id; ` +
        `then re-run with --csv <file>.`
    );
  }
  return data as Dish[];
}

/** Supabase public URL → { bucket, path } */
function parseStorageUrl(url: string): { bucket: string; objectPath: string } | null {
  const m = url.match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/([^?]+)/);
  return m ? { bucket: m[1], objectPath: decodeURIComponent(m[2]) } : null;
}

async function downloadOriginal(url: string): Promise<Buffer> {
  // Relative paths (e.g. /images/dishes/2.png) are static files in the repo's public/ folder
  if (url.startsWith("/")) {
    return fs.readFileSync(path.resolve("public", "." + url));
  }
  const res = await fetch(url);
  if (res.ok) return Buffer.from(await res.arrayBuffer());

  // Fallback: authenticated download through the storage API
  const parsed = parseStorageUrl(url);
  if (parsed) {
    const { data, error } = await supabase.storage
      .from(parsed.bucket)
      .download(parsed.objectPath);
    if (!error && data) return Buffer.from(await data.arrayBuffer());
    throw new Error(`HTTP ${res.status}; storage API: ${error?.message}`);
  }
  throw new Error(`HTTP ${res.status}`);
}

async function migrateDish(dish: Dish): Promise<{ url: string; bytesBefore: number; bytesAfter: number }> {
  const original = await downloadOriginal(dish.image_url!);

  const webp = await sharp(original)
    .resize({ width: 1536, withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();

  // Build tiles from the original, not the WebP, so they are not compressed twice
  const tiles = await buildTiles(original);
  const tileBytes = tiles.reduce((n, t) => n + t.regular.length + t.blurred.length, 0);

  // Static repo images keep their path; only their tiles move to R2
  const isStatic = dish.image_url!.startsWith("/");
  const key = `dishes/${crypto.createHash("md5").update(webp).digest("hex")}.webp`;
  let url = isStatic ? dish.image_url! : key;

  if (!DRY_RUN) {
    if (!isStatic) url = await r2Put(key, webp, "image/webp");
    for (const t of tiles) {
      await r2Put(tileKey(dish.id, t.index, false), t.regular, "image/jpeg");
      await r2Put(tileKey(dish.id, t.index, true), t.blurred, "image/jpeg");
    }
  }

  return { url, bytesBefore: original.length, bytesAfter: webp.length + tileBytes };
}

function sqlEscape(s: string) {
  return s.replace(/'/g, "''");
}

async function main() {
  const dishes = (await loadDishes()).filter((d) => d.image_url);
  const progress = loadProgress();
  const r2Base = (process.env.NEXT_PUBLIC_R2_PUBLIC_URL || "").replace(/\/+$/, "");

  const todo = dishes.filter(
    (d) => !progress[d.id] && !(r2Base && d.image_url!.startsWith(r2Base))
  );
  console.log(`📦 ${dishes.length} dishes with images, ${todo.length} to migrate${DRY_RUN ? " (dry run)" : ""}`);

  const failures: { id: number; error: string }[] = [];
  let done = 0;

  const queue = [...todo];
  async function worker() {
    while (queue.length) {
      const dish = queue.shift()!;
      try {
        const result = await migrateDish(dish);
        if (!DRY_RUN) {
          progress[dish.id] = result;
          saveProgress(progress);
        } else {
          progress[dish.id] = result;
        }
        done++;
        console.log(
          `✅ [${done}/${todo.length}] dish ${dish.id}: ${Math.round(result.bytesBefore / 1024)} KB → ${Math.round(result.bytesAfter / 1024)} KB (incl. tiles)`
        );
      } catch (e: any) {
        failures.push({ id: dish.id, error: e.message });
        console.error(`❌ dish ${dish.id}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const entries = Object.entries(progress);
  const totalAfter = entries.reduce((n, [, v]) => n + v.bytesAfter, 0);
  console.log(`\n📊 R2 total for migrated dishes: ${(totalAfter / 1024 / 1024).toFixed(1)} MB`);

  if (DRY_RUN) {
    if (failures.length) console.log(`⚠️  ${failures.length} downloads failed (first: ${failures[0].error})`);
    return;
  }

  // SQL for the Supabase SQL editor
  const sql = [
    "begin;",
    ...entries.filter(([, v]) => /^https?:/.test(v.url)).map(
      ([id, v]) => `update dishes set image_url = '${sqlEscape(v.url)}' where id = ${Number(id)};`
    ),
    "commit;",
    "",
  ].join("\n");
  fs.writeFileSync(SQL_FILE, sql);
  console.log(`📝 Wrote ${entries.length} updates to ${SQL_FILE}`);

  if (APPLY_DB) {
    let ok = 0;
    for (const [id, v] of entries) {
      const { error } = await supabase.from("dishes").update({ image_url: v.url }).eq("id", Number(id));
      if (error) {
        console.error(`❌ DB update failed for ${id}: ${error.message} — use the SQL file instead`);
        break;
      }
      ok++;
    }
    console.log(`🗄️  Updated ${ok}/${entries.length} rows via API`);
  }

  if (failures.length) {
    fs.writeFileSync(path.join(OUT_DIR, "failures.json"), JSON.stringify(failures, null, 2));
    console.error(`\n⚠️  ${failures.length} dishes failed — see migration/failures.json. Re-run to retry.`);
    process.exit(1);
  }
  console.log("\n🎉 All images are on R2. Next: run the SQL, then empty the Supabase buckets.");
}

main().catch((e) => {
  console.error("💥", e.message || e);
  process.exit(1);
});
