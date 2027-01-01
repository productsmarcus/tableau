// ==UserScript==
// @name         La Gerbe – Gestion creneaux (gescore)
// @namespace    lagerbe-gestion
// @version      1.7.12
// @description  Outil de GESTION manuelle, STRICTEMENT CLOISONNE du moteur lgcore. Par commande : "prendre" un creneau precis (surveillance TEMPS REEL jusqu'a la prise ou l'expiration) ou "annuler" (immediat). Flux ntfy dedie : topic ges_creneaux. Ne lit/n'ecrit AUCUNE cle du moteur sauf le modele (lgTpl) et le token ntfy (lgNtfyTok), en lecture seule. Profils : gesnat / geslal / gestho.
// @match        https://www.lagerbe.org/booking-calendar/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function(){
'use strict';

/* ================= CLOISONNEMENT : namespace + iframe propres ================= */
if(window.__lgGes && window.__lgGes.stop) try{ window.__lgGes.stop(); }catch(e){}
const G = window.__lgGes = { ver:'gescore1.7.12', jobs:{}, timers:[], stopped:false, cid:null };
G.stop = ()=>{ G.stopped=true; try{ G.es&&G.es.close(); }catch(e){} Object.values(G.jobs).forEach(j=>{ try{ j.stop=true; }catch(e){} }); (G.timers||[]).forEach(t=>{ try{clearTimeout(t);clearInterval(t);}catch(e){} }); };

/* ================= config (LECTURE SEULE du modele + token) ================= */
const LS=localStorage;
const SVC='ce68a55e-8a68-4eea-8cef-d0fb7e5833be';   /* service "Reservation de creneau ressourcerie" (meme backend) */
const APP=/^13d21c63/;                               /* app id du jeton d'acces Wix */
const DEFAULT_DUR=30;                                /* minutes d'attente par defaut pour "prendre" */
const HB=3600000;                                    /* rappel surveillance : toutes les 60 min */
const TOPIC='ges_creneaux';                          /* flux ntfy DEDIE (separe de laressourcerie) */
const CMD_TOPIC='ges_commandes';                     /* 1.6 : commandes temps reel (sujet RESERVE, ecriture interdite aux anonymes) */
const CMD_MAXAGE=30*60000;                           /* 1.6 : une commande plus vieille que 30 min n'est jamais executee */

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
  noteEntetes(u,r);   /* 1.7.7 */
  let j=null; try{ j=await r.json(); }catch(e){} return {st:r.status,j}; }

/* ================= 1.7.7 (30/12, Marc) : EN-TETES DE QUOTA DE WIX =================
   A chaque REPONSE de Wix deja recue, note Retry-After et tout en-tete dont le nom contient "ratelimit", avec l'adresse
   appelee (sans parametres ni identifiants). Aucun appel en plus ; rien d'autre n'est lu : ni en-tetes de la demande,
   ni jeton, ni cookie. Une erreur ici ne peut pas gener une prise.
   Publie : dans "VU LIBRE, REFUSÉ (quota)" (les 3 ges) et dans un releve (gesnat seul).
   1.7.8 (Marc) : le releve ne part que si les en-tetes ont change depuis le dernier publie (lgGesEntSig ; vide = aucun), un par heure au plus. */
G.hd={}; G.h429={nb:0,last:null}; G.ref=null;
function noteEntetes(u,r){ try{ const v=[];
  r.headers.forEach((x,k)=>{ if(/^retry-after$|rate-?limit/i.test(k)) v.push(k+'='+String(x).slice(0,80)); });
  const a=u.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi,'…'), e={t:Date.now(),st:r.status,a,v};
  G.hd[a]=e; if(r.status===429){ G.h429.nb++; G.h429.last=e; if(/bookings\/create$/.test(a)) G.ref=e; } }catch(x){} }
const direEnt=e=>e.v.length?e.v.join(', '):'aucun en-tête de quota';
const court=a=>a.split('/').slice(-2).join('/');
const REL_KEY='lgGesEntH', REL_MIN=55;               /* cle = dernier creneau horaire (de HH:55 a HH:55) ou un releve est parti */
function releveEntetes(){ try{ if(G.stopped) return; const now=Date.now(), h=String(Math.floor((now-REL_MIN*60000)/3600000));
  const l=Object.values(G.hd).filter(e=>now-e.t<3600000); if(LS.getItem(REL_KEY)===h||!l.length) return;
  const avec=l.filter(e=>e.v.length), q=G.h429;
  const sig=[...new Set(avec.concat(q.last&&q.last.v.length?[q.last]:[]).map(e=>e.a+' '+e.st+' '+e.v.join(',')))].sort().join('|');
  if(sig===(LS.getItem('lgGesEntSig')||'')) return;
  LS.setItem('lgGesEntSig',sig); LS.setItem(REL_KEY,h); G.h429={nb:0,last:null};
  gntfy('EN-TÊTES QUOTA Wix · '+TAG+' · '
    +(avec.length?avec.map(e=>court(e.a)+' ('+e.st+' à '+hms(e.t)+') : '+direEnt(e)).join(' · ')
      :'Wix n\'en envoie aucun (ni retry-after, ni ratelimit) · vérifié sur '+l.map(e=>court(e.a)+' ('+e.st+' à '+hms(e.t)+')').join(', '))
    +' · '+(q.nb?q.nb+' refus 429 depuis le dernier relevé, dernier à '+hms(q.last.t)+' sur '+q.last.a+' : '+direEnt(q.last):'aucun refus 429 depuis le dernier relevé'),2,1);
}catch(x){} }

/* ---- lecture dispo d'une date ---- */
async function slots(d){ return P('/_api/service-availability/v2/time-slots',{serviceId:SVC,fromLocalDate:d+'T00:00:00',toLocalDate:d+'T23:59:59',timeZone:'Europe/Paris',includeNonBookable:true,shouldReturnAllResources:true}); }
/* 1.6 : carte numero -> id de ressource (stable), apprise a chaque lecture, gardee dans lgGesRid.
   Amorcage en LECTURE SEULE depuis lgResIds (carte du moteur, si le profil en a une). */
let RID={}; try{ RID=Object.assign({},JSON.parse(LS.getItem('lgResIds')||'{}'),JSON.parse(LS.getItem('lgGesRid')||'{}')); }catch(e){}
function learnIds(a){ let ch=0; ((a&&a.j&&a.j.timeSlots)||[]).forEach(s=>(s.availableResources||[]).flatMap(g=>g.resources||[]).forEach(r=>{ const n=+String(r.name||'').replace(/\D/g,''); if(n&&r.id&&RID[n]!==r.id){ RID[n]=r.id; ch=1; } })); if(ch) try{ LS.setItem('lgGesRid',JSON.stringify(RID)); }catch(e){} }
/* ---- un numero est-il libre sur ce slot + quel est son id de ressource ? ---- */
function freeInfo(s,n){ if(!s) return {free:false,id:null}; const v=s.bookingPolicyViolations||{};
  const ok = s.bookable===true && s.remainingCapacity>0 && !Object.values(v).some(x=>x===true);
  let id=null; (s.availableResources||[]).flatMap(g=>g.resources||[]).forEach(r=>{ if(+String(r.name||'').replace(/\D/g,'')===n) id=r.id; });
  return {free: ok && !!id, id}; }

/* ================= ntfy DEDIE (topic ges_creneaux, token lu en local) ================= */
/* 16/12 : ntfy.sh refuse (403) les envois partant d'une page lagerbe.org -> si le userscript « La Gerbe – relais ntfy »
   est installe, l'envoi passe par son iframe ntfy.sh (__lgNtfyPost) ; sinon envoi direct comme avant. */
function lgNtfyPost(h,b){ const f=window.__lgNtfyPost; return f?f('https://ntfy.sh/',h,b):fetch('https://ntfy.sh/',{method:'POST',headers:h,body:b}); }
/* 1.7.4 (17/12) : alerte=1 -> le message part AUSSI sur lg_alertes (sujet leger suivi sur l'iPhone) ; ges_creneaux inchange */
function gntfy(msg,prio,alerte){ try{ const h={'Content-Type':'application/json'}; const k=LS.getItem('lgNtfyTok'); if(k) h.Authorization='Bearer '+k.trim();
  if(alerte) lgNtfyPost(h,JSON.stringify({topic:'lg_alertes',title:'Gestion '+TAG,message:msg,priority:prio||3})).catch(()=>{});
  lgNtfyPost(h,JSON.stringify({topic:TOPIC,title:'Gestion '+TAG,message:msg,priority:prio||3})); }catch(e){} }

/* ================= 1.6.3 : MES PLACES -> tableau (envoi a SENS UNIQUE) =================
   Toutes les 4 min et apres chaque prise/annulation : lit les places du compte (seance principale de chaque date)
   et les publie sur laressourcerie au format du moteur (#lg e=mine d=.. o=3 p=T), pour qu'obs1 et le tableau les voient.
   N'attend aucune reponse et ne lit rien de la flotte : si la flotte est arretee, gescore fonctionne pareil. */
