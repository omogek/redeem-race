let roundsCache=[];let adminRoundsCache=[];let adminPassword="";const participantNames=new Map();
let redeemParticipantId=localStorage.getItem("omogek_redeem_participant_id");
if(!redeemParticipantId){redeemParticipantId=(crypto.randomUUID?crypto.randomUUID():"r"+Date.now()+Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9_-]/g,"");localStorage.setItem("omogek_redeem_participant_id",redeemParticipantId)}
let redeemUsername=localStorage.getItem("omogek_redeem_username")||"";
async function sendRedeemHeartbeat(){
 if(!redeemUsername.trim())return;
 try{await fetch("/api/redeem/heartbeat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({participantId:redeemParticipantId,username:redeemUsername.trim()})})}catch(_){}
}

const $=id=>document.getElementById(id);
function toast(message,error=false){const el=$("toast");el.textContent=message;el.className=error?"error":"";el.style.display="block";clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.style.display="none",3200)}
async function api(url,options={}){const res=await fetch(url,{...options,headers:{"Content-Type":"application/json",...(adminPassword?{"x-admin-password":adminPassword}:{}),...(options.headers||{})}});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.message||data.error||"Permintaan gagal.");return data}
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function formatCoin(value){try{const raw=String(value??0);if(!/^-?\d+$/.test(raw))return "0";return BigInt(raw).toLocaleString("id-ID");}catch(_){return "0";}}
async function refresh(){
 try{
  const data=await api("/api/state");
  roundsCache=data.rounds||[];
  // Do not replace participant form DOM while a participant is typing.
  if(document.activeElement?.closest(".entry"))return;
  render();
  if(!$("adminArea").hidden)await loadAdminRounds();
 }catch(e){
  if(!document.activeElement?.closest(".entry"))
   $("rounds").innerHTML='<p class="muted">Server belum terhubung ke database. Coba lagi nanti.</p>';
 }
}
function render(){
 const open=roundsCache.filter(r=>r.status==="open");
 $("rounds").innerHTML=roundsCache.length?roundsCache.map(r=>`<article class="round"><div><h3>${esc(r.game_name)} · ${esc(r.round_name)}</h3></div><span class="status">${r.status==="open"?"● OPEN":r.status==="claimed"?"✓ CLAIMED":"○ CLOSED"}</span>
 ${r.status==="open"?`<form class="entry" data-round="${r.id}"><input name="username" maxlength="40" placeholder="Username game" required value="${esc(redeemUsername||participantNames.get(String(r.id))||"")}" ${redeemUsername?"readonly":""}><div class="code-fields" aria-label="Redeem code terdiri dari tiga bagian"><input name="codePart" maxlength="4" placeholder="AB12" aria-label="Bagian kode 1" required autocomplete="off" autocapitalize="off" spellcheck="false"><input name="codePart" maxlength="4" placeholder="CD34" aria-label="Bagian kode 2" required autocomplete="off" autocapitalize="off" spellcheck="false"><input name="codePart" maxlength="4" placeholder="EF56" aria-label="Bagian kode 3" required autocomplete="off" autocapitalize="off" spellcheck="false"></div><button type="submit">SUBMIT ↗</button></form>`:r.status==="claimed"?`<div class="muted">Pemenang: <strong>${esc(r.winner_username)}</strong></div>`:"<div class='muted'>Ronde belum dibuka host.</div>"}</article>`).join(""):'<p class="muted">Belum ada ronde. Tunggu host membuat ronde baru.</p>';
 const winners=roundsCache.filter(r=>r.winner_username);
 $("winners").innerHTML=winners.length?winners.map(r=>`<div class="winner"><span>${esc(r.game_name)} · ${esc(r.round_name)}<small class="redeemed-code">CODE: ${esc(String(r.redeemed_code||"").toUpperCase())}</small></span><strong>🏆 ${esc(r.winner_username)}</strong></div>`).join(""):'<p class="muted">Belum ada pemenang.</p>';
 if(!$("adminArea").hidden)renderAdmin();
}
document.addEventListener("input",e=>{
 if(e.target.matches('.entry input[name="codePart"]')){
  e.target.classList.remove("correct");
  e.target.dataset.checkedValue="";
  if(e.target.value.length===4){
   const field=e.target;
   const form=field.closest(".entry");
   const fields=[...form.querySelectorAll('input[name="codePart"]')];
   const index=fields.indexOf(field);
   const value=field.value.toUpperCase();
   field.value=value;
   api("/api/check-code-part",{method:"POST",body:JSON.stringify({roundId:Number(form.dataset.round),index,value})})
    .then(result=>{if(field.isConnected&&field.value.toUpperCase()===value){field.classList.toggle("correct",result.correct);field.dataset.checkedValue=value;}})
    .catch(()=>{field.classList.remove("correct");});
  }
 }
 if(e.target.matches('.entry input[name="username"]')){participantNames.set(String(e.target.closest(".entry").dataset.round),e.target.value);redeemUsername=e.target.value.trim();if(redeemUsername){localStorage.setItem("omogek_redeem_username",redeemUsername);sendRedeemHeartbeat()}}
 if(e.target.matches('.entry input[name="codePart"]')&&e.target.value.length===4){
  const parts=[...e.target.closest(".code-fields").querySelectorAll('input[name="codePart"]')];
  const index=parts.indexOf(e.target);
  if(index>=0&&index<parts.length-1)parts[index+1].focus();
 }
 if(e.target.matches('#createRound input[name="secretCodePart"]')&&e.target.value.length===4){
  const parts=[...e.target.closest(".admin-code-fields").querySelectorAll('input[name="secretCodePart"]')];
  const index=parts.indexOf(e.target);
  if(index>=0&&index<parts.length-1)parts[index+1].focus();
 }
});
document.addEventListener("keydown",e=>{
 if(!e.target.matches('.entry input[name="codePart"]')||e.key!=="Backspace"||e.target.value)return;
 const parts=[...e.target.closest(".code-fields").querySelectorAll('input[name="codePart"]')];
 const index=parts.indexOf(e.target);
 if(index>0){parts[index-1].focus();parts[index-1].setSelectionRange(parts[index-1].value.length,parts[index-1].value.length)}
});
const participantInputSelector='.entry input[name="username"], .entry input[name="codePart"]';
// Enforce manual entry on desktop and mobile, including long-press context menus.
document.addEventListener("paste",e=>{if(e.target.matches(participantInputSelector))e.preventDefault()},true);
document.addEventListener("drop",e=>{if(e.target.matches(participantInputSelector))e.preventDefault()},true);
document.addEventListener("beforeinput",e=>{if(e.target.matches(participantInputSelector)&&e.inputType==="insertFromPaste")e.preventDefault()},true);
document.addEventListener("contextmenu",e=>{if(e.target.matches(participantInputSelector))e.preventDefault()},true);
document.addEventListener("focusout",e=>{
 if(e.target.matches('.entry input[name="username"]')){redeemUsername=e.target.value.trim();if(redeemUsername){localStorage.setItem("omogek_redeem_username",redeemUsername);sendRedeemHeartbeat()}}
 if(e.target.matches(".entry input")&&!e.relatedTarget?.closest(".entry"))setTimeout(()=>refresh(),0);
});
document.addEventListener("submit",async e=>{if(!e.target.matches(".entry"))return;e.preventDefault();const form=e.target;const btn=form.querySelector("button");btn.disabled=true;try{const result=await api("/api/submit",{method:"POST",body:JSON.stringify({roundId:Number(form.dataset.round),username:form.username.value,code:[...form.querySelectorAll('input[name="codePart"]')].map(input=>input.value).join("-")})});toast(result.message);await refresh()}catch(err){toast(err.message,true);await refresh()}finally{btn.disabled=false}});
$("refreshBtn").onclick=refresh;
$("generateCode").onclick=()=>{
 const alphabet="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
 const bytes=new Uint8Array(12);
 crypto.getRandomValues(bytes);
 const code=Array.from(bytes,b=>alphabet[b%alphabet.length]);
 const fields=[...$("createRound").querySelectorAll('input[name="secretCodePart"]')];
 fields.forEach((input,i)=>input.value=code.slice(i*4,i*4+4).join(""));
 toast("Kode acak berhasil dibuat.");
};
async function refreshRedeemAdminOnline(){
 if($("adminArea").hidden)return;
 try{
  const data=await api("/api/admin/redeem/online");
  $("redeemAdminOnlineCount").textContent=data.count+" peserta";
  $("redeemAdminOnlineHint").textContent="Diperbarui otomatis setiap 10 detik. Peserta dianggap online jika aktif dalam 45 detik terakhir.";
  const list=$("redeemAdminOnlineList");list.replaceChildren();
  if(!data.participants.length){const li=document.createElement("li");li.textContent="Belum ada peserta online.";list.append(li)}
  else data.participants.forEach(person=>{const li=document.createElement("li");li.textContent=person.username;list.append(li)});
 }catch(e){$("redeemAdminOnlineHint").textContent=e.message;$("redeemAdminOnlineList").replaceChildren()}
}
$("adminLogin").onclick=async()=>{adminPassword=$("adminPassword").value;try{await api("/api/admin/verify",{method:"POST"});$("adminArea").hidden=false;$("adminMessage").textContent="Admin aktif.";await loadAdminRounds();await refreshRedeemAdminOnline();await loadCoinRewards();await loadCoinRedemptions();await loadCoinUsers();await loadCoinTransactions()}catch(e){adminPassword="";$("adminMessage").textContent="Password admin tidak valid.";toast("Password admin salah.",true)}};
$("createRound").onsubmit=async e=>{e.preventDefault();try{await api("/api/admin/rounds",{method:"POST",body:JSON.stringify({gameName:$("gameName").value,roundName:$("roundName").value,code:[...$("createRound").querySelectorAll('input[name="secretCodePart"]')].map(input=>input.value).join("-")})});$("createRound").reset();toast("Ronde berhasil dibuat.");await refresh()}catch(err){toast(err.message,true)}};
const rewardLabels={redeem_race:"Redeem Race",tts:"TTS",tebak_gambar:"Tebak Gambar",cari_kata:"Cari Kata",default:"Game Baru (Default)"};

