(() => {
  "use strict";
  const sb = window.RC && window.RC.sb;
  const $ = (id) => document.getElementById(id);
  const state = { user:null, isAdmin:false, orders:[], inspectors:[], view:"orders", employees:[], accountingDate:null, accountingDay:null, accountingError:"", reportPeriod:"monthly", reportData:null, reportError:"" };
  const money = (c) => "$"+(Number(c||0)/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
  const esc = (v) => String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function say(msg,kind=""){ $("notice").textContent=msg; $("notice").className="message "+kind; }
  function setLoginMessage(msg,kind=""){ $("loginMessage").textContent=msg; $("loginMessage").className="message "+kind; }
  async function verifyAccess(){
    const {data:{user},error}=await sb.auth.getUser(); if(error||!user) return false;
    const {data:admin,error:adminError}=await sb.rpc("is_admin");
    if(adminError) throw adminError;
    state.user=user; state.isAdmin=admin===true;
    if(state.isAdmin) return true;
    const {data:employee,error:employeeError}=await sb.rpc("is_operations_employee");
    if(employeeError) throw employeeError;
    return employee===true;
  }
  async function showSession(){
    $("loginPanel").hidden=true; $("cockpit").hidden=false;
    $("sessionArea").innerHTML='<span>'+esc(state.user.email)+'</span> <button id="signOutBtn" class="secondary">Sign out</button>';
    $("signOutBtn").addEventListener("click",async()=>{await sb.auth.signOut();location.reload();});
    $("welcomeTitle").textContent="Welcome, "+(state.user.email||(state.isAdmin?"Administrator":"Employee"));
    $("roleLabel").textContent=state.isAdmin?"Administrator access · Financial and personnel controls":"Employee access · Orders and dispatch only";
    document.querySelectorAll("#mainNav button").forEach(b=>{b.hidden=!state.isAdmin&&b.dataset.view!=="orders";});
    await loadOrders(); render();
  }
  async function loadOrders(){
    say("Loading authorized order records…");
    if(!state.isAdmin){
      const [orderResult,inspectorResult]=await Promise.all([
        sb.rpc("employee_list_orders"),sb.rpc("employee_list_inspectors")
      ]);
      if(orderResult.error)throw orderResult.error;
      if(inspectorResult.error)throw inspectorResult.error;
      state.orders=Array.isArray(orderResult.data)?orderResult.data:[];
      state.inspectors=Array.isArray(inspectorResult.data)?inspectorResult.data:[];
      say("Order records refreshed.","good");
      return;
    }
    const [orderResult,userResult]=await Promise.all([sb.rpc("admin_list_orders"),sb.rpc("admin_list_users")]);
    if(orderResult.error)throw orderResult.error;
    if(userResult.error)throw userResult.error;
    const rows=Array.isArray(orderResult.data)?orderResult.data:[];
    state.inspectors=(Array.isArray(userResult.data)?userResult.data:[]).filter(u=>u.role==="inspector"&&u.is_inspector_record&&u.active);
    const ids=rows.map(o=>o.order_id||o.id).filter(Boolean);
    let details=[];
    if(ids.length){const r=await sb.from("inspection_orders").select("id,payment_status,price_cents,currency,order_source,created_at,preferred_start").in("id",ids);if(r.error)throw r.error;details=r.data||[];}
    const map=new Map(details.map(x=>[x.id,x]));
    state.orders=await Promise.all(rows.map(async o=>{
      const id=o.order_id||o.id;
      const override=await sb.rpc("admin_has_payment_gate_override",{p_order:id});
      if(override.error)throw override.error;
      return {...o,...(map.get(id)||{}),payment_override_active:override.data===true};
    }));
    say("Order records refreshed.","good");
  }
  async function handleOrderAction(action,orderId,btn){
    btn.disabled=true;
    try{
      const prefix=state.isAdmin?"admin_":"employee_";
      if(action==="record_payment"){
        if(!state.isAdmin)throw new Error("Only administrators can record offline payments.");
        const order=state.orders.find(o=>(o.order_id||o.id)===orderId);
        if(!order)throw new Error("Order details are not loaded. Refresh and try again.");
        if(order.payment_status==="paid")throw new Error("This order is already marked paid.");
        if(!Number.isFinite(Number(order.price_cents))||Number(order.price_cents)<=0)throw new Error("Set a valid order price before recording payment.");
        const methodInput=prompt("Payment received by: enter CHECK or ZELLE.");
        if(methodInput===null)return;
        const method=methodInput.trim().toLowerCase();
        if(!["check","zelle"].includes(method))throw new Error("Enter CHECK or ZELLE. Card payments must be confirmed by Stripe.");
        const amountInput=prompt("Amount actually received in dollars:",(Number(order.price_cents)/100).toFixed(2));
        if(amountInput===null)return;
        const amount=Number(amountInput.replace(/[$, ]/g,""));
        const cents=Math.round(amount*100);
        if(!Number.isFinite(amount)||amount<=0||!Number.isSafeInteger(cents)||Math.abs(amount*100-cents)>0.000001)throw new Error("Enter a valid amount with no more than two decimal places.");
        let payerName="",payerPhone="",reference="";
        if(method==="zelle"){
          payerName=prompt("Zelle sender's full name (the customer must provide this over the phone):")||"";
          if(payerName.trim().length<2)throw new Error("Enter the Zelle sender's full name.");
          payerPhone=prompt("Zelle sender's phone number (provided over the phone):")||"";
          const digits=payerPhone.replace(/\\D/g,"");
          if(!(digits.length===10||(digits.length===11&&digits.startsWith("1"))))throw new Error("Enter the sender's valid 10-digit US phone number.");
          payerPhone=digits.length===11?digits.slice(1):digits;
          reference=prompt("Zelle transaction/reference ID (optional):")||"";
        }else{
          payerName=prompt("Name written on the check (optional):")||"";
          reference=prompt("Check number (optional):")||"";
        }
        const adminNote=prompt("Additional administrator note (optional):")||"";
        const note=[payerName.trim()?"Payer: "+payerName.trim():null,payerPhone?"Payer phone: "+payerPhone:null,adminNote.trim()?"Admin note: "+adminNote.trim():null].filter(Boolean).join(" | ");
        if(!confirm("Confirm that this "+method.toUpperCase()+" payment has actually been received. The payment and accounting ledger will be updated and audited."))return;
        // Keep the same key after a network/timeout failure so a retry cannot
        // create a second receipt. A successful request clears the saved key.
        const paymentFingerprint=JSON.stringify([orderId,method,cents,reference.trim(),note||null]);
        const fingerprintBytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(paymentFingerprint));
        const fingerprint=Array.from(new Uint8Array(fingerprintBytes)).map(x=>x.toString(16).padStart(2,"0")).join("");
        const retrySlot="rci-offline-payment:"+fingerprint;
        let idempotencyKey=sessionStorage.getItem(retrySlot);
        if(!idempotencyKey){
          idempotencyKey=crypto.randomUUID();
          sessionStorage.setItem(retrySlot,idempotencyKey);
        }
        const {data,error}=await sb.rpc("admin_record_order_payment",{
          p_order:orderId,p_method:method,p_amount_cents:cents,p_reference:reference.trim(),
          p_note:note||null,p_idempotency_key:idempotencyKey
        });
        if(error)throw error;
        sessionStorage.removeItem(retrySlot);
        say(data?.idempotent_replay
          ?"Payment was already recorded. No duplicate receipt or ledger entry was created."
          :data?.payment_status==="paid"
            ?"Payment recorded. Order is now PAID and can be dispatched or assigned."
            :"Payment recorded. Remaining balance: "+money(data?.remaining_cents)+". Dispatch remains locked until paid in full.","good");
      }else if(action==="override"||action==="revoke_override"){
        if(!state.isAdmin)throw new Error("Only administrators can manage payment overrides.");
        const reason=prompt(action==="override"
          ?"Explain why this unpaid order is being authorized for dispatch or assignment. This reason is permanently recorded in the audit trail:"
          :"Explain why this administrator payment override is being revoked. This reason is permanently recorded:");
        if(reason===null)return;
        if(reason.trim().length<10)throw new Error("Enter a reason of at least 10 characters.");
        const rpc=action==="override"?"admin_override_payment_gate":"admin_revoke_payment_gate_override";
        const {error}=await sb.rpc(rpc,{p_order:orderId,p_reason:reason.trim()});
        if(error)throw error;
        say(action==="override"?"Administrator payment override recorded. The order remains unpaid.":"Administrator payment override revoked.","good");
      }else if(action==="dispatch"){
        const {data,error}=await sb.rpc(prefix+"dispatch_order",{p_order:orderId,p_base_url:location.origin});
        if(error)throw error;
        say(data?.open_offers?("Order offered to "+data.open_offers+" eligible inspector(s)."):"No eligible inspectors matched this order's city and time.","good");
      }else if(action==="assign"){
        const sel=document.querySelector('[data-inspector-select="'+CSS.escape(orderId)+'"]');
        if(!sel?.value)throw new Error("Choose an inspector first.");
        const {data,error}=await sb.rpc(prefix+"assign_order",{p_order:orderId,p_inspector:sel.value,p_base_url:location.origin});
        if(error)throw error;
        say(data?.reassigned?"Order reassigned.":"Order assigned and inspector notified.","good");
      }else if(action==="unassign"){
        if(!confirm("Remove the inspector from this order?"))return;
        const {error}=await sb.rpc(prefix+"unassign_order",{p_order:orderId});
        if(error)throw error;
        say("Inspector removed. The order is available for reassignment.","good");
      }
      await loadOrders();render();
    }catch(err){say(err.message||"Order operation failed.","error");}
    finally{btn.disabled=false;}
  }
  async function loadEmployees(){
    const body=$("employeeRows");
    try{
      const {data,error}=await sb.rpc("admin_list_operations_employees");
      if(error) throw error;
      state.employees=Array.isArray(data)?data:[];
      body.innerHTML=state.employees.length?state.employees.map(e=>'<tr><td>'+esc(e.display_name||"—")+'</td><td>'+esc(e.email||"—")+'</td><td><span class="pill '+(e.active?"paid":"pending")+'">'+(e.active?"Active":"Revoked")+'</span></td><td>'+(e.active?'<button class="secondary" data-revoke-employee="'+esc(e.user_id)+'">Revoke access</button>':'—')+'</td></tr>').join(""):'<tr><td colspan="4" class="empty">No employees have been authorized.</td></tr>';
    }catch(err){body.innerHTML='<tr><td colspan="4" class="empty">'+esc(err.message||"Unable to load employees.")+'</td></tr>';}
  }
  async function grantEmployee(){
    const email=$("employeeEmail").value.trim(), name=$("employeeName").value.trim(), btn=$("grantEmployeeBtn");
    if(!email){say("Enter the employee's registered email address.","error");return;}
    btn.disabled=true;
    try{
      const {data,error}=await sb.rpc("admin_grant_operations_employee_by_email",{p_email:email,p_display_name:name||null});
      if(error)throw error;
      $("employeeEmail").value="";$("employeeName").value="";
      say("Employee access granted for order operations only.","good");
      await loadEmployees();
    }catch(err){say(err.message||"Could not grant employee access.","error");}
    finally{btn.disabled=false;}
  }
  async function revokeEmployee(userId,btn){
    if(!confirm("Revoke this employee's Operations Cockpit access?"))return;
    btn.disabled=true;
    try{
      const {error}=await sb.rpc("admin_revoke_operations_employee",{p_user_id:userId});
      if(error)throw error;
      say("Employee access revoked.","good");await loadEmployees();
    }catch(err){say(err.message||"Could not revoke employee access.","error");}
    finally{btn.disabled=false;}
  }
  function metric(label,value){return '<div class="metric"><span>'+esc(label)+'</span><strong>'+esc(value)+'</strong></div>';}
  function pacificToday(){
    const parts=new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
    const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));
    return p.year+"-"+p.month+"-"+p.day;
  }
  async function loadAccountingDay(){
    if(!state.accountingDate)state.accountingDate=pacificToday();
    try{
      const {data,error}=await sb.rpc("admin_get_accounting_day",{p_business_date:state.accountingDate});
      if(error)throw error;
      state.accountingDay=data||null;state.accountingError="";
    }catch(err){state.accountingDay=null;state.accountingError=err.message||"Accounting data is not available yet.";}
    drawAccountingPanel();
  }
  async function loadAccountingReport(){
    try{
      const {data,error}=await sb.rpc("admin_get_accounting_report",{p_period:state.reportPeriod,p_start_date:null,p_end_date:null});
      if(error)throw error;
      state.reportData=data||null;state.reportError="";
    }catch(err){state.reportData=null;state.reportError=err.message||"Accounting reports are not available yet.";}
    drawAccountingReport();
  }
  function drawAccountingReport(){
    const panel=$("reportPanel");if(!panel)return;
    if(state.reportError){
      panel.innerHTML='<div class="callout"><strong>Accounting reports are not connected</strong><p>'+esc(state.reportError)+'</p><p>Apply the accounting reporting migration after the ledger foundation has been reviewed and tested. No totals are estimated.</p></div>';
      return;
    }
    const report=state.reportData||{},rows=Array.isArray(report.rows)?report.rows:[];
    const total=rows.reduce((a,r)=>({
      net:a.net+Number(r.verified_net_cents||0),
      closed:a.closed+Number(r.closed_days||0),
      balanced:a.balanced+Number(r.balanced_days||0),
      pending:a.pending+Number(r.pending_entry_count||0),
      variance:a.variance+Number(r.variance_days||0)
    }),{net:0,closed:0,balanced:0,pending:0,variance:0});
    const tableRows=rows.length?rows.map(r=>{
      const sources=Object.entries(r.source_totals||{}).map(([name,v])=>esc(name)+': '+money(v.verified_net_cents||0)).join(' · ')||'—';
      return '<tr><td>'+esc(r.period_start)+' – '+esc(r.period_end)+'</td><td>'+esc(r.business_days)+'</td><td>'+esc(r.closed_days)+'</td><td>'+esc(r.balanced_days)+'</td><td>'+esc(r.variance_days)+'</td><td>'+esc(r.review_required_days)+'</td><td>'+money(r.verified_net_cents)+'</td><td>'+esc(r.pending_entry_count)+'</td><td>'+sources+'</td></tr>';
    }).join(''):'<tr><td colspan="9" class="empty">No accounting days are recorded in this date range.</td></tr>';
    panel.innerHTML='<div class="metrics">'+metric("Verified net",money(total.net))+metric("Closed days",total.closed)+metric("Balanced days",total.balanced)+metric("Days with variance",total.variance)+metric("Pending entries",total.pending)+'</div>'+
      '<div class="callout"><strong>Report range</strong><p>'+esc(report.start_date||'—')+' through '+esc(report.end_date||'—')+'. Only verified ledger entries are included in net totals. Pending and voided entries remain separately counted.</p></div>'+
      '<div class="table-wrap"><table><thead><tr><th>Period</th><th>Days</th><th>Closed</th><th>Balanced</th><th>Variance</th><th>Review required</th><th>Verified net</th><th>Pending entries</th><th>Verified source totals</th></tr></thead><tbody>'+tableRows+'</tbody></table></div>';
  }
  function drawAccountingPanel(){
    const panel=$("accountingPanel");if(!panel)return;
    if(state.accountingError){
      panel.innerHTML='<div class="callout"><strong>Accounting foundation not connected</strong><p>'+esc(state.accountingError)+'</p><p>The accounting migration must be reviewed and applied to Supabase before this screen can read ledger or closing records. No totals are being estimated.</p></div>';return;
    }
    const d=state.accountingDay||{},snap=d.closing_snapshot||{},entries=Array.isArray(d.entries)?d.entries:[];
    const closed=d.day_status==="closed";
    const controls=state.view==="bookkeeper"
      ?'<div class="toolbar"><button type="button" data-acct-action="open" class="secondary">Open selected day</button><button type="button" data-acct-action="close">Close selected day</button><span class="muted">Current-day close is blocked until 11:59 PM Pacific.</span></div>'
      :'';
    const rows=entries.length?entries.map(x=>'<tr><td>'+esc(x.occurred_at?new Date(x.occurred_at).toLocaleString():"—")+'</td><td>'+esc(x.entry_type)+'</td><td>'+esc(x.source)+'</td><td>'+esc(x.source_reference||"—")+'</td><td>'+esc(x.entry_status)+'</td><td>'+money(x.amount_cents)+'</td><td>'+(x.entry_status==="pending"?'<button type="button" class="secondary" data-entry-resolve="'+esc(x.id)+'" data-final-status="verified">Verify</button> <button type="button" class="secondary" data-entry-resolve="'+esc(x.id)+'" data-final-status="voided">Void</button>':'—')+'</td></tr>').join(""):'<tr><td colspan="7" class="empty">No ledger entries recorded for this date.</td></tr>';
    const automationRuns=Array.isArray(d.automation_runs)?d.automation_runs:[];
    const automationRows=automationRuns.length?automationRuns.map(x=>'<tr><td>'+esc(x.executed_at?new Date(x.executed_at).toLocaleString():"—")+'</td><td>'+esc(x.action)+'</td><td>'+esc(x.action==="close"?(x.result?.already_closed?"Already closed":(x.result?.reconciliation_status||"Closed")):"Opened")+'</td></tr>').join(""):'<tr><td colspan="3" class="empty">No automated open/close runs recorded for this date.</td></tr>';
    const reconciliations=Array.isArray(d.reconciliations)?d.reconciliations:[];
    const reconciliationRows=reconciliations.length?reconciliations.map(x=>'<tr><td>'+esc(x.source)+'</td><td>'+money(x.statement_cents)+'</td><td>'+money(x.ledger_cents)+'</td><td>'+money(x.variance_cents)+'</td><td><span class="pill '+(x.reconciliation_status==="matched"?"paid":"pending")+'">'+esc(x.reconciliation_status)+'</span></td><td>'+esc(x.statement_reference||"—")+'</td></tr>').join(""):'<tr><td colspan="6" class="empty">No source statements reconciled yet.</td></tr>';
    const reconcileForm=state.view==="bookkeeper"&&closed
      ?'<div class="callout"><strong>Reconcile a source statement</strong><p>Enter the statement net amount in dollars. The system compares it with verified ledger entries for the selected source and keeps every reconciliation attempt in the audit history. All five sources, including manual adjustments, must match before the day can be marked balanced.</p><div class="employee-form"><label>Source<select id="acctSource"><option value="stripe">Stripe</option><option value="bank">Bank deposits</option><option value="check">Checks</option><option value="zelle">Zelle</option><option value="manual">Manual adjustments</option></select></label><label>Statement amount ($)<input id="acctStatementAmount" type="number" step="0.01" required placeholder="0.00"></label><label>Statement / deposit reference<input id="acctStatementReference" type="text" maxlength="200" placeholder="Statement ID or deposit reference"></label><label>Note (optional)<input id="acctStatementNote" type="text" maxlength="1000" placeholder="Reconciliation notes"></label><button type="button" data-acct-action="reconcile">Record reconciliation</button></div></div>'
      :'';
    panel.innerHTML='<div class="metrics">'+metric("Business day",state.accountingDate)+metric("Day status",d.day_status||"Not opened")+metric("Reconciliation",d.reconciliation_status||"Pending")+metric("Verified net",closed?money(snap.verified_net_cents||0):"Not closed")+'</div>'+
      '<div class="callout"><strong>'+(closed?"Day closed · reconciliation "+esc(d.reconciliation_status||"pending"):"Day not closed")+'</strong><p>'+(closed?"This is a frozen closing snapshot. Closing does not certify that Stripe, bank deposits, checks, and Zelle have reconciled.":"The selected date has not been closed. Automatic scheduling is not active yet; the 11:59 PM Pacific scheduler must be configured separately.")+'</p>'+
      '<label>Business date <input id="accountingDate" type="date" value="'+esc(state.accountingDate)+'"></label><button type="button" class="secondary" data-acct-action="refresh">Load date</button>'+controls+(closed?'<button type="button" class="secondary" data-acct-action="export-close">Download closing report</button>':'')+'</div>'+
      '<div class="metrics">'+metric("Verified entries",closed?(snap.verified_entry_count??0):"—")+metric("Pending entries",closed?(snap.pending_entry_count??0):"—")+metric("Voided entries",closed?(snap.voided_entry_count??0):"—")+metric("Closed at",d.closed_at?new Date(d.closed_at).toLocaleString():"—")+'</div>'+
      reconcileForm+
      '<div class="section-head"><h2>Automatic Open / Close History</h2></div><div class="table-wrap"><table><thead><tr><th>Executed</th><th>Action</th><th>Result</th></tr></thead><tbody>'+automationRows+'</tbody></table></div>'+
      '<div class="section-head"><h2>Source Reconciliation History</h2></div><div class="table-wrap"><table><thead><tr><th>Source</th><th>Statement</th><th>Ledger</th><th>Variance</th><th>Status</th><th>Reference</th></tr></thead><tbody>'+reconciliationRows+'</tbody></table></div>'+
      '<div class="section-head"><h2>'+(state.view==="audit"?"Accounting Ledger Audit Trail":"Daily Ledger")+'</h2><span class="muted">'+entries.length+" entries shown"+(entries.length===500?" · limit 500":"")+'</span></div>'+
      '<div class="table-wrap"><table><thead><tr><th>Occurred</th><th>Type</th><th>Source</th><th>Reference</th><th>Status</th><th>Amount</th><th>Resolve</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
  }
  async function resolveAccountingEntry(entryId,finalStatus,btn){
    if(finalStatus==="voided"&&!confirm("Void this pending ledger entry? The decision will be permanently recorded in the audit history."))return;
    const note=prompt("Add a short audit note (optional):")||null;
    btn.disabled=true;
    try{
      const {data,error}=await sb.rpc("admin_resolve_accounting_entry",{p_entry_id:entryId,p_final_status:finalStatus,p_note:note});
      if(error)throw error;
      say("Ledger entry "+finalStatus+". The original record remains preserved. Reconcile its source again before the day can be balanced.","good");
      await loadAccountingDay();
    }catch(err){say(err.message||"Could not resolve ledger entry.","error");}
    finally{btn.disabled=false;}
  }
  function exportClosingReportCsv(){
    const d=state.accountingDay||{};
    if(d.day_status!=="closed")throw new Error("Close the business day before downloading its closing report.");
    const snap=d.closing_snapshot||{},entries=Array.isArray(d.entries)?d.entries:[],reconciliations=Array.isArray(d.reconciliations)?d.reconciliations:[],runs=Array.isArray(d.automation_runs)?d.automation_runs:[];
    if(entries.length>=500)throw new Error("This day has reached the 500-entry display limit. A complete closing export needs paginated ledger retrieval, so no partial report was downloaded.");
    const rows=[
      ["Rental Compliance Inc.","Daily Accounting Closing Report"],
      ["Business date",state.accountingDate],
      ["Timezone","America/Los_Angeles"],
      ["Day status",d.day_status],
      ["Reconciliation status",d.reconciliation_status||"pending"],
      ["Closed at",d.closed_at||""],
      ["Verified net cents",snap.verified_net_cents||0],
      ["Verified entries",snap.verified_entry_count||0],
      ["Pending entries",snap.pending_entry_count||0],
      ["Voided entries",snap.voided_entry_count||0],
      [],
      ["Verified totals by source"],
      ["Source","Entry count","Verified net cents"]
    ];
    Object.entries(snap.by_source||{}).forEach(([source,v])=>rows.push([source,v.entry_count||0,v.net_cents||0]));
    rows.push([],["Ledger entries"],["Occurred at","Entry type","Source","Source reference","Status","Amount cents","Currency","Order ID","Note"]);
    entries.forEach(e=>rows.push([e.occurred_at||"",e.entry_type||"",e.source||"",e.source_reference||"",e.entry_status||"",Number(e.amount_cents||0),e.currency||"",e.order_id||"",e.note||""]));
    rows.push([],["Source reconciliation"],["Source","Statement cents","Ledger cents","Variance cents","Status","Statement reference","Note","Recorded at"]);
    reconciliations.forEach(r=>rows.push([r.source||"",Number(r.statement_cents||0),Number(r.ledger_cents||0),Number(r.variance_cents||0),r.reconciliation_status||"",r.statement_reference||"",r.note||"",r.recorded_at||""]));
    rows.push([],["Automatic open / close history"],["Action","Business date","Executed at","Result"]);
    runs.forEach(r=>rows.push([r.action||"",r.business_date||"",r.executed_at||"",JSON.stringify(r.result||{})]));
    const cell=v=>{
      let s=String(v??"");
      if(typeof v==="string"&&/^[=+@\\-]/.test(s))s="'"+s;
      return '"'+s.replace(/"/g,'""')+'"';
    };
    const csv="\uFEFF"+rows.map(row=>row.map(cell).join(",")).join("\r\n");
    const blob=new Blob([csv],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download="Rental-Compliance-Closing-"+state.accountingDate+".csv";
    document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    say("Dated closing report downloaded. Keep the historical file with your accounting records.","good");
  }
  async function accountingAction(action,btn){
    if(action==="export-close"){try{exportClosingReportCsv();}catch(err){say(err.message||"Could not export the closing report.","error");}return;}
    if(action==="close"&&!confirm("Close this accounting day? A closed day cannot be reopened or edited. Reconciliation will remain pending until checked."))return;
    if(action==="refresh"){state.accountingDate=$("accountingDate").value||pacificToday();await loadAccountingDay();return;}
    if(action==="reconcile"){
      const rawAmount=$("acctStatementAmount").value.trim();
      const amount=Number(rawAmount);
      if(rawAmount===""||!Number.isFinite(amount)){say("Enter the statement amount in dollars.","error");return;}
      btn.disabled=true;
      try{
        const {data,error}=await sb.rpc("admin_record_accounting_reconciliation",{
          p_business_date:state.accountingDate,p_source:$("acctSource").value,
          p_statement_cents:Math.round(amount*100),
          p_statement_reference:$("acctStatementReference").value.trim()||null,
          p_note:$("acctStatementNote").value.trim()||null
        });
        if(error)throw error;
        say("Reconciliation saved. Day status: "+(data?.reconciliation_status||"pending")+".","good");
        await loadAccountingDay();
      }catch(err){say(err.message||"Could not record reconciliation.","error");}
      finally{btn.disabled=false;}
      return;
    }
    btn.disabled=true;
    try{
      const rpc=action==="open"?"admin_open_accounting_day":"admin_close_accounting_day";
      const {data,error}=await sb.rpc(rpc,{p_business_date:state.accountingDate});
      if(error)throw error;
      say(action==="open"?"Accounting day opened.":"Daily close recorded. Reconciliation remains "+(data?.reconciliation_status||"pending")+".","good");
      await loadAccountingDay();
    }catch(err){say(err.message||"Accounting action failed.","error");}
    finally{btn.disabled=false;}
  }
  function render(){
    document.querySelectorAll("#mainNav button").forEach(b=>b.classList.toggle("active",b.dataset.view===state.view));
    const host=$("view");
    if(state.view==="orders"||state.view==="payments"){
      if(!state.isAdmin&&state.view!=="orders"){state.view="orders";}
      const rows=state.view==="payments"?state.orders.filter(o=>o.payment_status!=="paid"):state.orders;
      const paid=state.orders.filter(o=>o.payment_status==="paid").length;
      const due=state.orders.filter(o=>o.payment_status!=="paid").reduce((n,o)=>n+Number(o.price_cents||0),0);
      const employeeMetrics=!state.isAdmin;
      host.innerHTML='<div class="metrics">'+metric("Total orders",state.orders.length)+metric("Paid orders",paid)+metric("Awaiting payment",state.orders.length-paid)+(state.isAdmin?metric("Listed unpaid value",money(due)):"")+'</div><div class="section-head"><h2>'+(state.view==="payments"?"Payments Due":"Orders & Dispatch")+'</h2><span class="muted">'+rows.length+' records</span></div><div class="toolbar"><input id="orderSearch" type="search" placeholder="Search order, ZIP, city, inspector…"><span class="muted">Dispatch and assignment are blocked until payment is confirmed.</span></div><div class="table-wrap"><table><thead><tr><th>Order</th><th>Service area</th><th>Inspection</th><th>Appointment</th><th>Payment status</th><th>Assigned inspector</th><th>Dispatch controls</th></tr></thead><tbody id="orderRows"></tbody></table></div>';
      const draw=(q="")=>{const filtered=rows.filter(o=>[o.order_number,o.street_address,o.city,o.zip_code,o.inspector_name,o.landlord_name,o.order_id].join(" ").toLowerCase().includes(q));$("orderRows").innerHTML=filtered.length?filtered.map(o=>{
        const id=esc(o.order_id||o.id), closed=["completed","cancelled"].includes(o.status), paidOrder=o.payment_status==="paid", adminCanProceed=paidOrder||(state.isAdmin&&o.payment_override_active);
        const options='<option value="">Choose inspector…</option>'+state.inspectors.map(u=>'<option value="'+esc(u.user_id)+'" '+(u.user_id===o.assigned_inspector_id?"selected":"")+'>'+esc(u.full_name||u.email||"Inspector")+'</option>').join("");
        const assignControl=!closed?'<select data-inspector-select="'+id+'" '+(!adminCanProceed?"disabled":"")+'>'+options+'</select><button type="button" class="secondary" data-order-action="assign" data-order-id="'+id+'" '+(!adminCanProceed?"disabled":"")+'>'+(o.assigned_inspector_id?"Reassign":"Assign")+'</button>':'';
        const dispatchControl=!closed&&!o.assigned_inspector_id?'<button type="button" class="secondary" data-order-action="dispatch" data-order-id="'+id+'" '+(!adminCanProceed?"disabled":"")+'>Dispatch</button>':'';
        const recordPaymentControl=state.isAdmin&&!paidOrder&&!closed
          ?(Number(o.price_cents)>0?'<button type="button" class="secondary" data-order-action="record_payment" data-order-id="'+id+'">Record check / Zelle</button>':'<button type="button" class="secondary" disabled title="Set the order price first">Record payment · price required</button>'):'';
        const overrideControl=state.isAdmin&&!paidOrder&&!closed?'<button type="button" class="secondary" data-order-action="'+(o.payment_override_active?"revoke_override":"override")+'" data-order-id="'+id+'">'+(o.payment_override_active?"Revoke admin override":"Admin payment override")+'</button>':'';
        const unassignControl=!closed&&o.assigned_inspector_id?'<button type="button" class="secondary" data-order-action="unassign" data-order-id="'+id+'">Unassign</button>':'';
        const serviceArea=state.isAdmin?[o.street_address,o.city,o.state,o.zip_code].filter(Boolean).join(", "):[o.city,o.state,o.zip_code].filter(Boolean).join(", ");
        const paymentCell='<span class="pill '+(paidOrder?"paid":"pending")+'">'+esc(o.payment_status||"unknown")+'</span>'+(state.isAdmin?'<br>'+money(o.price_cents):"");
        return '<tr><td><strong>'+esc(o.order_number||o.order_id||"—")+'</strong></td><td>'+esc(serviceArea||"—")+'</td><td>'+esc(o.package_label||o.package_code||o.inspection_type||"—")+'</td><td>'+esc(o.starts_at||o.preferred_start||"Schedule later")+'</td><td>'+paymentCell+(state.isAdmin&&o.payment_override_active?'<br><span class="pill pending">Admin override active · still unpaid</span>':"")+'</td><td>'+esc(o.inspector_name||"Unassigned")+'</td><td>'+(!paidOrder?'<span class="muted">Payment required</span>':'')+recordPaymentControl+overrideControl+dispatchControl+assignControl+unassignControl+'</td></tr>';
      }).join(""):'<tr><td colspan="7" class="empty">No matching orders.</td></tr>';};
      draw();$("orderSearch").addEventListener("input",e=>draw(e.target.value.toLowerCase()));return;
    }
    if(state.view==="employees"){
      host.innerHTML='<div class="section-head"><h2>Employee Access</h2><span class="muted">Administrator-only controls</span></div><div class="callout"><strong>Order operations only</strong><p>Employees authorized here may be granted access to the order workflow. This does not grant access to Payments, Bookkeeper, Billing, or Audit Logs.</p><div class="employee-form"><label>Registered employee email<input id="employeeEmail" type="email" autocomplete="off" placeholder="employee@example.com"></label><label>Display name (optional)<input id="employeeName" type="text" maxlength="120" placeholder="Employee name"></label><button id="grantEmployeeBtn" type="button">Grant employee access</button></div></div><div class="section-head"><h2>Authorized employees</h2></div><div class="table-wrap"><table><thead><tr><th>Employee</th><th>Email</th><th>Status</th><th>Action</th></tr></thead><tbody id="employeeRows"><tr><td colspan="4" class="empty">Loading employees…</td></tr></tbody></table></div>';
      loadEmployees(); return;
    }
    if(state.view==="bookkeeper"||state.view==="audit"){
      if(!state.accountingDate)state.accountingDate=pacificToday();
      host.innerHTML='<div class="section-head"><h2>'+(state.view==="bookkeeper"?"Bookkeeper (CY)":"Audit Log")+'</h2><span class="muted">Administrator-only financial records</span></div><div id="accountingPanel"><p class="muted">Loading accounting records…</p></div>';
      loadAccountingDay();return;
    }
    if(state.view==="reports"){
      host.innerHTML='<div class="section-head"><h2>Accounting Reports</h2><span class="muted">Administrator-only financial reports</span></div><div class="toolbar"><label>Report period <select id="reportPeriod"><option value="daily">Daily · last 30 days</option><option value="weekly">Weekly · last 12 weeks</option><option value="monthly" selected>Monthly · last 12 months</option><option value="quarterly">Quarterly · last 8 quarters</option><option value="annual">Annual · last 5 years</option></select></label><button type="button" class="secondary" id="refreshReportBtn">Refresh report</button></div><div id="reportPanel"><p class="muted">Loading accounting report…</p></div>';
      $("reportPeriod").value=state.reportPeriod;
      $("reportPeriod").addEventListener("change",e=>{state.reportPeriod=e.target.value;loadAccountingReport();});
      $("refreshReportBtn").addEventListener("click",loadAccountingReport);
      loadAccountingReport();return;
    }
    if(state.view==="billing"){
      host.innerHTML='<div class="section-head"><h2>Billing</h2></div><div class="callout"><strong>Administrator-only billing controls</strong><p>Billing summaries, refunds, invoice adjustments, and payment processor fees will be connected here after the Stripe and bank transaction feeds are integrated. No amounts or billing events are invented.</p></div>';return;
    }
    host.innerHTML='<div class="section-head"><h2>User Activity</h2></div><div class="callout"><strong>Administrator-only activity history</strong><p>User activity history is not connected yet. No activity records are fabricated.</p></div>';
  }
  $("loginForm").addEventListener("submit",async e=>{e.preventDefault();const btn=e.submitter;btn.disabled=true;setLoginMessage("Signing in…");try{const {error}=await sb.auth.signInWithPassword({email:$("email").value.trim(),password:$("password").value});if(error)throw error;if(!await verifyAccess()){await sb.auth.signOut();throw new Error("This account is not authorized for the Operations Cockpit. Contact an administrator.");}await showSession();}catch(err){setLoginMessage(err.message||"Sign-in failed.","error");}finally{btn.disabled=false;}});
  $("mainNav").addEventListener("click",e=>{const b=e.target.closest("button[data-view]");if(!b)return;if(!state.isAdmin&&b.dataset.view!=="orders")return;state.view=b.dataset.view;render();});
  $("view").addEventListener("click",e=>{
    if(e.target.id==="grantEmployeeBtn"){grantEmployee();return;}
    const orderBtn=e.target.closest("button[data-order-action]");
    if(orderBtn){handleOrderAction(orderBtn.dataset.orderAction,orderBtn.dataset.orderId,orderBtn);return;}
    const btn=e.target.closest("button[data-revoke-employee]");
    if(btn){revokeEmployee(btn.dataset.revokeEmployee,btn);return;}
    const resolve=e.target.closest("button[data-entry-resolve]");
    if(resolve){resolveAccountingEntry(resolve.dataset.entryResolve,resolve.dataset.finalStatus,resolve);return;}
    const acct=e.target.closest("button[data-acct-action]");
    if(acct)accountingAction(acct.dataset.acctAction,acct);
  });
  $("refreshBtn").addEventListener("click",async()=>{try{if(state.view==="bookkeeper"||state.view==="audit")await loadAccountingDay();else if(state.view==="reports")await loadAccountingReport();else{await loadOrders();render();}}catch(e){say(e.message||"Unable to refresh data.","error");}});
  async function boot(){if(!sb){setLoginMessage("Secure connection could not initialize.","error");return;}try{if(await verifyAccess())await showSession();}catch(e){setLoginMessage("Access verification failed. Please sign in again.","error");}}
  boot();
})();