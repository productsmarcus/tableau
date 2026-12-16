// ==UserScript==
// @name         La Gerbe – relais ntfy
// @namespace    lagerbe-relais-ntfy
// @version      2.0
// @description  Depuis le 16/12 ~18:23, ntfy.sh refuse (403) les envois faits depuis une page lagerbe.org. Ce script ouvre une iframe ntfy.sh invisible et offre __lgNtfyPost(url, entetes, corps) : lgcore et gescore s'en servent pour publier (envoi « même origine », accepté). Il ne touche à rien d'autre. Le jeton n'est ni lu ni affiché ici.
// @match        https://www.lagerbe.org/booking-calendar/*
// @match        https://ntfy.sh/lg-relais*
// @run-at       document-start
// @grant        none
// ==/UserScript==
(function(){
'use strict';
const LG='https://www.lagerbe.org', NT='https://ntfy.sh';

/* ---- dans l'iframe ntfy.sh : poste ce que la page lagerbe lui confie ---- */
if(location.origin===NT){
  if(window.top===window) return;   /* jamais dans un onglet ntfy normal */
  window.addEventListener('message', async e=>{
    if(e.origin!==LG) return; const d=e.data; if(!d||d.lgRelais!==1||!d.id) return;
    let st=0; try{ const r=await fetch(d.u,{method:'POST',headers:d.h||{},body:d.b}); st=r.status; }catch(x){ st=-1; }
    try{ e.source.postMessage({lgRelais:1,id:d.id,st},LG); }catch(x){}
  });
  try{ window.parent.postMessage({lgRelais:1,ready:1},LG); }catch(x){}
  return;
}

/* ---- dans la page lagerbe : offre __lgNtfyPost (posé dans la page ET dans le monde Tampermonkey) ---- */
if(window.top!==window) return;
function pageCode(){
  const NT='https://ntfy.sh';
  if(window.__lgNtfyPost) return;
  let fr=null, ready=false, q=[], wait={}, seq=0, nOk=0, nKo=0, last=null;
  const W0=Math.random().toString(36).slice(2,8);
  function mk(){ if(fr) return; fr=document.createElement('iframe'); fr.style.display='none'; fr.src=NT+'/lg-relais'; (document.body||document.documentElement).appendChild(fr); }
  function send(m){ try{ fr.contentWindow.postMessage(m,NT); }catch(x){} }
  window.addEventListener('message',e=>{ if(e.origin!==NT||!fr||e.source!==fr.contentWindow) return; const d=e.data; if(!d||d.lgRelais!==1) return;
    if(d.ready){ ready=true; const k=q; q=[]; k.forEach(send); return; }
    const w=wait[d.id]; if(w){ delete wait[d.id]; last=d.st; if(d.st>=200&&d.st<300) nOk++; else nKo++; w(d.st); } });
  window.__lgNtfyPost=function(u,h,b){ return new Promise((res,rej)=>{ const id=W0+'-'+(++seq);
    wait[id]=st=>{ if(st>0) res({ok:st>=200&&st<300,status:st}); else rej(new TypeError('relais ntfy : echec ('+st+')')); };
    setTimeout(()=>{ if(wait[id]){ delete wait[id]; nKo++; last=-2; rej(new TypeError('relais ntfy : pas de reponse')); } },20000);
    const m={lgRelais:1,id,u,h:h||{},b}; mk(); if(ready) send(m); else q.push(m); }); };
  /* état lisible en console, sans rien révéler : __lgNtfyRelais.etat() */
  window.__lgNtfyRelais={ver:'2.0',etat:()=>({pret:ready,envoyes_ok:nOk,echecs:nKo,dernier_statut:last,en_attente:q.length+Object.keys(wait).length})};

}
try{ pageCode(); }catch(x){}
const sc=document.createElement('script'); sc.textContent='('+pageCode.toString()+')();';
(document.head||document.documentElement).appendChild(sc); sc.remove();
})();
