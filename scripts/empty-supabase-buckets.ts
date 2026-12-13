/**
 * Empty the old Supabase Storage buckets after the move to R2.
 * Refuses to run if any dish still references Supabase Storage.
 */
import { config } from "dotenv";
config({ path: ".env.local" });
config({ path: ".env" });
import { createClient } from "@supabase/supabase-js";

const BUCKETS = ["dish-images-v2", "dish-tiles"];
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

async function main() {
  const { data, error } = await supabase
    .from("dishes")
    .select("id, image_url")
    .like("image_url", "%supabase.co/storage%");
  if (error) throw new Error(`Could not check dishes: ${error.message}`);
  if (data && data.length > 0) {
    throw new Error(
      `${data.length} dishes still point to Supabase Storage (e.g. id ${data[0].id}). Aborting.`
    );
  }
  console.log("✅ No dishes reference Supabase Storage");

  for (const bucket of BUCKETS) {
    const { error: e } = await supabase.storage.emptyBucket(bucket);
    if (e) throw new Error(`Failed to empty ${bucket}: ${e.message}`);
    console.log(`🗑️  Emptied ${bucket}`);
  }
}

main().catch((e) => {
  console.error("💥", e.message || e);
  process.exit(1);
});
