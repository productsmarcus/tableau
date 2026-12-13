// ==UserScript==
// @name         La Gerbe – chargeur gescore
// @namespace    lagerbe-gestion-chargeur
// @version      1.0
// @description  Charge gescore.user.js depuis le dépôt (GitHub Pages) à chaque ouverture de la page. Si GitHub ne répond pas, relance la dernière version gardée en local (lgGesCode). Distinct du chargeur de la flotte (lgcore) : aucune clé du moteur touchée.
// @match        https://www.lagerbe.org/booking-calendar/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(async function(){
'use strict';
const URL_GES='https://productsmarcus.github.io/tableau/gescore.user.js';
const LS=localStorage;
const h=t=>{ let x=5381; for(let i=0;i<t.length;i++) x=(x*33+t.charCodeAt(i))>>>0; return x.toString(16).padStart(8,'0')+'-'+t.length; };  /* empreinte, meme principe que le chargeur lgcore */
let code=null, src='dépôt';
try{
  const ac=new AbortController(); const to=setTimeout(()=>ac.abort(),10000);
  const r=await fetch(URL_GES+'?v='+Date.now(),{cache:'no-store',signal:ac.signal}); clearTimeout(to);
  const t=r.ok?await r.text():'';
  if(t.indexOf('__lgGes')>0){ code=t; try{ LS.setItem('lgGesCode',t); }catch(e){} }
}catch(e){}
if(!code){ code=LS.getItem('lgGesCode'); src='copie locale'; }
if(!code){ console.warn('[chargeur gescore] dépôt injoignable et aucune copie locale : gescore NON lancé'); return; }
const fp=h(code); try{ LS.setItem('lgGesHash',fp); }catch(e){}
window.__lgGesLoad=fp+(src==='dépôt'?'':' (copie locale)');
console.log('[chargeur gescore] '+fp+' · source : '+src);
try{ (new Function(code))(); }
catch(e){ const s=document.createElement('script'); s.textContent=code; document.documentElement.appendChild(s); }  /* repli si eval refusé */
})();
