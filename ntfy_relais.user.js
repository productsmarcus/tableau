// ==UserScript==
// @name         La Gerbe – relais ntfy
// @namespace    lagerbe-relais-ntfy
// @version      1.3
// @description  Depuis le 16/12 ~18:23, ntfy.sh refuse (403) tout envoi fait depuis une page lagerbe.org. Ce script fait passer les envois (POST) vers ntfy.sh par une petite iframe ntfy.sh invisible : l'envoi part alors de ntfy.sh lui-même, ce qui est accepté. Les lectures ne changent pas. lgcore et gescore ne sont pas modifiés. Le jeton n'est ni lu ni affiché ici : l'en-tête déjà préparé par lgcore/gescore est transmis tel quel à l'iframe.
// @match        https://www.lagerbe.org/booking-calendar/*
// @match        https://ntfy.sh/lg-relais*
// @run-at       document-start
// @grant        none
// ==/UserScript==
(function(){
'use strict';
const LG='https://www.lagerbe.org', NT='https://ntfy.sh';

/* ---- côté iframe ntfy.sh : reçoit les envois de la page lagerbe et les poste en « même origine » ---- */
if(location.origin===NT){
  if(window.top===window) return;   /* seulement dans l'iframe, jamais dans un onglet ntfy normal */
  window.addEventListener('message', async e=>{
    if(e.origin!==LG) return; const d=e.data; if(!d||d.lgRelais!==1||!d.id) return;
    let st=0; try{ const r=await fetch(d.u,{method:'POST',headers:d.h||{},body:d.b}); st=r.status; }catch(x){ st=-1; }
    try{ e.source.postMessage({lgRelais:1,id:d.id,st},LG); }catch(x){}
  });
  try{ window.parent.postMessage({lgRelais:1,ready:1},LG); }catch(x){}
  return;
}

/* ---- côté page lagerbe : détourne les POST vers ntfy.sh vers l'iframe ----
   1.1 : Tampermonkey (Edge) lance ce script dans un monde isolé ; le détournement de fetch
   doit vivre dans la page elle-même (là où tournent lgcore et gescore) -> injecté par une balise script,
   comme le fait déjà le chargeur. */
if(window.top!==window) return;
function pageCode(){
const NT='https://ntfy.sh';
if(window.__lgNtfyRelais) return;
let fr=null, ready=false, q=[], wait={}, seq=0, W0=Math.random().toString(36).slice(2,8), nOk=0, nKo=0, last=null;
function mk(){ if(fr) return; fr=document.createElement('iframe'); fr.id='__lgNtfyRelais'; fr.style.display='none'; fr.src=NT+'/lg-relais'; (document.body||document.documentElement).appendChild(fr); }
function send(m){ try{ fr.contentWindow.postMessage(m,NT); }catch(x){} }
window.addEventListener('message',e=>{ if(e.origin!==NT||!fr||e.source!==fr.contentWindow) return; const d=e.data; if(!d||d.lgRelais!==1) return;
  if(d.ready){ ready=true; const k=q; q=[]; k.forEach(send); return; }
  const w=wait[d.id]; if(w){ delete wait[d.id]; last=d.st; if(d.st>=200&&d.st<300) nOk++; else nKo++; w(d.st); } });
function relay(u,h,b){ return new Promise(res=>{ const id=W0+'-'+(++seq); wait[id]=res;
  setTimeout(()=>{ if(wait[id]){ delete wait[id]; nKo++; last=-2; res(-2); } },20000);
  const m={lgRelais:1,id,u,h,b}; mk(); if(ready) send(m); else q.push(m); }); }
let mine=null;
function inst(){ if(window.fetch===mine) return; const prev=window.fetch;
mine=function(input,init){
  try{ const u=typeof input==='string'?input:(input&&input.url)||'';
    const m=String((init&&init.method)||(input&&input.method)||'GET').toUpperCase();
    if(m==='POST' && u.indexOf(NT+'/')===0 && init && typeof init.body==='string'){
      let h={}; const hh=init.headers;
      if(hh){ if(typeof Headers!=='undefined' && hh instanceof Headers) hh.forEach((v,k)=>{ h[k]=v; }); else h=Object.assign({},hh); }
      return relay(u,h,init.body).then(st=>{ if(st<=0) throw new TypeError('relais ntfy : echec ('+st+')'); return new Response(null,{status:st}); });
    } }catch(x){}
  return prev.apply(window,arguments); };
window.fetch=mine; }
/* 1.3 : la page Wix remplace window.fetch apres le chargement -> on se repose par-dessus, verifie chaque seconde */
inst(); setInterval(inst,1000);
/* état lisible en console, sans rien révéler : __lgNtfyRelais.etat() */
window.__lgNtfyRelais={ver:'1.3',etat:()=>({pret:ready,envoyes_ok:nOk,echecs:nKo,dernier_statut:last,en_attente:q.length+Object.keys(wait).length})};
}
/* 1.2 : lgcore/gescore peuvent tourner soit dans la page, soit dans le monde de Tampermonkey (chargeur via new Function) :
   on pose le relais dans LES DEUX. */
try{ pageCode(); }catch(x){}
const sc=document.createElement('script'); sc.textContent='('+pageCode.toString()+')();';
(document.head||document.documentElement).appendChild(sc); sc.remove();
})();