const PL_MS=240000;                                  /* < 5 min : obs1 relit les 5 dernieres min de ntfy a chaque F5 */
const mainH=k=>new Date(k+'T12:00:00').getDay()===6?'10:00':'14:00';
G.pub={};                                            /* derniere liste publiee par date */
async function publierPlaces(){ try{
  if(G.stopped||!G.acctOk||!G.cid) return;
  if(G.holdPub&&Date.now()<G.holdPub) return;   /* 1.7 : pas de publication pendant le tir de la flotte apres une liberation auto (voir AUTO-LIB) */
  const today=ymd(new Date());
  const r=await P('/_api/bookings-service/v2/bookings/query',{query:{filter:{startDate:{'$gte':new Date(today+'T00:00:00').toISOString()},status:{'$in':['CONFIRMED','PENDING']}},paging:{limit:100}}});
  if(r.st!==200) return;
  const by={};
  ((r.j&&r.j.bookings)||[]).forEach(b=>{ if((b.contactDetails||{}).contactId!==G.cid) return;
    const loc=new Date(b.bookedEntity.slot.startDate).toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).slice(0,16); const k=loc.slice(0,10);
    if(loc.slice(11)!==mainH(k)) return; const n=+String(b.bookedEntity.slot.resource.name).replace(/\D/g,''); if(n) (by[k]=by[k]||[]).push(n); });
  const dates=new Set(Object.keys(by).concat(Object.keys(G.pub)));
  const h={'Content-Type':'application/json'}; const tk=LS.getItem('lgNtfyTok'); if(tk) h.Authorization='Bearer '+tk.trim();
  for(const k of dates){ const ns=(by[k]||[]).sort((a,b)=>a-b);
    if(!ns.length) delete G.pub[k]; else G.pub[k]=ns;     /* une date videe est publiee une fois (o=0) puis oubliee */
    lgNtfyPost(h,JSON.stringify({topic:'laressourcerie',title:'La Gerbe – ges'+TAG+' : mes places',message:PNAME+' '+k+' : '+(ns.map(pad).join(', ')||'rien')+'\n\n#lg e=mine d='+k+' o='+(ns.join('.')||'0')+' p='+P_+' r=ges'+TAG+' t='+Date.now(),priority:1})).catch(()=>{}); }
}catch(e){} }

/* ================= PRENDRE : surveillance temps reel + prise a la liberation ================= */
async function grab(date,time,n,rid,porte){
  const cb=JSON.parse(JSON.stringify(TPL.create)); const s=cb.createBookingsInfo[0].booking.bookedEntity.slot;
  const st=new Date(date+'T'+time+':00'), en=new Date(st.getTime()+15*60000);
  const f=x=>x.toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).replace(' ','T')+'.000';
  s.startDate=f(st); s.endDate=f(en); s.resource={id:rid,name:'Créneau '+pad(n)};
  const t0=Date.now();
  const c=await P('/_api/bookings-service/v2/bulk/bookings/create',cb); if(c.st===429) G.last429=Date.now(); const it=c.j&&c.j.results&&c.j.results[0];
  if(!(c.st===200&&it&&it.itemMetadata&&it.itemMetadata.success&&it.item&&it.item.id)) return false;
  if(porte&&!porte()) return false;   /* 1.7.3 (forcer en parallele) : un seul panier/commande */
  const t1=Date.now(); const kb=JSON.parse(JSON.stringify(TPL.carts)); kb.catalogItems[0].catalogReference.catalogItemId=it.item.id;
  const kk=await P('/_api/cart-v2/v2/carts',kb); const cartId=kk.j&&kk.j.cart&&kk.j.cart.id; if(!cartId) return false;
  const t2=Date.now(); const od=await P('/_api/cart-v2/v2/carts/'+cartId+'/place-order',{cartId});
  const sx=x=>(x/1000).toFixed(2); G.lastSteps='création '+sx(t1-t0)+' · panier '+sx(t2-t1)+' · commande '+sx(Date.now()-t2)+' s';   /* 1.6.4 : detail du temps par etape */
  return od.st===200;
}
/* etiquette d'un jeu de creneaux : "5" / "1,2,3" (OU) / "1+2+3" (ET) */
function numsLabel(nums,mode){ return nums.join(mode==='all'?'+':(mode==='any'?',':'')); }
function jobId(date,time,nums,mode){ return 'P|'+date+'|'+time+'|'+numsLabel(nums,mode); }
function motCreneaux(nums,mode){ return mode==='all' ? 'créneaux '+nums.join('+')
  : mode==='any' ? 'créneaux '+nums.join(' ou ')+' (une parmi)'
  : 'créneau '+nums[0]; }

/* 1.6 : VEILLES PERSISTANTES. Chaque surveillance est notee dans localStorage.lgGesVeilles
   (date, heure, numeros restants, mode, heure de fin). Apres un F5 / une mise a jour,
   le demarrage relance celles dont la fin n'est pas passee, pour le temps qui reste. */
function vAll(){ try{ return JSON.parse(LS.getItem('lgGesVeilles')||'{}'); }catch(e){ return {}; } }
function vSave(id,j){ try{ const v=vAll(); v[id]={date:j.date,time:j.time,nums:j.pending,mode:j.mode,end:j.start+j.dur}; LS.setItem('lgGesVeilles',JSON.stringify(v)); }catch(e){} }
function vDel(id){ try{ const v=vAll(); if(v[id]){ delete v[id]; LS.setItem('lgGesVeilles',JSON.stringify(v)); } }catch(e){} }
function vResume(){ const v=vAll(); const now=Date.now(); let n=0;
  for(const id in v){ const r=v[id]; vDel(id);
    if(!r||!(r.end>now+60000)||!r.nums||!r.nums.length) continue;
    const mode = r.nums.length<2 ? 'one' : r.mode;
    prendre(r.date,r.time,r.nums,mode,Math.round((r.end-now)/60000)); n++; }
  if(n) status('reprise après rechargement : '+n+' surveillance(s) relancée(s)'); }

/* ================= 1.7.5 : SIGNAL DE SORTIE D'OBS1 =================
   obs1 annonce la sortie d'une seance sur laressourcerie (#lg e=sortie d=<date> f=<numeros vus libres> r=obs1).
   Une veille "prendre" ACTIVE sur l'horaire principal de cette date, et sur un des numeros de f, tente alors sa prise
   sans attendre sa propre lecture. La liste vaut 3 s au plus et s'efface des que la lecture de la veille voit des numeros
   libres (meme regle que les tireurs lgcore, SIGF). Sans veille, sans f, message de plus de 10 s : rien ne se passe.
   Si le signal n'arrive pas (flotte arretee, ntfy coupe), la veille fonctionne exactement comme en 1.7.4. */
