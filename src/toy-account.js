/* =========================================================================
 * toy-account.js — B 站账号资料授权 + 云存档面板（v0.37.2）
 *
 * 合规前提（官方 FAQ / 平台规则）：
 *   · Toy 默认就是 B站账号登录 —— **不做自建登录表单**，不收集手机号/密码/UID；
 *   · 昵称与头像只能来自 toy.getUserProfile() 的返回值；首次授权弹窗由平台展示，
 *     且必须由用户点击直接触发（本文件里 login() 的调用前没有任何 await）；
 *   · 不提供玩家输入昵称的入口；toyOpenId 只在 ToySdk 内存里，不写 localStorage；
 *   · 存档落盘只发生在结算与手动点击，面板本身不轮询、不自动拉云端。
 *
 * 不在 Toy 环境时按钮不出现，面板不创建，对原游戏零侵入。
 * ========================================================================= */
const ToyAccount = {
  _panel:null,
  _busy:false,

  available(){
    try{ return !!(typeof ToySdk!=="undefined" && ToySdk.inToy); }
    catch(e){ return false; }
  },

  statusText(){
    const s = ToySdk.status();
    const a = ToySdk.account.status;
    if(!s.inToy) return "本地存档";
    if(s.isPreview) return "预览页只读 · 本地存档";
    if(a==="guest") return "B站未登录 · 本地存档";
    if(a==="ok") return "已授权：" + ToySdk.account.profile.nickname;
    if(s.write) return "云存档可用 · 未授权资料";
    return s.surface || "云存档不可用";
  },

  /* ------------------------------- 面板 ------------------------------- */
  toggle(){
    if(this._panel){ this.close(); return; }
    this.open();
  },

  open(){
    if(!this.available()) return;
    if(!this._panel) this._build();
    this._panel.style.display="flex";
    this._render();
  },

  close(){ if(this._panel) this._panel.style.display="none"; },

  _esc(s){
    return String(s==null?"":s).replace(/[&<>"']/g, c=>({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
    })[c]);
  },

  _build(){
    const el=document.createElement("div");
    el.id="toy-account-panel";
    el.style.cssText=[
      "position:fixed","inset:0","z-index:99991","display:none",
      "align-items:center","justify-content:center",
      "background:rgba(4,7,10,.72)","backdrop-filter:blur(3px)",
      "font-family:system-ui,'Microsoft YaHei',sans-serif",
    ].join(";");
    el.innerHTML=''+
      '<div style="width:min(520px,92vw);max-height:82vh;overflow:auto;'+
        'background:linear-gradient(180deg,#0e151c,#0a1016);border:1px solid #24313d;'+
        'border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.6);">'+
        '<div style="display:flex;align-items:center;padding:14px 16px;border-bottom:1px solid #1b2733;">'+
          '<div style="font-size:16px;font-weight:700;color:#e9f1f8;letter-spacing:1px;">B站账号 · 云存档</div>'+
          '<button id="toy-account-close" style="margin-left:auto;background:none;border:0;color:#7f93a6;'+
            'font-size:20px;cursor:pointer;line-height:1;">×</button>'+
        '</div>'+
        '<div style="padding:16px;color:#cfdbe6;font-size:13px;">'+
          '<div id="toy-account-user" style="display:flex;align-items:center;gap:12px;'+
            'padding:12px;border-radius:10px;background:#101922;border:1px solid #1e2c38;"></div>'+
          '<div id="toy-account-msg" style="margin:10px 2px 0;color:#8ba0b3;font-size:12px;line-height:1.6;"></div>'+
          '<div style="margin-top:16px;font-size:12px;color:#7f93a6;font-weight:700;">存档</div>'+
          '<div id="toy-account-cloud" style="margin-top:8px;padding:12px;border-radius:10px;'+
            'background:#101922;border:1px solid #1e2c38;line-height:1.8;"></div>'+
          '<div id="toy-account-buttons" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;"></div>'+
          '<div style="margin-top:14px;color:#5d7286;font-size:11px;line-height:1.7;">'+
            'Toy 默认使用 B站账号，这里只做「资料授权展示」，不会收集密码、手机号或 UID。'+
            '云端存档按「你的账号 + 本 Toy」隔离；只在结算和手动保存时写入，不会每次点击都上传。'+
          '</div>'+
        '</div>'+
      '</div>';
    document.body.appendChild(el);
    el.addEventListener("click", e=>{ if(e.target===el) this.close(); });
    el.querySelector("#toy-account-close").addEventListener("click", ()=>this.close());
    this._panel=el;
  },

  _render(){
    const p=this._panel; if(!p) return;
    const a=ToySdk.account;
    const s=ToySdk.status();
    const user=p.querySelector("#toy-account-user");
    const msg=p.querySelector("#toy-account-msg");
    const cloud=p.querySelector("#toy-account-cloud");
    const btns=p.querySelector("#toy-account-buttons");

    const avatar=a.profile && a.profile.avatar;
    const nick=a.profile && a.profile.nickname;
    user.innerHTML =
      (avatar ? '<img src="'+this._esc(avatar)+'" alt="" style="width:40px;height:40px;'+
        'border-radius:50%;object-fit:cover;background:#1e2c38;">'
       : '<div style="width:40px;height:40px;border-radius:50%;background:#1e2c38;'+
         'display:flex;align-items:center;justify-content:center;color:#8ba0b3;">?</div>')+
      '<div style="flex:1;min-width:0;">'+
        '<div style="color:#e9f1f8;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'+
          (nick ? this._esc(nick) : "未授权资料")+'</div>'+
        '<div style="margin-top:3px;color:#7f93a6;font-size:11px;">'+
          (a.status==="ok" ? "已获取平台返回的昵称与头像" : "授权不会锁住任何玩法")+'</div>'+
      '</div>';
    msg.textContent = a.error || (a.status==="ok"
      ? "资料授权只用于本 Toy 内展示；不需要你填写任何信息。"
      : "在 B站 App 打开本 Toy，点击登录即可授权（平台弹窗，内容由平台规定）。");

    cloud.innerHTML =
      '<div>状态：<b style="color:'+(s.write?"#8fd0ff":"#e08b6a")+'">'+this._esc(this.statusText())+'</b></div>'+
      '<div>通道：'+this._esc(s.surface||"无")+'</div>'+
      (s.cloudAt ? '<div>最近成功上传：'+new Date(s.cloudAt).toLocaleString()+'</div>' : '')+
      '<div>累计：成功 '+s.cloudOk+' 次 / 失败 '+s.cloudFail+' 次</div>'+
      (s.lastErr ? '<div style="color:#e08b6a;font-size:11px;">'+this._esc(s.lastErr)+'</div>' : '');

    const B=(id,label,color)=>'<button id="'+id+'" style="cursor:pointer;border-radius:8px;'+
      'padding:7px 12px;font-size:12px;border:1px solid '+color+'66;background:'+color+'1a;color:'+color+';">'+
      label+'</button>';
    btns.innerHTML =
      (a.status==="ok" ? "" : B("toy-account-login","使用 B站账号登录","#ffd23f"))+
      B("toy-account-save","立即保存到云端","#8fd0ff")+
      B("toy-account-load","从云端读取","#a8e6a1")+
      B("toy-account-refresh","刷新状态","#8ba0b3");

    const loginBtn=btns.querySelector("#toy-account-login");
    if(loginBtn) loginBtn.addEventListener("click", ()=>{
      if(this._busy) return;
      this._busy=true;
      /* ⚠️ 必须在用户手势里同步调用，前面不能有任何 await / 网络请求 */
      const p=ToySdk.account.login();
      Promise.resolve(p).then(()=>{ this._busy=false; this._render(); });
    });
    btns.querySelector("#toy-account-save").addEventListener("click", ()=>{
      if(this._busy) return;
      this._busy=true;
      let raw=null;
      try{ raw=JSON.stringify(RaidStash.load()); }
      catch(e){ this._busy=false; return; }
      Promise.resolve(ToySdk.flush(raw)).then(ok=>{
        this._busy=false; this._render();
        if(typeof game!=="undefined" && game.toast) game.toast(ok?"云端存档已更新":"云端保存失败，仍保留本地存档");
      });
    });
    btns.querySelector("#toy-account-load").addEventListener("click", ()=>{
      if(this._busy) return;
      this._busy=true;
      Promise.resolve(ToySdk.loadCloud()).then(raw=>{
        const ok=!!raw && typeof RaidStash!=="undefined" && RaidStash.adoptCloud(raw);
        this._busy=false; this._render();
        if(typeof game!=="undefined" && game.toast) game.toast(ok?"已载入云端进度":"云端没有更新的存档");
      });
    });
    btns.querySelector("#toy-account-refresh").addEventListener("click", ()=>{
      ToySdk.probe(); this._render();
      if(ToySdk.ensureSdk && !ToySdk.account.available()) ToySdk.ensureSdk().then(()=>this._render());
    });
  },

  /* 入口按钮：只在 Toy 环境出现；放在排行榜按钮下方，不挤占 HUD */
  installButton(){
    if(!this.available() || document.getElementById("toy-account-btn")) return;
    const b=document.createElement("button");
    b.id="toy-account-btn";
    b.textContent="👤 账号 / 云存档";
    b.style.cssText=[
      "position:fixed","top:calc(env(safe-area-inset-top,0px) + 108px)","right:12px","z-index:9990",
      "padding:6px 12px","border-radius:999px","cursor:pointer",
      "background:rgba(14,21,28,.86)","color:#8fd0ff",
      "border:1px solid #8fd0ff55","font-size:12px","font-weight:600",
      "font-family:system-ui,'Microsoft YaHei',sans-serif",
      "box-shadow:0 6px 18px rgba(0,0,0,.35)",
    ].join(";");
    b.addEventListener("click", ()=>{ if(typeof SFX!=="undefined" && SFX.ui) SFX.ui(); this.toggle(); });
    document.body.appendChild(b);
  },
};

if(typeof window!=="undefined" && window.addEventListener){
  const boot=()=>{ try{ ToyAccount.installButton(); }catch(e){ /* 静默降级 */ } };
  if(document.readyState==="loading") window.addEventListener("DOMContentLoaded", ()=>{ boot(); setTimeout(boot,3000); });
  else { boot(); setTimeout(boot,3000); }
  /* v0.37.3：官方 SDK 是动态注入的，加载完成前能力探测必然为空。
     SDK 就绪后再挂一次按钮，避免"页面开着却没有入口"。 */
  if(typeof ToySdk!=="undefined" && ToySdk.ensureSdk) ToySdk.ensureSdk().then(boot);
}
