// Browser-side Supabase client for the public site.
// Uses ONLY the public publishable key (same one certify.html uses). All privileged work
// (pricing, Stripe, marking orders paid) happens server-side in Netlify Functions / Postgres.
(function () {
  const SUPABASE_URL = "https://euocsmkbnycmvfatjybl.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_JvbVSqpxnpiuxuNSockIpA_K5QIuaPN";

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  async function startCheckout(orderId) {
    const { data } = await sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    if (!token) throw Object.assign(new Error("Please sign in again."), { code: "UNAUTHENTICATED" });
    let res;
    try {
      res = await fetch("https://rental-compliance-payment-api.onrender.com/api/create-checkout", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ order_id: orderId }),
      });
    } catch (e) {
      throw Object.assign(new Error("Network error — please check your connection and try again."), { code: "NETWORK" });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.url) {
      throw Object.assign(new Error(body.error || "Could not start secure checkout."), { code: body.code || "CHECKOUT_FAILED", status: res.status });
    }
    // Only redirect to Stripe-hosted checkout.
    const u = new URL(body.url);
    if (u.protocol !== "https:" || !/(^|\.)stripe\.com$/.test(u.hostname)) {
      throw Object.assign(new Error("Unexpected checkout address."), { code: "CHECKOUT_FAILED" });
    }
    window.location.href = body.url;
  }

  function money(cents) {
    return "$" + (Number(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  window.RC = { sb, startCheckout, money, escapeHtml };
})();