const SIG_MS=3000, SIG_AGE=10000;
G.sig={};
function onSignal(txt,now){ const t=String(txt||'').match(/#lg ([^\n]+)/); if(!t) return;
  const g={}; t[1].split(' ').forEach(kv=>{ const i=kv.indexOf('='); if(i>0) g[kv.slice(0,i)]=kv.slice(i+1); });
  if(g.e!=='sortie'||g.r!=='obs1'||!/^\d{4}-\d\d-\d\d$/.test(g.d||'')) return;
  if(!(Math.abs(now-(+g.t))<=SIG_AGE)) return;       /* message ancien rejoue par une reconnexion : ignore */
  const f=String(g.f||'').split('.').map(Number).filter(n=>n>=1&&n<=12); if(!f.length) return;
  G.sig[g.d]={f,until:now+SIG_MS};
  for(const id in G.jobs){ const j=G.jobs[id]; if(!j.wake||j.stop||j.date!==g.d||j.time!==mainH(g.d)) continue;
    const ns=j.pending.filter(n=>f.includes(n)); if(!ns.length) continue;
    j.wake(); gntfy('SIGNAL obs1 · '+TAG+' · '+j.label+' · tir direct sur '+ns.join(', '),2); } }
function listenSig(){ if(G.stopped) return; try{
  const es=G.es=new EventSource('https://ntfy.sh/laressourcerie/sse?since=30s');
  es.onmessage=ev=>{ try{ onSignal(JSON.parse(ev.data).message,Date.now()); }catch(e){} try{ calSignal(JSON.parse(ev.data).message,Date.now()); }catch(e){} };
  es.onerror=()=>{ if(es.readyState===2&&!G.stopped) G.timers.push(setTimeout(listenSig,5000)); };
}catch(e){ G.timers.push(setTimeout(listenSig,5000)); } }
/* attend p, ou null si un signal reveille la veille avant */
const ouSignal=(job,p)=>new Promise((res,rej)=>{ job.wake=()=>res(null); p.then(res,rej); });

/* ================= 1.7.6 (30/12, Marc) : RAFALE PENDANT UN BLOCAGE DE QUOTA =================
   Une veille voit son numero LIBRE mais Wix refuse la creation par un 429 (quota) : elle insiste a ~1 essai/s,
   puis a ~3/s dans les 5 min avant l'heure pleine (et jusqu'a 3 s apres), quand le quota revient (regle de Marc). Un essai a la fois : jamais deux reservations. Jamais sur un numero qui n'est plus vu libre
   (lecture en continu a cote, 1,5 s d'age au plus). Le 1er refus et le total des refus sont publies. */
/* 1.7.9 (30/12, Marc) : ~3 essais/s DES le premier refus 429, et plus seulement dans les 5 min avant l'heure pleine. */
const RAF_MS=300;
const rafale=job=>!!(job.q&&job.q.on);
async function lire(job,date){ const lit=()=>slots(date).then(r=>{ if(r.st===200) job.la={a:r,t:Date.now()}; return r; });
  if(!rafale(job)||!job.la||Date.now()-job.la.t>1500) return lit();
  if(!job.rd&&Date.now()-job.la.t>400) job.rd=lit().catch(()=>{}).finally(()=>{ job.rd=null; });
  return job.la.a; }
const hms=t=>new Date(t).toTimeString().slice(0,8);
function refus(job,n){ const now=Date.now(); if(!job.q){ job.q={t0:now,nb:0,ns:[]}; gntfy('VU LIBRE, REFUSÉ (quota) · '+TAG+' · '+ddmm(job.date)+' '+job.time+' · créneau '+n+' · j\'insiste'+(G.ref?' · réponse Wix : '+direEnt(G.ref)+' · adresse refusée '+G.ref.a:''),4,1); }
  job.q.nb++; job.q.last=now; if(!job.q.ns.includes(n)) job.q.ns.push(n); }
function finRefus(job,why){ const q=job.q; if(!q) return; job.q=null; gntfy('fin des refus (quota) · '+TAG+' · '+ddmm(job.date)+' '+job.time+' · créneau '+q.ns.join('+')+' · '+q.nb+' essais refusés de '+hms(q.t0)+' à '+hms(q.last)+' · '+why,3,1); }

/* PRENDRE : surveille 1..N creneaux (meme date/heure) et prend selon le mode :
   'one' = un seul creneau ; 'any' (OU) = prend le 1er libre puis s'arrete ;
   'all' (ET) = prend chacun des qu'il se libere, jusqu'a tous les avoir (ou expiration).
   Une seule lecture par cycle couvre tous les creneaux -> meme cout quota qu'un seul. */
function prendre(date,time,nums,mode,durMin){
  const id=jobId(date,time,nums,mode); const lbl=numsLabel(nums,mode); const mot=motCreneaux(nums,mode);
  if(G.jobs[id]){ status('déjà en surveillance : '+ddmm(date)+' '+time+' c'+lbl); return; }
  const job={stop:false, start:Date.now(), dur:durMin*60000, date, time, nums:nums.slice(), mode, pending:nums.slice(), label:ddmm(date)+' '+time+' c'+lbl};
  G.jobs[id]=job; refreshJobs(); vSave(id,job);
  gntfy('surveillance prendre · '+TAG+' · '+ddmm(date)+' '+time+' · '+mot+' (jusqu\'à '+durMin+' min)',3);
  (async()=>{ let lastHb=Date.now(); const got=[];
    try{
      while(!job.stop && !G.stopped && Date.now()<job.start+job.dur){
        if(Date.now()-lastHb>=HB){ lastHb=Date.now(); gntfy('surveillance prendre · '+TAG+' · '+ddmm(date)+' '+time+' · '+mot,2); }
        const tC=Date.now(); let r4=false;   /* 1.7.6 */
        let a; try{ const s0=time===mainH(date)?G.sig[date]:null;
          if(s0&&job.sg!==s0&&Date.now()<s0.until) a=null; else a=await ouSignal(job,lire(job,date)); job.sg=time===mainH(date)?G.sig[date]:null; }catch(e){ a={st:0}; }
        const sg=time===mainH(date)?G.sig[date]:null, sgOn=!!sg&&Date.now()<sg.until;   /* 1.7.5 */
        if(!a) a={st:0};                                  /* reveil par le signal : pas de lecture ce tour-ci */
        if(a.st===200||sgOn){ learnIds(a);
          const s=((a.j&&a.j.timeSlots)||[]).find(x=>String(x.localStartDate).startsWith(date+'T'+time));
          if(a.st===200) try{ autoSee(date,time,s); }catch(e){}   /* 1.7 : la veille note l'ouverture et la sortie des 1 a 4 (aucune lecture en plus) */
          const vus=sgOn&&[1,2,3,4,5,6,7,8,9,10,11,12].some(n=>freeInfo(s,n).free);   /* ma lecture voit des numeros libres -> elle remplace la liste d'obs1 */
          for(const n of job.pending.slice()){            /* parcourt les creneaux encore a prendre */
            if(job.stop) break;
            const fi=freeInfo(s,n); const parSig=!fi.free&&sgOn&&!vus&&Date.now()<sg.until&&sg.f.includes(n)&&!!RID[n]; if(parSig) fi.id=RID[n];
            if(fi.free||parSig){
              const tDet=Date.now();                      /* top depart : detection de la liberation */
              const won=parSig?await grab(date,time,n,fi.id).catch(()=>false):await grab(date,time,n,fi.id);   /* une erreur reseau pendant l'essai au signal n'arrete pas la veille */
              if(!won&&G.last429>=tDet){ r4=true; refus(job,n); }
              if(won){ const secs=((Date.now()-tDet)/1000).toFixed(2);   /* detection -> rdv confirme */
                got.push(n); job.pending=job.pending.filter(x=>x!==n); vSave(id,job);
                gntfy('PRIS · '+ddmm(date)+' '+time+' · créneau '+n+' · '+TAG+' · confirmé en '+secs+'s ('+(parSig?'dès signal obs1':'dès détection')+') · '+(G.lastSteps||''),4,1); finRefus(job,'pris le '+n);
                status('✅ PRIS créneau '+n+' ('+ddmm(date)+' '+time+') · confirmé en '+secs+'s'+(mode==='all'&&job.pending.length?' · reste '+job.pending.join('+'):''));
                refreshJobs(); publierPlaces();
                if(mode!=='all'){ delete G.jobs[id]; vDel(id); refreshJobs(); return; }        /* 'one'/'any' : une prise suffit */
                if(!job.pending.length){ delete G.jobs[id]; vDel(id); refreshJobs(); return; } /* 'all' : tous pris */
              }
            }
          }
        }
        if(job.q){ if(a.st===200||sgOn) job.q.on=r4; if(!r4&&a.st===200&&Date.now()-job.q.last>10000) finRefus(job,'plus libre'); }
        await ouSignal(job,sleep(a.st===429?5000:rafale(job)?Math.max(20,RAF_MS-(Date.now()-tC)):80));   /* temps reel ~0,8s/cycle (lecture + 80ms) ; recule si 429 */
      }
      finRefus(job,job.stop?'surveillance arrêtée':'fin de la surveillance'); delete G.jobs[id]; refreshJobs();
      if(G.stopped) return;                 /* script remplace dans la page : la veille reste notee, la nouvelle instance la reprend */
      vDel(id);
      if(job.stop){ status('surveillance arrêtée : '+ddmm(date)+' '+time+' c'+lbl); }
      else if(mode==='all'){
        if(got.length){ gntfy('PRENDRE · '+ddmm(date)+' '+time+' · '+TAG+' · pris '+got.join('+')+' · NON PRIS '+job.pending.join('+')+' · DURÉE EXPIRÉE',4); status('⏱️ durée expirée · pris '+got.join('+')+' · reste '+job.pending.join('+')); }
        else { gntfy('PRENDRE · '+ddmm(date)+' '+time+' · créneaux '+nums.join('+')+' · '+TAG+' · DURÉE EXPIRÉE (aucun pris)',4); status('⏱️ durée expirée sans prise · créneaux '+nums.join('+')); }
      }
      else { gntfy('PRENDRE · '+ddmm(date)+' '+time+' · '+mot+' · '+TAG+' · DURÉE EXPIRÉE',4); status('⏱️ durée expirée sans prise · '+mot); }
    }catch(e){ delete G.jobs[id]; vDel(id); refreshJobs(); status('erreur prendre : '+(e&&e.message)); }
  })();
}

/* ================= 1.7.10 (01/01, Marc) : NUMEROS DE COMMANDE WIX =================
   Lit les dernieres commandes DU COMPTE (donc aussi celles des tireurs du meme compte, perdantes comprises) et publie sur
   ges_creneaux : numero, heure, seance, creneau, etat. CONFIRMED = place obtenue ; CREATED = essai perdu, qui consomme quand
   meme un numero. Sert a voir dans la serie les commandes des autres. Seulement a la demande ("commandes", "commandes 40") ;
   1.7.11 (Marc) : plus d'envoi automatique.
   Rien d'autre de la reponse Wix n'est garde ni publie. Une erreur ici ne peut pas gener une prise. */
async function commandes(nb){ try{
  if(G.stopped||!G.acctOk||!G.cid) return;
  const a=await (await net()(location.origin+'/_api/v1/access-tokens',{credentials:'include',cache:'no-store'})).json();
  const k=Object.keys(a.apps||{}).find(x=>/^1380b703/.test(x)); if(!k) throw new Error('jeton absent');
  const r=await net()('https://www.wixapis.com/ecom/v1/orders/search',{method:'POST',credentials:'omit',headers:{'content-type':'application/json',authorization:a.apps[k].instance},
    body:JSON.stringify({search:{filter:{'buyerInfo.contactId':{'$eq':G.cid}},sort:[{fieldName:'createdDate',order:'DESC'}],cursorPaging:{limit:40}}})});
  if(r.status!==200) throw new Error('réponse '+r.status);
  const all=((await r.json()).orders||[]).map(o=>({n:+o.number,t:new Date(o.createdDate).getTime(),b:(((o.lineItems||[])[0]||{}).catalogReference||{}).catalogItemId})).filter(o=>o.n);
  const l=all.slice(0,nb);
  if(!l.length){ gntfy('COMMANDES Wix · '+TAG+' · aucune',2); return; }
  const q=await P('/_api/bookings-service/v2/bookings/query',{query:{filter:{startDate:{'$gte':new Date(Date.now()-3*86400000).toISOString()}},paging:{limit:100}}});
  const m={}; ((q.j&&q.j.bookings)||[]).forEach(b=>{ try{ const s=b.bookedEntity.slot, d=new Date(s.startDate).toLocaleString('sv-SE',{timeZone:'Europe/Paris'});
    m[b.id]=ddmm(d.slice(0,10))+' '+d.slice(11,16)+' n°'+String(s.resource.name).replace(/\D/g,'')+' '+b.status; }catch(e){} });
  const lig=l.sort((x,y)=>x.n-y.n).map(o=>o.n+' · '+ddmm(ymd(new Date(o.t)))+' '+hms(o.t)+' · '+(m[o.b]||'séance non retrouvée'));
  for(let i=0;i<lig.length;i+=20) gntfy('COMMANDES Wix · '+TAG+'\n'+lig.slice(i,i+20).join('\n'),2);
}catch(e){ gntfy('COMMANDES Wix · '+TAG+' · lecture impossible ('+(e&&e.message)+')',2); } }

/* ================= 1.7.12 (01/01, Marc) : AGENDA WIX PENDANT UN DECALAGE (observation seule) =================
   Quand obs1 annonce qu'une seance passe de "programmee" a "absente", gestho lit l'agenda public Wix de cette date (horaires
   de travail et blocages des creneaux) chaque seconde (toutes les 10 s de minuit a 8 h), jusqu'a
   1 min apres la sortie des 12 numeros (ou 4 h sans nouveau numero), et publie sur ges_creneaux SEULEMENT ce
   qui change, puis un bilan (aussi sur lg_alertes) : pour chaque numero, l'agenda a-t-il bouge AVANT qu'obs1 le voie ?
   Meme chose quand une seance sort au COMPTE-GOUTTES, meme a l'heure : obs1 annonce la sortie avec moins de 12 numeros libres.
   Une sortie groupee (les 12 d'un coup) ne lance rien.
   Aucun tir, aucune reservation, rien de declenche. 429 de Wix : 10 s jusqu'a la fin, arret au 3e de suite ;
   tout autre refus : arret. Pause juste avant les sorties a l'heure (13:58:30 -> sortie ou 14:00) et
   pendant une rafale de quota. Ne garde que numero, type, horaires et heure de modification (ni titre, ni personne).
   A la main : "calendrier 09/01" (une lecture), "calendrier suivre 09/01", "calendrier stop". */
const CAL_TAG='tho', CAL_MS=1000, CAL_LENT=10000, CAL_MAX=24*3600000, CAL_FIN=60000, CAL_VIDE=4*3600000, CAL_KEY='lgGesCal', CAL_FAIT='lgGesCalFait';
const CAL_S=['cb55a46f-6c76','0862eef8-dccc','2df10fd5-73bd','f40693fc-4567','753b1478-ac28','f443dbdc-59ad','959d7356-289b','3a73c656-7cca','36bb24ca-5e5d','f953b2d0-9c17','a4e7c8c1-6db8','359b0dc6-80f9'];
let CAL=null;
async function calLire(d){ const t=await tok(false), ac=new AbortController(), to=setTimeout(()=>ac.abort(),8000);
  try{ const r=await net()('https://www.wixapis.com/calendar/v3/events/query',{method:'POST',credentials:'omit',cache:'no-store',signal:ac.signal,headers:{'content-type':'application/json',authorization:t},
      body:JSON.stringify({fromLocalDate:d+'T00:00:00',toLocalDate:d+'T23:59:59',timeZone:'Europe/Paris',query:{filter:{type:{'$in':['WORKING_HOURS','DEFAULT']}},cursorPaging:{limit:200}}})});
    if(r.status!==200) return {st:r.status};
    const m={}; ((await r.json()).events||[]).forEach(e=>{ const n=CAL_S.findIndex(x=>String(e.scheduleId).startsWith(x))+1, h=z=>String((z||{}).localDate||'').slice(5,16).replace('T',' ');
      m[e.id]=[(n?'n°'+n:'autre agenda')+' '+(e.type==='DEFAULT'?'BLOCAGE':'horaire')+' '+h(e.adjustedStart||e.start)+' → '+h(e.adjustedEnd||e.end)+(e.status==='CANCELLED'?' annulé':''),(e.revision||'')+' '+(e.updatedDate||'')]; });
    return {st:200,m}; }finally{ clearTimeout(to); } }
const calResume=m=>{ const g={}; Object.values(m).forEach(([l])=>{ const k=l.replace(/^n°\d+ /,''); (g[k]=g[k]||[]).push((l.match(/^n°(\d+)/)||[])[1]||'-'); });
  return Object.entries(g).map(([k,n])=>k+' : '+n.sort((a,b)=>a-b).join(',')).join('\n')||'aucune ligne'; };
function calDiff(a,b){ const o=[], maj=x=>{ const t=Date.parse(x[1].split(' ')[1]||''); return t?' (modifié le '+ddmm(ymd(new Date(t)))+'/'+new Date(t).getFullYear()+' à '+hms(t)+')':''; };
  for(const i in a) if(!b[i]) o.push('− '+a[i][0]);
  for(const i in b) if(!a[i]) o.push('+ '+b[i][0]+maj(b[i])); else if(a[i][0]!==b[i][0]||a[i][1]!==b[i][1]) o.push('~ '+a[i][0]+' ⇒ '+b[i][0]+maj(b[i]));
  return o; }
const calSave=()=>{ try{ if(CAL) LS.setItem(CAL_KEY,JSON.stringify(CAL)); else LS.removeItem(CAL_KEY); }catch(e){} };
const calDit=(d,x,p,al)=>gntfy('CALENDRIER Wix · '+TAG+' · '+ddmm(d)+' · '+x,p||2,al);
const calPause=(t,c)=>{ const d=new Date(t), s=d.getHours()*3600+d.getMinutes()*60+d.getSeconds(), h=(d.getDay()===6?10:14)*3600;
  return (!c.sortie&&s>=h-90&&s<h)||Object.values(G.jobs).some(rafale); };
const calFait=(d,put)=>{ try{ const o=JSON.parse(LS.getItem(CAL_FAIT)||'{}'), td=ymd(new Date()); for(const k in o) if(k<td) delete o[k]; if(put&&!o[d]){ o[d]=1; LS.setItem(CAL_FAIT,JSON.stringify(o)); } return !!o[d]; }catch(e){ return false; } };
/* un numero vu sorti par obs1 (1re fois seulement) */
function calVu(ns,t){ const c=CAL; let k=0; ns.forEach(n=>{ if(n>=1&&n<=12&&!c.vu[n]){ c.vu[n]=t; k=1; } }); if(!k) return; c.der=Math.max(c.der||0,t);
  if(Object.keys(c.vu).length===12&&!c.tout){ c.tout=Date.now(); calFait(c.d,1); } calSave(); }
function calBilan(why,clos){ const c=CAL; if(!c) return; CAL=null; calSave(); if(clos) calFait(c.d,1); const sec=ms=>(ms/1000).toFixed(1).replace('.',','), L1=[], rien=[], deja=[];
  const ecart=(s,l)=>{ const av=l.filter(x=>x.b<s).pop(), pd=l.find(x=>x.a<=s&&x.b>=s), ap=l.find(x=>x.a>s);
    return pd?'au même moment (à '+sec(pd.b-pd.a)+' s près)':av?sec(s-av.b)+' à '+sec(s-av.a)+' s AVANT':ap?'APRÈS, de '+sec(ap.a-s)+' à '+sec(ap.b-s)+' s':''; };
  Object.entries(c.vu).sort((x,y)=>x[1]-y[1]).forEach(([n,t])=>{ if(!c.t1||t<c.t1){ deja.push(n); return; } const e=ecart(t,c.ch.filter(x=>x.ns.includes(+n))); if(e) L1.push('n°'+n+' vu à '+hms(t)+' : agenda changé '+e); else rien.push(n); });
  const g=c.ch.filter(x=>x.ns.includes(0)).length;
  calDit(c.d,'FIN ('+why+') · '+c.n+' lectures · '+c.ch.length+' changement(s)'+(L1.length?'\n'+L1.join('\n'):'')+(rien.length?'\nagenda SANS changement pour : '+rien.join(', '):'')
    +(deja.length?'\nsortis avant la 1re lecture : '+deja.join(', '):'')+(g?'\n'+g+' changement(s) sur un autre agenda, voir le détail':'')+(Object.keys(c.vu).length?'':'\naucun numéro vu sortir'),3,1); }
async function calTour(){ const c=CAL; if(!c||G.stopped||c.lit) return; const t=Date.now();
  if(c.tout&&t>c.tout+CAL_FIN) return calBilan('les 12 numéros sont sortis');
  if(c.der&&t>c.der+CAL_VIDE) return calBilan('4 h sans nouveau numéro');
  if(t>c.t0+CAL_MAX||t>new Date(c.d+'T12:00:00').getTime()) return calBilan('durée maximale');
  if(calPause(t,c)) return;
  if((c.lent||c.ko||new Date(t).getHours()<8)&&t-(c.te||0)<CAL_LENT-200) return;
  c.te=t;
  Object.defineProperty(c,'lit',{value:true,configurable:true,enumerable:false});
  try{ const r=await calLire(c.d); if(CAL!==c||G.stopped) return;
    if(r.st===429){ c.r429=(c.r429||0)+1; if(!c.lent){ c.lent=1; calDit(c.d,'Wix freine (429) à '+hms(t)+' : une lecture toutes les 10 s'); } calSave(); if(c.r429>=3) calBilan('3 refus 429 de suite, arrêt',1); return; }
    if(r.st!==200) return calBilan('refus de Wix '+r.st+', arrêt',1);
    const b=Date.now(); c.n++; c.ko=0; c.r429=0; let ch=!c.m;
    if(!c.m) c.t1=b, calDit(c.d,'1re lecture à '+hms(b)+'\n'+calResume(r.m));
    else { const o=calDiff(c.m,r.m); if(o.length){ ch=true; if(c.ch.length<200) c.ch.push({a:c.ta,b,ns:[...new Set(o.map(x=>+((x.match(/^. n°(\d+)/)||[])[1]||0)))]}); calDit(c.d,'CHANGÉ entre '+hms(c.ta)+' et '+hms(b)+'\n'+o.slice(0,15).join('\n')+(o.length>15?'\n… '+(o.length-15)+' de plus':'')); } }
    c.m=r.m; c.ta=t; if(ch||!(t-c.sv<10000)){ c.sv=t; calSave(); }
  }catch(e){ if(CAL===c){ c.ko=c.ko||t; if(t-c.ko>300000) calBilan('5 min sans réponse'); } }
  finally{ delete c.lit; } }
function calBoucle(){ if(G.calT) return; G.calT=setInterval(()=>{ if(CAL) calTour(); else { clearInterval(G.calT); G.calT=null; } },CAL_MS); G.timers.push(G.calT); calTour(); }
function calSuivre(d,why,s){ if(CAL){ if(CAL.d!==d) calDit(d,'non suivi : déjà occupé par le '+ddmm(CAL.d)); return; }
  CAL={d,t0:Date.now(),n:0,ch:[],m:null,ta:0,sortie:s||0,vu:{}}; calSave(); calDit(d,'observation lancée ('+why+'), une lecture par seconde (10 s la nuit)'); calBoucle(); }
function calReprise(){ try{ const c=JSON.parse(LS.getItem(CAL_KEY)||'null'); if(c&&c.d&&!CAL){ CAL=c; calBoucle(); } }catch(e){} }
function calSignal(txt,now){ txt=String(txt||'');
  if(txt.startsWith('#lgsnap ')){ if(!CAL) return; const c=CAL, h=mainH(c.d);   /* mouvements vus par obs1 : chaque numero qui sort */
    (JSON.parse(txt.slice(8)).mv||[]).filter(v=>v.d===c.d&&v.h===h&&v.c==='lib'&&v.t>=c.t0-10000).sort((a,b)=>a.t-b.t).forEach(v=>calVu([+v.n],+v.t)); return; }
  const t=txt.match(/#lg ([^\n]+)/); if(!t) return; const g={}; t[1].split(' ').forEach(kv=>{ const i=kv.indexOf('='); if(i>0) g[kv.slice(0,i)]=kv.slice(i+1); });
  if(g.r!=='obs1'||!/^\d{4}-\d\d-\d\d$/.test(g.d||'')||!(Math.abs(now-(+g.t))<=60000)) return;
  if(g.e==='statchg'&&g.from==='programmee'&&g.to==='absente'){ if(TAG===CAL_TAG&&G.acctOk&&!calFait(g.d)) calSuivre(g.d,'obs1 : séance absente'); return; }
  if(g.e==='sortie'){ const f=[...new Set(String(g.f||'').split('.').map(Number).filter(n=>n>=1&&n<=12))]; if(!f.length) return;
    if(TAG===CAL_TAG&&G.acctOk&&!CAL&&!calFait(g.d,f.length===12)) calSuivre(g.d,'sortie au compte-gouttes, '+f.length+' numéro(s) d\'abord',+g.t);
    if(CAL&&CAL.d===g.d){ CAL.sortie=CAL.sortie||+g.t; calVu(f,+g.t); calTour(); } return; }
  if(CAL&&CAL.d===g.d&&!CAL.sortie&&g.e==='statchg'&&g.to==='programmee') calBilan('séance remise au planning'); }
function calCmd(l){ const x=l.match(/^calendrier(?:\s+(stop|suivre))?(?:\s+(\d{1,2})\/(\d{1,2}))?$/); if(!x||(x[1]!=='stop'&&!x[2])){ status('calendrier 09/01 · calendrier suivre 09/01 · calendrier stop'); return; }
  if(x[1]==='stop'){ if(CAL) calBilan('arrêt demandé',1); else status('aucune observation en cours'); return; }
  if(!G.acctOk) return;
  const td=ymd(new Date()), y=+td.slice(0,4), md='-'+pad(x[3])+'-'+pad(x[2]), d=(y+md<td?y+1:y)+md;
  if(x[1]) return calSuivre(d,'à la demande');
  calLire(d).then(r=>calDit(d,r.st===200?'lecture à '+hms(Date.now())+'\n'+calResume(r.m):'refus de Wix '+r.st)).catch(e=>calDit(d,'lecture impossible')); }

/* ================= 1.6 : FORCER (tir anticipe force, court) =================
   Tire A L'AVEUGLE sur UN numero : une creation toutes les 300 ms pendant N s (defaut 20, max 60),
   sans attendre de le voir libre. Fait pour la reprise : on lance, puis on annule a la main
   le numero chez son detenteur pendant la fenetre. Arret au 1er succes, au 1er 429, ou a la fin.
   1.7.3 : apres le 1er essai (controle du quota, seul), les essais partent toutes les 300 ms SANS attendre
   la reponse du precedent (un refus met ~1 s : ~3 essais en vol, 4 au plus). Une seule creation reussie
   va au panier/commande ; au 1er succes ou 429 plus rien ne part, les essais deja en vol finissent.
   Chaque essai refuse consomme du quota (1500/h par adresse, partage avec la flotte) : ~65 essais pour 20 s. */
const FORCE_MS=300, FORCE_DEF=20, FORCE_MAX=60, FORCE_VOL=4;
function forcer(date,time,n,sec){
  const id='F|'+date+'|'+time+'|'+n;
  if(G.jobs[id]){ status('tir forcé déjà en cours : '+ddmm(date)+' '+time+' c'+n); return; }
  if(!RID[n]){ status('⚠️ id du créneau '+n+' inconnu : impossible de tirer à l\'aveugle (laisser une veille le voir libre une fois)'); return; }
  G.last429=0; const job={stop:false,date,time,nums:[n],label:'🔥 '+ddmm(date)+' '+time+' c'+n}; G.jobs[id]=job; refreshJobs();
  status('🔥 tir forcé c'+n+' '+ddmm(date)+' '+time+' : 1er essai (contrôle du quota)…');
  (async()=>{ const end=Date.now()+sec*1000; let k=0, why='fin des '+sec+' s', pris=false, tient=0, vol=0;
    const essai=async(i)=>{ const t0=Date.now(); vol++; let won=false;
      try{ won=await grab(date,time,n,RID[n],()=>{ if(tient||pris) return false; tient=i; return true; }); }catch(e){}
      vol--; if(!won){ if(tient===i) tient=0; return; }
      if(pris) return; pris=true; const secs=((Date.now()-t0)/1000).toFixed(2);
      for(const j2 in G.jobs){ const v=G.jobs[j2]; if(v!==job && v.date===date && v.time===time && v.pending && v.pending.includes(n)){ v.pending=v.pending.filter(x=>x!==n); vSave(j2,v); if(!v.pending.length) v.stop=true; } }
      gntfy('PRIS (tir forcé) · '+ddmm(date)+' '+time+' · créneau '+n+' · '+TAG+' · essai '+i+' · '+secs+'s · '+(G.lastSteps||''),4,1);
      status('✅ PRIS (tir forcé) créneau '+n+' · essai '+i); publierPlaces(); };
    try{ k=1; await essai(1);
      if(!pris && G.last429){ why='429 au 1er essai : quota atteint, tir NON lancé, n\'annule pas'; }
      else if(!pris){   /* 1.7 : "lancé" n'est annoncé qu'apres un 1er essai SANS 429 = le quota accepte encore des creations */
        gntfy('TIR FORCÉ lancé · '+TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · '+sec+' s · quota OK au 1er essai · annule maintenant côté détenteur',4);
        status('🔥 tir forcé c'+n+' '+ddmm(date)+' '+time+' pendant '+sec+' s : annule maintenant !');
        while(!pris && !job.stop && !G.stopped && Date.now()<end){
          if(G.last429){ why='429 (quota) après '+k+' essais'; break; }
          if(vol<FORCE_VOL && !tient){ k++; essai(k); }
          await sleep(FORCE_MS); }
        while(vol>0) await sleep(50);   /* laisse finir les essais en vol : l'un d'eux peut encore prendre */
        if(!pris && G.last429 && why.indexOf('429')<0) why='429 (quota) après '+k+' essais'; }
      if(!pris && job.stop) why='arrêté';
      if(!pris){ gntfy('TIR FORCÉ terminé SANS prise · '+ddmm(date)+' '+time+' · créneau '+n+' · '+TAG+' · '+why,4,1); status('⏹ tir forcé sans prise c'+n+' : '+why); }
    }catch(e){ status('erreur tir forcé : '+(e&&e.message)); }
    delete G.jobs[id]; refreshJobs(); })();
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
    if(c.st===200){ gntfy(TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · ANNULÉ',3,1); status('✅ ANNULÉ créneau '+n+' ('+ddmm(date)+' '+time+')'); publierPlaces(); }
    else { gntfy(TAG+' · '+ddmm(date)+' '+time+' · créneau '+n+' · ÉCHEC ANNULATION ('+c.st+')',4,1); status('⚠️ échec annulation ('+c.st+') : à faire à la main'); }
  }catch(e){ status('erreur annuler : '+(e&&e.message)); }
}


/* ================= 1.7 : LIBERATION AUTOMATIQUE DES DOUBLONS (gesnat SEULEMENT) =================
   Interrupteur : commande "autolib on" / "autolib off" / "autolib etat" (localStorage lgGesAutoLib, OFF par defaut).
   Regle validee par Marc (13/12) : Nathalie garde son 1. SI ET SEULEMENT SI elle a le 1, son 2 en trop va a geslal
   et son 3 en trop a gestho. Sans le 1 : rien d'automatique (repartition a la main).
   Moment : 1 min apres que la veille a vu sortir les numeros 1, 2, 3 et 4 (pris ou non ensuite), ou 4 min apres
   l'ouverture si l'un d'eux n'est jamais vu. L'ouverture doit avoir ete VUE en direct par la veille (seance vue
   "trop tot" puis ouverte) : une veille lancee apres l'ouverture ne declenche rien. Une seule fois par date.
   Il faut donc une veille gesnat sur la seance (prendre ... 1) : c'est elle qui lit, aucune lecture en plus.
   Transfert d'un numero (1re version, sans forcer) : on verifie sur ges_creneaux que le gardien a une veille "prendre"
   ACTIVE sur ce numero -> relecture de mes places -> annulation ; la veille classique du gardien le reprend.
   Pas de veille active, ou relecture qui ne colle pas = PAS d'annulation (doublon garde, a faire a la main).
   Journal : "AUTO-LIB" sur ges_creneaux. */
const AUTO_KEY='lgGesAutoLib', AUTO_ST='lgGesAuto';
const GARDIEN={2:'lal',3:'tho'};                      /* numero en trop -> profil gardien qui le reprend */
const autoOn=()=>TAG==='nat'&&LS.getItem(AUTO_KEY)==='1';
function aAll(){ try{ return JSON.parse(LS.getItem(AUTO_ST)||'{}'); }catch(e){ return {}; } }
function aSave(o){ try{ const td=ymd(new Date()); for(const d in o){ if(d<td) delete o[d]; } LS.setItem(AUTO_ST,JSON.stringify(o)); }catch(e){} }
/* appele par la veille a chaque lecture : note "vue fermee", l'ouverture, puis la sortie des 1 a 4 */
function autoSee(date,time,s){ if(!autoOn()||time!==mainH(date)||!s) return;
  const o=aAll(); const st=o[date]||(o[date]={}); if(st.done) return;
  const v=s.bookingPolicyViolations||{}; const now=Date.now(); let ch=0;
  if(!(s.bookable===true&&!v.tooEarlyToBook)){ if(v.tooEarlyToBook&&!st.pre&&!st.openAt){ st.pre=now; ch=1; } }
  else {
    if(!st.openAt){ if(!st.pre) return;              /* ouverture pas vue en direct : on ne fait rien */
      st.openAt=now; ch=1; gntfy('AUTO-LIB · '+ddmm(date)+' '+time+' · ouverture vue · libération des doublons 1 min après la sortie des 1 à 4 (4 min au plus)',2); }
    st.seen=st.seen||{};
    for(let n=1;n<=4;n++){ if(!st.seen[n]&&freeInfo(s,n).free){ st.seen[n]=now; ch=1; } }
    if(!st.allAt&&[1,2,3,4].every(n=>st.seen[n])){ st.allAt=now; ch=1; }
  }
  if(ch) aSave(o); }
/* toutes les 5 s : une date dont le moment est venu -> liberation (une seule fois, notee AVANT d'agir) */
function autoTick(){ if(!autoOn()||G.stopped||!G.acctOk) return; const o=aAll(), now=Date.now();
  for(const d in o){ const st=o[d]; if(st.done||!st.openAt) continue;
    const gate=st.allAt?st.allAt+60000:st.openAt+240000; if(now<gate) continue;
    st.done=now; aSave(o); autoRun(d,mainH(d),st.openAt); } }
/* mes places (numeros) sur une seance, relues a l'instant ; null si la lecture echoue */
async function placesAt(date,time){ if(!G.cid) return null;
  const r=await P('/_api/bookings-service/v2/bookings/query',{query:{filter:{startDate:{'$gte':new Date(date+'T00:00:00').toISOString()},status:{'$in':['CONFIRMED','PENDING']}},paging:{limit:100}}});
  if(r.st!==200) return null;
  return ((r.j&&r.j.bookings)||[]).filter(x=>(x.contactDetails||{}).contactId===G.cid
      && new Date(x.bookedEntity.slot.startDate).toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).slice(0,16)===date+' '+time)
    .map(x=>+String(x.bookedEntity.slot.resource.name).replace(/\D/g,'')).sort((a,b)=>a-b); }
/* attend sur ges_creneaux un message contenant l'un des motifs ; renvoie l'indice du motif + 1, ou 0 apres ms */
async function waitMsg(since,pats,ms){ const end=Date.now()+ms;
  while(Date.now()<end&&!G.stopped){
    try{ const r=await fetch('https://ntfy.sh/'+TOPIC+'/json?poll=1&since='+since,{headers:ntfyH()||{},cache:'no-store'});
      if(r.ok){ for(const line of (await r.text()).split('\n')){ if(!line.trim()) continue; let m; try{ m=JSON.parse(line); }catch(e){ continue; }
        const t=String(m.message||''); const i=pats.findIndex(p=>t.indexOf(p)>=0); if(i>=0) return i+1; } } }catch(e){}
    await sleep(1000); }
  return 0; }
/* le gardien a-t-il une veille ACTIVE sur ce numero ? Preuve lue sur ges_creneaux (65 dernieres min) :
   son message "surveillance prendre · g · JJ/MM HH:MM · creneau(x) ..." (depart ou rappel horaire, toutes les 60 min)
   contenant ce numero, sans "ARRÊTÉE" ni "EXPIRÉE" de sa part sur cette seance apres. */
async function veilleActive(g,dm,n){
  try{ const r=await fetch('https://ntfy.sh/'+TOPIC+'/json?poll=1&since=65m',{headers:ntfyH()||{},cache:'no-store'}); if(!r.ok) return false;
    let on=false;
    for(const line of (await r.text()).split('\n')){ if(!line.trim()) continue; let m; try{ m=JSON.parse(line); }catch(e){ continue; }
      const t=String(m.message||'');
      if(t.indexOf('surveillance prendre · '+g+' · '+dm+' · ')===0){ const nums=(t.split(' · ')[3]||'').replace(/\(.*$/,'').match(/\d+/g)||[]; on=nums.map(Number).includes(n); }
      else if(t.indexOf(dm)>=0&&t.indexOf(' · '+g+' · ')>=0&&/ARRÊTÉE|EXPIRÉE/.test(t)) on=false; }
    return on; }catch(e){ return false; } }
async function autoXfer(date,time,n,L){ const g=GARDIEN[n], dm=ddmm(date)+' '+time, since=Math.floor(Date.now()/1000)-2;
  if(!(await veilleActive(g,dm,n))){ gntfy(L+'créneau '+n+' : aucune veille active de ges'+g+' sur ce numéro → PAS d\'annulation, doublon gardé (à faire à la main)',4); return; }
  const ns=await placesAt(date,time);                /* relecture juste avant d'annuler */
  if(!ns||!ns.includes(1)||!ns.includes(n)){ gntfy(L+'créneau '+n+' : relecture avant annulation '+(ns?'(places '+(ns.join(', ')||'aucune')+')':'impossible')+' → PAS d\'annulation',4); return; }
  gntfy(L+'créneau '+n+' : veille de ges'+g+' active → annulation',3);
  await annuler(date,time,n);
  const res=await waitMsg(since,['PRIS · '+dm+' · créneau '+n+' · '+g],60000);
  gntfy(L+'créneau '+n+' : '+(res?'repris par ges'+g+' ✅':'pas repris par ges'+g+' en 60 s ⚠️ (sa veille continue)'),4); }
async function autoRun(date,time,openAt){ const L='AUTO-LIB · '+ddmm(date)+' '+time+' · ';
  G.holdPub=Math.max(G.holdPub||0,openAt+200000);   /* mes places ne sont pas publiees avant la fin du tir de la flotte (3 min) :
     sinon les tireurs lal croiraient le numero libere et pourraient tirer dessus pour Lalia (deduction du code lgcore, non testee) */
  setTimeout(publierPlaces,Math.max(0,G.holdPub-Date.now())+2000);
  try{
    const ns=await placesAt(date,time);
    if(!ns){ gntfy(L+'lecture de mes places impossible → rien fait, à faire à la main',4,1); return; }
    if(!ns.includes(1)){ gntfy(L+'Nathalie n\'a pas le 1 (places : '+(ns.join(', ')||'aucune')+') → rien en automatique, répartition à la main',4); return; }
    const extra=ns.filter(n=>GARDIEN[n]);
    if(!extra.length){ gntfy(L+'places '+ns.join(', ')+' → aucun doublon à libérer',3); return; }
    gntfy(L+'places '+ns.join(', ')+' → garde le 1, libère '+extra.join(' puis '),4);
    for(const n of extra){ if(!autoOn()||G.stopped){ gntfy(L+'interrompu (autolib coupé)',4); return; } await autoXfer(date,time,n,L); }
  }catch(e){ gntfy(L+'erreur '+(e&&e.message)+' → à vérifier à la main',4,1); } }
function autoCmd(arg){
  if(TAG!=='nat'){ status('autolib : réservé à gesnat'); return; }
  if(arg==='on'){ LS.setItem(AUTO_KEY,'1'); gntfy('AUTO-LIB activée · '+TAG+' · garde le 1, libère 2 → geslal et 3 → gestho (veille du gardien requise), seulement si Nathalie a le 1',3); status('libération auto : ACTIVÉE (il faut une veille « prendre … 1 » sur la séance)'); }
  else if(arg==='off'){ LS.setItem(AUTO_KEY,'0'); gntfy('AUTO-LIB désactivée · '+TAG,3); status('libération auto : désactivée'); }
  else { const o=aAll(); status('libération auto : '+(autoOn()?'ACTIVÉE':'désactivée')+' · '+(Object.keys(o).map(d=>ddmm(d)+(o[d].done?' faite':o[d].openAt?' ouverte':o[d].pre?' attendue':'')).join(' · ')||'aucune séance suivie')); } }

/* ================= parsing des commandes ================= */
function parseDate(s){ if(!s) return null; const m=s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/); if(!m) return null;
  const d=+m[1], mo=+m[2]; let y=m[3]?+m[3]:null; if(y!=null&&y<100) y+=2000; const now=new Date(); if(y==null) y=now.getFullYear();
  if(!(d>=1&&d<=31&&mo>=1&&mo<=12)) return null; let dt=new Date(y,mo-1,d); if(isNaN(dt)) return null;
  if(m[3]==null && dt.getTime()<now.getTime()-86400000) dt=new Date(y+1,mo-1,d);   /* annee omise + deja passee -> annee suivante */
  return ymd(dt); }
/* un creneau "5", ou une liste "1,2,3" (OU) / "1+2+3" (ET). Tolere aussi les mots "ou"/"et" colles par espaces en amont (normalises). */
function parseNums(spec){ if(!spec) return null;
  let mode,parts;
  if(spec.indexOf('+')>=0){ mode='all'; parts=spec.split('+'); }
  else if(spec.indexOf(',')>=0){ mode='any'; parts=spec.split(','); }
  else { mode='one'; parts=[spec]; }
  const nums=[]; for(const p of parts){ const n=+p; if(!Number.isInteger(n)||!(n>=1&&n<=12)) return null; if(!nums.includes(n)) nums.push(n); }
  if(!nums.length) return null; if(mode!=='one'&&nums.length<2) mode='one';
  return {nums,mode}; }
function parseCmd(line){
  /* normalise les mots "et"/"ou" en +/, : "1 et 2 et 3" -> "1+2+3" ; "1 ou 2 ou 3" -> "1,2,3" */
  const norm=line.trim().replace(/\s+/g,' ').replace(/\s*\bet\b\s*/gi,'+').replace(/\s*\bou\b\s*/gi,',');
  const t=norm.split(/\s+/); const act=(t[0]||'').toLowerCase();
  if(act!=='prendre'&&act!=='annuler'&&act!=='stop'&&act!=='forcer') return {err:'Format : "prendre JJ/MM HH:MM N [min]"  ·  liste : 1,2,3 (ou)  /  1+2+3 (et)  ·  "annuler JJ/MM HH:MM N"  ·  "forcer JJ/MM HH:MM N [s]"'};
  const date=parseDate(t[1]); if(!date) return {err:'date invalide (ex : 17/12 ou 17/12/2026)'};
  const tm=(t[2]||'').match(/^(\d{1,2}):(\d{2})$/); if(!tm) return {err:'heure invalide (ex : 14:00)'};
  const time=pad(+tm[1])+':'+tm[2];
  const pn=parseNums(t[3]); if(!pn) return {err:'créneau(x) invalide(s) — ex : 5  /  1,2,3 (ou)  /  1+2+3 (et), chacun de 1 à 12'};
  if(act==='forcer' && pn.mode!=='one') return {err:'forcer : un seul créneau (ex : forcer 17/12 14:00 2 20)'};
  const dur = act==='prendre' ? (t[4]!=null&&+t[4]>0?+t[4]:DEFAULT_DUR)
            : act==='forcer'  ? Math.min(FORCE_MAX,(t[4]!=null&&+t[4]>0?+t[4]:FORCE_DEF)) : 0;
  return {act,date,time,nums:pn.nums,mode:pn.mode,dur}; }

function exec(line){ if(!line||!line.trim()) return;
  if(!TPL){ status('⚠️ modèle (lgTpl) manquant : copie-le depuis le profil '+ (TAG||'nat/lal/tho') +' correspondant.'); return; }
  const al=line.trim().toLowerCase().match(/^autolib(?:\s+(on|off|etat|état))?$/); if(al){ autoCmd(al[1]||'etat'); return; }   /* 1.7 */
  const cw=line.trim().toLowerCase().match(/^commandes(?:\s+(\d{1,2}))?$/); if(cw){ commandes(Math.min(40,+cw[1]||10)); return; }   /* 1.7.10 */
  if(/^calendrier\b/i.test(line.trim())){ calCmd(line.trim().toLowerCase()); return; }   /* 1.7.12 */
  const c=parseCmd(line); if(c.err){ status(c.err); return; }
  if(c.act==='annuler'||c.act==='stop'){
    /* 1) arrete toute surveillance active qui recouvre un de ces creneaux a cette date/heure */
    let stopped=[];
    for(const jid in G.jobs){ const j=G.jobs[jid]; if(j.date===c.date && j.time===c.time && (j.nums||[]).some(x=>c.nums.includes(x))){ j.stop=true; stopped.push(...j.nums); } }
    stopped=[...new Set(stopped)];
    if(stopped.length){ status('surveillance arrêtée : '+ddmm(c.date)+' '+c.time+' c'+stopped.join(',')); gntfy('surveillance ARRÊTÉE · '+TAG+' · '+ddmm(c.date)+' '+c.time+' · créneau(x) '+stopped.join(','),3); }
    /* 2) 'annuler' annule EN PLUS les reservations des creneaux non couverts par une surveillance ; 'stop' se contente d'arreter */
    if(c.act==='annuler'){
      const toCancel=c.nums.filter(n=>!stopped.includes(n));
      if(toCancel.length){ status('annulation en cours… c'+toCancel.join(',')); (async()=>{ for(const n of toCancel){ await annuler(c.date,c.time,n); } })(); }
      else if(!stopped.length) status('rien à faire');
    } else if(!stopped.length) status('aucune surveillance pour '+ddmm(c.date)+' '+c.time+' c'+c.nums.join(','));
    return;
  }
  if(c.act==='forcer'){ forcer(c.date,c.time,c.nums[0],c.dur); return; }
  /* prendre */
  const desc = c.mode==='all' ? 'créneaux '+c.nums.join('+')+' (tous)' : c.mode==='any' ? 'créneaux '+c.nums.join(' ou ')+' (une parmi)' : 'créneau '+c.nums[0];
  status('surveillance lancée : '+ddmm(c.date)+' '+c.time+' '+desc+' pendant '+c.dur+' min');
  prendre(c.date,c.time,c.nums,c.mode,c.dur);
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
  box.innerHTML='<div style="font-weight:700;margin-bottom:6px">🌾 Gestion créneaux · '+(TPL?PNAME:'⚠️ lgTpl manquant')+' <span style="font-weight:400;opacity:.7">'+G.ver+(window.__lgGesLoad?' · '+window.__lgGesLoad:'')+'</span></div>'
    +'<input id="lgGesIn" placeholder="prendre 17/12 14:00 5 240  ·  1,2,3 (ou)  ·  1+2+3 (et)  ·  annuler 17/12 14:00 5" style="width:100%;box-sizing:border-box;padding:6px;border-radius:4px;border:none;margin-bottom:5px;font:13px system-ui">'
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
/* execution commune aux deux canaux (GitHub et ntfy) : meme dedup lgGesDone, meme ciblage par tag */
function runCmd(c,src){ if(!c||!c.id||c.profile!==TAG) return; const done=cmdDone(); if(done.includes(c.id)) return;
  cmdMark(c.id);
  if(c.ts && Date.now()-c.ts>CMD_MAXAGE){ status('commande trop ancienne ignorée ('+src+') : '+c.cmd); return; }
  status('↩ commande reçue ('+src+') : '+c.cmd);
  try{ exec(c.cmd); }catch(e){ status('erreur commande : '+(e&&e.message)); } }
async function pollCmds(){ if(G.stopped) return;
  /* URL canonique SANS query : GitHub purge son CDN a chaque push dessus (frais en quelques s).
     Un ?t= fabriquerait au contraire une variante figee non purgee -> on l'evite. */
  let data; try{ const r=await fetch(CMD_URL,{cache:'no-store'}); if(!r.ok) return; data=await r.json(); }catch(e){ return; }
  const first = LS.getItem('lgGesDone')==null;             /* tout premier passage de ce profil */
  const done = cmdDone();
  (data.commands||[]).forEach(c=>{
    if(!c||!c.id||c.profile!==TAG||done.includes(c.id)) return;
    if(first){ cmdMark(c.id); return; }                    /* amorcage : on note sans executer */
    runCmd({id:c.id,profile:c.profile,cmd:c.cmd},'GitHub');
  });
  if(LS.getItem('lgGesDone')==null) LS.setItem('lgGesDone','[]');  /* amorcage garanti meme si fichier vide */
}
G.pollCmds=pollCmds;

/* ===== 1.6 : pilotage TEMPS REEL par ntfy (sujet ges_commandes, ~1-2 s) =====
   Le fichier GitHub reste en SECOURS (meme ids -> jamais execute deux fois).
   Message accepte : JSON {"id","profile","cmd"} (meme format que ges_commandes.json)
   ou texte simple "nat prendre 17/12 14:00 5 240" (id = id du message ntfy).
   Token lu dans localStorage au moment de l'appel, jamais affiche ni journalise.
   Securite : on n'ecoute QUE si le sujet est reserve sur le compte ntfy du token
   avec acces "deny-all" pour les anonymes ; sinon ntfy est ignore (GitHub seul). */
function ntfyInfo(){ try{ const el=document.getElementById('lgGesJobs'); if(!el) return; let i=document.getElementById('lgGesNtfy');
  if(!i){ i=document.createElement('div'); i.id='lgGesNtfy'; i.style.cssText='font-size:11px;opacity:.75;margin-top:3px'; el.parentNode.appendChild(i); }
  const hm=t=>t?new Date(t).toLocaleTimeString('fr-FR'):'-';
  i.textContent='ntfy : connecté '+hm(G.ntfyUp)+' · reconnexions '+(G.ntfyRec||0)+(G.ntfyDown?' (dernière coupure '+hm(G.ntfyDown)+')':''); }catch(e){} }
function ntfyH(){ const k=LS.getItem('lgNtfyTok'); return k?{Authorization:'Bearer '+k.trim()}:null; }
async function cmdTopicSafe(){ const h=ntfyH(); if(!h) return false;
  try{ const r=await fetch('https://ntfy.sh/v1/account',{headers:h,cache:'no-store'}); if(!r.ok) return false;
    const a=await r.json(); return (a.reservations||[]).some(x=>x.topic===CMD_TOPIC && x.everyone==='deny-all'); }catch(e){ return false; } }
function ntfyCmd(m){ const ts=(m.time||0)*1000; let t=String(m.message||'').trim();
  try{ const j=JSON.parse(t); if(j&&j.cmd) return {id:j.id||('n'+m.id),profile:j.profile,cmd:j.cmd,ts}; }catch(e){}
  const k=t.indexOf(' '); return {id:'n'+m.id,profile:t.slice(0,k).toLowerCase(),cmd:t.slice(k+1),ts}; }
async function listenCmds(){
  if(!(await cmdTopicSafe())){ G.ntfyCmd='off'; status('ℹ️ commandes ntfy inactives (sujet '+CMD_TOPIC+' non réservé ou token absent) · GitHub seul'); return; }
  G.ntfyCmd='on'; G.ntfyRec=0; let fails=0;
  gntfy('gescore prêt · '+TAG+' · '+G.ver+' · commandes ntfy actives',2);   /* 1.6.2 : preuve de vie au demarrage */
  if(!LS.getItem('lgGesNtfyLast')) LS.setItem('lgGesNtfyLast',String(Math.floor(Date.now()/1000)));  /* amorcage : rien d'anterieur a l'installation */
  while(!G.stopped){
    const ac=new AbortController(); let alive=Date.now();
    const wd=setInterval(()=>{ if(Date.now()-alive>100000) ac.abort(); },10000); G.timers.push(wd);  /* ntfy envoie un keepalive /45 s */
    try{ const h=ntfyH(); if(!h) break;
      const r=await fetch('https://ntfy.sh/'+CMD_TOPIC+'/json?since='+encodeURIComponent(LS.getItem('lgGesNtfyLast')),{headers:h,cache:'no-store',signal:ac.signal});
      if(r.ok){ fails=0; G.ntfyUp=Date.now(); ntfyInfo(); const rd=r.body.getReader(), dec=new TextDecoder(); let buf='';
        for(;;){ const {value,done}=await rd.read(); if(done||G.stopped) break; alive=Date.now();
          buf+=dec.decode(value,{stream:true}); let i;
          while((i=buf.indexOf('\n'))>=0){ const line=buf.slice(0,i); buf=buf.slice(i+1); if(!line.trim()) continue;
            let m; try{ m=JSON.parse(line); }catch(e){ continue; }
            if(m.event!=='message') continue;
            LS.setItem('lgGesNtfyLast',m.id);              /* rattrapage apres F5 : on repart d'ici (cache ntfy 12 h) */
            runCmd(ntfyCmd(m),'ntfy'); } } }
    }catch(e){}
    clearInterval(wd); G.ntfyRec++; G.ntfyDown=Date.now(); ntfyInfo();
    /* 1.6.2 : 1re reconnexion IMMEDIATE (un sleep peut etre retarde jusqu'a ~1 min dans un onglet en arriere-plan) ; attente seulement si ca echoue encore */
    if(!G.stopped && fails++>0) await sleep(Math.min(30000,3000*fails));
  } }

/* ================= demarrage ================= */
function boot(){ ui();
  (async()=>{ try{ if(!TPL){ status('⚠️ modèle (lgTpl) manquant : copie-le depuis le profil nat/lal/tho correspondant.'); return; }
    await tok(true);
    const tplCid = TPL.create && TPL.create.createBookingsInfo[0].booking.contactDetails.contactId;
    if(tplCid && G.cid && G.cid!==tplCid) status('⚠️ compte connecté ≠ modèle ('+PNAME+'). Reconnecte le bon compte avant d\'agir.');
    else { G.acctOk=true; status('prêt · compte '+PNAME+' · tape une commande'); vResume();
      publierPlaces(); G.timers.push(setInterval(publierPlaces,PL_MS)); calReprise();
      if(TAG==='nat') G.timers.push(setInterval(autoTick,5000),setInterval(releveEntetes,20000)); }   /* 1.7 : liberation auto des doublons (OFF par defaut) */   /* 1.6.3 : places -> tableau */
  }catch(e){ status('init : '+(e&&e.message)); } })();
  try{ pollCmds(); G.timers.push(setInterval(pollCmds,CMD_MS)); }catch(e){}   /* ecoute des commandes a distance (secours) */
  try{ listenSig(); }catch(e){}                                               /* 1.7.5 : signal de sortie d'obs1 */
  try{ listenCmds(); }catch(e){}                                              /* 1.6 : ecoute temps reel ntfy */
}
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',boot); else boot();

})();
