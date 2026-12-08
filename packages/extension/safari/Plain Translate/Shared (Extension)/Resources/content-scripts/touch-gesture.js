(function(){var e=globalThis.browser?.runtime?.id?globalThis.browser:globalThis.chrome;function t(e){return e}var n=`pt_touch_gesture_mode`;function r(e){return e===`three-finger`||e===`four-finger`?e:`off`}function i(e){return e===`three-finger`?3:e===`four-finger`?4:null}var a=new Set([`INPUT`,`TEXTAREA`,`SELECT`]);function o(e){if(!e||typeof e!=`object`)return!1;let t=null;if(`nodeType`in e){let n=e;t=n.nodeType===1?n:n.parentElement}return t?!!(a.has(t.tagName)||t.isContentEditable===!0||typeof t.closest==`function`&&t.closest(`input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]`)):!1}function s(e){let t=e.now??(()=>Date.now()),n=e.maxDurationMs??450,r=e.maxMovePx??18,a=e.cooldownMs??600,s=!1,c=!1,l=0,u=0,d=null,f=new Map;function p(){s=!1,c=!1,l=0,u=0,f.clear()}function m(n){if(n.isTrusted!==!0)return;let r=i(e.getMode());if(r===null){p();return}s?o(n.target)&&(c=!0):(s=!0,c=o(n.target),l=t(),u=0,f.clear());for(let e=0;e<n.changedTouches.length;e++){let t=n.changedTouches[e];t&&!f.has(t.identifier)&&f.set(t.identifier,{x:t.clientX,y:t.clientY})}let a=n.touches.length;a>u&&(u=a),u>r&&(c=!0)}function h(e){if(e.isTrusted===!0&&s&&!c)for(let t=0;t<e.changedTouches.length;t++){let n=e.changedTouches[t];if(!n)continue;let i=f.get(n.identifier);if(i&&Math.hypot(n.clientX-i.x,n.clientY-i.y)>r){c=!0;return}}}function g(r){if(r.isTrusted!==!0||!s||r.touches.length>0)return;let o=i(e.getMode()),f=t(),m=f-l,h=o!==null&&!c&&u===o&&m>=0&&m<=n;p(),h&&(d!==null&&f-d<a||(d=f,e.onTrigger()))}function _(e){e&&e.isTrusted!==!0||p()}return{handleTouchStart:m,handleTouchMove:h,handleTouchEnd:g,handleTouchCancel:_,reset:p}}var c=`pt-touch-toast-host`,l=`
:host {
  all: initial;
  position: fixed;
  left: 50%;
  bottom: calc(env(safe-area-inset-bottom, 0px) + 28px);
  transform: translateX(-50%);
  z-index: 2147483647;
  pointer-events: none;
  max-width: calc(100vw - 32px);
}

.pt-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 15px;
  border-radius: 999px;
  background: rgba(13, 13, 13, 0.92);
  color: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", system-ui, sans-serif;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  box-shadow: 0 8px 24px -4px rgba(13, 13, 13, 0.28), 0 2px 6px -1px rgba(13, 13, 13, 0.14);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 150ms ease, transform 150ms ease;
}

.pt-toast.is-visible {
  opacity: 1;
  transform: translateY(0);
}

.pt-spin {
  width: 13px;
  height: 13px;
  flex: none;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: #ffffff;
  animation: pt-toast-spin 0.8s linear infinite;
}

.pt-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
}

.pt-dot.ok {
  background: #40c977;
}

.pt-dot.error {
  background: #fa423e;
}

@keyframes pt-toast-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-color-scheme: dark) {
  .pt-toast {
    background: rgba(38, 38, 40, 0.94);
    color: #f3f3f3;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 28px -4px rgba(0, 0, 0, 0.6);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pt-toast {
    transition: none;
  }
  .pt-spin {
    animation: none;
  }
}
`;function u(e={}){let t=e.doc??(typeof document<`u`?document:void 0),n=e.setTimer??((e,t)=>setTimeout(e,t)),r=e.clearTimer??(e=>clearTimeout(e)),i=null,a=null,o=null,s=null,u=null,d=null;function f(){u!==null&&(r(u),u=null),d!==null&&(r(d),d=null)}function p(){i&&(i.remove(),i=null,a=null,o=null,s=null)}function m(){if(!t)return!1;let e=t.documentElement??t.body;if(!e)return!1;if(i&&i.isConnected&&a&&o&&s)return!0;t.getElementById(c)?.remove();let n=t.createElement(`div`);n.id=c,n.setAttribute(`data-pt-toast-host`,`true`),n.setAttribute(`role`,`status`),n.setAttribute(`aria-live`,`polite`);let r=t.createElement(`div`);r.className=`pt-toast`;let u=t.createElement(`span`);u.setAttribute(`aria-hidden`,`true`);let d=t.createElement(`span`);if(r.append(u,d),typeof n.attachShadow==`function`){let e=n.attachShadow({mode:`open`}),i=t.createElement(`style`);i.textContent=l,e.append(i,r)}else n.append(r);return e.appendChild(n),i=n,a=r,o=u,s=d,!0}function h(){f(),p()}function g(e,t,r){f(),m()&&i&&a&&o&&s&&(i.setAttribute(`data-pt-toast-tone`,t),i.setAttribute(`data-pt-toast-text`,e),t===`loading`?o.className=`pt-spin`:t===`ok`?o.className=`pt-dot ok`:o.className=`pt-dot error`,s.textContent=e,a.classList.add(`is-visible`),u=n(()=>{u=null,a?.classList.remove(`is-visible`),d=n(()=>{d=null,p()},160)},r??(t===`error`?2200:1400)))}return{show:g,hide:h}}function d(e){return typeof e==`object`&&e&&typeof e.ok==`boolean`?e:{ok:!1,error:`扩展后台未响应，请刷新页面后重试。`}}var f=Symbol.for(`plain-translate.touch-gesture.initialized`);function p(e){let t=e.win??window,i=t[f];if(i?.isAlive())return{initialized:!1};i?.teardown();let a=e.doc??document,o=e.runtime,c=e.storage,l=e.toast??u({doc:a}),p=e.toggleTimeoutMs??8e3,m=()=>{try{return!!o.id}catch{return!1}},h=`off`,g=!1,_=!1,v=null,y=!1,b=s({...e.recognizerOptions,getMode:()=>h,onTrigger:()=>{j()}}),x=e=>b.handleTouchStart(e),S=e=>b.handleTouchMove(e),C=e=>b.handleTouchEnd(e),w=e=>b.handleTouchCancel(e),T={capture:!0,passive:!0};function E(){g||y||(a.addEventListener(`touchstart`,x,T),a.addEventListener(`touchmove`,S,T),a.addEventListener(`touchend`,C,T),a.addEventListener(`touchcancel`,w,T),g=!0)}function D(){g&&=(a.removeEventListener(`touchstart`,x,!0),a.removeEventListener(`touchmove`,S,!0),a.removeEventListener(`touchend`,C,!0),a.removeEventListener(`touchcancel`,w,!0),b.reset(),!1)}function O(e){y||(h=e,e===`off`?(D(),l.hide()):E())}function k(){v!==null&&(clearTimeout(v),v=null)}function A(){let e=Promise.resolve(o.sendMessage({type:`TOGGLE_TRANSLATE_SELF`}));return p<=0?e:new Promise((t,n)=>{v=setTimeout(()=>{v=null,n(Error(`扩展后台响应超时，请重试`))},p),e.then(e=>{k(),t(e)},e=>{k(),n(e)})})}async function j(){if(!(y||_||!m())){_=!0;try{let e=await A();if(y)return;let t=d(e);t.ok?t.data.active?l.show(`正在翻译当前页…`,`loading`):l.show(`已恢复原文`,`ok`):t.code===`NO_PROVIDER`?l.show(`尚未配置模型，请打开扩展设置`,`error`):l.show(t.error||`切换翻译失败`,`error`)}catch(e){if(!y){let t=e instanceof Error?e.message:String(e);l.show(t||`切换翻译失败`,`error`)}}finally{k(),_=!1}}}let M=(e,t)=>{if(y||t!==`local`)return;let i=e[n];i&&O(r(i.newValue))};c.onChanged?.addListener(M),Promise.resolve(c.local.get(n)).then(e=>{O(r(e?.[n]))}).catch(()=>{});let N=()=>{y=!0,k(),D(),l.hide(),c.onChanged?.removeListener?.(M),t[f]?.teardown===N&&delete t[f]};return t[f]={isAlive:m,teardown:N},{initialized:!0,teardown:N}}var m=t({registration:`runtime`,main(){p({runtime:e.runtime,storage:e.storage})}}),h={debug:(...e)=>([...e],void 0),log:(...e)=>([...e],void 0),warn:(...e)=>([...e],void 0),error:(...e)=>([...e],void 0)},g=class e extends Event{static EVENT_NAME=_(`wxt:locationchange`);constructor(t,n){super(e.EVENT_NAME,{}),this.newUrl=t,this.oldUrl=n}};function _(t){return`${e?.runtime?.id}:touch-gesture:${t}`}var v=typeof globalThis.navigation?.addEventListener==`function`;function y(e){let t,n=!1;return{run(){n||(n=!0,t=new URL(location.href),v?globalThis.navigation.addEventListener(`navigate`,e=>{let n=new URL(e.destination.url);n.href!==t.href&&(window.dispatchEvent(new g(n,t)),t=n)},{signal:e.signal}):e.setInterval(()=>{let e=new URL(location.href);e.href!==t.href&&(window.dispatchEvent(new g(e,t)),t=e)},1e3))}}}var b=class t{static SCRIPT_STARTED_MESSAGE_TYPE=_(`wxt:content-script-started`);id;abortController;locationWatcher=y(this);constructor(e,t){this.contentScriptName=e,this.options=t,this.id=Math.random().toString(36).slice(2),this.abortController=new AbortController,this.stopOldScripts(),this.listenForNewerScripts()}get signal(){return this.abortController.signal}abort(e){return this.abortController.abort(e)}get isInvalid(){return e.runtime?.id??this.notifyInvalidated(),this.signal.aborted}get isValid(){return!this.isInvalid}onInvalidated(e){return this.signal.addEventListener(`abort`,e),()=>this.signal.removeEventListener(`abort`,e)}block(){return new Promise(()=>{})}setInterval(e,t){let n=setInterval(()=>{this.isValid&&e()},t);return this.onInvalidated(()=>clearInterval(n)),n}setTimeout(e,t){let n=setTimeout(()=>{this.isValid&&e()},t);return this.onInvalidated(()=>clearTimeout(n)),n}requestAnimationFrame(e){let t=requestAnimationFrame((...t)=>{this.isValid&&e(...t)});return this.onInvalidated(()=>cancelAnimationFrame(t)),t}requestIdleCallback(e,t){let n=requestIdleCallback((...t)=>{this.signal.aborted||e(...t)},t);return this.onInvalidated(()=>cancelIdleCallback(n)),n}addEventListener(e,t,n,r){t===`wxt:locationchange`&&this.isValid&&this.locationWatcher.run(),e.addEventListener?.(t.startsWith(`wxt:`)?_(t):t,n,{...r,signal:this.signal})}notifyInvalidated(){this.abort(`Content script context invalidated`),h.debug(`Content script "${this.contentScriptName}" context invalidated`)}stopOldScripts(){document.dispatchEvent(new CustomEvent(t.SCRIPT_STARTED_MESSAGE_TYPE,{detail:{contentScriptName:this.contentScriptName,messageId:this.id}})),this.options?.noScriptStartedPostMessage||window.postMessage({type:t.SCRIPT_STARTED_MESSAGE_TYPE,contentScriptName:this.contentScriptName,messageId:this.id},`*`)}verifyScriptStartedEvent(e){let t=e.detail?.contentScriptName===this.contentScriptName,n=e.detail?.messageId===this.id;return t&&!n}listenForNewerScripts(){let e=e=>{e instanceof CustomEvent&&this.verifyScriptStartedEvent(e)&&this.notifyInvalidated()};document.addEventListener(t.SCRIPT_STARTED_MESSAGE_TYPE,e),this.onInvalidated(()=>document.removeEventListener(t.SCRIPT_STARTED_MESSAGE_TYPE,e))}},x={debug:(...e)=>([...e],void 0),log:(...e)=>([...e],void 0),warn:(...e)=>([...e],void 0),error:(...e)=>([...e],void 0)};return(async()=>{try{let{main:e,...t}=m;return await e(new b(`touch-gesture`,t))}catch(e){throw x.error(`The content script "touch-gesture" crashed on startup!`,e),e}})()})();