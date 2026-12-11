// ==UserScript==
// @name         La Gerbe – Gestion creneaux (gescore)
// @namespace    lagerbe-gestion
// @version      1.4
// @description  Outil de GESTION manuelle, STRICTEMENT CLOISONNE du moteur lgcore. Par commande : "prendre" un creneau precis (surveillance TEMPS REEL jusqu'a la prise ou l'expiration) ou "annuler" (immediat). Flux ntfy dedie : topic ges_creneaux. Ne lit/n'ecrit AUCUNE cle du moteur sauf le modele (lgTpl) et le token ntfy (lgNtfyTok), en lecture seule. Profils : gesnat / geslal / gestho.
// @match        https://www.lagerbe.org/booking-calendar/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function(){
'use strict';

/* ================= CLOISONNEMENT : namespace + iframe propres ================= */
if(window.__lgGes && window.__lgGes.stop) try{ window.__lgGes.stop(); }catch(e){}
const G = window.__lgGes = { ver:'gescore1.4', jobs:{}, timers:[], stopped:false, cid:null };
G.stop = ()=>{ G.stopped=true; Object.values(G.jobs).forEach(j=>{ try{ j.stop=true; }catch(e){} }); (G.timers||[]).forEach(t=>{ try{clearTimeout(t);clearInterval(t);}catch(e){} }); };

/* ================= config (LECTURE SEULE du modele + token) ================= */
const LS=localStorage;
const SVC='ce68a55e-8a68-4eea-8cef-d0fb7e5833be';   /* service "Reservation de creneau ressourcerie" (meme backend) */
const APP=/^13d21c63/;                               /* app id du jeton d'acces Wix */
const DEFAULT_DUR=30;                                /* minutes d'attente par defaut pour "prendre" */
const HB=3600000;                                    /* rappel surveillance : toutes les 60 min */
const TOPIC='ges_creneaux';                          /* flux ntfy DEDIE (separe de laressourcerie) */

let TPL=null; try{ TPL=JSON.parse(LS.getItem('lgTpl')||'null'); }catch(e){}
const P_ = !TPL?'N':(TPL.who==='Lalia'||TPL.who==='L')?'L':(TPL.who==='Thomas'||TPL.who==='T'||TPL.who==='M')?'T':'N';
const TAG   = {N:'nat',L:'lal',T:'tho'}[P_];
const PNAME = {N:'Nathalie',L:'Lalia',T:'Thomas'}[P_];

/* ================= helpers ================= */
const pad=n=>String(n).padStart(2,'0');
const ymd=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
const ddmm=k=>k.slice(8,10)+'/'+k.slice(5,7);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
/* iframe DEDIEE (contourne le bridage fetch de Wix), distincte de celle du moteur */
const net=()=>{ let f=document.getElementById('__lgGesNet'); if(!f){ f=document.createElement('iframe'); f.id='__lgGesNet'; f.style.display='none'; f.src='about:blank'; document.body.appendChild(f); } return f.contentWindow.fetch.bind(f.contentWindow); };

/* ================= jeton Wix (comme le moteur, reactif) ================= */
let TOK=null,TOKEXP=0;
function decodeExp(inst){ try{ if(inst&&inst.indexOf('.')>0){ const p=JSON.parse(atob(inst.split('.')[1])); const e=p.expirationDate||p.exp; if(e) return (typeof e==='number')?e*1000:Date.parse(e); } }catch(e){} return 0; }
async function tok(force){ if(!force&&TOK&&TOKEXP&&Date.now()<TOKEXP-600000) return TOK;
  const j=await (await net()(location.origin+'/_api/v1/access-tokens',{credentials:'include',cache:'no-store'})).json();
  const k=Object.keys(j.apps||{}).find(x=>APP.test(x)); G.cid=j.contactId;
  TOK=k&&j.apps[k].instance; TOKEXP=decodeExp(TOK)||(Date.now()+4*3600000); return TOK; }

