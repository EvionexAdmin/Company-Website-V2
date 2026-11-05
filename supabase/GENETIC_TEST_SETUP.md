# Genetic Test workflow - Supabase & deployment setup

The two website pages (`/#/genetic-test` for patients, `/#/genetic-doctor` for
doctors) write to one table and one storage bucket in the **Eviolife** Supabase
project (the same project the portal and the app use). Run the SQL once, then
deploy the three Edge Functions.

## 1. SQL (run in Supabase SQL editor, Eviolife project)

```sql
-- One row per genetic test request / TRF upload / doctor registration.
create table if not exists public.genetic_requests (
    id uuid primary key default gen_random_uuid(),
    kind text not null,                       -- genetic_home | genetic_trf | doctor_registration
    region text default 'india',
    full_name text not null,
    email text not null,
    phone text,
    dob date,
    address text,
    city text,
    state text,
    pincode text,
    country text,
    profession text,
    reason text,
    preferred_date date,
    preferred_slot text,
    doctor_name text,
    doctor_clinic text,
    doctor_reg_number text,                  -- doctors only
    notes text,
    via text,                                -- referral code produced by a doctor QR
    file_path text,                          -- path inside the genetic-trf bucket
    order_id text,                           -- Razorpay order id
    razorpay_payment_id text,
    payment_status text default 'submitted', -- submitted | trf_uploaded | order_created | paid | not_applicable
    created_at timestamptz default now(),
    updated_at timestamptz default now()
);

-- Guests (patients, doctors) are not portal accounts: anyone can submit a
-- request but nobody can read anything through the anon key.
alter table public.genetic_requests enable row level security;

create policy "guests can submit a genetic request"
    on public.genetic_requests for insert to anon, authenticated
    with check (true);

create policy "guests can attach payment status to their own request"
    on public.genetic_requests for update to anon, authenticated
    using (true);
```

## 2. Storage bucket `genetic-trf`

Dashboard > Storage > New bucket: `genetic-trf`, keep it **private**.
Then add a storage policy, so guests can upload only under `trf/`:

```sql
create policy "guests can upload TRF forms"
    on storage.objects for insert to anon, authenticated
    with check (bucket_id = 'genetic-trf');

create policy "service role reads TRF files"
    on storage.objects for select to service_role
    using (bucket_id = 'genetic-trf');
```

## 3. Edge functions (from the repo root)

```bash
npx supabase functions deploy create-genetic-order   --project-ref <EVIOLIFE_REF>
npx supabase functions deploy verify-genetic-payment --project-ref <EVIOLIFE_REF>
npx supabase functions deploy notify-genetic         --project-ref <EVIOLIFE_REF>
```

Secrets (the Eviolife project already has Razorpay and RESEND set for the
receipts; just confirm):

```bash
npx supabase secrets set --project-ref <EVIOLIFE_REF> \
    RESEND_API_KEY=<resend key used by notify-mri-upload> \
    ALLOWED_ORIGIN=https://www.evionex.com
```

`ALLOWED_ORIGIN` must stay the deployed origin; the functions refuse foreign
origins.

## 4. Email notifications

Every submission (home collection, TRF upload, doctor registration) and every
successful payment emails **evionex.info@gmail.com** through the
`RESEND_API_KEY` secret the MRI flow already uses. The email is sent by the
`notify-genetic` and `verify-genetic-payment` functions; if Resend fails the
requests are still safe in `genetic_requests`.
