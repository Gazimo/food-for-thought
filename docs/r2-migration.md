# Moving dish images from Supabase Storage to Cloudflare R2

Supabase free tier caps storage at 1 GB; dish PNGs + tiles hit 1.18 GB and the org got restricted.
After this change Supabase only holds the database. Images and tiles live in R2 (free: 10 GB, no egress fees).

## 1. Cloudflare R2 (5 min)
1. Cloudflare dashboard → **R2 Object Storage** → enable (free plan; card required on file, no charge under the free limits).
2. **Create bucket** → name `f4t-images`.
3. Bucket → **Settings → Public access** → enable the **r2.dev subdomain** (or connect a custom domain like `img.f4t.xyz`). Copy the public URL.
4. R2 → **Manage API tokens → Create API token** → *Object Read & Write*, scoped to `f4t-images`. Copy Access Key ID, Secret, and your Account ID.

## 2. Env vars
Add to `.env.local`, Vercel (all environments), and GitHub Actions secrets:

```
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=f4t-images
NEXT_PUBLIC_R2_PUBLIC_URL=https://pub-xxxx.r2.dev
```

## 3. Migrate existing images
```
pnpm install
pnpm migrate-to-r2 --dry-run       # checks Supabase downloads still work, shows sizes
pnpm migrate-to-r2                 # uploads WebP originals + rebuilt tiles to R2
```
If reading `dishes` through the API fails (402), export from the SQL editor:
`select id, image_url from dishes order by id;` → download CSV → `pnpm migrate-to-r2 --csv dishes.csv`.

The script is resumable; re-run it until it reports no failures.

## 4. Point the DB at R2
Paste `migration/update-image-urls.sql` into the Supabase **SQL editor** and run it.

## 5. Free the Supabase storage
Storage → `dish-images-v2` → **Empty bucket**; same for `dish-tiles` (and any old buckets).

## 6. Deploy and unblock
- Deploy this branch to Vercel.
- Open a Supabase support ticket: storage is now near 0 GB, images moved off-platform, please lift the restriction on org `vcowlcrddorqchthovft`.