/* ================= appel API POST (meme backend que le moteur) ================= */
async function P(u,b){ const H={'accept':'application/json, text/plain, */*','content-type':'application/json','x-wix-brand':'wix','authorization':await tok(false)};
  if(TPL&&TPL.headers&&TPL.headers.commonconfig) H.commonconfig=TPL.headers.commonconfig;
  let r=await net()(location.origin+u,{method:'POST',credentials:'include',cache:'no-store',headers:H,body:JSON.stringify(b)});
  if(r.status===401||r.status===403){ H.authorization=await tok(true); r=await net()(location.origin+u,{method:'POST',credentials:'include',cache:'no-store',headers:H,body:JSON.stringify(b)}); }
  let j=null; try{ j=await r.json(); }catch(e){} return {st:r.status,j}; }

/* ---- lecture dispo d'une date ---- */
async function slots(d){ return P('/_api/service-availability/v2/time-slots',{serviceId:SVC,fromLocalDate:d+'T00:00:00',toLocalDate:d+'T23:59:59',timeZone:'Europe/Paris',includeNonBookable:true,shouldReturnAllResources:true}); }
/* ---- un numero est-il libre sur ce slot + quel est son id de ressource ? ---- */
function freeInfo(s,n){ if(!s) return {free:false,id:null}; const v=s.bookingPolicyViolations||{};
  const ok = s.bookable===true && s.remainingCapacity>0 && !Object.values(v).some(x=>x===true);
  let id=null; (s.availableResources||[]).flatMap(g=>g.resources||[]).forEach(r=>{ if(+String(r.name||'').replace(/\D/g,'')===n) id=r.id; });
  return {free: ok && !!id, id}; }

/* ================= ntfy DEDIE (topic ges_creneaux, token lu en local) ================= */
function gntfy(msg,prio){ try{ const h={'Content-Type':'application/json'}; const k=LS.getItem('lgNtfyTok'); if(k) h.Authorization='Bearer '+k.trim();
  fetch('https://ntfy.sh/',{method:'POST',headers:h,body:JSON.stringify({topic:TOPIC,title:'Gestion '+TAG,message:msg,priority:prio||3})}); }catch(e){} }

/* ================= PRENDRE : surveillance temps reel + prise a la liberation ================= */
async function grab(date,time,n,rid){
  const cb=JSON.parse(JSON.stringify(TPL.create)); const s=cb.createBookingsInfo[0].booking.bookedEntity.slot;
  const st=new Date(date+'T'+time+':00'), en=new Date(st.getTime()+15*60000);
  const f=x=>x.toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).replace(' ','T')+'.000';
  s.startDate=f(st); s.endDate=f(en); s.resource={id:rid,name:'Créneau '+pad(n)};
  const c=await P('/_api/bookings-service/v2/bulk/bookings/create',cb); const it=c.j&&c.j.results&&c.j.results[0];
  if(!(c.st===200&&it&&it.itemMetadata&&it.itemMetadata.success&&it.item&&it.item.id)) return false;
  const kb=JSON.parse(JSON.stringify(TPL.carts)); kb.catalogItems[0].catalogReference.catalogItemId=it.item.id;
  const kk=await P('/_api/cart-v2/v2/carts',kb); const cartId=kk.j&&kk.j.cart&&kk.j.cart.id; if(!cartId) return false;
  const od=await P('/_api/cart-v2/v2/carts/'+cartId+'/place-order',{cartId});
  return od.st===200;
}
function prendre(date,time,n,durMin){
  const id='P|'+date+'|'+time+'|'+n;
  if(G.jobs[id]){ status('deja en surveillance : '+ddmm(date)+' '+time+' créneau '+n); return; }
  const job={stop:false, start:Date.now(), dur:durMin*60000, label:ddmm(date)+' '+time+' c'+n};
  G.jobs[id]=job; refreshJobs();
  gntfy('surveillance prendre · '+TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' (jusqu\'à '+durMin+' min)',3);
  (async()=>{ let lastHb=Date.now();
    try{
      while(!job.stop && !G.stopped && Date.now()<job.start+job.dur){
        if(Date.now()-lastHb>=HB){ lastHb=Date.now(); gntfy('surveillance prendre · '+TAG+' · '+ddmm(date)+' '+time+' · créneau '+n,2); }
        let a; try{ a=await slots(date); }catch(e){ a={st:0}; }
        if(a.st===200){
          const s=((a.j&&a.j.timeSlots)||[]).find(x=>String(x.localStartDate).startsWith(date+'T'+time));
          const fi=freeInfo(s,n);
          if(fi.free){
            const tDet=Date.now();                                   /* top depart : detection de la liberation */
            const won=await grab(date,time,n,fi.id);
            if(won){ const secs=((Date.now()-tDet)/1000).toFixed(2); /* detection -> rdv confirme */
              gntfy('PRIS · '+ddmm(date)+' '+time+' · créneau '+n+' · '+TAG+' · confirmé en '+secs+'s (dès détection)',4);
              status('✅ PRIS créneau '+n+' ('+ddmm(date)+' '+time+') · confirmé en '+secs+'s'); delete G.jobs[id]; refreshJobs(); return; }
          }
        }
        await sleep(a.st===429?5000:80);   /* temps reel ~0,8s/cycle (lecture + 80ms) ; recule si 429 */
      }
      delete G.jobs[id]; refreshJobs();
      if(!job.stop){ gntfy('PRENDRE · '+ddmm(date)+' '+time+' · créneau '+n+' · '+TAG+' · DURÉE EXPIRÉE',4); status('⏱️ durée expirée sans prise : créneau '+n+' ('+ddmm(date)+' '+time+')'); }
      else status('surveillance arrêtée : créneau '+n+' ('+ddmm(date)+' '+time+')');
    }catch(e){ delete G.jobs[id]; refreshJobs(); status('erreur prendre : '+(e&&e.message)); }
  })();
}

