(function(){
  'use strict';
  const G=window.XFireMatchAPI;
  if(!G){ console.error('[XFire] Match API bridge missing'); return; }
  const Net=G.Net, Auth=G.Auth, SquadStage=G.SquadStage||window.SquadStage, BUILD='xfire/1.4.4';
  if(!SquadStage){console.error('[XFire] SquadStage bridge missing');return;}
  const M={active:false,ended:false,reconnecting:false,suspended:false,matchId:null,roomId:null,mode:null,round:0,selfId:null,roster:new Map(),seq:0,shotSeq:0,sendT:0,serverOffset:0,lastQueueToast:0,lastEmote:null,lastLoadout:null,spawnSide:null};
  M.inGame=false;
  const text=(s)=>{try{G.showToast(s);}catch(e){console.warn('[XFire] '+s);} };
  const roomSession=()=>{try{return window.XFireRoomSession&&window.XFireRoomSession.get?window.XFireRoomSession.get():null;}catch(e){return null;}};
  const isAuthed=()=>!!(G.authToken&&G.authUser&&Auth.resolved);
  const send=(type,data)=>Net.send(type,data);
  const position=()=>G.yawObject.position;
  const toNumber=(v,f=0)=>Number.isFinite(Number(v))?Number(v):f;
  const finite=(v)=>Number.isFinite(Number(v));

  function currentProfile(){
    try{
      const look=SquadStage&&SquadStage.myLook?SquadStage.myLook():null;
      const a=G.appearance||{};
      return {
        gender:a.gender||'boy',
        hair:look&&look.h||a.hair||'default',
        mask:look?look.m:(a.mask||null),
        top:look&&look.t||a.top||'default',
        bottom:look&&look.b||a.bottom||'default',
        outfit:look&&look.o||a.outfit||null,
        g:look&&look.g||a.gender||'boy',
        h:look&&look.h||a.hair||'default',
        m:look?look.m:(a.mask||null),
        t:look&&look.t||a.top||'default',
        b:look&&look.b||a.bottom||'default',
        o:look&&look.o||a.outfit||null,
        appearance:a
      };
    }catch(e){ return G.appearance||{}; }
  }
  function beginMatchmaking(){
    if(!Net.connected||!isAuthed()||M.suspended||G.mode!=='game'||M.active||M.ended)return;
    const profile=currentProfile();
    const room=roomSession();
    if(room&&room.roomId&&room.matchId){
      M.roomId=String(room.roomId);M.matchId=String(room.matchId);
      send('match_join',{protocol:BUILD,roomId:M.roomId,matchId:M.matchId,profile,name:G.accountName||'لاعب'});
      return;
    }
    if(Net.mmRoom){send('match_group_ready',{room:String(Net.mmRoom),profile,name:G.accountName||'لاعب'});return;}
    const mode=G.gameMode==='1v1'?'1v1':'br';
    send('match_queue',{protocol:BUILD,mode,profile,name:G.accountName||'لاعب'});
  }
  function scheduleReconnect(){
    if(M.suspended||!Net.url||M.reconnectTimer)return;
    const attempt=Math.min(8,Math.max(0,Auth.netFails-1));
    const delay=Math.min(30000,750*Math.pow(2,attempt))+Math.floor(Math.random()*350);
    M.reconnectTimer=setTimeout(()=>{M.reconnectTimer=null;if(!M.suspended&&!Net.ws)Net.connect();},delay);
  }

  Net.hello=function(){
    send('hello',{build:BUILD,protocol:BUILD,name:G.accountName||'لاعب',profile:currentProfile(),avatar:G.appearance&&G.appearance.avatar||null});
  };
  Net.connect=function(url){
    if(url)this.url=url;
    if(!this.url||this.ws)return;
    let ws;
    try{ws=new WebSocket(this.url);}catch(e){this.ws=null;Auth.netFails++;scheduleReconnect();return;}
    this.ws=ws;this.connected=false;
    let opened=false;
    const timer=setTimeout(()=>{if(this.ws===ws&&!opened){try{ws.close(4000,'connection timeout');}catch(e){}}},10000);
    ws.onopen=()=>{
      opened=true;clearTimeout(timer);Auth.netFails=0;
      if(M.reconnectTimer){clearTimeout(M.reconnectTimer);M.reconnectTimer=null;}
      this.hello();this.join();Auth.onNetOpen();
    };
    ws.onmessage=ev=>{let m;try{m=JSON.parse(ev.data);}catch(e){return;}this.onMsg(m);};
    ws.onerror=()=>{try{ws.close();}catch(e){}};
    ws.onclose=()=>{clearTimeout(timer);if(this.ws===ws)this.drop();Auth.onNetClose();};
  };
  Net.setLoadout=function(key,ammo){
    if(!M.active||!Net.connected)return;
    const idx=G.WEAPONS.findIndex(w=>w.key===key);if(idx<0)return;
    const gear=G.gear;
    send('loadout_set',{weapon:key,ammo:Math.max(0,Math.min(G.WEAPONS[idx].mag,Math.trunc(toNumber(ammo,G.WEAPONS[idx].mag)))),gear:{armor:!!gear.armor,helmet:!!gear.helmet,xarmor:!!gear.xarmor}});
    M.lastLoadout=key;
  };
  Net.fireShot=function(key,dirs){
    if(!M.active||!Net.connected||M.reconnecting||!G.gameActive)return;
    const w=G.WEAPONS.find(x=>x.key===key);if(!w)return;
    if(M.mode!=='1v1'&&M.lastLoadout!==key)Net.setLoadout(key,G.weaponAmmo[G.currentWeaponIdx]);
    const origin=G.getShotOrigin(dirs[0]);
    const seq=++M.shotSeq;
    send('shot',{seq,weapon:key,origin:{x:origin.x,y:origin.y,z:origin.z},dirs:dirs.map(d=>({x:d.x,y:d.y,z:d.z}))});
  };
  Net.live=function(){return M.active&&M.roster.size>1;};
  Net.removeBots=function(){if(!M.active)return;for(let i=G.enemies.length-1;i>=0;i--){const e=G.enemies[i];if(!e.remote){G.removeEnemy(e);G.enemies.splice(i,1);}}};
  Net.addRemote=function(id){const p=M.roster.get(id);return p?upsertRemote(p):null;};
  Net.find=function(id){return G.enemies.find(e=>e.remote&&e.id===id)||null;};
  Net.syncRemotes=function(){if(!M.active)return;for(const p of M.roster.values())if(p.id!==M.selfId)upsertRemote(p);for(let i=G.enemies.length-1;i>=0;i--){const e=G.enemies[i];if(e.remote&&!M.roster.has(e.id)){removeRemote(e);G.enemies.splice(i,1);}}};
  Net.clearRemotes=function(){for(let i=G.enemies.length-1;i>=0;i--){const e=G.enemies[i];if(e.remote){removeRemote(e);G.enemies.splice(i,1);}}};
  Net.stepRemote=function(e,dt){
    if(!e||!e.remote||!e.group)return;
    const q=e.snapshots||[];
    if(q.length){
      const latest=q[q.length-1],previous=q.length>1?q[q.length-2]:latest;
      const span=Math.max(1,latest.serverTime-previous.serverTime);
      const lead=Math.min(150,Math.max(0,Date.now()+M.serverOffset-latest.serverTime));
      const target={x:latest.x+(latest.x-previous.x)*lead/span,y:latest.y+(latest.y-previous.y)*lead/span,z:latest.z+(latest.z-previous.z)*lead/span};
      const p=e.group.position,dx=target.x-p.x,dy=target.y-p.y,dz=target.z-p.z;
      if(!e.init||Math.hypot(dx,dy,dz)>2.5){p.set(target.x,target.y,target.z);e.init=true;}
      else{const k=1-Math.exp(-Math.max(0,dt)/0.06);p.x+=dx*k;p.y+=dy*k;p.z+=dz*k;}
      e.group.rotation.y=latest.yaw+Math.PI;e.group.visible=true;
      if(e.rig&&e.rig.root)e.rig.root.visible=true;
      if(e.rig&&e.rig.setWeapon&&e.weapon)e.rig.setWeapon(e.weapon);
      e.crouchK=latest.crouch?1:0;e.hp=latest.hp;e.armor=latest.armor;e.xarmor=!!latest.xarmor;
      e.anim=performance.now()<(e.shootUntil||0)?'shoot':(latest.animation||'idle');e.emote=latest.emote||null;
      SquadStage.animateRemote(e.rig,e.anim,e.emote,performance.now()/1000,!!latest.crouch);if(e.tag&&e.tag.drawHealth)e.tag.drawHealth(e.hp,e.disconnected);
    }
    if(!e.alive){e.deathT=(e.deathT||0)+dt;e.group.rotation.z=Math.min(1.25,e.deathT*1.3);e.group.visible=e.deathT<8;}
    else e.group.rotation.z*=Math.max(0,1-dt*8);
  };
  const oldGameStart=Net.onGameStart.bind(Net);
  Net.onGameStart=function(){
    oldGameStart();
    this.inGame=true;M.inGame=true;
    if(M.active&&!M.ended)return;
    if(M.ended){send('match_ready',{});M.ready=true;return;}
    M.inGame=true;beginMatchmaking();
  };
  const oldDrop=Net.drop.bind(Net);
  Net.drop=function(){
    const was=M.active&&G.mode==='game';
    const result=oldDrop();
    if(was){M.reconnecting=true;Net.matchActive=true;G.setGameActive(false);text('انقطع الاتصال — جارٍ استعادة المباراة…');}
    return result;
  };
  Auth.onNetClose=function(){
    this.netFails=(this.netFails||0)+1;
    try{this.refreshUI();}catch(e){}
    scheduleReconnect();
  };
  const oldAuthOk=Auth.onOk.bind(Auth);
  Auth.onOk=function(m){
    oldAuthOk(m);
    if(M.reconnectTimer){clearTimeout(M.reconnectTimer);M.reconnectTimer=null;}
    M.suspended=false;
    if(M.inGame||G.mode==='game')setTimeout(beginMatchmaking,0);
  };
  const oldSubmit=Auth.submit.bind(Auth);
  Auth.submit=function(mode){M.suspended=false;return oldSubmit(mode);};
  const oldLogout=Auth.logout.bind(Auth);
  Auth.logout=function(){M.suspended=true;M.inGame=false;if(M.reconnectTimer){clearTimeout(M.reconnectTimer);M.reconnectTimer=null;}if(M.active&&Net.connected)send('match_leave',{});return oldLogout();};

  function makeNameTag(name,developer){
    const c=document.createElement('canvas');c.width=320;c.height=72;const x=c.getContext('2d');let tex=null;
    const tag={drawHealth(hp=200,disconnected=false){
      x.clearRect(0,0,320,72);x.fillStyle=disconnected?'rgba(25,28,35,.70)':'rgba(5,10,20,.82)';x.strokeStyle=developer?'#59d8ff':'rgba(210,225,255,.65)';x.lineWidth=4;
      x.beginPath();x.roundRect(4,4,312,64,15);x.fill();x.stroke();x.font='bold 29px sans-serif';x.textAlign='center';x.textBaseline='middle';x.fillStyle=disconnected?'#b8bec8':'#fff';x.fillText((developer?'★ ':'')+String(name||'Player').slice(0,18),160,31);
      x.fillStyle='rgba(0,0,0,.8)';x.fillRect(84,54,152,8);x.fillStyle=disconnected?'#89909a':(hp>60?'#56df91':hp>25?'#ffd45c':'#ff5a62');x.fillRect(86,56,148*Math.max(0,Math.min(1,Number(hp)/200)),4);if(tex)tex.needsUpdate=true;
    }};tag.drawHealth(200,false);
    tex=new THREE.CanvasTexture(c);const mat=new THREE.SpriteMaterial({map:tex,transparent:true,depthTest:false,fog:false});
    const sp=new THREE.Sprite(mat);sp.position.set(0,2.45,0);sp.scale.set(2.15,0.48,1);sp.renderOrder=30;return{sp,tex,mat,drawHealth:tag.drawHealth};
  }
  function removeRemote(e){
    if(!e)return;
    if(e.group&&e.group.parent)e.group.parent.remove(e.group);
    if(e.rig&&e.rig.mats)for(const m of e.rig.mats){try{m.dispose();}catch(x){}}
    if(e.tag){try{e.tag.tex.dispose();e.tag.mat.dispose();}catch(x){}}
  }
  function profileKey(p){return JSON.stringify(p||{});}
  function makeRemoteRig(profile){
    try{const rig=SquadStage.buildRemoteRig(profile);if(rig&&rig.root)return rig;}catch(e){console.warn('[XFire] Remote appearance build failed; using default rig.');}
    try{const rig=SquadStage.buildRemoteRig({gender:'boy'});if(rig&&rig.root)return rig;}catch(e){}
    return null;
  }
  function upsertRemote(p){
    if(!p||!p.id||p.id===M.selfId||!G.activeGameScene||G.mode!=='game')return null;
    let e=Net.find(p.id);
    const key=profileKey(p.profile);
    if(e&&e.profileKey!==key){
      const rig=makeRemoteRig(p.profile);
      if(rig){
        if(e.rig&&e.rig.root&&e.rig.root.parent)e.rig.root.parent.remove(e.rig.root);
        if(e.rig&&e.rig.mats)for(const x of e.rig.mats){try{x.dispose();}catch(err){}}
        e.rig=rig;e.group.add(e.rig.root);e.profileKey=key;
      }
    }
    if(!e){
      const rig=makeRemoteRig(p.profile);if(!rig)return null;
      const group=new THREE.Group();group.add(rig.root);
      const tag=makeNameTag(p.name,p.developer===true);group.add(tag.sp);G.activeGameScene.add(group);
      e={id:p.id,name:p.name||'Player',group,rig,tag,remote:true,alive:true,hp:200,maxHp:200,armor:0,xarmor:false,profileKey:key,snapshots:[],init:false,deathT:0,anim:'idle',emote:null};
      G.enemies.push(e);
    }
    e.name=p.name||e.name;e.developer=p.developer===true;e.alive=p.alive!==false;e.hp=toNumber(p.hp,200);e.armor=toNumber(p.armor,0);e.xarmor=!!p.xarmor;e.disconnected=!!p.disconnected;
    if(p.weapon)e.weapon=p.weapon;
    if(e.rig&&e.rig.setWeapon&&e.weapon)e.rig.setWeapon(e.weapon);
    if(e.tag&&e.tag.drawHealth)e.tag.drawHealth(e.hp,e.disconnected);
    if(finite(p.x)&&finite(p.y)&&finite(p.z))pushSnapshot(e,p);
    return e;
  }
  function pushSnapshot(e,p){
    const received=Date.now(),serverTime=toNumber(p.serverTime,received);
    const delta=serverTime-received;if(Math.abs(delta)<60000)M.serverOffset=M.serverOffset*0.8+delta*0.2;
    const last=e.snapshots[e.snapshots.length-1];if(last&&Number.isSafeInteger(p.seq)&&p.seq<=last.seq)return;
    e.snapshots.push({x:toNumber(p.x),y:toNumber(p.y),z:toNumber(p.z),yaw:toNumber(p.yaw),pitch:toNumber(p.pitch),hp:toNumber(p.hp,200),armor:toNumber(p.armor),xarmor:toNumber(p.xarmor),crouch:!!p.crouch,jump:!!p.jump,animation:p.animation||'idle',emote:p.emote||null,seq:toNumber(p.seq,-1),serverTime});
    if(e.snapshots.length>5)e.snapshots.shift();
  }
  function setSelf(state,spawn){
    const s=state||{};
    const sp=spawn||s;
    if(finite(sp.x)&&finite(sp.y)&&finite(sp.z))G.setLocalPose({x:Number(sp.x),y:Number(sp.y),z:Number(sp.z),yaw:toNumber(sp.yaw),pitch:toNumber(sp.pitch),crouch:!!sp.crouch});
    if(finite(s.hp))G.setHealth(s.hp);
    G.setArmor({armor:toNumber(s.armor),helmet:toNumber(s.helmet),xarmor:toNumber(s.xarmor),medkits:toNumber(s.medkits)});G.setMedkits(toNumber(s.medkits));
    if(s.ammoByWeapon)G.applyAmmoMap(s.ammoByWeapon);
    if(s.weapon)G.selectNetworkWeapon(s.weapon,toNumber(s.ammo,0));
  }
  function startMatch(m,roundStart){
    if(m.protocol!==BUILD){text('إصدار اللعبة لا يطابق الخادم. حدّث اللعبة.');return;}
    M.active=true;M.ended=false;M.reconnecting=false;M.inGame=true;Net.inGame=true;M.matchId=String(m.matchId||'');M.roomId=m.roomId||M.roomId;M.mode=m.mode||G.gameMode;M.round=toNumber(m.round,1);M.selfId=m.selfId||M.selfId;M.spawnSide=m.spawn&&m.spawn.side||null;M.ready=false;M.shotSeq=0;M.lastLoadout=null;Net.matchActive=true;Net.matchId=M.matchId;
    G.gameMode=M.mode;G.clearBullets();
    if(roundStart)G.resetGame();
    G.setGameActive(true);G.endOverlay(false);G.setPenSide(M.spawnSide,m.prepEndsAt);
    setSelf(m.state,m.spawn);
    const list=Array.isArray(m.players)?m.players:[];M.roster.clear();for(const p of list)if(p&&p.id)M.roster.set(p.id,p);
    Net.removeBots();Net.syncRemotes();
    if(M.mode==='br')G.setBattleRoyaleStarted();
    text(roundStart?'بدأت الجولة الجديدة':'تم الاتصال بالمباراة — ابدأ اللعب');
  }
  function syncSelfStats(state){
    const s=state||{};
    if(finite(s.hp))G.setHealth(s.hp);
    G.setArmor({armor:toNumber(s.armor),helmet:toNumber(s.helmet),xarmor:toNumber(s.xarmor),medkits:toNumber(s.medkits)});
    G.setMedkits(toNumber(s.medkits));
    if(s.ammoByWeapon)G.applyAmmoMap(s.ammoByWeapon);
  }
  function onMatchMessage(m){
    if(!m||typeof m.t!=='string')return false;
    if(m.t==='match_queue'){if(Date.now()-M.lastQueueToast>4000){text('جارٍ البحث عن لاعبين…');M.lastQueueToast=Date.now();}return true;}
    if(m.t==='match_start'||m.t==='match_round'){startMatch(m,m.t==='match_round');return true;}
    if(m.t==='match_resume'){
      M.active=true;M.ended=m.phase==='ended';M.reconnecting=false;M.inGame=!M.ended;Net.inGame=!M.ended;M.matchId=m.matchId;M.roomId=m.roomId||M.roomId;M.mode=m.mode||G.gameMode;M.round=toNumber(m.round,1);M.selfId=m.selfId;M.spawnSide=m.state&&m.state.spawnSide||null;Net.matchActive=true;Net.matchId=M.matchId;
      M.roster.clear();for(const p of (m.players||[]))if(p&&p.id)M.roster.set(p.id,p);
      if(M.ended){G.setGameActive(false);G.endOverlay(true);text('عادت الجلسة؛ الجولة انتهت، اضغط إعادة المحاولة.');}
      else{G.setGameActive(true);G.setPenSide(m.phase==='prep'?M.spawnSide:null,m.prepEndsAt);setSelf(m.state,m.state);Net.syncRemotes();text('تمت استعادة اتصال المباراة');}
      return true;
    }
    if(m.t==='match_snapshot'){
      if(m.matchId!==M.matchId)return true;
      const t=toNumber(m.serverTime,Date.now());
      for(const p of (m.players||[])){if(!p||!p.id)continue;const q=Object.assign({},p,{serverTime:p.serverTime||t});M.roster.set(p.id,q);if(p.id!==M.selfId)upsertRemote(q);else syncSelfStats(p);}
      Net.syncRemotes();return true;
    }
    if(m.t==='player_state'){
      if(m.matchId!==M.matchId||!m.player)return true;
      const p=Object.assign({},m.player,{serverTime:m.serverTime||Date.now()});M.roster.set(p.id,p);
      if(p.id===M.selfId)syncSelfStats(p);else upsertRemote(p);
      return true;
    }
    if(m.t==='shot_fx'){
      if(m.matchId!==M.matchId||m.shooterId===M.selfId)return true;
      const dirs=Array.isArray(m.dirs)?m.dirs:[];
      const maxDists=Array.isArray(m.maxDists)?m.maxDists:[];
      dirs.forEach((d,i)=>G.spawnRemoteBullet(m.origin,d,m.weapon,maxDists[i]));
      const shooter=M.roster.get(m.shooterId);if(shooter){const e=upsertRemote(shooter);if(e){e.weapon=m.weapon||e.weapon;e.anim='shoot';e.shootUntil=performance.now()+280;if(e.rig&&e.rig.setWeapon)e.rig.setWeapon(e.weapon);}}
      return true;
    }
    if(m.t==='hit_confirm'){
      if(m.matchId!==M.matchId)return true;G.applyAmmo(m.ammo);if(finite(m.hp))G.setHealth(m.hp);
      for(const h of (m.hits||[]))if(h&&finite(h.damage))G.showHit(Number(h.damage),!!h.head,h.point);return true;
    }
    if(m.t==='shot_reject'){if(finite(m.ammo))G.applyAmmo(m.ammo);if(finite(m.hp))G.setHealth(m.hp);if(m.reason==='prep')text('انتظر انتهاء وقت الاستعداد');return true;}
    if(m.t==='player_dead'){
      if(m.matchId!==M.matchId)return true;
      const p=M.roster.get(m.playerId);if(p){p.alive=false;p.hp=0;p.emote=null;p.animation='idle';M.roster.set(p.id,p);const e=Net.find(p.id);if(e){e.alive=false;e.hp=0;e.deathT=0;e.emote=null;if(e.tag&&e.tag.drawHealth)e.tag.drawHealth(0,e.disconnected);}}
      if(m.playerId===M.selfId){G.setHealth(0);G.stopDance();}
      return true;
    }
    if(m.t==='player_disconnected'){
      if(m.matchId!==M.matchId)return true;const p=M.roster.get(m.playerId);if(p){p.disconnected=true;const e=Net.find(p.id);if(e){e.disconnected=true;if(e.tag&&e.tag.drawHealth)e.tag.drawHealth(e.hp,true);}}return true;
    }
    if(m.t==='player_reconnected'){
      if(m.matchId!==M.matchId)return true;const p=m.player;if(p&&p.id){p.disconnected=false;p.serverTime=m.serverTime||Date.now();M.roster.set(p.id,p);upsertRemote(p);}return true;
    }
    if(m.t==='player_emote'){
      if(m.matchId!==M.matchId)return true;
      const p=M.roster.get(m.playerId);
      if(p){
        p.emote=m.key||null;p.animation=p.emote?'emote':'idle';
        const e=Net.find(p.id);
        if(e){
          e.emote=p.emote;e.anim=p.animation;
          if(e.snapshots&&e.snapshots.length){
            const last=e.snapshots[e.snapshots.length-1];
            last.emote=p.emote;last.animation=p.animation;
          }
        }
      }
      return true;
    }
    if(m.t==='match_phase'){if(m.matchId===M.matchId&&m.phase==='live'){G.setPenSide(null);text('انتهى وقت الاستعداد');}return true;}
    if(m.t==='pose_reject'){
      if(m.state&&M.active){setSelf(m.state,m.state);text('صحّح الخادم موقع اللاعب');}return true;
    }
    if(m.t==='loadout_ok'){G.setArmor(m);G.applyAmmo(m.ammo);return true;}
    if(m.t==='heal_started'){G.setHealProgress(0);G.setMedkits(m.medkits);return true;}
    if(m.t==='heal_cancelled'){G.cancelHealLocal();return true;}
    if(m.t==='heal_done'){G.setHealth(m.hp);G.setMedkits(m.medkits);G.finishHeal(m.healed);return true;}
    if(m.t==='match_waiting'){text('تم تسجيل جاهزيتك؛ ننتظر بقية اللاعبين');return true;}
    if(m.t==='match_end'){
      if(m.matchId!==M.matchId)return true;
      M.active=true;M.ended=true;M.reconnecting=false;Net.matchActive=true;G.setGameActive(false);G.setPenSide(null);G.stopDance();
      const result=(m.results||[]).find(r=>r.id===M.selfId);
      if(result){G.applyMatchRewards(result);text(result.won?'فزت بالمباراة!':'انتهت المباراة');}
      G.endOverlay(true,result&&result.won);return true;
    }
    if(m.t==='match_error'){
      const messages={client_update_required:'نسخة العميل غير متوافقة مع الخادم',login_required:'سجّل الدخول بحساب للانضمام إلى مباراة أونلاين',queue_full:'قائمة البحث ممتلئة، حاول لاحقًا',match_capacity:'الخادم ممتلئ بالمباريات',room_membership_required:'لم تعد عضوًا في هذه الغرفة',room_players_not_ready:'لم يكتمل اتصال لاعبي الغرفة',reconnect_expired:'انتهت مهلة استعادة المباراة',match_expired:'انتهت صلاحية المباراة',matchmaking_timeout:'انتهت مهلة تجهيز اللاعبين؛ ابدأ البحث من جديد',bad_matchmaking_mode:'وضع البحث غير معروف، أعد اختيار نمط اللعب',bad_room:'إعدادات الغرفة غير صالحة',bad_weapon:'السلاح غير مدعوم',heal_unavailable:'لا تملك أداة علاج أو أن صحتك ممتلئة',bad_aim:'تعذر التحقق من اتجاه الطلقة',loadout_locked:'تم تثبيت التجهيزات بعد بدء المباراة',rate_limited:'أرسلت طلبات بسرعة؛ انتظر قليلًا'};
      text(messages[m.reason]||String(m.reason||'تعذّر الانضمام للمباراة'));
      if(m.reason==='reconnect_expired'||m.reason==='room_membership_required'){M.active=false;M.ended=false;Net.matchActive=false;M.matchId=null;G.setGameActive(false);}
      return true;
    }
    if(m.t==='session_replaced'){M.suspended=true;if(M.reconnectTimer){clearTimeout(M.reconnectTimer);M.reconnectTimer=null;}text('تم تسجيل الدخول للحساب من جهاز آخر؛ أوقفنا إعادة الاتصال تلقائيًا.');return true;}
    return false;
  }
  const oldOnMsg=Net.onMsg.bind(Net);
  Net.onMsg=function(m){if(onMatchMessage(m))return;return oldOnMsg(m);};
  const oldStartDance=G.playDance,oldEndDance=G.endDance;
  G.playDance=function(key){const r=oldStartDance(key);if(M.active&&Net.connected){M.lastEmote=String(key||'');send('emote',{key:M.lastEmote});}return r;};
  G.endDance=function(){const was=M.lastEmote;const r=oldEndDance();if(was&&M.active&&Net.connected)send('emote_stop',{});M.lastEmote=null;return r;};
  Net.onGameEnd=Net.onGameEnd; // keep explicit protocol ownership visible for diagnostics
  const oldTick=Net.tick.bind(Net);
  Net.tick=function(dt){
    if(!M.active){oldTick(dt);return;}
    if(!Net.connected||!G.gameActive||M.reconnecting)return;
    M.sendT+=dt;if(M.sendT<1/30)return;const elapsed=Math.max(1/60,M.sendT);M.sendT=0;
    const p=position(),moveMag=M.lastX===undefined?0:Math.hypot(p.x-M.lastX,p.z-M.lastZ)/elapsed;M.lastX=p.x;M.lastZ=p.z;
    const animation=G.danceState.active?'emote':G.firePressed?'shoot':!G.player.grounded?'jump':moveMag>0.08?'run':'idle';
    send('pose',{seq:++M.seq,x:+p.x.toFixed(3),y:+p.y.toFixed(3),z:+p.z.toFixed(3),yaw:+G.yawObject.rotation.y.toFixed(4),pitch:+G.pitch.toFixed(4),crouch:!!G.crouching,jump:!G.player.grounded,animation,emote:G.danceState.active?String(G.danceState.key||'').slice(0,24):''});
  };
  const oldGameEnd2=Net.onGameEnd.bind(Net);
  Net.onGameEnd=function(){if(M.active)send('match_leave',{});M.active=false;M.ended=false;M.inGame=false;M.reconnecting=false;M.matchId=null;M.roomId=null;M.roster.clear();Net.matchActive=false;Net.matchId=null;oldGameEnd2();};
  Net.matchState=M;
  if(Net.url&&!Net.ws)Net.connect();
})();
