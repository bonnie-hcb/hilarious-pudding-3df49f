// "My Orders": lists the signed-in landlord's orders and payment status straight from the database.
// The Stripe redirect (?checkout=success) is NEVER treated as proof of payment — we wait for the
// verified webhook to update the order and poll the database for that change.
(function () {
  const { sb, startCheckout, money, escapeHtml } = window.RC;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  const focusOrder = params.get("order");
  const checkoutState = params.get("checkout");

  function notice(html, kind) {
    const el = $("pageNotice");
    el.className = "notice show" + (kind ? " " + kind : "");
    el.innerHTML = html;
  }

  const PAY_LABEL = {
    paid: ["Paid", "b-paid"], waived: ["Waived", "b-paid"], unpaid: ["Unpaid", "b-unpaid"],
    failed: ["Payment failed", "b-unpaid"], pending: ["Payment processing", "b-pending"],
    needs_review: ["Payment under review", "b-pending"], refunded: ["Refunded", "b-other"],
  };
  const STATUS_LABEL = {
    submitted: "Awaiting payment / dispatch", dispatching: "Finding an inspector", assigned: "Inspector assigned",
    accepted: "Inspector assigned", scheduled: "Scheduled", in_progress: "Inspection in progress",
    report_pending: "Report in QA review", completed: "Completed", cancelled: "Cancelled",
  };

  async function loadOrders() {
    const { data, error } = await sb.rpc("customer_list_orders");
    if (error) throw new Error(error.message);
    return data || [];
  }

  function render(orders) {
    const list = $("ordersList");
    if (!orders.length) {
      list.innerHTML = '<p class="meta">You have no orders yet. <a href="index.html#order">Order an inspection</a>.</p>';
      return;
    }
    list.innerHTML = orders.map((o) => {
      const [pl, pc] = PAY_LABEL[o.payment_status] || [o.payment_status, "b-other"];
      const canPay = ["unpaid", "failed"].includes(o.payment_status) && o.status !== "cancelled" && o.price_cents > 0;
      const appt = o.appointment_start || o.preferred_start;
      const receipt = o.receipt_url && /^https:\/\/[^/]*stripe\.com\//.test(o.receipt_url)
        ? ' · <a href="' + escapeHtml(o.receipt_url) + '" target="_blank" rel="noopener">Receipt</a>' : "";
      return '<div class="order-row" id="o-' + escapeHtml(o.order_id) + '">' +
        '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start;">' +
          '<div><h4>' + escapeHtml(o.street_address) + ', ' + escapeHtml(o.city) + (o.zip_code ? " " + escapeHtml(o.zip_code) : "") + '</h4>' +
          '<div class="meta">' + escapeHtml(o.package_label || o.package_code || "Inspection") + ' · ' + money(o.price_cents) +
          ' · Ordered ' + new Date(o.created_at).toLocaleDateString() + '</div>' +
          '<div class="meta">Status: ' + escapeHtml(STATUS_LABEL[o.status] || o.status) +
          (appt ? ' · ' + (o.appointment_start ? "Appointment " : "Preferred ") + new Date(appt).toLocaleString() : "") +
          (o.paid_at ? ' · Paid ' + new Date(o.paid_at).toLocaleDateString() : "") + receipt + '</div></div>' +
          '<div style="text-align:right;"><span class="badge ' + pc + '">' + escapeHtml(pl) + '</span>' +
          (canPay ? '<div style="margin-top:10px;"><button class="btn" data-pay="' + escapeHtml(o.order_id) + '">Pay ' + money(o.price_cents) + ' Securely →</button></div>' : "") +
          '</div></div>' +
          (o.payment_status !== "paid" && o.payment_status !== "waived" && o.status === "submitted"
            ? '<div class="meta" style="margin-top:8px;">This order will be dispatched to an inspector once payment is confirmed.</div>' : "") +
        '</div>';
    }).join("");
    list.querySelectorAll("[data-pay]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true; b.textContent = "Opening checkout…";
      try { await startCheckout(b.getAttribute("data-pay")); }
      catch (e) {
        b.disabled = false; b.textContent = "Retry Payment →";
        notice(escapeHtml(e.code === "PAYMENTS_NOT_CONFIGURED"
          ? "Online payment is not available yet. Your order remains unpaid and will not be dispatched until payment is received."
          : e.message), "error");
      }
    }));
  }

  async function confirmPayment() {
    notice("Confirming your payment with Stripe… this usually takes a few seconds.", "warn");
    for (let i = 0; i < 20; i++) {
      const orders = await loadOrders();
      render(orders);
      const o = orders.find((x) => x.order_id === focusOrder);
      if (o && (o.payment_status === "paid" || o.payment_status === "waived")) {
        return notice("Payment confirmed — thank you! Your inspection order is now being dispatched to a certified inspector.");
      }
      if (o && o.payment_status === "pending") {
        return notice("Your bank payment is processing. We'll dispatch your order as soon as Stripe confirms it.", "warn");
      }
      if (o && o.payment_status === "needs_review") {
        return notice("We received a payment that needs a quick review by our team. We'll contact you shortly.", "warn");
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    notice("We haven't received payment confirmation from Stripe yet. If you completed checkout, refresh this page in a minute — you will not be charged twice.", "warn");
  }

  async function show() {
    const { data } = await sb.auth.getSession();
    const user = data && data.session && data.session.user;
    $("signInForm").style.display = user ? "none" : "";
    $("ordersWrap").style.display = user ? "" : "none";
    if (!user) return;
    $("whoami").textContent = user.email || "";
    try {
      if (checkoutState === "success" && focusOrder) return await confirmPayment();
      if (checkoutState === "cancelled") {
        notice("Checkout was cancelled. Your order is saved as <strong>unpaid</strong> and will not be dispatched until payment is completed.", "warn");
      }
      render(await loadOrders());
    } catch (e) {
      notice(escapeHtml(e.message || "Could not load your orders."), "error");
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("signInForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const { error } = await sb.auth.signInWithPassword({ email: $("siEmail").value.trim(), password: $("siPassword").value });
      if (error) return notice(escapeHtml(error.message), "error");
      show();
    });
    $("forgotLink").addEventListener("click", async (e) => {
      e.preventDefault();
      const email = $("siEmail").value.trim();
      if (!email) return notice("Enter your email above first, then click “Forgot password?”.", "error");
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + "/orders.html" });
      notice(error ? escapeHtml(error.message) : "If an account exists for that email, a password reset link is on its way.", error ? "error" : "");
    });
    $("signOut").addEventListener("click", async (e) => { e.preventDefault(); await sb.auth.signOut(); show(); });
    show();
  });

  sb.auth.onAuthStateChange(async (event) => {
    if (event === "PASSWORD_RECOVERY") {
      const pw = window.prompt("Enter a new password (at least 8 characters):");
      if (pw && pw.length >= 8) {
        const { error } = await sb.auth.updateUser({ password: pw });
        notice(error ? escapeHtml(error.message) : "Your password was updated.", error ? "error" : "");
      }
      show();
    }
  });
})();
