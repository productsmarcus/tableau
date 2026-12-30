/* ============================================================================
   La Gerbe — lgCore UNIFIE (repris le 09/12/2026) — EN SERVICE sur la flotte (version : VER ci-dessous)
   ----------------------------------------------------------------------------
   Un seul code pour tous les profils ; le comportement depend de lgRole (config).
   Socle commun = jeton (PROACTIF) + P() + lecture dispo + parsing 7 donnees + ntfy
   (SSE + publication via le relais ntfy 2.0) + quota horaire + reload autonome garde + log/bandeau.
   Stage 2 = module tireur (nat1-4, lal1-2, tho) ; Stage 3 = module obs1 (tableau, alertes, plan de repartition).
   Toute modification passe par le go de Marc/Nathalie avant d'etre poussee sur main.
   ============================================================================ */
(function(){
'use strict';
try{ if(!document.getElementById('__lgNoBan')){ const st=document.createElement('style'); st.id='__lgNoBan'; st.textContent='#CONTENT_REFLOW_BANNER{display:none!important}'; document.head.appendChild(st); } }catch(e){}

const VER='core1t';
const LS=localStorage;
const ROLE=LS.getItem('lgRole')||'?';            /* ex: nat1, lal2, tho1, obs1 */
const IS_OBS = ROLE==='obs1' || LS.getItem('lgIsObs')==='1';

/* ---- stoppe une instance precedente en memoire (anti-doublon apres reexec) ---- */
if(window.__lg && window.__lg.stop) try{ window.__lg.stop(); }catch(e){}
const W = window.__lg = { ver:VER, role:ROLE, isObs:IS_OBS, stopped:false, log:[],
  c429:{read:0,create:0,cart:0,calc:0,order:0}, codes:{}, timers:[], t0:Date.now() };
W.stop = ()=>{ W.stopped=true; (W.timers||[]).forEach(t=>{ try{clearInterval(t);clearTimeout(t);}catch(e){} }); try{ W.es&&W.es.close(); }catch(e){} };
const every=(ms,fn)=>{ const t=setInterval(()=>{ if(W.stopped){clearInterval(t);return;} try{fn();}catch(e){} },ms); W.timers.push(t); return t; };
const after=(ms,fn)=>{ const t=setTimeout(()=>{ if(!W.stopped){ try{fn();}catch(e){} } },ms); W.timers.push(t); return t; };

/* ---- helpers ---- */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const pad=n=>String(n).padStart(2,'0');
const ymd=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
const SVC='ce68a55e-8a68-4eea-8cef-d0fb7e5833be';   /* service "Reservation de creneau ressourcerie" */
const APP=/^13d21c63/;                               /* app id du jeton d'acces */

/* ---- config par profil (CONFIG separee du CODE : clefs localStorage) ---- */
let TPL=null; try{ TPL=JSON.parse(LS.getItem('lgTpl')||'null'); }catch(e){}   /* modele de reservation (payload create), sans jeton */
const P_ = !TPL ? 'N' : (TPL.who==='Lalia'||TPL.who==='L')?'L' : (TPL.who==='Thomas'||TPL.who==='T'||TPL.who==='M')?'T' : 'N';
const PNAME = ({N:'Nathalie',L:'Lalia',T:'Thomas'})[P_];
/* triplet vise par ce profil : nat=1-2-3, lal=2-3-4, tho=3-4-5 (surchargé par lgTirNums) */
const NUMS = (()=>{ const d={N:[1,3,4],L:[2,3,4],T:[3,4,5]}[P_];   /* 16/12 (Marc) : N vise 1-3-4 (le 2 tombe chez L sans transfert) */
  try{ const a=String(LS.getItem('lgTirNums')||'').split(/[ ,;]+/).map(Number).filter(x=>x>=1&&x<=12); return a.length?a:d; }catch(e){ return d; } })();
W.P_=P_; W.nums=NUMS;
const NS=()=>NUMS.map(pad).join('/');
const DRY  =()=>LS.getItem('lgDry')!=='0';          /* a blanc tant que != '0' */
const PAUSE=()=>LS.getItem('lgTirPause')==='1';

/* ---- journal + bandeau ---- */
/* 30/12 (core1q, Marc) : numeros vises + meneur affiches en permanence sur le bandeau des tireurs (affichage seulement ; obs1 ne vise rien) */
const VISE=()=>{ try{ if(IS_OBS) return ''; if(LS.getItem('lgRecoveryOnly')==='1') return ' · recuperation seule';
  return ' · vise '+NUMS.join(', ').replace(/, (\d+)$/,' et $1')+(LS.getItem('lgTirLead')!=='0'?' · meneur':' · pas meneur'); }catch(e){ return ''; } };
const bar=s=>{ try{ let b=document.getElementById('lgBar'); if(!b){ b=document.createElement('div'); b.id='lgBar'; b.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483647;color:#fff;font:13px system-ui;padding:6px 10px'; document.body.appendChild(b); }
  b.style.background = PAUSE()?'#777':DRY()?'#b7791f':(IS_OBS?'#2b6cb0':'#2f855a');
  b.textContent='La Gerbe '+ROLE+' '+VER+' ('+(PAUSE()?'PAUSE':DRY()?'A BLANC':'REEL')+')'+(IS_OBS?' · obs1':' · '+PNAME+VISE())+' : '+s; }catch(e){} };
const L=s=>{ const x=new Date().toLocaleTimeString('fr-FR')+'.'+String(Date.now()%1000).padStart(3,'0')+' '+s;
  W.log.push(x); if(W.log.length>400) W.log.shift();
  try{ const key=IS_OBS?'lgObsLog':'lgTirLog'; const a=JSON.parse(LS.getItem(key)||'[]'); a.push(x); LS.setItem(key,JSON.stringify(a.slice(-400))); }catch(e){} bar(s); };
W.L=L;

/* ---- reseau : iframe cachee (contourne le bridage fetch/XHR de Wix) ---- */
const net=()=>{ let f=document.getElementById('__lgNet'); if(!f){ f=document.createElement('iframe'); f.id='__lgNet'; f.style.display='none'; f.src='about:blank'; document.body.appendChild(f); } return f.contentWindow.fetch.bind(f.contentWindow); };

/* ---- JETON (PROACTIF) ----------------------------------------------------
   2 jetons distincts dans le systeme : ntfy Pro (canal, stable) + Wix (lecture/resa, expire).
   Ici = le jeton Wix freshAuthorization. Refresh PROACTIF : on le renouvelle AVANT
   expiration (toutes les ~15 min) pour qu'il soit toujours valide -> lecture jamais en panne.
   Fallback reactif conserve dans P() sur 401/403. */
let TOK=null, TOKEXP=0, CID=null, tokTimer=null;
/* le jeton Wix (instance) est un JWT-like base64.base64 : on lit sa vraie date d'expiration
   (mesure 09/12 : TTL = 4 h). Refresh PILOTE PAR L'EXPIRATION, ~10 min avant, pas d'intervalle au pif. */
function decodeExp(inst){ try{ if(inst&&inst.indexOf('.')>0){ const p=JSON.parse(atob(inst.split('.')[1])); const e=p.expirationDate||p.exp; if(e) return (typeof e==='number')?e*1000:Date.parse(e); } }catch(e){} return 0; }
async function tok(force){
  if(!force && TOK && TOKEXP && Date.now()<TOKEXP-600000) return TOK;   /* valide tant qu'il reste > 10 min */
  const j=await (await net()(location.origin+'/_api/v1/access-tokens',{credentials:'include',cache:'no-store'})).json();
  const k=Object.keys(j.apps||{}).find(x=>APP.test(x));
  CID=j.contactId; W.cid=CID;
  if(TPL && j.contactId && j.contactId!==TPL.create.createBookingsInfo[0].booking.contactDetails.contactId){
    if(Date.now()-(W.authAl||0)>3600000){ W.authAl=Date.now();
      ntfy('PROFIL DECONNECTE', ROLE+' n\'est plus connecte au compte de '+PNAME+' (ou autre compte) : il ne peut plus reserver. Reconnecte-le dans ce profil Edge.','e=auth',5); }
    throw Error('compte connecte != modele ('+PNAME+')');
  }
  TOK = k && j.apps[k].instance; TOKEXP = decodeExp(TOK) || (Date.now()+4*3600000); W.tokExp=TOKEXP;
  /* reprogramme le refresh proactif a expiration - 10 min */
  if(tokTimer){ try{ clearTimeout(tokTimer); }catch(e){} }
  tokTimer = after(Math.max(60000, TOKEXP-Date.now()-600000), ()=>{ tok(true).catch(e=>{ W.tokErr=String(e&&e.message||e); }); });
  return TOK;
}

/* ---- appel API POST (jeton + retry 401/403 + comptage 429 + quota create) ---- */
async function P(u,b,kind){
  const H={'accept':'application/json, text/plain, */*','content-type':'application/json','x-wix-brand':'wix','authorization':await tok(false)};
  if(TPL&&TPL.headers&&TPL.headers.commonconfig) H.commonconfig=TPL.headers.commonconfig;
  /* 13/12 : une LECTURE sans reponse est coupee apres 8 s (avant : une requete pendue figeait la sentinelle pour toujours).
     Jamais pour create/cart/order : leur issue serait incertaine. */
  const go=()=>{ const o={method:'POST',credentials:'include',cache:'no-store',headers:H,body:JSON.stringify(b)};
    if(kind!=='read') return net()(location.origin+u,o);
    const ac=new AbortController(); o.signal=ac.signal; const t=setTimeout(()=>ac.abort(),8000);
    return net()(location.origin+u,o).finally(()=>clearTimeout(t)); };
  let r=await go();
  if(r.status===401||r.status===403){ H.authorization=await tok(true); r=await go(); }
  if(kind==='create') hrInc();
  if(r.status===429){ if(kind&&W.c429[kind]!=null) W.c429[kind]++; (W.t429=W.t429||[]).push(Date.now()); if(W.t429.length>200) W.t429.shift(); if(kind!=='read') ent429(u,r); }
  let j=null; try{ j=await r.json(); }catch(e){}
  return {st:r.status,j};
}
W.P=P;
/* 30/12 (core1t, Marc) : EN-TETES DE QUOTA. Au 1er 429 de l'heure sur une reservation (creation, panier, commande), publie sur
   lg_alertes Retry-After et tout en-tete de la REPONSE dont le nom contient "ratelimit", avec l'adresse refusee (sans parametres
   ni identifiants). Un message par profil et par heure (lgEnt429, garde au F5). Aucun appel Wix en plus, rien n'est attendu :
   le tir ne change pas, et une erreur ici ne peut pas le gener. Jamais les en-tetes de la demande, ni jeton, ni cookie. */
function ent429(u,r){ try{ const h=hKey(); if(LS.getItem('lgEnt429')===h) return; LS.setItem('lgEnt429',h); const v=[];
  r.headers.forEach((x,k)=>{ if(/^retry-after$|rate-?limit/i.test(k)) v.push(k+'='+String(x).slice(0,80)); });
  const a=u.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi,'…'), m='1er refus 429 de l\'heure à '+new Date().toTimeString().slice(0,8)+' · réponse Wix : '+(v.join(', ')||'aucun en-tête de quota')+' · adresse refusée '+a;
  L(m); lgAlerte('en-têtes quota Wix',m,3); }catch(e){} }

/* ---- QUOTA 429 : ~1500 creations / HEURE D'HORLOGE pour tous (reset a :00) ----
   Par profil on se plafonne a lgHourCap (defaut 400). hKey = date+heure -> reset auto a :00.
   NB : une seance a 14:30 tire sur le quota de l'heure de 14h (reset a 14:00). */
const HCAP=+(LS.getItem('lgHourCap')||400);
const hKey=()=>{ const d=new Date(); return ymd(d)+'T'+pad(d.getHours()); };
const hrN=()=>{ try{ const o=JSON.parse(LS.getItem('lgHr')||'{}'); return o.h===hKey()?(o.n||0):0; }catch(e){ return 0; } };
const hrInc=()=>{ try{ const h=hKey(); const o=JSON.parse(LS.getItem('lgHr')||'{}'); const n=(o.h===h?(o.n||0):0)+1; LS.setItem('lgHr',JSON.stringify({h,n})); }catch(e){} };
const quotaOK=()=>hrN()<HCAP;   /* true = quota dispo (tir anticipe permis) ; false = bascule tir classique */
W.quotaOK=quotaOK; W.hrN=hrN;

/* 16/12 : ntfy.sh refuse (403) les envois partant d'une page lagerbe.org -> si le userscript « La Gerbe – relais ntfy »
   est installe, l'envoi passe par son iframe ntfy.sh (__lgNtfyPost) ; sinon envoi direct comme avant. */
function lgNtfyPost(h,b){ const f=window.__lgNtfyPost; return f?f('https://ntfy.sh/',h,b):fetch('https://ntfy.sh/',{method:'POST',headers:h,body:b}); }

/* ---- ntfy : publication (#lg) + abonnement SSE (canal cross-profils) ---- */
/* 17/12 : les vraies alertes partent AUSSI sur lg_alertes (sujet leger suivi sur l'iPhone) ; laressourcerie inchange.
   Alerte = ouverture (statchg, sortie), prise (book), annulation (cancel, warn), pannes (auth, wd, r429, noblind). */
const ALERTE=/^e=(auth|r429|wd|noblind|book|cancel|warn|statchg|sortie)(\s|$)/;
function lgAlerte(title,human,prio){ try{ const h={'Content-Type':'application/json'}; const k=LS.getItem('lgNtfyTok'); if(k) h.Authorization='Bearer '+k.trim();
  lgNtfyPost(h,JSON.stringify({topic:'lg_alertes',title:ROLE+' : '+title+(DRY()?' (à blanc)':''),message:human,priority:(prio||2)})).catch(()=>{}); }catch(e){} }
async function ntfy(title,human,tag,prio){ try{ const h={'Content-Type':'application/json'}; const k=LS.getItem('lgNtfyTok'); if(k) h.Authorization='Bearer '+k.trim();
  if(ALERTE.test(tag)) lgAlerte(title,human,prio);
  await lgNtfyPost(h,JSON.stringify({topic:'laressourcerie',title:'La Gerbe – '+ROLE+' : '+title,message:human+'\n\n#lg '+tag+' p='+P_+' r='+ROLE+' t='+Date.now()+(DRY()?' dry=1':''),priority:(prio||2)})); }catch(e){} }
W.ntfy=ntfy;
/* abonnement : parse les messages #lg en objet g{e,d,n,...} et route vers W.onMsg (defini par le module) */
function listen(){ try{
  W.es=new EventSource('https://ntfy.sh/laressourcerie/sse?since=5m');
  W.es.onmessage=ev=>{ try{ const m=JSON.parse(ev.data); if(m.event!=='message') return; const t=String(m.message||'').match(/#lg ([^\n]+)/); if(!t) return;
    const g={}; t[1].split(' ').forEach(kv=>{ const i=kv.indexOf('='); if(i>0) g[kv.slice(0,i)]=kv.slice(i+1); });
    g._t=+g.t||(m.time*1000); if(typeof W.onMsg==='function') W.onMsg(g,m); }catch(e){} };
  W.es.onerror=()=>{ if(W.es.readyState===2&&!W.stopped) after(5000,listen); };
}catch(e){ after(5000,listen); } }

/* ---- lecture dispo + parsing des 7 DONNEES d'etat par date+heure ----
   7 donnees : presence, bookable, tooEarlyToBook, tooLate, bookOnlineDisabled,
   remainingCapacity, availableResources (liste des numeros libres). */
let _r429=0;
function read429(){ const now=Date.now(); if(now-_r429>300000){ _r429=now; L('ALERTE 429 lectures (temps reel degrade -> ralentissement)');
  try{ ntfy('ALERTE 429 LECTURES','ALERTE — 429 sur les LECTURES : la surveillance temps reel est rate-limitee. La detection des sorties a date INCONNUE est degradee. Ralentissement auto en cours.','e=r429 t='+now,5); }catch(e){} } }
async function slots(from,to){ const a=await P('/_api/service-availability/v2/time-slots',{serviceId:SVC,fromLocalDate:from+'T00:00:00',toLocalDate:to+'T23:59:59',timeZone:'Europe/Paris',includeNonBookable:true,shouldReturnAllResources:true},'read'); if(a.st===200) W.lr=Date.now(); else if(a.st===429) read429(); return a; }
const freeNums=s=>{ if(!s) return []; const v=s.bookingPolicyViolations||{};
  if(s.bookable!==true || !(s.remainingCapacity>0) || Object.values(v).some(x=>x===true)) return [];
  return (s.availableResources||[]).flatMap(g=>g.resources||[]).map(r=>{ const m=String(r.name||'').match(/\d+/); return m?+m[0]:0; }).filter(n=>n>=1&&n<=12).sort((a,b)=>a-b); };
/* etat 7-donnees d'un creneau (slot brut -> objet compact) */
function slot7(s){ if(!s) return {present:false}; const v=s.bookingPolicyViolations||{};
  return { present:true, bookable:s.bookable===true, tooEarly:!!v.tooEarlyToBook, tooLate:!!v.tooLate,
    bookOffline:!!v.bookOnlineDisabled, cap:(s.remainingCapacity!=null?s.remainingCapacity:null), free:freeNums(s) }; }
/* le creneau 14:00 (10:00 le samedi) d'une date — CIBLE UNIQUE */
const mainH=k=>new Date(k+'T12:00:00').getDay()===6?'10:00':'14:00';
function mainSlot(a,k){ const h=mainH(k); return ((a.j&&a.j.timeSlots)||[]).find(s=>String(s.localStartDate).startsWith(k+'T'+h)); }
/* les 4 horaires d'une seance (14:00/14:15/14:30/14:45 ou 10:00..10:45) — pour le suivi dispo */
const HRS=k=>{ const b=mainH(k)==='10:00'?10:14; return [0,15,30,45].map(m=>(b<10?'0':'')+b+':'+(m<10?'0':'')+m); };
function allSlotsOf(a,k){ const r={}; HRS(k).forEach(h=>{ r[h]=((a.j&&a.j.timeSlots)||[]).find(s=>String(s.localStartDate).startsWith(k+'T'+h))||null; }); return r; }
/* apprend les ids de ressources (creneau -> id), persistes dans lgResIds */
let RID={}; try{ RID=JSON.parse(LS.getItem('lgResIds')||'{}'); }catch(e){}
function learnIds(a){ let ch=0; ((a.j&&a.j.timeSlots)||[]).forEach(s=>(s.availableResources||[]).flatMap(g=>g.resources||[]).forEach(r=>{ const n=+String(r.name||'').replace(/\D/g,''); if(n&&r.id&&RID[n]!==r.id){ RID[n]=r.id; ch=1; } })); if(ch) try{ LS.setItem('lgResIds',JSON.stringify(RID)); }catch(e){} }
W.slots=slots; W.slot7=slot7; W.mainSlot=mainSlot; W.mainH=mainH; W.freeNums=freeNums; W.learnIds=learnIds; W.rid=RID;
/* 18/12 (Marc) : DATE EN ATTENTE (J-7 passe sans sortie vue) -> un numero qui apparait sur le 14:00 est-il la SORTIE ou une LIBERATION ?
   Remplace le seuil des 6 libres (une reouverture a la main publie les numeros UN PAR UN). Compare la lecture recue au releve
   precedent de la meme date (pvs), sans requete en plus. 1) l'equipe tient une resa sur ce 14:00 -> liberation ;
   2) >= 2 numeros apparus d'un coup sur le 14:00 -> sortie ; 3) un numero apparu sur le 14:00 apparait aussi sur 14:15/14:30/14:45
   au meme releve -> sortie (vu le 16/12 : chaque numero publie sur les 4 horaires a la fois) ; 4) sinon sortie aussi (sortie1) :
   l'equipe n'a rien sur ce 14:00 (2 et 3 servent a tracer la regle dans e=open w=).
   Garde-fou lecture ratee : une date qui passe d'un coup a 4 horaires absents doit etre vue 2 fois de suite.
   Rejoue sur les releves archives des 15-16/12 : 23/12 reconnu des le 1er numero, 0 fausse sortie. Retour : null (rien de nouveau), 'lib', 'sortie1', 'sortie2', 'sortie3'. */
function sortieLate(k,a,pvs,teamHas){ const c=pvs._c||(pvs._c={}); if(c[k]&&c[k].a===a) return c[k].r; const r=_sortieLate(k,a,pvs,teamHas); c[k]={a,r}; return r; }
function _sortieLate(k,a,pvs,teamHas){ const all=allSlotsOf(a,k), cur={}, H=HRS(k); H.forEach(h=>{ cur[h]=all[h]?new Set(freeNums(all[h])):null; });
  const pv=pvs[k], g=pvs._g||(pvs._g={});
  if(pv && H.every(h=>cur[h]===null) && H.some(h=>pv[h]&&pv[h].size)){ g[k]=(g[k]||0)+1; if(g[k]<2) return null; } else g[k]=0;
  pvs[k]=cur; if(!pv) return null;
  const h0=mainH(k), c0=cur[h0]||new Set(), p0=pv[h0]||new Set();
  const nouv=[...c0].filter(n=>!p0.has(n)); if(!nouv.length) return null;
  if(teamHas) return 'lib';
  if(nouv.length>=2) return 'sortie2';
  if(nouv.some(n=>H.some(h=>h!==h0&&cur[h]&&cur[h].has(n)&&!(pv[h]&&pv[h].has(n))))) return 'sortie3';
  return 'sortie1'; }   /* 18/12 (Marc) : personne de l'equipe n'a de resa sur ce 14:00 -> la seance n'est pas encore sortie -> 1 seul numero suffit */
const isSortie=r=>!!r&&r.indexOf('sortie')===0;
/* 20/12 (core1n) : obs1 joint au signal de sortie les numeros qu'il voit libres sur le 14:00 (f=1.2.3) ; lu par les tireurs */
const fTag=s7=>(s7&&s7.free&&s7.free.length)?' f='+s7.free.join('.'):'';
const fParse=v=>[...new Set(String(v||'').split('.').map(Number).filter(n=>n>=1&&n<=12))].sort((a,b)=>a-b);

/* ---- RELOAD AUTONOME (anti-zombie), gere par le CODE, avec gardes --------
   Objectif : chaque onglet se recharge pour toujours tourner le dernier code, MAIS
   jamais pendant un tir ni dans la fenetre d'activation. Decalage aleatoire par profil.
   Declencheurs : (1) 30 min apres la fin d'une seance ; (2) a la demande (flag lgReloadNow=1).
   Les modules signalent "seance finie" via W.seanceDone(). "en tir / fenetre" via W.busy(). */
/* decalage DETERMINISTE par profil (jamais 2 profils en meme temps) : lgReloadSlot (0,1,2...)
   pose au deploiement, 20 s d'ecart ; repli = hash du role. */
function hashRole(s){ let h=0; for(let i=0;i<(s||'').length;i++){ h=(h*31+s.charCodeAt(i))>>>0; } return h; }
const RSLOT=(()=>{ const v=LS.getItem('lgReloadSlot'); return (v!=null&&v!=='')?(+v||0):(hashRole(ROLE)%16); })();
const RELOAD_OFFSET=RSLOT*20000;
/* BLACKOUT : jamais de reload 13:50-14:30 (seance 14:00) ni 09:50-10:30 le samedi (seance 10:00). */
function inBlackout(d){ d=d||new Date(); const day=d.getDay(); const hm=d.getHours()*60+d.getMinutes();
  if(day===6) return hm>=9*60+50 && hm<=10*60+30;
  return hm>=13*60+50 && hm<=14*60+30; }
W.busy=()=>false;        /* surcharge par le module : true si un tir est en cours */
W.inBlackout=inBlackout;
function reloadGuardOK(){ try{ return !W.stopped && !W.busy() && !inBlackout(); }catch(e){ return false; } }
function doReload(reason){ if(!reloadGuardOK()){ after(15000,()=>doReload(reason)); return; }   /* repousse si tir ou blackout */
  L('reload autonome ('+reason+') dans '+Math.round(RELOAD_OFFSET/1000)+'s');
  after(RELOAD_OFFSET, ()=>{ if(reloadGuardOK()){ try{ location.reload(); }catch(e){} } else after(15000,()=>doReload(reason)); }); }
W.armReloadAfterSeance=()=>{ L('seance finie -> reload dans 30 min'); after(30*60000, ()=>doReload('30 min apres seance')); };
/* reload a la demande : Nathalie (ou obs1) pose lgReloadNow='1' ; consomme + recharge (avec gardes) */
every(10000, ()=>{ if(LS.getItem('lgReloadNow')==='1'){ try{ LS.removeItem('lgReloadNow'); }catch(e){} doReload('demande'); } });
/* 13/12 chien de garde : la boucle de lecture (sentinelle) pose W.hb a chaque tour (sommeil max 30 s).
   Plus de tour depuis 60 s = boucle figee -> F5 (memes gardes : jamais en tir/repartition ni 13:50-14:30 ; sans decalage par profil).
   Profils sans boucle de lecture (thomas) : W.hb absent -> jamais declenche. */
every(10000, ()=>{ if(W._wdGo||!W.hb) return; if(W.busy()){ W.hb=Date.now(); return; }
  const age=Date.now()-W.hb; if(age<60000||!reloadGuardOK()) return;
  W._wdGo=true; L('chien de garde : boucle de lecture figee depuis '+Math.round(age/1000)+' s -> F5');
  try{ ntfy('F5 auto '+ROLE,'Boucle de lecture figee depuis '+Math.round(age/1000)+' s : rechargement.','e=wd r='+ROLE,3); }catch(e){}
  after(1500,()=>{ try{ location.reload(); }catch(e){} }); });

/* ---- demarrage : jeton chaud, puis dispatch selon le role ---- */
async function boot(){
  bar('demarrage ('+(IS_OBS?'obs1':PNAME)+')');
  try{ await tok(true); }catch(e){ L('demarrage : '+e.message+' (on continue, retry auto)'); }
  listen();
  if(IS_OBS){ if(typeof W.startObs==='function') W.startObs(); else L('STUB obs1 (module Stage 3 non charge)'); }
  else      { if(typeof W.startTireur==='function') W.startTireur(); else L('STUB tireur (module Stage 2 non charge)'); }
}
/* ======================= STAGE 2 : MODULE TIREUR ======================= */
if(!IS_OBS){
  const RECOV = LS.getItem('lgRecoveryOnly')==='1';     /* Thomas : recuperation seule, ne tire pas la course */
  const LEAD  = ()=>LS.getItem('lgTirLead')!=='0';      /* meneur du tir a l'aveugle : ACTIF PAR DEFAUT (sauf reglage explicite a 0) */
  const OFF_OUV=59, EARLY=10080, TIRMAX=180000, ANTMAX=180000, PRE=30000, TOPN=6, PRELEAD=3000, SIGF=3000;   /* SIGF (core1n) : duree max ou la liste d'obs1 tient sans confirmation par ma lecture */   /* PRELEAD : avance max du tir aveugle avant l'ouverture (3 s) ; 20/12 : LATEMIN retire (remplace par sortieLate le 18/12) */
  const getLSD   = k=>k+'T'+mainH(k)+':00';             /* CIBLE 14:00 (10:00 sam) UNIQUEMENT */
  const seanceTs = k=>new Date(getLSD(k)).getTime();
  const openMsOf = k=>seanceTs(k)-EARLY*60000-OFF_OUV*1000;   /* ~13:59:01 : le "top" attendu */
  const within24h= k=>{ try{ return Date.now()>=seanceTs(k)-86400000; }catch(e){ return false; } };
  const OPENW=[2,3,4,6];
  /* positions d'equipe (tp) : qui tient quels numeros (alimente par les diffusions ntfy + mes prises) */
  W.repM={}; W.tp={}; W.have={}; W.done={}; W.openSig={}; W.openFree={}; W.rl={}; W.pv={};
  const tSet=(k,p,arr)=>{ (W.tp[k]=W.tp[k]||{})[p]=new Set((arr||[]).filter(x=>x>=1&&x<=TOPN)); vu(k,[...W.tp[k][p]]); };
  const tAdd=(k,p,n)=>{ ((W.tp[k]=W.tp[k]||{})[p]=(W.tp[k][p]||new Set())).add(+n); vu(k,[+n]); };
  const tHeld=(k,n)=>Object.values(W.tp[k]||{}).some(s=>s.has(+n));
  const tHas =(k,n)=>tHeld(k,n);
  const tAll = (k,c)=>c.every(n=>tHas(k,n));
  /* quota anti-429 : aveugle permis seulement si quota dispo ; 1er 429 coupe l'aveugle (e=noblind) */
  let NOA={}; try{ NOA=JSON.parse(LS.getItem('lgNoAnt')||'{}'); }catch(e){}
  /* garde-fou : memoire des ouvertures deja vues -> empeche de re-armer le tir aveugle (fenetre 180s) a chaque rechargement du profil. Purge les dates passees. */
  let OPND={}; try{ OPND=JSON.parse(LS.getItem('lgOpened')||'{}'); const _td=ymd(new Date()); let _ch=0; for(const _d in OPND){ if(_d<_td){ delete OPND[_d]; _ch=1; } } if(_ch) LS.setItem('lgOpened',JSON.stringify(OPND)); }catch(e){}
  /* 30/12 (core1r, Marc) : SUITE D'UNE SORTIE PARTIELLE (06/01 : seuls 3, 4 et 8 sortis a 13:59). VUS[date] = numeros du 14:00 deja vus libres
     ou tenus par l'equipe depuis la sortie, gardes au F5 (lgVus). Un numero libre ABSENT de cette liste = la sortie continue -> on retire,
     seulement sur mes numeros jamais sortis. Un numero deja vu (rendu, transfere, desistement) ne relance rien.
     Date sortie sans liste (avant core1r) = pas de suite ; exception : le 06/01, releve d'obs1 du 30/12. */
  let VUS={}; try{ VUS=JSON.parse(LS.getItem('lgVus')||'{}')||{}; const _td=ymd(new Date()); for(const _d in VUS){ if(_d<_td) delete VUS[_d]; } }catch(e){ VUS={}; }
  if(OPND['2027-01-06']&&!VUS['2027-01-06']) VUS['2027-01-06']=[3,4,8];
  const vu=(k,ns)=>{ const v=VUS[k]; if(!v) return []; const nv=(ns||[]).filter(n=>!v.includes(n)); if(nv.length){ v.push(...nv); try{ LS.setItem('lgVus',JSON.stringify(VUS)); }catch(e){} } return nv; };   /* note et renvoie les nouveaux */
  const SUITE=60000;   /* duree du tir de suite, prolongee a chaque nouveau numero (05/01 : 16 s au plus entre deux numeros) */
  const lateFrom=()=>{ let v=LS.getItem('lgLateFrom'); if(!v){ v=ymd(new Date()); try{ LS.setItem('lgLateFrom',v); }catch(e){} } return v; };   /* 14/12 : 1er jour ou la regle "date en attente" s'applique (= jour du deploiement sur ce profil) -> les seances deja sorties avant (16, 17, 19/12...) ne sont jamais prises pour des ouvertures tardives */
  const BO=b=>b?Math.min(b*2,10000):1000;
  /* 30/12 (core1s, Marc) : REPRISE A L'HEURE PLEINE. REP[date]={h,n} = mes numeros VUS LIBRES mais refuses par un 429 (quota) pendant l'heure h (lgRep, garde au F5).
     Un numero sort de la liste des qu'il n'est plus libre (2 lectures), qu'il est pris par l'equipe ou que Wix repond autre chose qu'un 429.
     Ce qui reste a l'heure pleine est retire 15 s, sans aveugle. Le rendu ou le transfert d'un numero n'entre jamais dans cette liste. */
  const HEURE=3600000, REPD=15000;
  let REP={}; try{ REP=JSON.parse(LS.getItem('lgRep')||'{}')||{}; }catch(e){ REP={}; }
  const repSave=()=>{ try{ LS.setItem('lgRep',JSON.stringify(REP)); }catch(e){} };
  const repAdd=(k,n)=>{ const h=Math.floor(Date.now()/HEURE), o=REP[k]; if(o&&o.h===h&&o.n.includes(n)) return; REP[k]={h,n:[...new Set([...((o&&o.n)||[]),n])]}; repSave(); };
  const repDel=(k,n)=>{ const o=REP[k]; if(!o||!o.n.includes(n)) return; o.n=o.n.filter(x=>x!==n); if(!o.n.length) delete REP[k]; repSave(); };
  /* attente apres un 429 : jamais au-dela de l'heure pleine ; de -0,5 s a +3 s autour d'elle, un essai toutes les 300 ms */
  const bord=()=>{ const m=Date.now()%HEURE; return m>=HEURE-500||m<3000; };
  const nap=bo=>bord()?300:Math.min(bo,HEURE-500-Date.now()%HEURE);
  /* 14/12 (Marc) : le 429 vient du quota HORAIRE (reset a chaque heure pleine) -> la coupure de l'aveugle ne vaut que pour l'heure en cours (15:00, 16:00...). Avant : coupee pour toute la date. */
  const HR=t=>Math.floor(t/3600000);
  const noaOn=k=>!!NOA[k] && HR(NOA[k])===HR(Date.now());
  const bbStop=(k,why)=>{ if(noaOn(k)) return false; NOA[k]=Date.now(); try{ LS.setItem('lgNoAnt',JSON.stringify(NOA)); }catch(e){} L('tir aveugle ARRETE '+k+' ('+why+') -> numeros vus libres seulement'); return true; };
  const noBlind=k=>{ if(bbStop(k,'429')) ntfy('tir aveugle arrete','Seance '+k+' : 429 -> aveugle coupe (numeros vus libres).','e=noblind d='+k,3); };
  /* ANT : tir A L'AVEUGLE autorise ? meneur + quota dispo + pas de 429 + fenetre 58:55->59:30 (ou 180 s apres sortie) */
  const ANT=(k,S,n)=>{ if(S.rep||!LEAD()||noaOn(k)||!quotaOK()) return false; const nw=Date.now();
    if(!S.openAt) return !!S.win0 && nw>=S.win0-PRELEAD && nw<S.win0+PRE;
    return nw<S.openAt+ANTMAX && !(S.gone&&S.gone[n]); };
  /* payload de creation : modele lgTpl, seule la date/ressource change */
  function body(k,n){ const cb=JSON.parse(JSON.stringify(TPL.create)); const s=cb.createBookingsInfo[0].booking.bookedEntity.slot; const st=new Date(getLSD(k)), en=new Date(st.getTime()+15*60000); const f=x=>x.toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).replace(' ','T')+'.000'; s.startDate=f(st); s.endDate=f(en); s.resource={id:RID[n],name:'Créneau '+pad(n)}; return cb; }
  /* CHAINE (optim conservees) : creation -> panier -> commande, CALCUL SAUTE. <24h = sortie absolue. */
  async function chain(k,n,S){ const cb=body(k,n); let tries=0,bo=0;
    while(!W.stopped&&Date.now()<S.until&&!tHas(k,n)&&!S.stop&&!PAUSE()){ try{   /* 20/12 (core1l) : la pause (lgTirPause=1) arrete aussi les essais d'un tir en cours */   /* 20/12 (correction 1) : une erreur reseau (P() qui leve) ne tue plus ce numero pour tout le tir -> on reessaie */
      if(within24h(k)) return 'end';
      const A=ANT(k,S,n); if(!A&&!S.free.includes(n)) return 'end';
      tries++; const t1=Date.now();
      if(tries===1&&S.openAt&&!S.t1c){ S.t1c=t1; L('1er essai '+pad(n)+' a +'+(t1-S.openAt)+' ms de la sortie'+(DRY()?' (a blanc)':'')); }   /* 18/12 : mesure sortie vue -> 1er create */
      if(DRY()){ await sleep(1000); if((A||S.free.includes(n))&&!(S.drySeen&&S.drySeen[n])){ (S.drySeen=S.drySeen||{})[n]=1; L('A BLANC : aurait tire sur '+pad(n)+' ('+k+')'); } continue; }
      const c=await P('/_api/bookings-service/v2/bulk/bookings/create',cb,'create'); const it=c.j&&c.j.results&&c.j.results[0]; const ok=c.st===200&&it&&it.itemMetadata&&it.itemMetadata.success&&it.item&&it.item.id;
      if(!ok){ if(c.st===429){ if(S.free.includes(n)) repAdd(k,n); if(!bord()) noBlind(k); bo=BO(bo); await sleep(nap(bo)); continue; } bo=0; if(c.st<500) repDel(k,n); if(A||S.free.includes(n)) await sleep(A?150:300); else { const e2=Date.now()+2000; while(Date.now()<e2&&!S.free.includes(n)&&!S.stop&&!W.stopped&&!tHas(k,n)) await sleep(50); } continue; }
      const kb=JSON.parse(JSON.stringify(TPL.carts)); kb.catalogItems[0].catalogReference.catalogItemId=it.item.id; const kk=await P('/_api/cart-v2/v2/carts',kb,'cart'); const cartId=kk.j&&kk.j.cart&&kk.j.cart.id; if(!cartId){ await sleep(kk.st===429?(bo=BO(bo)):300); continue; }
      const od=await P('/_api/cart-v2/v2/carts/'+cartId+'/place-order',{cartId},'order');
      if(od.st===200){ W.have[k]=Math.min(W.have[k]||99,n); tAdd(k,P_,n); L('RESERVE '+pad(n)+' du '+k+' (essai '+tries+', '+(Date.now()-t1)+' ms)'); ntfy('reserve '+pad(n),PNAME+' a obtenu le Creneau '+pad(n)+' du '+k+' (tireur '+ROLE+').','e=book d='+k+' n='+n,4); return 'won'; }
      await sleep(od.st===429?(bo=BO(bo)):300);
      }catch(e){ L('essai '+pad(n)+' : erreur reseau ('+(e&&e.message||e)+') -> on reessaie'); await sleep(300); } }
    return 'end'; }
  /* relecture FRAICHE de mes reservations (garde id+rev pour annuler) + DIFFUSION e=mine */
  W.mine={};
  async function readMine(k){ const r=await P('/_api/bookings-service/v2/bookings/query',{query:{filter:{startDate:{'$gte':new Date(k+'T00:00:00').toISOString()},status:{'$in':['CONFIRMED','PENDING']}},paging:{limit:100}}},'read'); const h=mainH(k);
    if(r.st!==200||!r.j||!Array.isArray(r.j.bookings)){ L('releve de mes places '+k+' : lecture en echec ('+r.st+(r.st===200?', reponse illisible':'')+') -> rien diffuse'); return null; }   /* 20/12 (core1l) : un 200 vide ou illisible ne diffuse plus "aucune place" non plus */   /* 20/12 (correction 2) : avant, une lecture ratee diffusait e=mine o=0 ("aucune place") a tort */
    const list=((r.j&&r.j.bookings)||[]).filter(b=>(b.contactDetails||{}).contactId===W.cid && new Date(b.bookedEntity.slot.startDate).toLocaleString('sv-SE',{timeZone:'Europe/Paris'}).slice(0,16)===k+' '+h).map(b=>({n:+String(b.bookedEntity.slot.resource.name).replace(/\D/g,''),id:b.id,rev:b.revision})).sort((a,b)=>a.n-b.n);
    W.mine[k]=list; const ns=list.map(x=>x.n); W.have[k]=ns.length?Math.min(...ns):99; tSet(k,P_,ns);
    ntfy('mes places',PNAME+' '+k+' : '+(ns.map(pad).join(', ')||'rien'),'e=mine d='+k+' o='+(ns.join('.')||'0'),1);
    return ns; }
  /* annulation d'un de MES numeros (ordre obs1 : surplus ou transfert) */
  async function cancelN(k,n){ const b=(W.mine[k]||[]).find(x=>x.n===+n); if(!b){ L('annulation '+pad(n)+' : pas dans mes places'); return false; } if(DRY()){ L('A BLANC : annulerait '+pad(n)+' du '+k); return true; }
    const c=await P('/_api/bookings-service/v2/bookings/'+b.id+'/cancel',{bookingId:b.id,participantNotification:{notifyParticipants:false},revision:b.rev},'order');
    if(c.st===200){ L('ANNULE '+pad(n)+' du '+k); W.mine[k]=(W.mine[k]||[]).filter(x=>x.n!==+n); if(W.tp[k]&&W.tp[k][P_]) W.tp[k][P_].delete(+n); ntfy('annule',PNAME+' a annule le Creneau '+pad(n)+' du '+k+'.','e=cancel d='+k+' n='+n,3); return true; }
    L('annulation '+pad(n)+' echec ('+c.st+')'); ntfy('a annuler a la main',PNAME+' : le Creneau '+pad(n)+' du '+k+' n\'a pas pu etre annule ('+c.st+').','e=warn d='+k+' n='+n,4); return false; }
  /* la ligne 14:00 s'ouvre (vue ou signalee) -> fenetre de tir */
  function opened(k,S,how){ if(S.openAt) return; S.openAt=Date.now(); try{ OPND[k]=S.openAt; LS.setItem('lgOpened',JSON.stringify(OPND)); }catch(e){} VUS[k]=VUS[k]||[]; vu(k,S.free); S.until=S.openAt+TIRMAX;   /* fin du tir 3 min apres l'ouverture (phase repartition manuelle ; avant : 10 min) */ L('SORTIE '+k+' ('+how+') -> tir'); if(how!=='signal') ntfy('sortie vue','Seance '+k+' vue par '+ROLE,'e=open d='+k+(S.why?' w='+S.why:''),3); }
  /* FIRE : une seule seance. Lecture rapide + aveugle (si quota) + continu sur numeros vus. */
  async function fire(k,S){ const C=S.cib||NUMS; S.until=S.cib?Math.min(S.openAt+(S.rep?REPD:SUITE),S.lim):S.openAt?S.openAt+TIRMAX:Math.max(S.until||0,Date.now()+600000);   /* avant l'ouverture : attente max 10 min ; apres : TIRMAX */ W._firing=k; L('TIR '+k+' : '+C.map(pad).join('/'));
    try{   /* 20/12 (correction 1) : W._firing remis a null quoi qu'il arrive (avant : une erreur laissait le profil "en tir" -> plus de reload auto) */
    const reader=(async()=>{ let infl=0; const use=a=>{ learnIds(a); const ms=mainSlot(a,k); const fr=ms?freeNums(ms):[]; S.free=(fr.length||!S.sigF||Date.now()>S.sigF.until)?fr:S.sigF.f;   /* 20/12 (core1n) : une lecture encore 'fermee' n'efface pas la liste d'obs1 pendant SIGF */ if(!S.openAt&&ms&&ms.bookable===true) opened(k,S,'vue');
        if(!S.rep&&vu(k,S.free).length&&S.cib){ S.openAt=Date.now(); S.until=Math.min(S.openAt+SUITE,S.lim); } };
      while(Date.now()<S.until&&!W.stopped&&!S.stop){
        /* AVANT la sortie : lecture UNE A LA FOIS (+80ms). Test du 12/12 : 8 profils, ~1,3 lecture/s chacun, 0 x 429 en 5 min ; l'equipe a une photo ~toutes les 85ms.
           (en parallele, 6 en vol, le test a 150ms donnait des 429 au bout de ~25 s) */
        if(!S.openAt){ try{ const a=await slots(k,k); if(a.st!==429) use(a); }catch(e){} await sleep(80); continue; }
        const fast=false;   /* APRES la sortie : inchange (parallele, 4 en vol, 300ms) */
        if(infl<(fast?6:4)){ infl++; slots(k,k).then(a=>{ if(a.st!==429) use(a); }).catch(()=>{}).finally(()=>{ infl--; }); }
        await sleep(fast?100:300); } })();
    const jobs={};
    while(Date.now()<S.until&&!W.stopped&&!S.stop){ const nw=Date.now();
      if(!S.openAt&&W.openSig[k]>nw-300000){ opened(k,S,'signal'); const of=W.openFree[k]; if(of&&of.t>nw-300000&&!S.free.length){ S.free=of.f.slice(); S.sigF={f:of.f.slice(),until:nw+SIGF}; L('signal '+k+' : numeros libres d\'obs1 '+of.f.map(pad).join('/')+' -> tir sans attendre ma lecture'); } }   /* 20/12 (core1n) */
      if(PAUSE()&&!S.pzL){ S.pzL=1; L('PAUSE pendant le tir '+k+' -> plus aucun nouvel essai'); }
      if(S.cib&&Object.keys(W.openSig).some(d=>d!==k&&!OPND[d]&&W.openSig[d]>nw-300000)) break;   /* une AUTRE seance sort -> elle passe avant la suite */
      for(const n of C){ if(jobs[n]||tHas(k,n)||!RID[n]||PAUSE()) continue; if(!ANT(k,S,n)&&!S.free.includes(n)) continue; jobs[n]=chain(k,n,S).then(r=>{ delete jobs[n]; return r; }); }
      if(tAll(k,C)) break; await sleep(100); }
    S.stop=true; await Promise.all(Object.values(jobs)); await reader;
    }finally{ S.stop=true; W._firing=null; }
    try{ await readMine(k); }catch(e){}
    L('fin du tir '+k+' · place '+(W.have[k]<99?pad(W.have[k]):'aucune'));
    ntfy('bilan',PNAME+' '+k+' : place '+(W.have[k]<99?pad(W.have[k]):'aucune'),'e=tirsum d='+k+' n='+(W.have[k]<99?W.have[k]:0),2); }
  /* RECUPERATION ARMEE (repartition) : je m'arme PUIS le detenteur libere -> je recupere n.
     quota-aware : cadence 150 ms si quota dispo (anticipe), sinon 400 ms (classique). */
  async function recover(k,n){ const key=k+'/'+n; if(W.rl[key]||PAUSE()||W.stopped||!RID[n]) return; W.rl[key]=1; W._firing=k;
    L('recuperation : je m\'arme sur le '+pad(n)+' du '+k); await ntfy('arme',PNAME+' ('+ROLE+') arme sur le Creneau '+pad(n)+' du '+k+'.','e=armed d='+k+' n='+n+' q=1',2);
    if(DRY()){ W._firing=null; return; }
    try{   /* 20/12 (correction 1) : meme garde que fire (erreur reseau -> on reessaie ; _firing toujours remis a null) */
    const cb=body(k,n), until=Date.now()+120000; let won=false,tries=0,bo=0; const mine=()=>!!(W.tp[k]&&W.tp[k][P_]&&W.tp[k][P_].has(n));
    while(!won&&!W.stopped&&!PAUSE()&&Date.now()<until&&!mine()){ tries++; try{
      const c=await P('/_api/bookings-service/v2/bulk/bookings/create',cb,'create'); const it=c.j&&c.j.results&&c.j.results[0]; const ok=c.st===200&&it&&it.itemMetadata&&it.itemMetadata.success&&it.item&&it.item.id;
      if(!ok){ if(c.st===429){ bo=BO(bo); await sleep(bo); } else await sleep(quotaOK()?150:400); continue; }
      const kb=JSON.parse(JSON.stringify(TPL.carts)); kb.catalogItems[0].catalogReference.catalogItemId=it.item.id; const kk=await P('/_api/cart-v2/v2/carts',kb,'cart'); const cartId=kk.j&&kk.j.cart&&kk.j.cart.id; if(!cartId){ await sleep(300); continue; }
      const od=await P('/_api/cart-v2/v2/carts/'+cartId+'/place-order',{cartId},'order');
      if(od.st===200){ won=true; tAdd(k,P_,n); L('RECUPERE '+pad(n)+' du '+k); ntfy('recupere',PNAME+' a recupere le Creneau '+pad(n)+' du '+k+'.','e=book d='+k+' n='+n,4); }
      }catch(e){ L('recuperation '+pad(n)+' : erreur reseau ('+(e&&e.message||e)+') -> on reessaie'); await sleep(400); } }
    if(!won&&!mine()) L('recuperation du '+pad(n)+' : pas obtenu ('+tries+' essais)');
    }finally{ W._firing=null; } }
  /* messages ntfy entrants */
  W.onMsg=function(g){ try{
    if(!g.d||!/^\d{4}-\d\d-\d\d$/.test(g.d)) return;
    /* GO de sortie : traverse le mur reel/blanc (obs1 a blanc doit pouvoir declencher les tireurs reels). ATTENTION (20/12) : le signal suffit a lancer le tir (openAt pose dans fire -> aveugle 180 s si meneur + quota), puis la date est marquee faite (done/lgOpened). Un faux e=sortie sur laressourcerie ferait donc tirer pour rien et sortir la date de la surveillance : seule parade = sujet ntfy reserve en ecriture. */
    if((g.e==='open'||g.e==='sortie')&&g.r!==ROLE){ if(!W.openSig[g.d]) L('signal sortie '+g.d+' recu de '+(g.r||'?')); W.openSig[g.d]=Date.now(); if(g.e==='sortie'&&g.f){ const f=fParse(g.f); if(f.length) W.openFree[g.d]={t:Date.now(),f}; } return; }   /* 20/12 (core1n) : numeros libres vus par obs1 */
    if((g.dry==='1')!==DRY()) return;   /* le reste : seulement les messages de notre mode (reel/blanc) */
    if(g.e==='book'&&g.n&&/^[NLT]$/.test(g.p||'')){ tAdd(g.d,g.p,+g.n); return; }
    if(g.e==='mine'&&/^[NLT]$/.test(g.p||'')&&g.p!==P_){ tSet(g.d,g.p,(g.o&&g.o!=='0')?String(g.o).split('.').map(Number):[]); return; }
    if(g.e==='cancel'&&g.n&&/^[NLT]$/.test(g.p||'')&&g.p!==P_){ if(W.tp[g.d]&&W.tp[g.d][g.p]) W.tp[g.d][g.p].delete(+g.n); return; }
    if(g.e==='noblind'){ const t0=g._t||Date.now(); if(!noaOn(g.d)&&HR(t0)===HR(Date.now())){ NOA[g.d]=t0; try{ LS.setItem('lgNoAnt',JSON.stringify(NOA)); }catch(e){} L('aveugle coupe par l\'equipe (429) '+g.d+' -> numeros vus libres'); } return; }   /* 20/12 (correction 4) : date = heure d'ENVOI (g._t) ; un message de l'heure precedente rejoue par la reconnexion SSE (since=5m) ne coupe plus l'aveugle */   /* un tireur a pris un 429 -> toute l'equipe coupe l'aveugle (garde du 1500) */
    if(g.e==='report'){ (async()=>{ try{ await readMine(g.d); }catch(e){} })(); return; }   /* obs1 demande une relecture fraiche */
    /* 20/12 (core1l) : le sujet laressourcerie est ecrivable par tous -> les ordres d'annulation (drop) et de transfert (xfer) ne sont
       executes que si CE profil a lgRepAuto=1 (defaut : ignores ; obs1 ne les envoie de toute facon jamais en repartition manuelle). */
    if((g.e==='drop'||g.e==='xfer')&&LS.getItem('lgRepAuto')!=='1'){ L('ordre '+g.e+' '+g.d+' n='+(g.n||'?')+' de '+(g.r||'?')+' ignore (lgRepAuto pas a 1 sur ce profil)'); return; }
    if(g.e==='drop'&&g.tg===P_&&g.n){ (async()=>{ try{ await cancelN(g.d,+g.n); }catch(e){} })(); return; }   /* obs1 ordonne d'annuler mon numero (tg=detenteur) */
    if(g.e==='xfer'&&g.to===P_&&g.n){ recover(g.d,+g.n); return; }   /* obs1 ordonne un transfert vers moi (to=receveur) */
  }catch(e){} };
  W.busy=()=>!!W._firing;   /* reload bloque pendant un tir / une recuperation */
  /* cible (logique prouvee tir34) : parmi les dates d'ouverture a venir (mar/mer/jeu/sam),
     la DERNIERE deja "sortie" si son ouverture (J-7) tombe aujourd'hui -> on la vise ;
     sinon la prochaine pas encore sortie. (Le site ne sort jamais une date avant la precedente.) */
  async function target(){ const t0=new Date(); const ds=[]; for(let i=0;i<16;i++){ const d=new Date(t0.getFullYear(),t0.getMonth(),t0.getDate()+i); if(OPENW.includes(d.getDay())) ds.push(ymd(d)); }
    const a=await slots(ds[0],ds[ds.length-1]); if(a.st!==200) return null; learnIds(a);
    const rel=k=>((a.j&&a.j.timeSlots)||[]).some(x=>String(x.localStartDate).startsWith(k+'T')&&!(x.bookingPolicyViolations&&x.bookingPolicyViolations.tooEarlyToBook));
    let last=-1; ds.forEach((k,i)=>{ if(rel(k)) last=i; });
    if(last>=0){ const kl=ds[last], sj=new Date(seanceTs(kl)-7*86400000); if(!W.done[kl] && ymd(sj)===ymd(new Date())) return kl; }
    for(let i=last+1;i<ds.length;i++){ if(!W.done[ds[i]]) return ds[i]; }
    return ds.find(k=>!W.done[k])||null; }
  /* SURVEILLANCE : jusqu'a 2 dates a la fois (CDC point 4).
     On surveille les prochaines ouvertures EN JEU, pas celles deja sorties+passees.
     Corrige le saut hors-ordre : une date non encore sortie (ex 17 retire du planning)
     reste surveillee meme si une date POSTERIEURE (ex 19) sort a son heure habituelle.
     Une date n'est ecartee que si son ouverture (J-7) est passee ET qu'elle est bien sortie,
     ou si sa seance est a moins de 24 h (trop tard), ou si on l'a deja traitee (W.done). */
  async function watchSet(){ const t0=new Date(), today=ymd(t0); const ds=[];
    for(let i=1;i<=8;i++){   /* 21/12 (core1o, Marc) : lecture J+1 -> J+8 : une date ouverte un jour en avance (D-8, changement du reglage Wix 7 j) est vue et tiree. 20/12 (piste 4) : avant 16 j. Regle Wix : sortie au plus 7 j avant ; aujourd'hui est toujours < 24 h. obs1 inchange (tableau). */ const d=new Date(t0.getFullYear(),t0.getMonth(),t0.getDate()+i); if(OPENW.includes(d.getDay())) ds.push(ymd(d)); }
    const a=await slots(ds[0],ds[ds.length-1]); if(a.st===200) learnIds(a);
    const rel=k=>((a.j&&a.j.timeSlots)||[]).some(x=>String(x.localStartDate).startsWith(k+'T'+mainH(k))&&!(x.bookingPolicyViolations&&x.bookingPolicyViolations.tooEarlyToBook));
    const openDay=k=>ymd(new Date(seanceTs(k)-7*86400000));
    /* 14/12 (Marc) : une date dont le jour d'ouverture J-7 est PASSE sans qu'on l'ait vue sortir (OPND) reste surveillee
       jusqu'a sa sortie reelle (ouverture manuelle tardive, meme apres la sortie de la seance d'apres), ou jusqu'a J-1 (within24h).
       Ces dates "en attente" s'AJOUTENT aux 2 dates normales (elles ne les poussent pas dehors). */
    const sortie=k=>!!W.done[k]||(OPND[k]>0&&Date.now()>=OPND[k]+TIRMAX);   /* tir de sortie termine, F5 compris */
    const ok=k=>!sortie(k) && !within24h(k);
    const LF=lateFrom(); const late=ds.filter(k=>ok(k) && openDay(k)<today && openDay(k)>=LF && !OPND[k]);
    const act=[...late, ...ds.filter(k=>ok(k) && openDay(k)>=today).slice(0,2)];   /* on surveille les dates dont l'ouverture J-7 est AUJOURD'HUI ou a venir (robuste : ne depend pas de l'etat du creneau) */
    const sui=ds.filter(k=>OPND[k]&&VUS[k]&&sortie(k)&&!within24h(k)&&NUMS.some(n=>!VUS[k].includes(n)));   /* deja sorties, avec un de mes numeros jamais sorti */
    return {act,a,late,sui}; }
  /* boucle principale : surveille les dates actives, tire CELLE QUI SORT (une a la fois), garde l'autre.
     Pour une date NOTEE -> anticipation autour de son heure (13:59/09:59). Pour une date ABSENTE -> detection
     temps reel des 7 donnees (re-sortie hors horaire). La surveillance NE MEURT JAMAIS. */
  W.startTireur=function(){ if(!TPL){ L('arret : aucun modele (lgTpl)'); return; }
    if(RECOV){ L(VER+' pret · '+PNAME+' · RECUPERATION SEULE (ne tire pas la course, attend les transferts)'); return; }
    L(VER+' pret · '+PNAME+' · numeros '+NS()+(LEAD()?' · meneur aveugle':''));
    /* 28/12 (core1p, Marc) : statut tireur diffuse sur ntfy 20 s apres le demarrage puis toutes les 12 h (e=cfg, priorite 1, laressourcerie seul ; dry=1 ajoute par ntfy() si a blanc) */
    const cfgPub=()=>{ ntfy('statut tireur',(LEAD()?'meneur aveugle':'PAS meneur (aveugle coupe)')+' · '+(DRY()?'A BLANC':'REEL')+(PAUSE()?' · EN PAUSE':'')+' · numeros '+NS()+' · '+VER,'e=cfg lead='+(LEAD()?1:0)+' pause='+(PAUSE()?1:0)+' q='+hrN()+'/'+HCAP,1); after(43200000,cfgPub); }; after(20000,cfgPub);
    const SS={}, S_of=k=>SS[k]||(SS[k]={free:[],openAt:OPND[k]||0,stop:false,win0:openMsOf(k),until:0,gone:{},drySeen:{}});
    const SENT=LS.getItem('lgSentinel')!=='0';   /* 12/12 : TOUS les tireurs sont sentinelles (lecture une a la fois, 300ms au calme / 80ms quand une seance est attendue) ; lgSentinel=0 pour en retirer un */
    (async()=>{ while(!W.stopped){ W.hb=Date.now(); try{
      if(PAUSE()){ bar('en pause'); await sleep(5000); continue; }
      const {act,a,late,sui}=await watchSet();
      if(!act.length&&!sui.length&&!Object.keys(REP).length){ bar('aucune seance a surveiller'); await sleep(30000); continue; }
      const nw=Date.now();
      const teamHas=k=>Object.values(W.tp[k]||{}).some(x=>x&&x.size>0) || (W.mine[k]||[]).length>0;
      const openNow=k=>{ const ms=mainSlot(a,k); const s=ms?slot7(ms):{present:false}; const op=!!(s.present&&s.bookable&&!s.tooEarly&&!s.tooLate&&!s.bookOffline);
        if(!late.includes(k)) return op;
        /* 18/12 : date en attente -> regles sortieLate (avant : >= LATEMIN libres a la fois) ; appelee a CHAQUE lecture pour garder le releve precedent */
        if(!W.rmLate) W.rmLate={}; if(!W.rmLate[k]){ W.rmLate[k]=1; readMine(k).catch(()=>{}); }   /* 18/12 : mes places sur la date en attente connues des le F5 (regle 1) */
        const r=(a&&a.st===200)?sortieLate(k,a,W.pv,teamHas(k)):null; if(r) L('date en attente '+k+' : numero apparu -> '+r);
        if(op&&isSortie(r)){ S_of(k).why=r; return true; } return false; };
      /* une date est-elle PRETE a tirer ? (sortie vue / signalee / fenetre d'anticipation de son heure notee) */
      let fired=false;
      for(const k of act){ const S=S_of(k); S.stop=false; const w0=S.win0-120000;
        const on=openNow(k);
        const ready = on || (W.openSig[k]>nw-300000) || (nw>=w0 && nw<S.win0+ANTMAX);
        if(ready){ if(on&&!S.openAt){ const ms=mainSlot(a,k); S.free=ms?freeNums(ms):[]; opened(k,S,'vue'+(S.why?' '+S.why:'')); }   /* 18/12 : depart direct avec la lecture qui a vu la sortie (l'aveugle part sans attendre une 2e lecture) */
          await fire(k,S);                       /* TIR d'UNE seule date a la fois (CDC point 3) */
          if(S.openAt||within24h(k)){ W.done[k]=1; if(W.armReloadAfterSeance) W.armReloadAfterSeance(); }   /* done seulement si sortie traitee ou trop tard */
          fired=true; break; } }
      const limDe=()=>Math.min(...act.map(d=>S_of(d)).filter(x=>!x.openAt&&x.win0-120000>Date.now()).map(x=>x.win0-120000),Infinity);   /* un tir de reprise ou de suite s'arrete avant la fenetre d'ouverture d'une autre date */
      /* REPRISE a l'heure pleine des numeros vus libres mais refuses par un 429 */
      if(!fired&&a.st===200) for(const k of Object.keys(REP)){ const top=(REP[k].h+1)*HEURE; if(within24h(k)||nw>top+600000){ delete REP[k]; repSave(); continue; }
        const ms=mainSlot(a,k), fr=ms?freeNums(ms):[]; for(const n of REP[k].n.slice()){ const c=k+'/'+n; if(fr.includes(n)&&!tHas(k,n)) W.repM[c]=0; else if(tHas(k,n)||(W.repM[c]=(W.repM[c]||0)+1)>=2) repDel(k,n); }
        if(!REP[k]||nw<top-1500) continue;
        const cib=REP[k].n.filter(n=>fr.includes(n)&&NUMS.includes(n)); if(!cib.length) continue;
        await sleep(Math.max(0,top-500-Date.now()));
        L('REPRISE '+k+' a l\'heure pleine (quota) -> tir '+cib.map(pad).join('/')); ntfy('reprise apres quota','Seance '+k+' : '+ROLE+' retente '+cib.map(pad).join('/')+' a l\'heure pleine.','e=reprise d='+k+' f='+cib.join('.'),3);
        await fire(k,{rep:1,free:fr,openAt:Date.now(),cib,gone:{},drySeen:{},lim:limDe()});
        if(REP[k]&&REP[k].h<Math.floor(Date.now()/HEURE)){ delete REP[k]; repSave(); }   /* une seule reprise, sauf nouveau 429 dans la nouvelle heure */
        fired=true; break; }
      /* SUITE d'une sortie partielle : numero jamais vu sur une date deja sortie -> tir sur mes numeros jamais sortis (l'ouverture d'une autre date reste prioritaire) */
      if(!fired&&a.st===200) for(const k of sui){ const ms=mainSlot(a,k), fr=ms?freeNums(ms):[], cib=NUMS.filter(n=>!VUS[k].includes(n)), nv=vu(k,fr); if(!nv.length) continue;
        L('SUITE de la sortie '+k+' : '+nv.map(pad).join('/')+' jamais vu -> tir '+cib.map(pad).join('/'));
        ntfy('suite de la sortie','Seance '+k+' : '+nv.map(pad).join('/')+' vient de sortir, '+ROLE+' retire sur '+cib.map(pad).join('/')+'.','e=suite d='+k+' f='+nv.join('.'),3);
        await fire(k,{free:fr,openAt:Date.now(),cib,gone:{},drySeen:{},lim:limDe()});
        fired=true; break; }
      if(fired){ await sleep(500); continue; }            /* apres un tir, on re-evalue vite l'AUTRE date */
      /* aucune date prete -> veille temps reel ; cadence calee sur la date la plus proche de sa fenetre */
      let slp=30000; for(const k of act){ const S=S_of(k), w0=S.win0-120000;
        if(nw>=S.win0+ANTMAX) slp=Math.min(slp,8000);     /* heure theorique passee sans sortie -> veille 8s (re-sortie tardive possible) */
        else if(w0-nw<120000) slp=Math.min(slp,2000);     /* <2 min avant la fenetre notee -> 2s */
        else slp=Math.min(slp,20000); }                   /* sinon 20s */
      if(SENT){ const hotS=act.some(k=>{ const S=S_of(k); return !late.includes(k) && !S.openAt && nw>=S.win0-240000; });   /* date en attente (jour d'ouverture passe) -> cadence calme 300ms : 8 tireurs + obs1 = une lecture ~toutes les 40 ms pour l'equipe */   /* date pas encore sortie et >= 4 min avant le top (13:55:01 / 09:55:01) */
        slp=(a&&a.st===429)?5000:(hotS?80:300); }   /* SENTINELLE : 300ms au calme, 80ms des 4 min avant le top jusqu'a la sortie ; sur 429 -> 5s */
      bar((SENT?'SENTINELLE ':'surveille ')+act.map(k=>k.slice(8)).join(' + ')+(sui.length?' · suite '+sui.map(k=>k.slice(8)).join(' + '):'')+' (7 donnees)');
      for(let w=0;w<slp&&!W.stopped;w+=1000){ await sleep(Math.min(1000,slp-w)); if(act.some(k=>W.openSig[k]>Date.now()-300000)) break; }   /* un signal de sortie coupe la veille -> reaction <1s */
    }catch(e){ L('err boucle : '+e.message); await sleep(3000); } } })();
  };
}

/* ======================= STAGE 3 : MODULE obs1 ======================= */
if(IS_OBS){
  const OPENW=[2,3,4,6], OFF_OUV=59, EARLY=10080, NM={N:'Nathalie',L:'Lalia',T:'Thomas'}, PRIO=['N','L','T'];
  const seanceTs=k=>new Date(k+'T'+mainH(k)+':00').getTime();
  const openMsOf=k=>seanceTs(k)-EARLY*60000-OFF_OUV*1000;
  const team={};    /* team[k]={N:Set,L:Set,T:Set} depuis e=mine/e=book/e=cancel */
  const S={};       /* S[k]={s7,seen:{},topSent,openAt,repDone,five} etat par date */
  W.obx={team,S}; W._armed={}; W._repActive=false; W.pvo={};
  const teamNums=(k,p)=>[...((team[k]&&team[k][p])||[])];
  const teamHasO=k=>['N','L','T'].some(p=>teamNums(k,p).length>0);
  const ensure=k=>{ team[k]=team[k]||{N:new Set(),L:new Set(),T:new Set()}; return team[k]; };
  /* 12/12 : tout changement des places de l'equipe -> W._moved -> tableau mis a jour tout de suite (avant : jusqu'a 5 min apres un rechargement d'obs1) */
  const _tk=(k,p)=>[...((team[k]&&team[k][p])||[])].sort().join('.');
  const setTeam=(k,p,arr)=>{ const b=_tk(k,p); ensure(k)[p]=new Set(arr.filter(x=>x>=1&&x<=6)); if(_tk(k,p)!==b) W._moved=true; };
  const addTeam=(k,p,n)=>{ const b=_tk(k,p); ensure(k)[p].add(+n); if(_tk(k,p)!==b) W._moved=true; };
  const delTeam=(k,p,n)=>{ if(team[k]&&team[k][p]&&team[k][p].delete(+n)) W._moved=true; };
  /* holdings de l'equipe + "arme" pour le transfert */
  W.onMsg=function(g){ try{
    if(!g.d||!/^\d{4}-\d\d-\d\d$/.test(g.d)) return;
    /* suivi des holdings pour l'affichage "places actuelles" : traverse le mur reel/blanc (lecture seule) */
    if(g.e==='mine'&&/^[NLT]$/.test(g.p||'')){ setTeam(g.d,g.p,(g.o&&g.o!=='0')?String(g.o).split('.').map(Number):[]); return; }
    if(g.e==='book'&&g.n&&/^[NLT]$/.test(g.p||'')){ addTeam(g.d,g.p,+g.n); return; }
    if(g.e==='cancel'&&g.n&&/^[NLT]$/.test(g.p||'')){ delTeam(g.d,g.p,+g.n); return; }
    if((g.dry==='1')!==DRY()) return;   /* le reste (armement repartition) reste cloisonne par mode */
    if(g.e==='armed'&&g.n) W._armed[g.d+'/'+g.n]=g.r||g.p||'1';
  }catch(e){} };
  W.busy=()=>!!W._repActive;   /* reload obs1 bloque pendant une repartition (et le blackout du socle) */
  /* journal des mouvements (libere/pris) tous horaires — pour la page Creneaux disponibles */
  /* 12/12 : mouvements conserves dans le navigateur d'obs1 (lgMov) -> survivent a un rechargement ; seances passees purgees, 200 max */
  W.mov=W.mov||[]; try{ const _td=new Date(); const _t=_td.getFullYear()+'-'+String(_td.getMonth()+1).padStart(2,'0')+'-'+String(_td.getDate()).padStart(2,'0');
    if(!W.mov.length) W.mov=(JSON.parse(LS.getItem('lgMov')||'[]')||[]).filter(m=>m&&m.d>=_t).slice(0,200); }catch(e){ W.mov=[]; }
  const pushMov=(t,k,h,n,kind)=>{ W.mov.unshift({t,d:k,h,n,c:kind}); if(W.mov.length>200) W.mov.length=200; W._moved=true; try{ LS.setItem('lgMov',JSON.stringify(W.mov)); }catch(e){}
    /* 17/12 (Marc) : chaque numero libere ou pris -> alerte lg_alertes (obs1 seul). 20/12 (core1m, Marc) : TOUS les horaires, plus seulement le principal */
    { const dm=k.slice(8)+'/'+k.slice(5,7)+' '+h; lgAlerte((kind==='lib'?'LIBÉRÉ ':'pris ')+pad(n)+' · '+dm,'Créneau '+pad(n)+' du '+dm+(kind==='lib'?' libéré':' pris')+' (vu par obs1).',kind==='lib'?4:3); } };
  /* surveillance : lit la dispo des 4 horaires, suit les 01-05 vus, detecte le TOP (14:00 bookable) -> e=sortie (1x/date) */
  async function scan(dates){ const a=await slots(dates[0],dates[dates.length-1]); if(a.st!==200) return; ingest(a,dates); }
  /* ingest : traite une lecture (boucle 20 s OU lecture sentinelle ~1/s). Tout changement d'un horaire
     (numeros libres, presence, statut) -> W._moved -> instantane publie tout de suite (12/12 : avant, une 1re apparition attendait le releve des 5 min) */
  function ingest(a,dates){ learnIds(a); const now=Date.now();
    for(const k of dates){ const st=(S[k]=S[k]||{seen:{},slots:{},pf:{},av:{},act:{lib:0,pris:0}});
      st.slots=st.slots||{}; st.pf=st.pf||{}; st.av=st.av||{}; st.act=st.act||{lib:0,pris:0};
      const all=allSlotsOf(a,k);
      st.sig=st.sig||{};
      for(const h of HRS(k)){ const s7=slot7(all[h]); st.slots[h]=s7;
        const sig=JSON.stringify([!!s7.present,!!s7.bookable,!!s7.tooEarly,!!s7.tooLate,!!s7.bookOffline,s7.free||[]]);
        if(st.sig[h]!==undefined&&st.sig[h]!==sig) W._moved=true; st.sig[h]=sig;
        /* 12/12 : un horaire COMPLET disparait de la reponse Wix -> compte comme 0 libre (sinon le dernier numero pris n'etait jamais un mouvement).
           Garde-fou lecture ratee : l'absence doit etre vue sur 2 lectures de suite avant de conclure. */
        st.abs=st.abs||{}; if(!s7.present){ st.abs[h]=(st.abs[h]||0)+1; if(st.abs[h]<2) continue; } else st.abs[h]=0;
        const free=new Set(s7.present?(s7.free||[]):[]); const prev=st.pf[h]; st.av[h]=st.av[h]||{};
        /* 13/12 : une liberation compte des que l'horaire etait deja SORTI a la lecture precedente (present sans tooEarly, ou absent = complet).
           Avant : il fallait avoir deja vu CE numero libre depuis le chargement d'obs1 -> un numero pris depuis le F5 puis libere n'etait jamais note.
           A l'ouverture (lecture precedente tooEarly) les 12 numeros qui apparaissent ne sont toujours pas des liberations. */
        st.rl=st.rl||{}; const relPrev=!!st.rl[h];
        if(prev){ for(let n=1;n<=12;n++){ const was=prev.has(n), is=free.has(n);
          if(was&&!is){ pushMov(now,k,h,n,'pris'); st.act.pris++; }
          else if(!was&&is&&(relPrev||st.av[h][n])){ pushMov(now,k,h,n,'lib'); st.act.lib++; } } }
        free.forEach(n=>{ if(!st.av[h][n]) st.av[h][n]=now; });
        st.pf[h]=free; st.rl[h]=s7.present?!s7.tooEarly:true;
      }
      const s7=st.slots[mainH(k)]||{present:false}; st.s7=s7;
      if(s7.present&&s7.free) s7.free.forEach(n=>{ if(n>=1&&n<=5&&!st.seen[n]) st.seen[n]=now; });
      const sl=sortieLate(k,a,W.pvo,teamHasO(k));   /* 18/12 : regles date en attente (avant : < 6 libres = pas une sortie) */
      if(s7.bookable&&!st.topSent&&!(ymd(new Date(openMsOf(k)))<ymd(new Date())&&!isSortie(sl))){ st.topSent=now; st.openAt=now; markOpen(k); L('TOP '+k+' (14:00 ouvert) -> e=sortie'); ntfy('sortie '+k,'Seance '+k+' ouverte (vue par obs1).','e=sortie d='+k+fTag(s7),4); }
    } }
  /* cerveau repartition : N>L>T (plus petit d'abord), surplus annule ; transfert arme-puis-libere */
  async function repartition(k){ const st=S[k]; if(!st||st.repDone) return; st.repDone=true; W._repActive=true;
    try{
      L('repartition '+k+' : releve des positions fraiches'); reqReport(k);   /* etape 1 : sans dry -> les tireurs reels relisent (lecture seule) */
      await sleep(6000);
      const held=[]; const seenN=new Set();
      for(const p of PRIO) teamNums(k,p).forEach(n=>{ if(n>=1&&n<=4&&!seenN.has(n)){ seenN.add(n); held.push({n,p}); } });
      held.sort((a,b)=>a.n-b.n);
      const plan=[]; for(let i=0;i<PRIO.length&&i<held.length;i++) plan.push({n:held[i].n,to:PRIO[i],from:held[i].p});
      const keep=new Set(plan.map(p=>p.n));
      const desc=PRIO.map(p=>NM[p]+' '+(teamNums(k,p).map(pad).join('/')||'rien')).join(' · ');
      L('repartition '+k+' : '+desc+' -> '+(plan.map(p=>NM[p.to]+'='+pad(p.n)+(p.from!==p.to?'(transf '+NM[p.from]+')':'(garde)')).join(', ')||'rien a faire'));
      /* etape 1 : obs1 PROPOSE le plan (a faire a la main) ; il n'execute que si lgRepAuto=1 (defaut OFF) */
      const todo=[]; plan.forEach(p=>{ if(p.from!==p.to) todo.push(NM[p.from]+' cede '+pad(p.n)+' a '+NM[p.to]); });
      for(const p of PRIO) teamNums(k,p).forEach(n=>{ if(n>=1&&n<=6&&!keep.has(n)) todo.push(NM[p]+' annule '+pad(n)+' (en trop)'); });
      ntfy('plan propose '+k,'Seance '+k+' : '+desc+'\nA faire : '+(todo.join(' · ')||'rien (chacun garde)'),'e=repplan d='+k,todo.length?4:2);
      if(LS.getItem('lgRepAuto')!=='1'){ L('repartition '+k+' : plan propose, execution auto desactivee (lgRepAuto)'); }
      else {
      /* 1) transferts : arme le receveur, puis le detenteur libere */
      for(const pl of plan){ if(pl.from===pl.to||W.stopped) continue;
        ntfy('transfert '+NM[pl.to],'Seance '+k+' : Creneau '+pad(pl.n)+' -> '+NM[pl.to]+'.','e=xfer d='+k+' n='+pl.n+' to='+pl.to,3);
        let w=0; while(!W._armed[k+'/'+pl.n]&&w<60000&&!W.stopped){ await sleep(1000); w+=1000; }
        if(!W._armed[k+'/'+pl.n]){ L('transfert '+pad(pl.n)+'->'+NM[pl.to]+' : receveur pas arme (60s) -> garde chez '+NM[pl.from]); keep.add(pl.n); continue; }
        ntfy('liberer','Seance '+k+' : '+NM[pl.from]+' libere '+pad(pl.n)+' pour '+NM[pl.to]+'.','e=drop d='+k+' n='+pl.n+' tg='+pl.from,3);
        await sleep(8000); }
      /* 2) surplus (tenu hors plan) -> annulation par le detenteur (tg=detenteur) */
      for(const p of PRIO) teamNums(k,p).forEach(n=>{ if(n>=1&&n<=6&&!keep.has(n)) ntfy('annuler surplus','Seance '+k+' : '+NM[p]+' annule '+pad(n)+' (en trop).','e=drop d='+k+' n='+n+' tg='+p,3); });
      }   /* fin execution auto */
      await sleep(6000); reqReport(k); await sleep(6000);
      const fin=PRIO.map(p=>NM[p]+' '+(teamNums(k,p).map(pad).join('/')||'rien')).join(' · ');
      L('repartition '+k+' terminee : '+fin); ntfy('repartition terminee','Seance '+k+' : '+fin,'e=rep3fin d='+k,3);
    }catch(e){ L('repartition err '+e.message); } W._repActive=false;
  }
  /* snapshot COMPACT (une seule charge legere, auto-correcteur) pour les pages Creneaux/Tableau.
     d[date]={N,L,T holdings ; s:{h:[libres]} ; g:{h:drapeaux} ; c:{h:cap} ; v:{h:bitmask deja-vu-libre} ; a:[lib,pris]}
     g drapeaux bits: 1 present, 2 bookable, 4 tooEarly, 8 tooLate, 16 bookOffline
     mv: [[t,date,h,n,'p'|'l']] (plus recent d'abord)  */
  function snapshot(){ try{ W._lastSnap=Date.now(); const d={};
    /* fenetre glissante : une seance reste affichee tant qu'on peut agir dessus = jusqu'a 2h avant son heure ;
       a ce moment-la elle sort et la suivante (ex: la seance qui ouvre le jour meme) entre. 4 a l'ecran. */
    const keys=Object.keys(S).filter(k=>seanceTs(k)>Date.now()+7200000).sort().slice(0,4);
    keys.forEach(k=>{ const st=S[k]; if(!st) return;
      const o={N:teamNums(k,'N'),L:teamNums(k,'L'),T:teamNums(k,'T'),s:{},g:{},c:{},v:{},a:(()=>{ let l=0,p=0; (W.mov||[]).forEach(m=>{ if(m.d===k){ if(m.c==='lib') l++; else p++; } }); return [l,p]; })()};   /* 13/12 : compte depuis la liste gardee (lgMov), plus remis a 0 par un F5 */
      HRS(k).forEach(h=>{ const x=(st.slots&&st.slots[h])||{present:false};
        const g=(x.present?1:0)|(x.bookable?2:0)|(x.tooEarly?4:0)|(x.tooLate?8:0)|(x.bookOffline?16:0);
        if(!g) return;   /* horaire pas encore sorti : rien a emettre, la page le marque par defaut */
        o.g[h]=g; if((x.free||[]).length) o.s[h]=x.free; if(x.cap!=null) o.c[h]=x.cap;
        let ev=0, av=(st.av&&st.av[h])||{}; for(const n in av) ev|=1<<(+n-1); if(ev) o.v[h]=ev; });
      d[k]=o; });
    const snap={t:Date.now(),d,mv:(W.mov||[]).slice(0,25)};   /* 25 plus recents (message ntfy < 4 Ko) ; la page cumule les 200 derniers */
    const h={'Content-Type':'application/json'}; const tk=LS.getItem('lgNtfyTok'); if(tk) h.Authorization='Bearer '+tk.trim();
    lgNtfyPost(h,JSON.stringify({topic:'laressourcerie',title:'obs1 snapshot',message:'#lgsnap '+JSON.stringify(snap),priority:1,tags:['lgsnap']})).catch(()=>{});
  }catch(e){} }
  /* demande de releve des places aux tireurs REELS : envoyee SANS dry -> traverse le mur reel/blanc.
     Cote tireur c'est readMine (lecture seule), donc obs1 reste a blanc (ne reserve/annule rien). */
  function reqReport(k){ try{ const h={'Content-Type':'application/json'}; const tk=LS.getItem('lgNtfyTok'); if(tk) h.Authorization='Bearer '+tk.trim();
    lgNtfyPost(h,JSON.stringify({topic:'laressourcerie',title:'La Gerbe – obs1 : releve des places',message:'Releve demande pour '+k+'.\n\n#lg e=report d='+k+' r=obs1 t='+Date.now(),priority:1})).catch(()=>{}); }catch(e){} }
  /* ===== ALERTE changement de statut des 2 dates surveillees (priorite 4 = sonore, UNIQUEMENT au changement) ===== */
  const within24h=k=>Date.now()>=seanceTs(k)-86400000;
  const LIB={absente:'sans date (absente du planning)',programmee:'programmee (date posee, pas encore sortie)','SORTIE':'SORTIE — reservable !',complete:'complete / fermee','hors-ligne':'reservation en ligne desactivee'};
  const statutOf=k=>{ const s=(S[k]&&S[k].s7)||null; if(!s) return null;
    if(!s.present) return 'absente';
    if(s.bookable&&!s.tooEarly&&!s.tooLate&&!s.bookOffline) return 'SORTIE';
    if(s.bookOffline) return 'hors-ligne';
    if(s.tooEarly) return 'programmee';
    return 'complete'; };
  const watchedDates=ds=>{ const today=ymd(new Date()); const openDay=k=>ymd(new Date(seanceTs(k)-EARLY*60000));
    const rel=k=>{ const s=S[k]&&S[k].s7; return !!(s&&s.present&&!s.tooEarly); };
    /* 14/12 (Marc) : comme les tireurs -> date pas vue sortie apres son jour J-7 = surveillee jusqu'a sa sortie (en plus des 2 normales) */
    const LF=lateFrom(); const late=ds.filter(k=>!within24h(k) && openDay(k)<today && openDay(k)>=LF && !OOP[k]);
    return [...late, ...ds.filter(k=>!within24h(k) && openDay(k)>=today).slice(0,2)]; };
  let STAT={}; try{ STAT=JSON.parse(LS.getItem('lgStat')||'{}'); }catch(e){}
  /* 14/12 : sorties vues par obs1, gardees au rechargement (lgObsOpened) ; dates passees purgees */
  const lateFrom=()=>{ let v=LS.getItem('lgLateFrom'); if(!v){ v=ymd(new Date()); try{ LS.setItem('lgLateFrom',v); }catch(e){} } return v; };   /* 14/12 : 1er jour ou la regle "date en attente" s'applique (= jour du deploiement sur ce profil) -> les seances deja sorties avant (16, 17, 19/12...) ne sont jamais prises pour des ouvertures tardives */
  let OOP={}; try{ OOP=JSON.parse(LS.getItem('lgObsOpened')||'{}'); const _td=ymd(new Date()); for(const _d in OOP){ if(_d<_td) delete OOP[_d]; } }catch(e){}
  const markOpen=k=>{ if(OOP[k]) return; OOP[k]=Date.now(); try{ LS.setItem('lgObsOpened',JSON.stringify(OOP)); }catch(e){} };
  function checkStatus(ds){ try{ const w=watchedDates(ds); const keep={};
    for(const k of w){ const cur=statutOf(k); if(cur==null) continue; keep[k]=cur; const prev=STAT[k];
      if(prev!=null && prev!==cur){ const ddmm=k.slice(8)+'/'+k.slice(5,7);
        if(cur==='SORTIE') ntfy('ALERTE SÉANCE OUVERTE','ALERTE SÉANCE du '+ddmm+' OUVERTE','e=statchg d='+k+' from='+prev+' to=SORTIE',5);   /* ouverture = alerte max */
        else ntfy('ALERTE','ALERTE — séance du '+ddmm+' ('+mainH(k)+') : '+(LIB[prev]||prev)+' -> '+(LIB[cur]||cur)+'.','e=statchg d='+k+' from='+prev+' to='+cur,4);
        L('ALERTE statut '+k+' : '+prev+' -> '+cur); } }
    STAT=keep; try{ LS.setItem('lgStat',JSON.stringify(STAT)); }catch(e){}
  }catch(e){} }
  W.startObs=function(){ L('obs1 '+VER+' pret ('+(DRY()?'a blanc':'reel')+')');
    const DATES=()=>{ const t0=new Date(), ds=[]; for(let i=0;i<16;i++){ const d=new Date(t0.getFullYear(),t0.getMonth(),t0.getDate()+i); if(OPENW.includes(d.getDay())) ds.push(ymd(d)); } return ds; };   /* 16 j (aligne sur les tireurs) : obs1 suit les 2 memes dates surveillees, sans trou */
    (async()=>{ let lastRep=0; while(!W.stopped){ try{
      const ds=DATES(); if(ds.length) await scan(ds); const now=Date.now();
      checkStatus(ds);   /* ALERTE si le statut d'une des 2 dates surveillees a change */
      for(const k of ds){ const st=S[k]; if(!st||!st.topSent||st.repDone) continue;
        const five=[1,2,3,4,5].every(n=>st.seen[n]); if(five&&!st.five) st.five=now;
        const gate=st.five?st.five+60000:st.topSent+240000; if(now>=gate) repartition(k); }
      const hot=ds.some(k=>{ const o=openMsOf(k); return (now>=o-120000&&now<o+900000)||(S[k]&&S[k].topSent&&now-S[k].topSent<900000); })||W._repActive;
      /* PLACES ACTUELLES : hors course, demande periodiquement aux tireurs de relire (e=report -> ils diffusent e=mine) */
      if(!hot && now-lastRep>900000){ lastRep=now; ds.filter(k=>seanceTs(k)>now+7200000).slice(0,4).forEach(k=>reqReport(k)); }   /* releve des places : 15 min hors course */
      const moved=W._moved; W._moved=false;   /* mouvement detecte -> publication immediate (temps reel) */
      if(moved || now-(W._lastSnap||0)>(hot?3000:300000)){ snapshot(); }
      await sleep(hot?2000:20000);
    }catch(e){ L('obs err '+e.message); await sleep(5000); } } })();
    /* SENTINELLE temps reel : lit en continu les dates surveillees, detecte le TOP (14:00 bookable) ->
       GO (e=sortie, traverse le mur reel/blanc grace au fix onMsg) + ALERTE immediate. Cadence = requete ~0,5s (plancher 80ms). */
    (async()=>{ let bk=80; while(!W.stopped){ W.hb=Date.now(); try{
      const w=watchedDates(DATES()); const nw0=Date.now();
      bk=w.some(k=>!(S[k]&&S[k].topSent) && nw0>=openMsOf(k)-240000)?80:300;   /* 300ms au calme, 80ms des 4 min avant le top jusqu'a la sortie */
      bar('SENTINELLE '+(w.length?w.map(k=>k.slice(8)).join(' + '):'aucune date surveillee'));   /* controle visuel : dates surveillees affichees en continu */
      /* 12/12 : la lecture couvre aussi les seances affichees sur le tableau (4 prochaines) -> chaque mouvement publie en ~1-2 s */
      const brd=DATES().filter(k=>seanceTs(k)>nw0+7200000).slice(0,4); const rd=[...new Set([...w,...brd])].sort();
      if(rd.length){ const a=await slots(rd[0],rd[rd.length-1]); if(a&&a.st===429) bk=5000; if(a.st===200){ learnIds(a); const now=Date.now();
        for(const k of w){ const ms=mainSlot(a,k); const s7=ms?slot7(ms):{present:false};
          const st=(S[k]=S[k]||{seen:{},slots:{},pf:{},av:{},act:{lib:0,pris:0}}); st.slots=st.slots||{}; st.slots[mainH(k)]=s7; st.s7=s7;
          const lateK=ymd(new Date(openMsOf(k)))<ymd(new Date());   /* (dates sorties avant lateFrom : hors watchedDates, donc jamais ici) */ const sl=sortieLate(k,a,W.pvo,teamHasO(k)); if(lateK&&s7.bookable&&!isSortie(sl)) continue;   /* date en attente : 1-2 libres = desistement, pas une ouverture */
          if(s7.bookable&&!st.topSent){ st.topSent=now; st.openAt=now; markOpen(k); L('TOP '+k+' (sentinelle) -> GO'); ntfy('sortie '+k,'Seance '+k+' ouverte (sentinelle obs1).','e=sortie d='+k+fTag(s7),4); } }
        ingest(a,rd); checkStatus(w);
        if(W._moved&&Date.now()-(W._lastSnap||0)>=2000){ W._moved=false; snapshot(); } } }   /* mouvement -> tableau a jour (au plus 1 envoi / 2 s) */
    }catch(e){} await sleep(bk); } })();
  };
}

boot();
})();