/* ================= ANNULER : immediat ================= */
async function annuler(date,time,n){
  try{
    const r=await P('/_api/bookings-service/v2/bookings/query',{query:{filter:{startDate:{'$gte':new Date(date+'T00:00:00').toISOString()},status:{'$in':['CONFIRMED','PENDING']}},paging:{limit:100}}});
    const b=((r.j&&r.j.bookings)||[]).find(x=> (x.contactDetails||{}).contactId===G.cid
      && new Date(x.bookedEntity.slot.startDate).toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).slice(0,16)===date+' '+time
      && +String(x.bookedEntity.slot.resource.name).replace(/\D/g,'')===n );
    if(!b){ status('rien à annuler : créneau '+n+' du '+ddmm(date)+' '+time+' n\'est pas dans tes places'); gntfy(TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · RIEN À ANNULER (pas détenu)',3); return; }
    const c=await P('/_api/bookings-service/v2/bookings/'+b.id+'/cancel',{bookingId:b.id,participantNotification:{notifyParticipants:false},revision:b.revision});
    if(c.st===200){ gntfy(TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · ANNULÉ',3); status('✅ ANNULÉ créneau '+n+' ('+ddmm(date)+' '+time+')'); }
    else { gntfy(TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · ÉCHEC ANNULATION ('+c.st+')',4); status('⚠️ échec annulation ('+c.st+') : à faire à la main'); }
  }catch(e){ status('erreur annuler : '+(e&&e.message)); }
}

/* ================= parsing des commandes ================= */
function parseDate(s){ if(!s) return null; const m=s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/); if(!m) return null;
  const d=+m[1], mo=+m[2]; let y=m[3]?+m[3]:null; if(y!=null&&y<100) y+=2000; const now=new Date(); if(y==null) y=now.getFullYear();
  if(!(d>=1&&d<=31&&mo>=1&&mo<=12)) return null; let dt=new Date(y,mo-1,d); if(isNaN(dt)) return null;
  if(m[3]==null && dt.getTime()<now.getTime()-86400000) dt=new Date(y+1,mo-1,d);   /* annee omise + deja passee -> annee suivante */
  return ymd(dt); }
function parseCmd(line){ const t=line.trim().split(/\s+/); const act=(t[0]||'').toLowerCase();
  if(act!=='prendre'&&act!=='annuler'&&act!=='stop') return {err:'Format : "prendre JJ/MM HH:MM N [minutes]"  ou  "annuler JJ/MM HH:MM N"'};
  const date=parseDate(t[1]); if(!date) return {err:'date invalide (ex : 17/12 ou 17/12/2026)'};
  const tm=(t[2]||'').match(/^(\d{1,2}):(\d{2})$/); if(!tm) return {err:'heure invalide (ex : 14:00)'};
  const time=pad(+tm[1])+':'+tm[2];
  const n=+t[3]; if(!(n>=1&&n<=12)) return {err:'créneau invalide (1 à 12)'};
  const dur = act==='prendre' ? (t[4]!=null&&+t[4]>0?+t[4]:DEFAULT_DUR) : 0;
  return {act,date,time,n,dur}; }

function exec(line){ if(!line||!line.trim()) return;
  if(!TPL){ status('⚠️ modèle (lgTpl) manquant : copie-le depuis le profil '+ (TAG||'nat/lal/tho') +' correspondant.'); return; }
  const c=parseCmd(line); if(c.err){ status(c.err); return; }
  if(c.act==='annuler'){ const id='P|'+c.date+'|'+c.time+'|'+c.n;
    if(G.jobs[id]){ G.jobs[id].stop=true; status('surveillance arrêtée : '+ddmm(c.date)+' '+c.time+' créneau '+c.n); gntfy('surveillance ARRÊTÉE · '+TAG+' · '+ddmm(c.date)+' '+c.time+' · créneau '+c.n,3); }   /* une surveillance en cours ? -> on l'arrete */
    else { status('annulation en cours…'); annuler(c.date,c.time,c.n); } }                                                                                                                                              /* sinon -> on annule la reservation detenue */
  else if(c.act==='stop'){ const id='P|'+c.date+'|'+c.time+'|'+c.n; if(G.jobs[id]){ G.jobs[id].stop=true; status('arrêt de la surveillance : '+ddmm(c.date)+' '+c.time+' créneau '+c.n); } else status('aucune surveillance pour '+ddmm(c.date)+' '+c.time+' créneau '+c.n); }
  else { status('surveillance lancée : '+ddmm(c.date)+' '+c.time+' créneau '+c.n+' pendant '+c.dur+' min'); prendre(c.date,c.time,c.n,c.dur); }
}

/* ================= interface (champ de commande sur la page) ================= */
function status(s){ try{ const el=document.getElementById('lgGesStatus'); if(el) el.textContent=s; }catch(e){} }
function refreshJobs(){ try{ const el=document.getElementById('lgGesJobs'); if(!el) return; const ks=Object.keys(G.jobs);
  if(!ks.length){ el.innerHTML=''; return; }
  el.innerHTML='⏳ en surveillance : '+ks.map(id=>'<span data-id="'+id+'" style="cursor:pointer;text-decoration:underline" title="cliquer pour arrêter">'+G.jobs[id].label+'</span>').join(' · ');
  el.querySelectorAll('span[data-id]').forEach(sp=>sp.onclick=()=>{ const j=G.jobs[sp.getAttribute('data-id')]; if(j){ j.stop=true; status('arrêt demandé : '+j.label); } });
}catch(e){} }
function ui(){ if(document.getElementById('lgGesBox')) return;
  const box=document.createElement('div'); box.id='lgGesBox';
  box.style.cssText='position:fixed;right:10px;bottom:46px;z-index:2147483647;background:#1b4332;color:#fff;font:13px system-ui;padding:10px;border-radius:8px;width:340px;box-shadow:0 3px 12px rgba(0,0,0,.45)';
  box.innerHTML='<div style="font-weight:700;margin-bottom:6px">🌾 Gestion créneaux · '+(TPL?PNAME:'⚠️ lgTpl manquant')+'</div>'
    +'<input id="lgGesIn" placeholder="prendre 17/12 14:00 5 240   /   annuler 17/12 14:00 5" style="width:100%;box-sizing:border-box;padding:6px;border-radius:4px;border:none;margin-bottom:5px;font:13px system-ui">'
    +'<button id="lgGesRun" style="width:100%;padding:7px;border:none;border-radius:4px;background:#2d6a4f;color:#fff;font-weight:700;cursor:pointer">Lancer</button>'
    +'<div id="lgGesStatus" style="margin-top:7px;font-size:12px;opacity:.95;min-height:16px"></div>'
    +'<div id="lgGesJobs" style="margin-top:4px;font-size:11px;opacity:.85"></div>';
  document.body.appendChild(box);
  const inp=box.querySelector('#lgGesIn'), run=box.querySelector('#lgGesRun');
  const go=()=>{ const v=inp.value; inp.value=''; exec(v); };
  run.onclick=go; inp.addEventListener('keydown',e=>{ if(e.key==='Enter'){ e.preventDefault(); go(); } });
  refreshJobs();
}

/* commande aussi pilotable par console : __lgGes.exec('prendre 17/12 14:00 5 240') */
G.exec=exec;

/* ===== pilotage A DISTANCE par le depot (commandes via GitHub raw, SANS token) =====
   Je depose les commandes dans ges_commandes.json ; ce profil le relit et execute
   UNIQUEMENT celles marquees pour son TAG (nat/lal/tho). Dedup par id en localStorage.
   Au 1er passage (lgGesDone absent), on enregistre le backlog SANS l'executer (amorcage),
   pour qu'une reinstallation ne rejoue jamais l'historique. */
const CMD_URL='https://raw.githubusercontent.com/productsmarcus/tableau/main/ges_commandes.json';
const CMD_MS=8000;
function cmdDone(){ try{ return JSON.parse(LS.getItem('lgGesDone')||'[]'); }catch(e){ return []; } }
function cmdMark(id){ try{ const d=cmdDone(); if(!d.includes(id)){ d.push(id); while(d.length>300) d.shift(); LS.setItem('lgGesDone',JSON.stringify(d)); } }catch(e){} }
async function pollCmds(){ if(G.stopped) return;
  /* URL canonique SANS query : GitHub purge son CDN a chaque push dessus (frais en quelques s).
     Un ?t= fabriquerait au contraire une variante figee non purgee -> on l'evite. */
  let data; try{ const r=await fetch(CMD_URL,{cache:'no-store'}); if(!r.ok) return; data=await r.json(); }catch(e){ return; }
  const first = LS.getItem('lgGesDone')==null;             /* tout premier passage de ce profil */
  const done = cmdDone();
  (data.commands||[]).forEach(c=>{
    if(!c||!c.id||c.profile!==TAG||done.includes(c.id)) return;
    cmdMark(c.id);
    if(first) return;                                      /* amorcage : on note sans executer */
    status('↩ commande reçue : '+c.cmd);
    try{ exec(c.cmd); }catch(e){ status('erreur commande : '+(e&&e.message)); }
  });
  if(LS.getItem('lgGesDone')==null) LS.setItem('lgGesDone','[]');  /* amorcage garanti meme si fichier vide */
}
G.pollCmds=pollCmds;

/* ================= demarrage ================= */
function boot(){ ui();
  (async()=>{ try{ if(!TPL){ status('⚠️ modèle (lgTpl) manquant : copie-le depuis le profil nat/lal/tho correspondant.'); return; }
    await tok(true);
    const tplCid = TPL.create && TPL.create.createBookingsInfo[0].booking.contactDetails.contactId;
    if(tplCid && G.cid && G.cid!==tplCid) status('⚠️ compte connecté ≠ modèle ('+PNAME+'). Reconnecte le bon compte avant d\'agir.');
    else status('prêt · compte '+PNAME+' · tape une commande');
  }catch(e){ status('init : '+(e&&e.message)); } })();
  try{ pollCmds(); G.timers.push(setInterval(pollCmds,CMD_MS)); }catch(e){}   /* ecoute des commandes a distance */
}
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',boot); else boot();

})();
