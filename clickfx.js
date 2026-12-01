(function(){if(window.__cfx)return;window.__cfx=1;
var c='*{-webkit-tap-highlight-color:transparent}'
+'button,a,.btn,.button,[role=button]{-webkit-user-select:none;user-select:none}'
+'.cfx{position:relative;overflow:hidden}'
+'.cfx-rip{position:absolute;border-radius:50%;pointer-events:none;transform:scale(0);opacity:0;'
+'background:radial-gradient(circle,rgba(255,255,255,.35),transparent 65%);animation:cfx-rip .55s ease-out forwards}'
+'@keyframes cfx-rip{to{transform:scale(2.6);opacity:0}}'
+'button:active,.btn:active,.button:active,[role=button]:active{transform:scale(.965)}'
+'@media (prefers-reduced-motion: reduce){button:active,.btn:active,.button:active,[role=button]:active{transform:none}.cfx-rip{display:none}}';
var st=document.createElement('style');st.id='cfx-style';st.textContent=c;
(document.head||document.documentElement).appendChild(st);
function bind(){document.addEventListener('pointerdown',function(e){
var t=e.target&&e.target.closest?e.target.closest('button,.btn,.button,[role=button],a.btn'):null;
if(!t)return;t.classList.add('cfx');var r=t.getBoundingClientRect();
if(!r.width||!r.height)return;var d=Math.max(r.width,r.height)*2.2;
var s=document.createElement('span');s.className='cfx-rip';s.style.width=s.style.height=d+'px';
s.style.left=(e.clientX-r.left-d/2)+'px';s.style.top=(e.clientY-r.top-d/2)+'px';
t.appendChild(s);setTimeout(function(){if(s.parentNode)s.parentNode.removeChild(s);},580);
},{passive:true});}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bind);else bind();
})();
