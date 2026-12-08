# Rental Compliance Inc. — platform setup

This repository is a static HTML site hosted by Netlify. The existing public website is being preserved while the platform is added in stages.

## Platform plan
- One website and one Supabase Auth login.
- Landlord accounts: public self-registration.
- Inspector accounts: created/invited by an administrator only.
- Administrator accounts: assigned manually by the project owner; never selectable on a public signup form.
- Role-specific dashboards and row-level database access.
- Inspection appointments are 30 minutes and use Pacific Time in the interface.
- Inspector coverage is matched by California city (and ZIP where available).
- Photos are stored in a private storage bucket; SMS dispatch credentials belong in server-side Supabase secrets, never in browser code.

## Database foundation
1. Open the Supabase project dashboard.
2. Open **SQL Editor** and create a new query.
3. Paste and run `supabase/migrations/20261208_platform_foundation.sql`.
4. Register the owner/admin account through the future signup screen.
5. Replace the sample email in the final commented SQL statement in the migration and run that statement to promote the owner account to admin.

Do not put a Supabase service-role key or SMS provider secret in Netlify's public frontend variables or in source code. The browser may use only the Supabase project URL and publishable/anon key. Server-side functions will hold privileged credentials.

## Not yet connected
The migration is a database foundation, not a completed live system. The website login, dashboards, private photo bucket policies, email/SMS dispatch function, and calendar interface still need to be connected and tested against the actual Supabase project before enabling production use.
