(() => {
  "use strict";
  const sb = window.RC && window.RC.sb;
  const $ = (id) => document.getElementById(id);
  const state = { user:null, orders:[], view:"orders" };
  const money = (c) => "$"+(Number(c||0)/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
  const esc = (v) => String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function say(msg,kind=""){ $("notice").textContent=msg; $("notice").className="message "+kind; }
  function setLoginMessage(msg,kind=""){ $("loginMessage").textContent=msg; $("loginMessage").className="message "+kind; }
  async function verifyAdmin(){
    const {data:{user},error}=await sb.auth.getUser(); if(error||!user) return false;
    const {data,error:roleError}=await sb.rpc("is_admin");
    if(roleError) throw roleError;
    if(data!==true) return false;
    state.user=user; return true;
  }
  async function showSession(){
    $("loginPanel").hidden=true; $("cockpit").hidden=false;
    $("sessionArea").innerHTML='<span>'+esc(state.user.email)+'</span> <button id="signOutBtn" class="secondary">Sign out</button>';
    $("signOutBtn").addEventListener("click",async()=>{await sb.auth.signOut();location.reload();});
    $("welcomeTitle").textContent="Welcome, "+(state.user.email||"Administrator");
    $("roleLabel").textContent="Administrator access · Financial and personnel controls";
    await loadOrders(); render();
  }
  async function loadOrders(){
    say("Loading authorized order records…");
    const {data,error}=await sb.rpc("admin_list_orders");
    if(error) throw error;
    const rows=Array.isArray(data)?data:[];
    const ids=rows.map(o=>o.order_id||o.id).filter(Boolean);
    let details=[];
    if(ids.length){const r=await sb.from("inspection_orders").select("id,payment_status,price_cents,currency,order_source,created_at,preferred_start").in("id",ids);if(r.error)throw r.error;details=r.data||[];}
    const map=new Map(details.map(x=>[x.id,x]));
    state.orders=rows.map(o=>({...o,...(map.get(o.order_id||o.id)||{})}));
    say("Order records refreshed.","good");
  }
  function metric(label,value){return '<div class="metric"><span>'+esc(label)+'</span><strong>'+esc(value)+'</strong></div>';}
  function render(){
    document.querySelectorAll("#mainNav button").forEach(b=>b.classList.toggle("active",b.dataset.view===state.view));
    const host=$("view");
    if(state.view==="orders"||state.view==="payments"){
      const rows=state.view==="payments"?state.orders.filter(o=>o.payment_status!=="paid"):state.orders;
      const paid=state.orders.filter(o=>o.payment_status==="paid").length;
      const due=state.orders.filter(o=>o.payment_status!=="paid").reduce((n,o)=>n+Number(o.price_cents||0),0);
      host.innerHTML='<div class="metrics">'+metric("Total orders",state.orders.length)+metric("Paid orders",paid)+metric("Unpaid / pending",state.orders.length-paid)+metric("Listed unpaid value",money(due))+'</div><div class="section-head"><h2>'+(state.view==="payments"?"Payments Due":"Orders & Dispatch")+'</h2><span class="muted">'+rows.length+' records</span></div><div class="toolbar"><input id="orderSearch" type="search" placeholder="Search order, agent, ZIP, city, address…"><span class="muted">Live records from the inspection system</span></div><div class="table-wrap"><table><thead><tr><th>Order</th><th>Property</th><th>Package</th><th>Appointment</th><th>Payment</th><th>Assigned agent</th></tr></thead><tbody id="orderRows"></tbody></table></div>';
      const draw=(q="")=>{const filtered=rows.filter(o=>[o.order_number,o.street_address,o.city,o.zip_code,o.inspector_name,o.landlord_name,o.order_id].join(" ").toLowerCase().includes(q));$("orderRows").innerHTML=filtered.length?filtered.map(o=>'<tr><td><strong>'+esc(o.order_number||o.order_id||"—")+'</strong></td><td>'+esc([o.street_address,o.city,o.state,o.zip_code].filter(Boolean).join(", ")||"—")+'</td><td>'+esc(o.package_label||o.package_code||o.inspection_type||"—")+'</td><td>'+esc(o.starts_at||o.preferred_start||"Schedule later")+'</td><td><span class="pill '+(o.payment_status==="paid"?"paid":"pending")+'">'+esc(o.payment_status||"unknown")+'</span><br>'+money(o.price_cents)+'</td><td>'+esc(o.inspector_name||"Unassigned")+'</td></tr>').join(""):'<tr><td colspan="6" class="empty">No matching orders.</td></tr>';};
      draw();$("orderSearch").addEventListener("input",e=>draw(e.target.value.toLowerCase()));return;
    }
    const titles={bookkeeper:"Bookkeeper (CY)",audit:"Audit Log",activity:"User Activity"};
    host.innerHTML='<div class="section-head"><h2>'+titles[state.view]+'</h2></div><div class="callout"><strong>Protected accounting module</strong><p>This section will be connected to the verified payment ledger, daily close records, and administrator activity history. It will not display invented or estimated accounting entries.</p><p>Payment entry and reconciliation controls will be enabled only after their database permissions and audit records are verified.</p></div>';
  }
  $("loginForm").addEventListener("submit",async e=>{e.preventDefault();const btn=e.submitter;btn.disabled=true;setLoginMessage("Signing in…");try{const {error}=await sb.auth.signInWithPassword({email:$("email").value.trim(),password:$("password").value});if(error)throw error;if(!await verifyAdmin()){await sb.auth.signOut();throw new Error("This account is not authorized for the Operations Cockpit. Contact an administrator.");}await showSession();}catch(err){setLoginMessage(err.message||"Sign-in failed.","error");}finally{btn.disabled=false;}});
  $("mainNav").addEventListener("click",e=>{const b=e.target.closest("button[data-view]");if(!b)return;state.view=b.dataset.view;render();});
  $("refreshBtn").addEventListener("click",async()=>{try{await loadOrders();render();}catch(e){say(e.message||"Unable to refresh orders.","error");}});
  async function boot(){if(!sb){setLoginMessage("Secure connection could not initialize.","error");return;}try{if(await verifyAdmin())await showSession();}catch(e){setLoginMessage("Access verification failed. Please sign in again.","error");}}
  boot();
})();