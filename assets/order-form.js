// Inspection order form: account -> server-validated order (Supabase RPC) -> Stripe Checkout.
// Price is NOT sent from the browser; the database sets it from the selected package.
(function () {
  const { sb, startCheckout } = window.RC;
  const DRAFT_KEY = "rc_order_draft_v1";
  const EXPECTED_PRICES = { single_unit: 17500, duplex: 29500, triplex: 42500 };
  let pricingReady = false;
  const $ = (id) => document.getElementById(id);
  const FIELDS = ["landlordName", "landlordEmail", "landlordPhone", "propAddress", "propCity", "propZip",
                  "preferredStart", "tenantName", "tenantPhone", "inspectionPurpose", "pkgSelect", "accessNotes"];

  function notice(msg, kind, html) {
    const el = $("orderNotice");
    el.className = "notice show" + (kind ? " " + kind : "");
    if (html) el.innerHTML = msg; else el.textContent = msg;
  }
  function busy(on, label) {
    const b = $("orderSubmitBtn");
    b.disabled = on;
    b.textContent = on ? (label || "Working…") : "I Agree & Continue to Secure Checkout →";
  }
  function saveDraft() {
    const d = {};
    FIELDS.forEach((f) => (d[f] = $(f).value));
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch (e) {}
  }
  function restoreDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
      if (!d) return false;
      FIELDS.forEach((f) => { if (d[f] != null && $(f)) $(f).value = d[f]; });
      return true;
    } catch (e) { return false; }
  }
  function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch (e) {} }

  function acctMode() {
    const r = document.querySelector('input[name="acctMode"]:checked');
    return r ? r.value : "new";
  }

  async function renderAccount() {
    const { data } = await sb.auth.getSession();
    const user = data && data.session && data.session.user;
    $("acctSignedOut").style.display = user ? "none" : "";
    $("acctSignedIn").style.display = user ? "" : "none";
    if (user) {
      $("acctEmail").textContent = user.email || "";
      if (!$("landlordEmail").value) $("landlordEmail").value = user.email || "";
    }
    return user;
  }

  async function ensureSession() {
    const { data } = await sb.auth.getSession();
    if (data && data.session) return data.session;

    const email = $("landlordEmail").value.trim().toLowerCase();
    const password = $("acctPassword").value;
    if (password.length < 8) throw new Error("Please enter a password of at least 8 characters.");

    if (acctMode() === "existing") {
      const { data: d, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw new Error(error.message === "Invalid login credentials"
        ? "That email and password don't match an account. Choose “I'm new” to create one."
        : error.message);
      return d.session;
    }

    if (password !== $("acctPassword2").value) throw new Error("Passwords do not match.");
    const { data: d, error } = await sb.auth.signUp({
      email, password,
      options: {
        data: { full_name: $("landlordName").value.trim() },
        emailRedirectTo: window.location.origin + "/index.html#order",
      },
    });
    if (error) throw new Error(error.message);
    if (d.user && Array.isArray(d.user.identities) && d.user.identities.length === 0) {
      throw new Error("An account already exists for this email. Choose “I already have an account” and sign in.");
    }
    if (!d.session) {
      saveDraft();
      const err = new Error("CONFIRM_EMAIL");
      err.code = "CONFIRM_EMAIL";
      throw err;
    }
    return d.session;
  }

  window.handleOrderSubmit = async function (e) {
    e.preventDefault();
    if (!pricingReady) return notice("Checkout is paused until live package prices are verified. Please call or text 530-250-9904.", "error");
    if (!$("agreeTerms").checked) return notice("Please accept the Service Agreement to continue.", "error");
    const zip = $("propZip").value.trim();
    if (zip && !/^9[0-6]\d{3}(-\d{4})?$/.test(zip)) return notice("Please enter a valid California ZIP code.", "error");
    const start = $("preferredStart").value;
    if (start && new Date(start).getTime() < Date.now() + 24 * 3600 * 1000) {
      return notice("Preferred inspection time must be at least 24 hours from now (CA Civil Code § 1954 notice).", "error");
    }

    busy(true, "Securing your account…");
    let orderId = null;
    try {
      await ensureSession();
      await renderAccount();

      busy(true, "Saving your order…");
      const { data, error } = await sb.rpc("customer_create_order", {
        p: {
          landlord_name: $("landlordName").value.trim(),
          landlord_email: $("landlordEmail").value.trim(),
          landlord_phone: $("landlordPhone").value.trim(),
          street_address: $("propAddress").value.trim(),
          city: $("propCity").value.trim(),
          zip_code: zip,
          start_local: start || "",
          tenant_name: $("tenantName").value.trim(),
          tenant_phone: $("tenantPhone").value.trim(),
          package_code: $("pkgSelect").value,
          access_instructions: ["Inspection purpose: " + $("inspectionPurpose").selectedOptions[0].text, $("accessNotes").value.trim()].filter(Boolean).join("\n"),
          agreement_accepted: true,
          agreement_version: "v1.0",
        },
      });
      if (error) throw new Error(error.message);
      orderId = data && data.order_id;
      if (!orderId) throw new Error("Your order could not be saved. Please try again.");
      clearDraft();

      busy(true, "Opening secure checkout…");
      await startCheckout(orderId);
    } catch (err) {
      busy(false);
      if (err.code === "CONFIRM_EMAIL") {
        return notice("Almost there — we emailed a confirmation link to " + $("landlordEmail").value.trim() +
          ". Click it to verify your account, then return here; your order details are saved and you can continue to checkout.", "warn");
      }
      if (orderId) {
        const link = '<a href="orders.html">My Orders</a>';
        const msg = err.code === "PAYMENTS_NOT_CONFIGURED"
          ? "Your order was saved but online payment is not available yet. It remains <strong>unpaid</strong> and will not be dispatched until payment is received. You can pay from " + link + " once checkout is enabled."
          : "Your order was saved as <strong>unpaid</strong>, but checkout could not open: " + window.RC.escapeHtml(err.message) + " You can retry payment from " + link + ".";
        return notice(msg, "warn", true);
      }
      notice(err.message || "Something went wrong. Please try again.", "error");
    }
  };

  document.addEventListener("DOMContentLoaded", async () => {
    document.querySelectorAll('input[name="acctMode"]').forEach((r) =>
      r.addEventListener("change", () => {
        const isNew = acctMode() === "new";
        $("acctConfirmWrap").style.display = isNew ? "" : "none";
        $("acctPassword").autocomplete = isNew ? "new-password" : "current-password";
      }));
    $("signOutLink").addEventListener("click", async (ev) => {
      ev.preventDefault();
      await sb.auth.signOut();
      renderAccount();
    });
    const restored = restoreDraft();
    const user = await renderAccount();
    if (restored && user) {
      notice("Your email is confirmed and your order details were restored. Review them, accept the agreement, and continue to checkout.");
    }
    // Verify database prices before allowing checkout; the server remains the source of charged amounts.
    try {
      const { data, error } = await sb.from("inspection_packages")
        .select("code,label,price_cents").eq("active", true).order("sort_order");
      const expectedCodes = Object.keys(EXPECTED_PRICES);
      const byCode = new Map((data || []).map((p) => [p.code, p]));
      const valid = !error && expectedCodes.every((code) =>
        byCode.has(code) && Number(byCode.get(code).price_cents) === EXPECTED_PRICES[code]);
      if (!valid) {
        pricingReady = false;
        $("orderSubmitBtn").disabled = true;
        notice("Online checkout is paused until live package prices are confirmed as $175 Single-Unit, $295 Duplex, and $425 Triplex. Please call or text 530-250-9904.", "warn");
      } else {
        const sel = $("pkgSelect"), current = sel.value;
        const names = { single_unit: "Single-Unit", duplex: "Duplex (2 Units)", triplex: "Triplex (3 Units)" };
        sel.innerHTML = "";
        expectedCodes.forEach((code) => {
          const o = document.createElement("option");
          o.value = code;
          o.textContent = names[code] + " — " + window.RC.money(EXPECTED_PRICES[code]);
          sel.appendChild(o);
        });
        if ([...sel.options].some((o) => o.value === current)) sel.value = current;
        pricingReady = true;
        $("orderSubmitBtn").disabled = false;
      }
    } catch (e) {
      pricingReady = false;
      $("orderSubmitBtn").disabled = true;
      notice("We could not verify current package prices, so checkout is paused. Please call or text 530-250-9904.", "warn");
    }
  });
  sb.auth.onAuthStateChange(() => renderAccount());
})();