async function loadCoinUsers(){
 try{
  const q=encodeURIComponent(($("coinUserSearch")?.value||"").trim());
  const data=await api("/api/admin/coin/users?q="+q),host=$("coinUsersAdmin");host.replaceChildren();
  if(!data.users?.length){host.textContent="Akun peserta tidak ditemukan.";return;}
  data.users.forEach(user=>{
   const card=document.createElement("div");card.style.cssText="padding:10px 0;border-bottom:1px solid #273244";
   const title=document.createElement("strong");title.textContent="#"+user.id+" · "+user.username+" / Roblox: "+user.roblox_username;
   const balance=document.createElement("p");balance.className="muted";balance.textContent="Saldo total "+formatCoin(user.balance)+" · Tersedia "+formatCoin(user.available_balance)+" · Tertahan "+formatCoin(user.reserved_balance)+" COIN";
   const status=document.createElement("p");status.className="muted";status.textContent="Status: "+user.account_status+" · Daftar: "+new Date(user.created_at).toLocaleString("id-ID");
   const view=document.createElement("button");view.type="button";view.className="secondary";view.textContent="LIHAT TRANSAKSI";view.addEventListener("click",()=>{ $("coinAdjustUserId").value=user.id;loadCoinTransactions(user.id);});
   card.append(title,balance,status,view);host.append(card);
  });
 }catch(e){$("coinUsersAdmin").textContent=e.message;}
}
async function loadCoinTransactions(userId=null){
 try{
  const data=await api("/api/admin/coin/transactions"+(userId?"?userId="+encodeURIComponent(userId):"")),host=$("coinTransactionsAdmin");host.replaceChildren();
  if(!data.transactions?.length){host.textContent="Belum ada transaksi.";return;}
  data.transactions.forEach(item=>{
   const row=document.createElement("div");row.style.cssText="padding:8px 0;border-bottom:1px solid #273244";
   const line=document.createElement("strong");line.textContent=item.username+" · "+(BigInt(String(item.amount??0))>0n?"+":"")+formatCoin(item.amount)+" COIN";
   const detail=document.createElement("p");detail.className="muted";detail.textContent=item.transaction_type+" · "+item.description+" · "+new Date(item.created_at).toLocaleString("id-ID");
   row.append(line,detail);host.append(row);
  });
 }catch(e){$("coinTransactionsAdmin").textContent=e.message;}
}
$("coinUserRefresh").onclick=loadCoinUsers;
$("coinAdjustSubmit").onclick=async()=>{
 const button=$("coinAdjustSubmit");button.disabled=true;
 try{
  const result=await api("/api/admin/coin/adjust",{method:"POST",body:JSON.stringify({userId:Number($("coinAdjustUserId").value),amount:Number($("coinAdjustAmount").value),reason:$("coinAdjustReason").value})});
  toast("Saldo berhasil disesuaikan. Saldo total: "+formatCoin(result.balance)+" COIN.");
  $("coinAdjustAmount").value="";$("coinAdjustReason").value="";
  await loadCoinUsers();await loadCoinTransactions(Number($("coinAdjustUserId").value));
 }catch(e){toast(e.message,true)}finally{button.disabled=false}
};
async function loadCoinRedemptions(){
 try{
  const data=await api("/api/admin/coin/redemptions"),host=$("coinRedemptionAdmin");host.replaceChildren();
  if(!(data.redemptions||[]).length){host.textContent="Belum ada permintaan penukaran.";return;}
  (data.redemptions||[]).forEach(item=>{
   const card=document.createElement("div");card.style.cssText="padding:12px 0;border-bottom:1px solid #273244";
   const title=document.createElement("strong");title.textContent="#"+item.id+" · "+item.username+" ("+item.roblox_username+")";
   const detail=document.createElement("p");detail.className="muted";detail.textContent=Number(item.coin_amount).toLocaleString("id-ID")+" COIN → "+Number(item.robux_amount).toLocaleString("id-ID")+" Robux · "+String(item.status).toUpperCase();
   const note=document.createElement("input");note.type="text";note.maxLength=240;note.placeholder="Catatan admin (opsional)";note.style.cssText="max-width:320px;width:100%;padding:8px;margin:4px 8px 4px 0";
   card.append(title,detail);
   if(item.admin_note){const previous=document.createElement("p");previous.className="muted";previous.textContent="Catatan: "+item.admin_note;card.append(previous);}
   const history=document.createElement("details");history.style.cssText="margin:8px 0;color:#cbd5e1";
   const summary=document.createElement("summary");summary.textContent="RIWAYAT STATUS ("+(item.events||[]).length+")";summary.style.cursor="pointer";
   const timeline=document.createElement("ol");timeline.style.cssText="margin:8px 0 8px 20px;padding:0";
   const eventLabels={requested:"Permintaan dibuat",approved:"Disetujui admin",rejected:"Ditolak · COIN dikembalikan",paid:"Robux ditandai sudah dibayar"};
   (item.events||[]).forEach(event=>{
    const entry=document.createElement("li");entry.style.cssText="margin:6px 0";
    const when=document.createElement("time");const date=new Date(event.createdAt);
    when.textContent=Number.isNaN(date.getTime())?"Waktu tidak tersedia":date.toLocaleString("id-ID");
    const description=document.createElement("span");description.textContent=" · "+(eventLabels[event.eventType]||event.eventType)+" · "+(event.actor||"Sistem");
    entry.append(when,description);
    if(event.note){const comment=document.createElement("div");comment.className="muted";comment.textContent="Catatan: "+event.note;entry.append(comment);}
    timeline.append(entry);
   });
   if(!(item.events||[]).length){const empty=document.createElement("li");empty.textContent="Belum ada riwayat aktivitas yang tercatat.";timeline.append(empty);}
   history.append(summary,timeline);card.append(history);
   if(item.status==="pending"||item.status==="approved"){
    const controls=document.createElement("div");controls.style.cssText="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px";controls.append(note);
    const addAction=(action,label)=>{const button=document.createElement("button");button.type="button";button.className="secondary";button.textContent=label;button.addEventListener("click",async()=>{button.disabled=true;try{await api("/api/admin/coin/redemptions/"+item.id+"/"+action,{method:"POST",body:JSON.stringify({note:note.value})});toast("Status penukaran #"+item.id+" diperbarui.");await loadCoinRedemptions();}catch(e){toast(e.message,true);button.disabled=false;}});controls.append(button);};
    if(item.status==="pending")addAction("approve","SETUJUI");
    if(item.status==="approved")addAction("paid","TANDAI SUDAH DIBAYAR");
    addAction("reject","TOLAK & KEMBALIKAN COIN");
    card.append(controls);
   }
   host.append(card);
  });
 }catch(e){$("coinRedemptionAdmin").textContent=e.message;}
}
async function loadCoinRewards(){
 try{const data=await api("/api/admin/coin/rewards");const host=$("coinRewardAdmin");host.replaceChildren();
  (data.rewards||[]).forEach(item=>{const row=document.createElement("div");row.style.cssText="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid #273244";
   const label=document.createElement("strong");label.textContent=rewardLabels[item.game_key]||item.game_key.replace(/_/g," ");
   const controls=document.createElement("div");controls.style.cssText="display:flex;align-items:center;gap:8px;flex-wrap:wrap";
   const amount=document.createElement("input");amount.type="number";amount.min="0";amount.max="1000000000";amount.step="1";amount.value=item.amount;amount.style.width="110px";amount.setAttribute("aria-label","Jumlah COIN "+label.textContent);
   const enabled=document.createElement("input");enabled.type="checkbox";enabled.checked=item.enabled;enabled.setAttribute("aria-label","Aktifkan hadiah "+label.textContent);
   const save=document.createElement("button");save.type="button";save.className="secondary";save.textContent="SIMPAN";save.addEventListener("click",async()=>{save.disabled=true;try{await api("/api/admin/coin/rewards/"+encodeURIComponent(item.game_key),{method:"PUT",body:JSON.stringify({amount:Number(amount.value),enabled:enabled.checked})});toast("Hadiah "+label.textContent+" diperbarui.");}catch(e){toast(e.message,true)}finally{save.disabled=false}});
   controls.append("COIN ",amount," Aktif ",enabled,save);row.append(label,controls);host.append(row);
  });
 }catch(e){$("coinRewardAdmin").textContent=e.message}
}
async function loadAdminRounds(){
 try{const data=await api("/api/admin/rounds");adminRoundsCache=data.rounds||[];renderAdmin()}
 catch(err){toast(err.message,true)}
}
function renderAdmin(){
 $("adminRounds").innerHTML=adminRoundsCache.map(r=>
  '<div class="admin-row"><div class="admin-round-info"><div><strong>'+esc(r.game_name)+' · '+esc(r.round_name)+'</strong> <small>('+esc(r.status)+')</small>'+(r.winner_username?' <small>· Pemenang: '+esc(r.winner_username)+'</small>':'')+'</div><div class="admin-secret">Kunci jawaban (CODE): <code>'+esc(String(r.code||"").toUpperCase())+'</code> <button type="button" class="copy-code secondary" data-copy-code="'+r.id+'">COPY CODE</button></div></div><div class="admin-actions">'+(r.status==="claimed"?'<strong>WINNER LOCKED</strong>':'<button class="secondary" data-action="'+(r.status==="open"?"close":"open")+'" data-id="'+r.id+'">'+(r.status==="open"?"Tutup":"Buka")+' ronde</button>')+'<button class="delete-round" data-delete-id="'+r.id+'">Hapus</button></div></div>'
 ).join("")||'<p class="muted">Belum ada ronde.</p>';
}
$("adminRounds").onclick=async e=>{
 const copy=e.target.closest("button[data-copy-code]");
 if(copy){
  const round=adminRoundsCache.find(r=>String(r.id)===copy.dataset.copyCode);
  if(!round)return;
  try{await navigator.clipboard.writeText(String(round.code||"").toUpperCase());toast("CODE berhasil disalin. Silakan paste ke Notepad.");}
  catch(err){toast("Gagal menyalin CODE. Periksa izin clipboard browser.",true)}
  return;
 }
 const del=e.target.closest("button[data-delete-id]");
 if(del){
  const id=del.dataset.deleteId;
  if(!confirm("Hapus ronde ini secara permanen? Jika ronde memiliki pemenang, riwayat pemenangnya juga akan terhapus."))return;
  del.disabled=true;
  try{await api(`/api/admin/rounds/${id}`,{method:"DELETE"});toast("Ronde berhasil dihapus.");await refresh()}
  catch(err){toast(err.message,true);del.disabled=false}
  return;
 }
 const b=e.target.closest("button[data-action]");
 if(!b)return;
 try{await api(`/api/admin/rounds/${b.dataset.id}/${b.dataset.action}`,{method:"POST"});toast("Status ronde diperbarui.");await refresh()}
 catch(err){toast(err.message,true)}
};
async function loadCoinIdentity(){
 try{
  const response=await fetch("/api/coin/me",{cache:"no-store"});
  if(!response.ok)return;
  const data=await response.json();
  const identity=String(data.user?.robloxUsername||"").trim();
  if(!identity)return;
  redeemUsername=identity;
  localStorage.setItem("omogek_redeem_username",identity);
  roundsCache.forEach(round=>participantNames.set(String(round.id),identity));
  refresh();
  sendRedeemHeartbeat();
 }catch(_){}
}
refresh();loadCoinIdentity();sendRedeemHeartbeat();setInterval(refresh,3000);setInterval(sendRedeemHeartbeat,20000);setInterval(refreshRedeemAdminOnline,10000);