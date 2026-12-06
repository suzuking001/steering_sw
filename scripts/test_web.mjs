// Offline browser integration test and local preview. The HTTP fixture uses the production C++
// JSON codec; ESP32 networking, NVS and the real BLE transport still need hardware.
import http from 'node:http';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
const root=resolve(import.meta.dirname,'..'), binary=join(root,'.pio/native-tests/test_main');
const preview=process.argv.includes('--preview');
const previewPort=4173;
const previewHost=`127.0.0.1:${previewPort}`;
const previewURL=`http://${previewHost}/`;
const factoryConfig=()=>JSON.parse(execFileSync(binary,['--fixture'],{encoding:'utf8'}));
const fixture=()=>({...factoryConfig(),macros:[
  ['maps','地図',30,7],['youtube','動画',31,7],['siri','Siri',32,7],
  ['siri_key','地球儀＋S',22,0,true],['globe','地球儀',0,0,true],['eisu','英数',145,0],
].map(([id,name,key,modifiers,globe])=>({id,name,steps:[{type:'chord',key,modifiers,...(globe&&{globe})}]}))});
const embeddedAssets = new Map();
if (!preview && process.argv.includes('--embedded')) {
  const header = await readFile(join(root,'.pio/build/esp32dev/generated/web_assets.h'),'utf8');
  for (const [file,symbol] of [['index.html','web_index'],['app.js','web_js'],['style.css','web_css']]) {
    const bytes = header.match(new RegExp(symbol+'\\[\\] PROGMEM = \\{([\\d,]+)\\}'))[1];
    embeddedAssets.set(file,gunzipSync(Buffer.from(bytes.split(',').map(Number))));
  }
}
let fixtureCsrf=preview?randomUUID():'fixture-csrf',inputModePaused=false,delayInputMode=false,delayInputResume=false;
let pausedTestRequests=0;
const inputModeRequests=[];
let wifiState='unconfigured',wifiError='',wifiAttempts=0,rejectNextWifiSave=false;
let wifiProfiles=[],wifiConnectedSsid='';
let previewWifiReadyAt=0,previewBleReadyAt=0;
let wifiScanReadyAt=0,wifiScanDropAck=false,wifiScanStallResult=false,lastWifiScanId='',wifiScanRuns=0;
const wifiScanRequests=[];
const wifiScanNetworks=[{ssid:'TestHome24',rssi:-42,open:false},{ssid:'車内 <Wi-Fi> & "SSID"',rssi:-69,open:true}];
let rejectNextOrderSave=false,rejectNextEnableSave=false;
let failStatus=false,statusDelayMs=0,wifiDisconnectCount=0,wifiLastDisconnectReason=0;
const savedWifiRequests=[];
let state=factoryConfig(),learning=null,learningAt=0,testedActions=[];
const testedMacros=[];
let macroBusy=false, stopRequests=0;
let bleAttached=true, bleEncrypted=true, bleReconnectRequests=0;
let bleKeyboard=true, bleMedia=true, bleProtocol='report', bleMapRead=false, bleDisconnectReason=0;
let bleSecurityError=0, bleRetryExhausted=false;
let key2Millivolts=2750;
let powerMv=2410;
let key1Saturated=false, key1ReadFailed=false, insertLivePulse=false, failLiveReadings=false, frozenSampleAt;
const deviceBootAt=performance.now();
const firmware={repository:'suzuking001/steering_sw',version:'1.0.1',availableVersion:'',stage:'idle',tokenSet:false,received:0,size:0,message:'',bootChecking:false};
const firmwareRequests=[];
const statusRequests=[], statusHistoryRequests=[], readingRequests=[];
const errors=[];let checks=0;
function check(condition,message){assert.ok(condition,message);checks++;console.log('PASS '+message);}
function updatePreviewConnections(){
  if(previewWifiReadyAt && Date.now()>=previewWifiReadyAt){
    previewWifiReadyAt=0;
    if(wifiState==='connecting')wifiState='connected';
  }
  if(previewBleReadyAt && Date.now()>=previewBleReadyAt){
    previewBleReadyAt=0;
    bleAttached=true;
  }
}
function readingFrame(after=null){
  const uptimeMs=Math.floor(performance.now()-deviceBootAt);
  const sampleAtMs=frozenSampleAt ?? Math.floor(uptimeMs/5)*5;
  const readings=state.channels.map((c,i)=>{
    const common={name:c.name,mode:c.mode,pin:[36,39][i],buttonId:null};
    if(i===0&&key1ReadFailed) return {...common,raw:null,adc:null,mv:null,ohm:null,ohmState:'adc_error',button:'測定不可'};
    const saturated=i===0&&key1Saturated;
    const adc=saturated?4095:3890;
    return {...common,raw:adc,adc,mv:i===0?(saturated?3150:3050):key2Millivolts,
      ohm:i===0?(saturated?null:5211):5187,ohmState:saturated?'adc_saturated':'ok',button:'未押下'};
  });
  const history=[];
  if(after!==null){
    const since=Math.max(Number(after),sampleAtMs-2400);
    for(let at=Math.floor(since/25)*25+25;at<=sampleAtMs;at+=25) {
      const mv=insertLivePulse && at+25<=sampleAtMs ? 1405 : readings[0].mv;
      history.push([at,mv,key2Millivolts,powerMv]);
      if(mv===1405) insertLivePulse=false;
    }
  }
  return {uptimeMs,sampleAtMs,samples:1+sampleAtMs/5,inputModePaused,readings,powerMv,history};
}
const csp="default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'";
const server=http.createServer(async(req,res)=>{
  const reply=(code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  try {
    if(preview && req.headers.host!==previewHost && req.headers.host!==`localhost:${previewPort}`){
      reply(403,{error:'プレビューはこのPCから開いてください'});return;
    }
    const requestURL=new URL(req.url,'http://localhost');
    if(!requestURL.pathname.startsWith('/api/')){
      const file={'/':'index.html','/app.js':'app.js','/style.css':'style.css'}[requestURL.pathname];
      if(!file){res.writeHead(404);res.end();return;}
      const content=embeddedAssets.get(file) ?? await readFile(join(root,'web',file));
      const type=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html';
      res.writeHead(200,{'Content-Type':`${type}; charset=utf-8`,'Content-Security-Policy':csp,'Cache-Control':'no-store'});
      res.end(preview && file==='index.html' ? content.toString('utf8').replace('<title>','<title>ローカルプレビュー｜') : content);
      return;
    }
    let raw='';for await(const part of req)raw+=part;
    const body=raw?JSON.parse(raw):{};
    const path=requestURL.pathname.slice(5);
    if(req.method!=='GET'&&req.headers['x-csrf-token']!==fixtureCsrf){reply(403,{error:'CSRF'});return;}
    if(path==='session'){reply(200,{csrf:fixtureCsrf});return;}
    if(path==='readings'){
      const after=requestURL.searchParams.get('after');
      readingRequests.push(after);
      if(failLiveReadings){reply(503,{error:'fixture telemetry failure'});return;}
      reply(200,readingFrame(after));return;
    }
    if(path==='status'){
      if(preview)updatePreviewConnections();
      const includeLogs=requestURL.searchParams.get('logs')!=='0';
      const after=requestURL.searchParams.get('after');
      statusRequests.push(includeLogs);
      if(after!==null) statusHistoryRequests.push(after);
      if(failStatus){res.destroy();return;}
      if(statusDelayMs) await new Promise(resolve=>setTimeout(resolve,statusDelayMs));
      if(['checking','downloading','verifying','restarting'].includes(firmware.stage)){
        reply(200,{firmware,wifiConnected:wifiState==='connected'});return;
      }
      const done=learning&&Date.now()-learningAt>400;
      const paused=!state.ble.enabled, connected=bleAttached&&!paused;
      const encrypted=connected&&bleEncrypted;
      const ble={...state.ble,advertising:!paused&&!connected,encrypted,keyboardReady:encrypted&&bleKeyboard,mediaReady:encrypted&&bleMedia,
        protocolMode:bleProtocol,reportMapRead:bleMapRead,disconnectReason:bleDisconnectReason,securityError:bleSecurityError,bonds:1,
        advertisingIntervalMs:!paused&&!connected?20:undefined,automaticReconnects:1,serviceRefreshes:1,serviceRefreshConfirmations:0,
        automaticRetryUsed:true,automaticRetryExhausted:bleRetryExhausted};
      const wifiLanUrl=wifiState==='connected'?(preview?previewURL:'http://192.168.0.45/') : '';
      const logMessage=preview?'ローカルプレビュー：測定値と接続状態はサンプルです':'Webテスト：実機のBLE・NVSは未検証';
      reply(200,{...readingFrame(after),outputEnabled:state.outputEnabled,bleConnected:connected,bleReady:ble.keyboardReady||ble.mediaReady,bleSuspended:paused,ble,busy:macroBusy,accMv:2000,
        firmware,learning:{active:!!learning&&!done,done:!!done,channel:learning?.channel||0,count:400,error:'',remainingMs:done?0:200,center:3895,minimum:3890,maximum:3900,tolerance:15},
        wifiProfiles,wifiConfigured:!!state.ssid,wifiSavedSsid:state.ssid,wifiPasswordSet:wifiProfiles[0]?.passwordSet??false,wifiState,wifiError,wifiAttempts,wifiDisconnectCount,wifiLastDisconnectReason,wifiConnectedSsid:wifiState==='connected'?wifiConnectedSsid||state.ssid:'',wifiConnected:wifiState==='connected',ip:wifiState==='connected'?'192.168.0.45':'0.0.0.0',wifiLanUrl,mdnsReady:!preview&&wifiState==='connected',rssi:-45,apActive:true,apName:'SteeringSW-test',apIp:'192.168.4.1',freeHeap:140000,logs:includeLogs?[{at:100,message:logMessage}]:undefined});return;
    }
    if(path==='config'&&req.method==='GET'||path==='backup'){reply(200,state);return;}
    if(path==='defaults'){const data=factoryConfig();data.ssid=state.ssid;reply(200,data);return;}
    if(path==='functions/defaults'&&req.method==='POST'){
      state=JSON.parse(execFileSync(binary,['--reset-functions'],{input:JSON.stringify(state),encoding:'utf8'}));
      reply(200,state);return;
    }
    if(['config','validate','restore'].includes(path)){
      try{
        const patch=req.method==='PATCH';
        if(patch && (body.functionOrder || body.buttonOrder) && rejectNextOrderSave) {
          rejectNextOrderSave=false;reply(507,{error:'並び順を保存できませんでした'});return;
        }
        if(patch && rejectNextEnableSave && body.outputEnabled===true) {
          rejectNextEnableSave=false;reply(507,{error:'キー送信の設定を保存できませんでした'});return;
        }
        const parsed=JSON.parse(execFileSync(binary,[patch?'--patch':'--validate'],{
          input:JSON.stringify(patch?{current:state,changes:body}:body),encoding:'utf8',stdio:['pipe','pipe','pipe'],
        }));
        if(path==='validate')reply(200,parsed);else{state=parsed;learning=null;reply(200,{message:'設定を保存・適用しました'});}return;
      }catch(error){reply(400,JSON.parse(error.stdout||'{"error":"validation failed"}'));return;}
    }
    if(path==='learn/start'){learning={channel:body.channel};learningAt=Date.now();reply(200,{message:'学習開始'});return;}
    if(path==='learn/stop'){learning=null;reply(200,{message:'学習中止'});return;}
    if(path==='test'){
      if(inputModePaused){pausedTestRequests++;reply(409,{error:'キー送信が一時停止中です'});return;}
      if(Object.hasOwn(body,'steps')){
        try {
          execFileSync(binary,['--macro-test'],{input:JSON.stringify(body.steps),stdio:['pipe','pipe','pipe']});
        } catch (error) {
          reply(400,JSON.parse(error.stdout));return;
        }
        if(!state.outputEnabled){reply(409,{error:'キー送信が無効です'});return;}
        testedMacros.push(body.steps);
        reply(200,{message:'テストを開始しました'});return;
      }
      testedActions.push(body.action);reply(200,{message:'テストを開始しました'});return;
    }
    if(preview && (path==='firmware/check' || path==='firmware/install')){
      reply(409,{error:'ファームウェアの更新にはESP32が必要です'});return;
    }
    if(path==='firmware/check'){
      if(wifiState!=='connected'){reply(409,{error:'更新できません'});return;}
      firmwareRequests.push(path);firmware.stage='checking';reply(202,{message:'更新確認を開始'});return;
    }
    if(path==='firmware/install'){
      if(firmware.stage!=='available'||body.version!==firmware.availableVersion){reply(409,{error:'更新を確認し直してください'});return;}
      firmwareRequests.push(body.version);firmware.stage='downloading';reply(202,{message:'更新を開始'});return;
    }
    if(path==='ble/input-mode'){
      inputModeRequests.push(body);
      if(body.enabled?delayInputMode:delayInputResume)await new Promise(resolve=>setTimeout(resolve,400));
      inputModePaused=body.enabled;
      if(inputModePaused)macroBusy=false;
      reply(200,{message:'文字入力の状態を更新しました'});return;
    }
    if(path==='ble/reconnect'){
      if(!state.ble.enabled){reply(409,{error:'Bluetoothを有効にしてください'});return;}
      if(preview)previewBleReadyAt=Date.now()+1000;
      bleReconnectRequests++;bleAttached=false;reply(200,{message:'Bluetoothの再接続を待っています'});return;
    }
    if(path==='wifi'){
      if(rejectNextWifiSave){rejectNextWifiSave=false;reply(507,{error:'保存できませんでした'});return;}
      const profile=wifiProfiles.find(({ssid})=>ssid===body.ssid);
      if(req.method==='DELETE') wifiProfiles=wifiProfiles.filter(({ssid})=>ssid!==body.ssid);
      else if(!body.ssid) wifiProfiles=[];
      else if(Object.hasOwn(body,'password')){
        if(profile) profile.passwordSet=!!body.password;
        else wifiProfiles.push({ssid:body.ssid,passwordSet:!!body.password});
      }else if(!profile){reply(400,{error:'新しいWi-Fiのパスワードを入力してください'});return;}
      if(!preview && req.method==='PUT') savedWifiRequests.push(body);
      state.ssid=wifiProfiles[0]?.ssid??'';
      wifiState=state.ssid?'connecting':'unconfigured';wifiAttempts=1;
      if(preview)previewWifiReadyAt=state.ssid?Date.now()+1000:0;
      reply(200,{message:'Wi-Fi設定保存',wifiProfiles});return;
    }
    if(path==='wifi/reconnect'){
      if(preview){
        if(!wifiProfiles.length){reply(409,{error:'Wi-Fi接続先を登録してください'});return;}
        previewWifiReadyAt=Date.now()+1000;
      }
      wifiState='connecting';wifiAttempts++;reply(200,{message:'再接続を開始しました'});return;
    }
    if(path==='wifi/scan'){
      if(req.method==='POST'){
        const id=requestURL.searchParams.get('id');
        wifiScanRequests.push(id);
        if(Date.now()>=wifiScanReadyAt && id!==lastWifiScanId){
          wifiScanReadyAt=Date.now()+300;lastWifiScanId=id;wifiScanRuns++;
        }
        if(wifiScanDropAck){wifiScanDropAck=false;wifiScanReadyAt=0;res.destroy();return;}
        reply(202,{message:'周囲のWi-Fiを検索しています'});return;
      }
      if(wifiScanStallResult){wifiScanStallResult=false;return;}
      const scanning=Date.now()<wifiScanReadyAt;
      reply(200,scanning?{state:'scanning'}:{state:'ready',networks:wifiScanNetworks});return;
    }
    if(path==='reset'){state=factoryConfig();wifiProfiles=[];wifiState='unconfigured';reply(200,{message:'初期化しました'});return;}
    if(path==='stop'){stopRequests++;macroBusy=false;reply(200,{message:'送信を停止しました'});return;}
    if(['reboot','ble/forget'].includes(path)){reply(200,{message:'完了'});return;}
    reply(404,{error:'unknown endpoint'});
  }catch(error){errors.push(error.stack);reply(500,{error:String(error)});}
});
server.listen(preview?previewPort:0,'127.0.0.1');await once(server,'listening');
if(preview){
  console.log(`ローカルプレビュー ${previewURL}`);
  console.log('Webファイルの変更はブラウザーを再読み込みすると反映されます。終了は Ctrl+C。');
  await once(server,'close');
  process.exit(0);
}
const url='http://127.0.0.1:'+server.address().port;
const output=join(root,'.pio/ui-tests');await mkdir(output,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'steering-browser-'));
let chrome,ws;
try{
  chrome=spawn(process.env.CHROMIUM||'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','pipe']});
  let browserURL='';
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Chromium startup timed out')),15000);chrome.on('error',reject);chrome.stderr.on('data',data=>{const match=data.toString().match(/DevTools listening on (ws:\/\/[^\s]+)/);if(match){browserURL=match[1];clearTimeout(timer);resolve();}});});
  const debugOrigin=browserURL.replace(/^ws:/,'http:').split('/devtools/')[0];
  const pages=await(await fetch(debugOrigin+'/json/list')).json();
  ws=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await once(ws,'open');
  let sequence=0;const pending=new Map();
  ws.addEventListener('message',event=>{const msg=JSON.parse(event.data);if(msg.id){const p=pending.get(msg.id);pending.delete(msg.id);if(msg.error)p.reject(new Error(JSON.stringify(msg.error)));else p.resolve(msg.result);}else if(msg.method==='Runtime.exceptionThrown')errors.push(msg.params.exceptionDetails.exception?.description||msg.params.exceptionDetails.text);else if(msg.method==='Page.javascriptDialogOpening')call('Page.handleJavaScriptDialog',{accept:true});});
  function call(method,params={}){return new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
  async function evaluate(expression){const out=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(out.exceptionDetails)throw new Error(out.exceptionDetails.exception?.description||out.exceptionDetails.text);return out.result?.value;}
  async function wait(expression){
    for(let i=0;i<150;i++){
      try{if(await evaluate(expression))return;}
      catch(error){if(!error.message.includes('Inspected target navigated or closed'))throw error;}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw new Error('Timed out: '+expression);
  }
  function assignmentPosition(list, ids) {
    return evaluate(`${JSON.stringify(ids)}.map(id=>{
      const row=document.getElementById(${JSON.stringify(list)}).querySelector('[data-order-id="'+id+'"]');
      const {left,top,width,height}=row.getBoundingClientRect();
      return {x:left+width/2,y:top+height/2};
    })`);
  }
  async function dragAssignment(list,from,to) {
    const [start,end]=await assignmentPosition(list,[from,to]);
    await call('Input.setInterceptDrags',{enabled:true});
    let dropData;
    const intercept=event=>{
      const message=JSON.parse(event.data);
      if (message.method==='Input.dragIntercepted') dropData=message.params.data;
    };
    ws.addEventListener('message',intercept);
    try {
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',...start});
      await call('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',buttons:1,clickCount:1});
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:start.x+12,y:start.y,button:'left',buttons:1});
      for (let i=0;i<30&&!dropData;i++) await new Promise(resolve=>setTimeout(resolve,25));
      assert.ok(dropData,'Chromium did not start a drag on the assignment');
      for (const type of ['dragEnter','dragOver','drop'])
        await call('Input.dispatchDragEvent',{type,...end,data:dropData});
      await call('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',buttons:0});
    } finally {
      ws.removeEventListener('message',intercept);
      await call('Input.setInterceptDrags',{enabled:false});
    }
  }
  async function touchAssignment(list,from,to) {
    const [start,end]=await assignmentPosition(list,to ? [from,to] : [from]);
    await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
    if (to) {
      await wait(`!!document.querySelector('#${list} .dragging')`);
      await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[end]});
      await wait(`document.querySelector('#${list} .drop-target')?.dataset.orderId===${JSON.stringify(to)}`);
    }
    await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }
  await call('Page.enable');await call('Runtime.enable');
  await call('Page.addScriptToEvaluateOnNewDocument',{source:`globalThis.openButtonRow=id=>document.querySelector('#button-list [data-button-id="'+id+'"]').click();
  globalThis.chooseSetting=id=>{
    if(document.getElementById('settings-dialog').open) document.getElementById('close-settings').click();
    document.querySelector('[data-tab="settings"]').click();
    document.querySelector('[data-setting="'+id+'"]').click();
  };
  globalThis.fill=(root,label,value)=>{
    const node=[...document.querySelector(root).querySelectorAll('label')]
      .find(x=>x.firstChild?.textContent===label)?.querySelector('input');
    if(!node)throw new Error('Field not found: '+label);
    node.value=value;node.dispatchEvent(new Event('input',{bubbles:true}));
  };`});
  await call('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});
  await call('Page.navigate',{url});await wait('!document.getElementById("workspace").hidden && currentStatus !== undefined');
  check(await evaluate(`document.getElementById('output-state').textContent==='キー送信 OFF' &&
    !document.getElementById('output-state').disabled && !document.getElementById('connection').disabled`),
    'both status buttons are available after reading the device settings');
  check(await evaluate('!document.getElementById("login-form") && !document.getElementById("admin-form") && !document.getElementById("logout")'),'local network opens settings without Web login or password controls');
  check(await evaluate(`{
    const rows = [...document.querySelectorAll('#button-list button')];
    const names = [...config.buttons.map(button=>button.name),'電源ON','電源OFF'];
    rows.length===11 && rows.every((row,i)=>row.querySelector('strong').textContent===names[i] && row.getAttribute('aria-haspopup')==='dialog') &&
    rows.every(row=>row.querySelectorAll('.muted').length===1) &&
    rows[0].querySelector('.muted').textContent==='未割り当て' &&
    rows[4].querySelector('.muted:last-child').textContent==='短押し 音量＋（連続）' &&
    rows.slice(-2).every(row=>row.querySelector('.muted').textContent==='未割り当て') &&
    !document.querySelector('#tab-buttons select, #tab-buttons input') && !document.getElementById('button-dialog').open;
  }`),'button cards show only assigned actions or the unassigned state before opening details');
  check(await evaluate(`openButtonRow('mode');document.getElementById('button-dialog').open &&
    [...document.querySelectorAll('#macro-list li')].map(row=>row.dataset.orderId).join(',')==='volume_up,volume_down,play_pause,next,previous' &&
    [...document.querySelector('#button-fields select').options].map(option=>option.value).join(',')==='none,volume_up,volume_down,play_pause,next,previous'`),
    'a new device displays only the five media presets in the list and button choices');
  await evaluate(`document.getElementById('discard-button').click();`);
  const physicalButtonsAtStart=cloneJSON(state.buttons);
  await evaluate(`globalThis.selectPowerAction=value=>{
    const select=document.querySelector('#button-fields select');
    select.value=value;select.dispatchEvent(new Event('change'));
  };
  openButtonRow('power:on');`);
  check(await evaluate(`document.getElementById('button-title').textContent==='電源ON' &&
    document.querySelector('#button-fields select').value==='none' &&
    !document.querySelector('#button-fields input, #learn-button') && document.getElementById('delete-button').hidden`),
    'the built-in power-on row opens only its action selector');
  await evaluate(`document.getElementById('delete-button').click();selectPowerAction('next');document.getElementById('save-button').click();`);
  await wait('!document.getElementById("button-dialog").open && saved.powerActions.on==="next"');
  await evaluate(`openButtonRow('power:off');`);
  check(await evaluate(`document.getElementById('button-title').textContent==='電源OFF' &&
    document.querySelector('#button-fields select').value==='none' && document.getElementById('delete-button').hidden`),
    'the built-in power-off row is protected and starts unassigned');
  await evaluate(`selectPowerAction('power_lock');document.getElementById('save-button').click();`);
  await wait('!document.getElementById("button-dialog").open && saved.powerActions.off==="power_lock"');
  check(state.powerActions.on==='next' && state.powerActions.off==='power_lock' &&
    await evaluate(`document.activeElement.dataset.buttonId==='power:off' && !hasChanges() &&
      document.activeElement.querySelector('.muted').textContent==='画面ロック（標準）' &&
      document.querySelector('[data-button-id="power:on"] .muted').textContent==='次の曲'`),
    'saving a power action updates its summary, keeps the other assignment and restores focus');
  assert.deepEqual(state.buttons, physicalButtonsAtStart);
  check(await evaluate('activeTab==="buttons" && document.querySelectorAll("nav [data-tab]").length===3'),'opens directly to button assignments with three tabs');
  check(await evaluate('!document.querySelector("footer, #save, #discard")'),'there is no fixed global save bar');
  await evaluate(`api('config','PATCH',{macros:${JSON.stringify(fixture().macros)}}).then(openWorkspace)`);
  const idleStart=statusRequests.length;
  await new Promise(resolve=>setTimeout(resolve,1300));
  const idleRequests=statusRequests.slice(idleStart);
  check(idleRequests.length>=1 && idleRequests.length<=2 && idleRequests.every(request=>!request) && !readingRequests.length,
    'ordinary screens poll about once a second and do not request log data');
  await evaluate(`Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));`);
  const hiddenStart=statusRequests.length;
  await new Promise(resolve=>setTimeout(resolve,1100));
  check(statusRequests.length===hiddenStart,'a background page makes no new status requests');
  await evaluate(`delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));`);
  const stopStartsHidden=await evaluate('document.getElementById("stop").hidden');
  macroBusy=true;
  await wait('!document.getElementById("stop").hidden');
  await evaluate(`document.getElementById('stop').click()`);
  await wait('document.getElementById("stop").hidden');
  check(stopStartsHidden && stopRequests===1 && !macroBusy,'the stop button appears only during a send and cancels it');
  await evaluate(`document.querySelector('[data-tab="settings"]').click();document.getElementById('message').hidden=true;`);
  check(await evaluate(`{
    const rows = [...document.querySelectorAll('#tab-settings button')];
    rows.length===6 && rows.every(row=>row.getAttribute('aria-haspopup')==='dialog' && row.querySelector('.muted').textContent) &&
      !document.querySelector('#tab-settings input, #tab-settings canvas') && !document.getElementById('settings-dialog').open;
  }`),'device settings show six items and their summaries before opening details');
  let shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'desktop.png'),Buffer.from(shot.data,'base64'));
  await evaluate(`document.querySelector('[data-setting="live"]').click()`);
  await wait('document.getElementById("metric-0-0").textContent==="3,890" && liveMonitorVisible');
  check(await evaluate(`{
    const charts = [...document.querySelectorAll('#live-cards canvas')];
    document.getElementById('settings-dialog').matches(':modal') && document.getElementById('settings-title').textContent==='入力のライブモニター' &&
      document.querySelectorAll('#settings-panels > section:not([hidden])').length===1 &&
      charts.length===3 && charts.every(chart=>chart.width>250) && document.getElementById('power-voltage').textContent==='2.410 V';
  }`),'only the selected settings panel opens and all three live charts draw inside the modal');
  macroBusy=true;
  await wait('!document.getElementById("stop").hidden');
  await evaluate(`document.querySelector('#settings-dialog #stop').click();`);
  await wait('document.getElementById("stop").hidden');
  check(!macroBusy && stopRequests===2 && await evaluate(`document.querySelector('#settings-header #message').textContent.includes('停止しました')`),
    'sending can be stopped from within the settings modal and the result is visible there');
  await evaluate(`document.getElementById('operation-log').open=true;`);
  await wait('document.querySelector("#logs li")');
  const liveStart=statusRequests.length, readingsStart=readingRequests.length;
  await evaluate(`globalThis.logRow=document.querySelector('#logs li');
    globalThis.canvasChanges=0;
    const canvasObserver=new MutationObserver(records=>{canvasChanges+=records.length;});
    for (const chart of document.querySelectorAll('#live-cards canvas')) canvasObserver.observe(chart,{attributes:true,attributeFilter:['width','height']});`);
  await new Promise(resolve=>setTimeout(resolve,1150));
  const liveStatusCount=statusRequests.slice(liveStart).filter(Boolean).length;
  check(liveStatusCount>=1 && liveStatusCount<=2 && readingRequests.length-readingsStart>=4 &&
    await evaluate('document.querySelector("#logs li")===logRow && canvasChanges===0'),
    'live monitoring polls the readings more often than full status and reuses chart buffers and log rows');
  insertLivePulse=true;
  await wait('histories[0].some(point=>point.mv===1405)');
  check(await evaluate('document.getElementById("metric-0-1").textContent==="3,050"'),
    'the chart shows a short press between requests while the numeric reading shows the latest voltage');
  powerMv=0;
  await wait('document.getElementById("power-voltage").textContent==="0.000 V" && histories[2].at(-1)?.mv===0');
  powerMv=null;
  await wait('document.getElementById("power-voltage").textContent==="測定不可" && histories[2].at(-1)?.mv===null');
  check(await evaluate('histories[2].some(point=>point.mv===2410) && document.getElementById("metric-1-1").textContent==="2,750"'),
    'GPIO34 history preserves real zero and unavailable readings independently of the steering-switch channels');
  powerMv=2410;
  await evaluate(`document.getElementById('close-settings').click();`);
  await wait('!liveMonitorVisible && !polling');
  const closedReadings=readingRequests.length, closedHistory=statusHistoryRequests.length, closedStatus=statusRequests.length;
  await new Promise(resolve=>setTimeout(resolve,1250));
  check(readingRequests.length===closedReadings && statusHistoryRequests.length===closedHistory &&
    statusRequests.length>closedStatus && statusRequests.slice(closedStatus).every(request=>!request) &&
    await evaluate(`document.activeElement.dataset.setting==='live'`),
    'closing live monitoring restores focus and stops dedicated reading, history and log requests');
  insertLivePulse=true;
  await evaluate(`globalThis.closedAt=histories[0].at(-1).at; chooseSetting('live');`);
  await wait('liveMonitorVisible && histories[0].some(point=>point.at>closedAt && point.mv===1405)');
  check(statusHistoryRequests.length>closedHistory,'reopening the monitor requests the recent history since it closed');
  key1Saturated=true;
  await wait('document.getElementById("reading-detail-0").textContent.includes("ADC上限")');
  check(await evaluate('document.getElementById("metric-0-1").textContent==="3,150" && document.getElementById("metric-0-2").textContent==="測定不可" && document.getElementById("live-connection").hidden'),
    'ADC saturation leaves voltage visible and reports why resistance is unavailable');
  failLiveReadings=true;
  await wait('document.getElementById("live-connection").textContent==="測定データの通信待ち"');
  check(await evaluate('!hasFreshReading() && document.getElementById("reading-detail-0").textContent.includes("ADC上限")'),
    'communication failure invalidates capture and keeps the last displayed ADC diagnosis');
  failLiveReadings=false; key1Saturated=false;
  await wait('hasFreshReading() && document.getElementById("live-connection").hidden');
  key1ReadFailed=true;
  await wait('document.getElementById("reading-detail-0").textContent.includes("ADC読み取りエラー") && histories[0].at(-1)?.mv===null');
  check(await evaluate('document.getElementById("metric-0-1").textContent==="—" && document.getElementById("metric-1-1").textContent==="2,750"'),
    'a failed ADC conversion leaves a graph gap without substituting zero or affecting the other channel');
  key1ReadFailed=false;
  frozenSampleAt=readingFrame().sampleAtMs;
  await wait('document.getElementById("live-connection").textContent==="本体の測定更新待ち"');
  check(await evaluate('!hasFreshReading()'), 'repeated HTTP responses cannot make a stopped ADC reading fresh');
  frozenSampleAt=undefined;
  await wait('hasFreshReading()');
  await evaluate(`document.getElementById('operation-log').open=false; chooseSetting('ble');`);
  bleEncrypted=false;
  bleSecurityError=6;
  await wait('document.getElementById("ble-state").textContent==="暗号化待ち"');
  check(await evaluate(`document.getElementById('ble-encryption').textContent==='準備中' &&
    document.getElementById('ble-advertising').textContent==='接続済み' &&
    document.getElementById('connection').textContent==='BLE 暗号化待ち' &&
    !document.getElementById('connection').disabled &&
    document.getElementById('ble-diagnostic').textContent.includes('暗号化エラー 0x6') &&
    document.getElementById('ble-keyboard').textContent==='準備中' && document.getElementById('ble-paired').textContent==='1台'`),
    'Bluetooth panel distinguishes the link, security, key services and saved pairings');
  bleEncrypted=bleMapRead=true;
  bleKeyboard=bleMedia=false;
  bleSecurityError=0;
  bleDisconnectReason=0x213;
  await wait('document.getElementById("ble-state").textContent==="キー通知待ち"');
  check(await evaluate(`document.getElementById('ble-encryption').textContent==='完了' &&
    document.getElementById('ble-diagnostic').textContent.includes('読み取りあり') &&
    document.getElementById('ble-diagnostic').textContent.includes('0x213') &&
    document.getElementById('ble-diagnostic').textContent.includes('サービス情報の再確認を要求 1回（端末の確認応答 0回）') &&
    document.getElementById('ble-diagnostic').textContent.includes('自動再試行中')`), 'encrypted links show service refresh requests and whether the host acknowledged them');
  bleRetryExhausted=true;
  await wait('document.getElementById("ble-diagnostic").textContent.includes("自動再試行の上限に達しました")');
  check(await evaluate('document.getElementById("ble-state").textContent==="キー通知待ち"'), 'retry exhaustion leaves the stalled phase visible');
  bleRetryExhausted=false;
  bleProtocol='boot';
  bleKeyboard=true;
  await wait('document.getElementById("ble-state").textContent==="一部操作可能"');
  check(await evaluate(`document.getElementById('ble-keyboard').textContent==='使用可能' &&
    document.getElementById('ble-media').textContent==='互換モードでは使用不可'`), 'boot protocol can expose keyboard-only operation');
  bleProtocol='report';
  bleMedia=true;
  await evaluate(`document.getElementById('reconnect-ble').click()`);
  await wait('document.getElementById("ble-advertising").textContent==="受付中"');
  check(bleReconnectRequests===1 && await evaluate(`document.getElementById('ble-paired').textContent==='1台' &&
    document.getElementById('ble-diagnostic').textContent.includes('20 ms間隔') &&
    document.getElementById('ble-diagnostic').textContent.includes('自動再接続の試行 1回')`),
    'Bluetooth reconnect retains pairings and displays the advertising interval and retry count');
  await evaluate(`fill('#ble-fields','端末に表示されるBluetooth名','運転席 Steering');document.getElementById('ble-enabled-input').click();
    document.getElementById('save-ble').click();`);
  await wait('!dirty && document.getElementById("ble-state").textContent==="無効"');
  check(state.ble.name==='運転席 Steering' && !state.ble.enabled && await evaluate('document.getElementById("reconnect-ble").disabled'),
    'Bluetooth name and enable setting save from the Bluetooth card');
  bleAttached=bleEncrypted=true;
  await evaluate(`fill('#ble-fields','端末に表示されるBluetooth名','編集中のBluetooth名');
    document.getElementById('close-settings').click();document.getElementById('connection').click();`);
  check(!state.ble.enabled && await evaluate(`document.getElementById('toggle-dialog').matches(':modal') &&
    document.getElementById('toggle-title').textContent.includes('BLE操作') &&
    document.getElementById('toggle-warning').textContent.includes('再接続') &&
    document.activeElement.id==='cancel-toggle'`), 'the disabled BLE badge warns about reconnecting and focuses cancel');
  await evaluate(`document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("connection").textContent==="BLE 操作可能"');
  check(state.ble.enabled && state.ble.name==='運転席 Steering' && !state.outputEnabled &&
    await evaluate(`config.ble.name==='編集中のBluetooth名' && dirty && document.getElementById('ble-enabled-input').checked`),
    'confirming BLE saves only the enable setting and keeps the unsaved name draft');
  await evaluate(`chooseSetting('ble');fill('#ble-fields','端末に表示されるBluetooth名','Steering Switch');
    document.getElementById('save-ble').click();`);
  await wait('!dirty && document.getElementById("ble-state").textContent==="操作可能"');
  await evaluate(`chooseSetting('live');`);
  check(await evaluate(`[0,1,2].every(i=>{
    const chart = document.getElementById('chart-'+i);
    const details = document.getElementById(i===2 ? 'power-settings' : 'input-settings-'+i);
    return chart.nextElementSibling===details && !details.open;
  })`),'each live chart still has its own collapsed settings immediately beneath it');
  const originalKey2=cloneJSON(state.channels[1]), originalAcc=cloneJSON(state.acc);
  await evaluate(`document.getElementById('input-settings-0').open=true;fill('#input-fields-0','供給電圧 mV',3200);`);
  check(await evaluate('dirty && config.channels[0].supplyMv===3200 && !document.getElementById("input-settings-1").open'),
    'opening and editing KEY1 leaves KEY2 collapsed');
  await evaluate(`document.getElementById('input-settings-1').open=true;fill('#input-fields-1','供給電圧 mV',3150);
    document.getElementById('power-settings').open=true;fill('#acc-fields','OFFしきい値 mV',2100);
    document.getElementById('save-input-0').click();`);
  await wait('saved.channels[0].supplyMv===3200 && !saving');
  check(state.channels[0].supplyMv===3200 && state.channels[1].supplyMv===originalKey2.supplyMv && state.acc.thresholdMv===originalAcc.thresholdMv &&
    await evaluate('config.channels[1].supplyMv===3150 && config.acc.thresholdMv===2100 && dirty'),
    'saving KEY1 leaves the separate KEY2 and power drafts in the browser');
  await evaluate(`document.getElementById('save-acc').click();`);
  await wait('saved.acc.thresholdMv===2100 && !saving');
  check(state.acc.thresholdMv===2100 && state.acc.enabled===originalAcc.enabled && state.channels[1].supplyMv===originalKey2.supplyMv,
    'saving the GPIO34 threshold uses the existing power-off settings and preserves the lock option');
  check(await evaluate(`document.getElementById('live-summary').textContent.includes('電源OFF 2100 mV · 未保存')`),
    'the monitor summary updates after a save and flags the remaining input draft');
  await evaluate(`fill('#acc-fields','OFFしきい値 mV',99);document.getElementById('save-acc').click();`);
  await wait('document.querySelector("#acc-save .error")?.textContent.includes("範囲外")');
  check(state.acc.thresholdMv===2100 && await evaluate('config.acc.thresholdMv===99'),
    'an out-of-range power-off threshold leaves the saved value and pending input intact');
  await evaluate(`document.getElementById('cancel-acc').click();document.getElementById('cancel-input-1').click();`);
  await wait('!dirty');
  await evaluate(`document.getElementById('close-settings').click();`);
  const referenceCenter=state.buttons[0].center, overlappingCenter=state.buttons[1].center;
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow(config.buttons[0].id);
    fill('#button-fields','中心値',${overlappingCenter});document.getElementById('save-button').click();`);
  await wait('document.querySelector("#button-feedback.error")?.textContent.includes("重複")');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  check(state.buttons[0].center===referenceCenter && await evaluate(`document.getElementById('button-dialog').open &&
    hasChanges() && buttonDraft.center===${overlappingCenter}`),'overlap leaves the editor and draft open, including after Escape');
  await evaluate(`document.getElementById('discard-button').click();`);
  check(await evaluate(`!hasChanges() && !document.getElementById('button-dialog').open && document.activeElement.dataset.buttonId===config.buttons[0].id`),
    'discard closes the button editor and returns focus to its name');
  await evaluate(`document.getElementById('add-button').click();`);
  check(await evaluate('document.getElementById("button-dialog").open && document.getElementById("button-name-input").value==="ボタン1" && config.buttons.length===9'),'adding opens the full editor with a suggested name');
  await evaluate(`document.getElementById('learn-button').click();`);
  await wait('document.getElementById("learn-dialog").open && !document.getElementById("capture-1").disabled');
  check(await evaluate('currentStatus.inputModePaused && currentStatus.bleConnected && document.getElementById("learn-mv-0").textContent==="3050 mV" && document.getElementById("learn-mv-1").textContent==="2750 mV"'),'learning displays both measured voltages with key output paused and Bluetooth connected');
  await evaluate(`document.getElementById('capture-1').click();`);
  check(state.buttons.length===9 && await evaluate(`buttonDraft.center===null &&
    document.getElementById('learn-confirmation').textContent==='KEY2 · 2750 mV' &&
    !document.getElementById('apply-learn').hidden`),'a captured value is held for confirmation without changing the draft or stored assignments');
  await evaluate(`document.getElementById('apply-learn').click();`);
  await wait('document.getElementById("learn-feedback").textContent.includes("重複")');
  check(state.buttons.length===9 && await evaluate('document.getElementById("learn-dialog").open && currentStatus.inputModePaused'),
    'an overlapping sample leaves the dialog open and preserves stored assignments');
  await evaluate(`document.getElementById('close-learn').click();`);
  await wait('!currentStatus.inputModePaused && !inputModeRequest');
  check(state.buttons.length===9 && await evaluate('buttonDraft.center===null && document.getElementById("button-dialog").open'),'cancel returns to the editor with the draft untouched');
  key2Millivolts=2500;
  await evaluate(`config.buttons[0].name='別ボタン編集中';refreshDirty();document.getElementById('learn-button').click();`);
  await wait('!document.getElementById("capture-1").disabled && document.getElementById("learn-mv-1").textContent==="2500 mV"');
  delayInputResume=true;
  const beforeLearningTest=testedActions.length;
  await evaluate(`document.getElementById('capture-1').click();document.getElementById('apply-learn').click();`);
  await wait('!document.getElementById("learn-dialog").open');
  check(await evaluate(`document.getElementById('button-dialog').open && buttonDraft.center===2500 && document.activeElement.id==='learn-button'`),
    'saving a measurement returns to the same button editor with the new value');
  await evaluate(`
    const volumeId=config.buttons.find(button=>button.shortAction==='volume_up').id;
    document.getElementById('discard-button').click();openButtonRow(volumeId);
    const test=document.querySelector('#button-fields button[aria-label="短押しをテスト"]');
    test.click();test.click();`);
  await wait('!document.getElementById("learn-dialog").open && !currentStatus.inputModePaused && !testPending');
  check(pausedTestRequests===0 && testedActions.slice(beforeLearningTest).join(',')==='volume_up',
    'testing immediately after learning waits for the resume response and queues no duplicate command');
  delayInputResume=false;
  check(state.buttons.length===10 && state.buttons[9].channel===1 && state.buttons[9].center===2500 &&
    state.buttons[0].name!=='別ボタン編集中' && await evaluate('dirty && config.buttons[0].name==="別ボタン編集中"'),
    'confirming learning saves only the edited button');
  await evaluate(`document.getElementById('discard-button').click();config.buttons[0]=clone(saved.buttons[0]);refreshDirty();
    document.getElementById('add-button').click();`);
  check(await evaluate(`document.getElementById('button-name-input').value==='ボタン2' && config.buttons.length===10`),'adding again suggests the next name without adding a row');
  await evaluate(`document.getElementById('discard-button').click();config.buttons[9].name='<img src=x onerror=alert(1)>';renderButtons();`);
  check(await evaluate('document.querySelectorAll("#button-list img").length===0 && document.getElementById("button-list").textContent.includes("<img")'),'user-defined labels render as text');
  await evaluate(`openButtonRow('phone_on');`);
  check(await evaluate(`!document.querySelector('#macro-list [data-macro-id="passcode"], #button-fields option[value="passcode"]') &&
    document.querySelector('#button-fields button[aria-label="長押しをテスト"]').disabled`),
    'the passcode preset is absent from the list and choices and Phone ON is unassigned');
  await evaluate(`document.getElementById('discard-button').click();
    globalThis.newButtonId=config.buttons[9].id;openButtonRow(newButtonId);
    globalThis.testButtons=()=>[...document.querySelectorAll('#button-fields .button-actions button')];
    globalThis.setAction=(index,value)=>{
      const select=document.querySelectorAll('#button-fields .button-actions select')[index];
      select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));
    };`);
  check(await evaluate('testButtons().length===3 && testButtons().every(button=>button.disabled)'),
    'unassigned actions cannot be tested from the editor');
  const cardActions=['play_pause','next','previous'];
  for (const [index, action] of cardActions.entries()) {
    await evaluate(`setAction(${index},${JSON.stringify(action)});testButtons()[${index}].click();`);
    await wait('document.getElementById("button-feedback").textContent.includes("テストを開始")');
  }
  check(testedActions.slice(-3).join(',')===cardActions.join(',') && state.buttons[9].shortAction==='none',
    'each test button previews its selected action without saving the assignment');
  const beforeEditorStop=stopRequests;
  macroBusy=true;
  await wait('!document.getElementById("stop-button-test").hidden');
  await evaluate(`document.getElementById('stop-button-test').click();`);
  await wait('document.getElementById("stop-button-test").hidden');
  check(stopRequests===beforeEditorStop+1 && await evaluate('document.getElementById("button-dialog").open'),
    'an in-progress send can be stopped from the button editor');
  for (const action of ['macro:siri_key','macro:globe']) {
    await evaluate(`setAction(2,${JSON.stringify(action)});testButtons()[2].click();`);
    await wait('!testPending && document.getElementById("button-feedback").textContent.includes("テストを開始")');
  }
  check(testedActions.slice(-2).join(',')==='macro:siri_key,macro:globe','custom Siri and Globe can be tested directly from button assignments');
  const beforeStaleTest=testedActions.length;
  await evaluate(`config.macros.find(macro=>macro.id==='maps').steps[0].key=35;
    setAction(2,'macro:maps');testButtons()[2].click();`);
  await wait('document.getElementById("button-feedback").textContent.includes("機能の変更を保存")');
  check(testedActions.length===beforeStaleTest,'the editor does not test a stale macro definition');
  await evaluate(`config.macros.find(macro=>macro.id==='maps').steps=clone(saved.macros.find(macro=>macro.id==='maps').steps);setAction(2,'previous');`);
  await evaluate(`
    fill('#button-fields','ボタン名','追加したボタン');fill('#button-fields','中心値',180);fill('#button-fields','許容幅 ±',12);
    document.getElementById('save-button').click();
  `);
  await wait('!document.getElementById("button-dialog").open && !dirty');
  check(state.buttons[9].name==='追加したボタン' && state.buttons[9].center===180 && state.buttons[9].tolerance===12 && state.buttons[9].shortAction==='play_pause' &&
    await evaluate(`document.querySelector('#button-list [data-button-id="'+newButtonId+'"] .muted').textContent===
      '短押し 再生／一時停止 · ダブルクリック 次の曲 · 長押し 前の曲'`),
    'saving a learned button stores calibration and shows all three actions in the card');
  await evaluate(`openButtonRow(newButtonId);document.getElementById('button-cycle-mode').click();
    document.getElementById('add-cycle-action').click();document.getElementById('save-button').click();`);
  check(await evaluate(`document.getElementById('button-dialog').open &&
    document.querySelector('#button-feedback.error')?.textContent.includes('各回に実行する機能') &&
    document.querySelector('#button-fields .button-actions').hidden`),
    'cycle mode prompts for every slot and hides the ordinary gesture assignments');
  await evaluate(`{
    const fields = document.querySelectorAll('#button-cycle-fields select');
    ['macro:maps','next','previous'].forEach((action,i)=>{
      fields[i].value=action;fields[i].dispatchEvent(new Event('change'));
    });
    document.getElementById('save-button').click();
  }`);
  await wait('!document.getElementById("button-dialog").open && !dirty');
  check(state.buttons[9].cycleActions.join(',')==='macro:maps,next,previous' &&
    state.buttons[9].longAction==='previous' && await evaluate(`document.querySelector('[data-button-id="'+newButtonId+'"] .muted').textContent===
      '順番に実行 · 地図 → 次の曲 → 前の曲 ↺'`), 'saving a cycle preserves its order and shows it on the assignment card');
  await evaluate(`openButtonRow(newButtonId);`);
  check(await evaluate(`document.getElementById('button-cycle-mode').checked &&
    [...document.querySelectorAll('#button-cycle-fields select')].map(field=>field.value).join(',')==='macro:maps,next,previous' &&
    clearMacroReference([buttonDraft],'maps')[0].cycleActions.join(',')==='next,previous'`),
    'reopening restores the saved cycle and deleting a referenced function removes its slot');
  await evaluate(`document.getElementById('button-cycle-mode').click();`);
  check(await evaluate(`document.getElementById('button-cycle-fields').hidden &&
    [...document.querySelectorAll('#button-fields .button-actions select')].map(field=>field.value).join(',')==='play_pause,next,previous'`),
    'switching back to ordinary gestures restores the previous assignments');
  await evaluate(`document.getElementById('discard-button').click();`);
  await evaluate(`openButtonRow(newButtonId);document.getElementById('delete-button').click();`);
  await wait('!document.getElementById("button-dialog").open && !config.buttons.some(button=>button.id===newButtonId) && !dirty');
  check(state.buttons.length===9,'confirmed deletion immediately removes the saved button');
  await evaluate(`chooseSetting('live');
    const unit=document.querySelector('#input-fields-0 select');
    unit.value='adc';unit.dispatchEvent(new Event('change'));
    document.getElementById('close-settings').click();`);
  await wait('config.channels[0].mode==="adc"');
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();`);
  check(await evaluate(`document.querySelector('#button-list [data-button-id="call"] .muted').textContent==='未割り当て'`),
    'an input unit change leaves the assignment summary focused on the action');
  await evaluate(`openButtonRow(config.buttons[0].id);fill('#button-fields','中心値',700);document.getElementById('save-button').click();`);
  await wait('!document.getElementById("button-dialog").open');
  check(state.buttons[0].center===referenceCenter && await evaluate('config.buttons[0].center===700 && dirty'),
    'a button recalibrated in a new input unit stays staged for the input-settings save');
  await evaluate(`chooseSetting('live');document.getElementById('cancel-input-0').click();`);
  check(await evaluate(`!dirty && config.buttons[0].center===${referenceCenter}`),'discarding the input change restores the saved button calibration');
  const originalInputs=cloneJSON({channels:state.channels,buttons:state.buttons,outputEnabled:state.outputEnabled});
  await evaluate(`for (const i of [0,1]) {
    const unit = document.querySelector('#input-fields-'+i+' select');
    unit.value='adc';unit.dispatchEvent(new Event('change'));
  }
  fill('#input-fields-0','未押下の中心値',3900);
  for (const button of config.buttons.filter(button=>button.channel===0)) button.center=saved.buttons.find(item=>item.id===button.id).center;
  document.getElementById('save-input-0').click();`);
  await wait('saved.channels[0].mode==="adc" && !saving');
  check(state.channels[1].mode===originalInputs.channels[1].mode && !state.outputEnabled &&
    await evaluate('config.channels[1].mode==="adc" && config.channels[1].idleCenter===null && dirty'),
    'saving a recalibrated input leaves the other pending unit change untouched');
  assert.deepEqual(state.buttons.filter(button=>button.channel===1),originalInputs.buttons.filter(button=>button.channel===1));
  await evaluate(`api('config','PATCH',${JSON.stringify(originalInputs)}).then(openWorkspace);`);
  key2Millivolts=3100;
  await wait('currentStatus.readings[1].mv===3100');
  const pausesBeforeIdleCapture=inputModeRequests.length;
  check(await evaluate(`chooseSetting('live');
    for (const i of [0,1]) document.getElementById('input-settings-'+i).open=true;
    globalThis.idleFields=[...document.querySelectorAll('.monitor-input-fields .field-with-action')];
    lastReadingAt=performance.now()-1500;
    idleFields[0].querySelector('button').click();
    !dirty && document.getElementById('message').textContent.includes('最新の測定値がありません')`),
    'idle capture rejects stale readings without changing the draft');
  await wait('hasFreshReading()');
  check(await evaluate(`idleFields.forEach(row=>row.querySelector('button').click());
    dirty && !document.getElementById('learn-dialog').open &&
      idleFields.every(row=>row.querySelector('button').textContent==='現在値を設定する') &&
      config.channels[0].idleCenter===3050 && config.channels[1].idleCenter===3100 &&
      idleFields.map(row=>row.querySelector('input').value).join(',')==='3050,3100'`),
    'both idle capture buttons update their fields immediately without a modal');
  await evaluate(`document.getElementById('save-input-0').click();`);
  await wait('saved.channels[0].idleCenter===3050 && !saving');
  await evaluate(`document.getElementById('save-input-1').click();`);await wait('!dirty');
  check(inputModeRequests.length===pausesBeforeIdleCapture && state.channels[0].idleCenter===3050 && state.channels[1].idleCenter===3100,
    'idle values can be saved without pausing Bluetooth');
  await evaluate(`document.getElementById('close-settings').click();document.querySelector('[data-tab="macros"]').click();`);
  check(await evaluate(`document.querySelector('[data-tab="macros"]').textContent==='機能割当' &&
    [...document.querySelectorAll('#macro-list button')].every((row,i)=>row.querySelector('strong').textContent===[...config.functions,...config.macros][i].name) &&
    document.querySelector('#macro-list [data-macro-id="volume_up"] .muted').textContent==='音量＋' &&
    document.querySelector('#macro-list [data-macro-id="youtube"] .muted').textContent==='Control＋Option＋Shift＋2' &&
    !document.querySelector('#tab-macros .step')`), 'feature cards show the media key or shortcut before opening details');
  check(await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow('mode');
    const choices=document.querySelector('#button-fields .button-actions > :last-child select');
    [...choices.options].filter(option=>option.value!=='none').every(option=>
      [...document.querySelectorAll('#macro-list li')].some(row=>row.dataset.orderId===option.value&&row.querySelector('strong').textContent===option.textContent))`),
    'all choices in button assignments have a corresponding feature editor');
  await evaluate(`document.getElementById('discard-button').click();document.querySelector('[data-tab="macros"]').click()`);
  check(await evaluate(`globalThis.openFeature=id=>document.querySelector('#macro-list [data-macro-id="'+id+'"]').click();
    openFeature('youtube');
    const initial=document.querySelector('#macro-fields .shortcut-value').textContent;
    fill('#macro-fields','HIDキー番号（10進数）',30);
    document.querySelectorAll('#macro-fields .modifiers input:is([value="1"], [value="2"])').forEach(input=>input.click());
    initial==='Control＋Option＋Shift＋2' && document.querySelector('#macro-fields .shortcut-value').textContent==='Option＋1'`),
    'the modal shows the preset chord and its editing controls');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await call('Input.dispatchMouseEvent',{type:'mousePressed',x:5,y:5,button:'left',clickCount:1});
  await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:5,y:5,button:'left',clickCount:1});
  check(await evaluate('document.getElementById("macro-dialog").open && hasChanges() && macroDraft.steps[0].key===30'),
    'Escape and backdrop clicks leave the editor and its draft open');
  await evaluate(`document.getElementById('discard-macro').click()`);
  check(state.macros[1].steps[0].key===31 && await evaluate('!document.getElementById("macro-dialog").open && !hasMacroEdits()'),
    'explicit discard closes the editor without changing the stored function');
  await evaluate(`openFeature('siri');document.querySelector('#macro-fields .open-shortcut').click();
    document.getElementById('shortcut-test').click();`);
  await wait('document.getElementById("shortcut-feedback").textContent.includes("キー送信が無効")');
  check(testedMacros.length===0,'the keyboard test respects the saved key output setting');
  await evaluate(`document.getElementById('shortcut-cancel').click();document.getElementById('discard-macro').click();
    document.getElementById('output-state').click();`);
  check(!state.outputEnabled && await evaluate(`document.getElementById('toggle-dialog').open &&
    document.getElementById('toggle-warning').textContent.includes('校正')`), 'the key output warning opens before changing the saved setting');
  await evaluate(`document.getElementById('cancel-toggle').click();`);
  check(!state.outputEnabled && await evaluate(`!document.getElementById('toggle-dialog').open && document.activeElement.id==='output-state'`),
    'cancel leaves key output off and returns focus to its status button');
  rejectNextEnableSave=true;
  await evaluate(`document.getElementById('output-state').click();document.getElementById('confirm-toggle').click();`);
  await wait('document.querySelector("#toggle-feedback.error")?.textContent.includes("保存できませんでした")');
  check(!state.outputEnabled && await evaluate(`document.getElementById('toggle-dialog').open && !document.getElementById('confirm-toggle').disabled`),
    'a rejected key output save is shown in the dialog and can be retried');
  await evaluate(`document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("output-state").textContent==="キー送信 ON"');
  check(state.outputEnabled && await evaluate(`!document.getElementById('output-state').disabled && document.getElementById('output-enabled-input').checked && !dirty`),
    'confirming key output saves the setting and updates both the badge and its checkbox');
  await evaluate(`document.getElementById('output-state').click();`);
  check(state.outputEnabled && await evaluate(`document.getElementById('toggle-dialog').open &&
    document.getElementById('toggle-title').textContent==='キー送信を無効にしますか？' &&
    document.getElementById('toggle-warning').textContent.includes('キー送信を停止') &&
    document.getElementById('confirm-toggle').textContent==='無効にして保存'`), 'an enabled key output badge offers to stop sending');
  await evaluate(`document.getElementById('cancel-toggle').click();`);
  check(state.outputEnabled && await evaluate('!document.getElementById("toggle-dialog").open'),
    'cancelling the disable confirmation keeps key output on');
  await evaluate(`document.getElementById('output-state').click();document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("output-state").textContent==="キー送信 OFF"');
  check(!state.outputEnabled && state.ble.enabled && await evaluate(`!document.getElementById('output-enabled-input').checked && !dirty`),
    'disabling key output updates the setting without disabling BLE');
  await evaluate(`document.getElementById('output-state').click();document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("output-state").textContent==="キー送信 ON"');
  await evaluate(`document.getElementById('connection').click();`);
  check(state.ble.enabled && await evaluate(`document.getElementById('toggle-dialog').open &&
    document.getElementById('toggle-title').textContent==='BLE操作を無効にしますか？' &&
    document.getElementById('toggle-warning').textContent.includes('接続を切り')`), 'an enabled BLE badge warns about disconnecting before saving');
  await evaluate(`document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("connection").textContent==="BLE 無効"');
  check(state.outputEnabled && !state.ble.enabled && state.ble.name==='Steering Switch' &&
    await evaluate(`!document.getElementById('ble-enabled-input').checked && !currentStatus.bleConnected && !dirty`),
    'disabling BLE disconnects while keeping the saved key output setting and BLE name');
  await evaluate(`document.getElementById('connection').click();document.getElementById('confirm-toggle').click();`);
  await wait('!document.getElementById("toggle-dialog").open && document.getElementById("connection").textContent==="BLE 操作可能"');
  await evaluate(`document.querySelector('[data-tab="macros"]').click();openFeature('eisu');
    document.querySelector('#macro-fields .open-shortcut').click();`);
  check(await evaluate(`const key=document.querySelector('#shortcut-keys [data-key="145"]');
    const presetSelected=key.textContent==='英数' && key.getAttribute('aria-pressed')==='true' &&
      document.getElementById('shortcut-selection').textContent==='英数';
    key.click();
    const cleared=document.getElementById('shortcut-test').disabled;
    key.click();
    presetSelected && cleared && document.getElementById('shortcut-selection').textContent==='英数'`),
    'a custom Eisu function matches the standalone key in the picker, which can be selected and cleared');
  await evaluate(`document.getElementById('shortcut-test').click();`);
  await wait('!testPending && document.getElementById("shortcut-feedback").textContent.includes("送信を開始")');
  check(JSON.stringify(testedMacros.at(-1))===JSON.stringify([{type:'chord',key:145,modifiers:0}]),
    'the Eisu test sends LANG2 as a single keyboard key');
  await evaluate(`document.getElementById('shortcut-cancel').click();document.getElementById('discard-macro').click();`);
  await evaluate(`document.querySelector('[data-tab="macros"]').click();openFeature('volume_up');`);
  check(await evaluate(`macroDraft.steps[0].usage===233 && document.getElementById('delete-macro').hidden &&
    document.querySelector('#macro-fields .step select').selectedOptions[0].textContent==='メディアキー'`),
    'the volume preset opens with its original media key and is protected from deletion');
  await evaluate(`fill('#macro-fields','機能名','音量調整');
    const volumeKey=document.querySelectorAll('#macro-fields .step select')[1];
    volumeKey.value='226';volumeKey.dispatchEvent(new Event('change'));
    document.getElementById('save-macro').click();`);
  await wait('!document.getElementById("macro-dialog").open && saved.functions[0].name==="音量調整"');
  check(state.functions[0].steps[0].usage===226 && state.buttons.find(button=>button.id==='plus').shortAction==='volume_up' &&
    await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow('plus');
      document.querySelector('#button-fields .button-actions select').selectedOptions[0].textContent==='音量調整' &&
      document.querySelector('#button-list [data-button-id="plus"] .muted:last-child').textContent==='短押し 音量調整' &&
      document.querySelector('#macro-list [data-macro-id="volume_up"] .muted').textContent==='消音' &&
      [...document.querySelectorAll('#button-fields .button-actions select')].slice(1).every(select=>select.disabled)`),
    'editing a preset updates both list summaries and keeps the physical button assignment');
  await evaluate(`document.getElementById('discard-button').click();document.querySelector('[data-tab="macros"]').click()`);
  await evaluate(`openFeature('maps');fill('#macro-fields','機能名','地図の変更');document.getElementById('save-macro').click();`);
  await wait('!document.getElementById("macro-dialog").open && saved.macros[0].name==="地図の変更"');
  await evaluate(`document.querySelector('[data-tab="macros"]').click();openFeature('siri');document.querySelector('#macro-fields .open-shortcut').click();`);
  check(await evaluate(`const keys=[...document.querySelectorAll('#shortcut-keys [data-key]')].map(button=>+button.dataset.key).sort((a,b)=>a-b);
    keys.length===113 && keys.slice(0,-1).every((key,index)=>key===index+4) && keys.at(-1)===145 &&
    document.querySelector('#shortcut-keys [data-key="57"]').textContent==='Caps Lock' &&
    document.querySelector('#shortcut-keys [data-key="74"]').textContent==='Home' &&
    document.querySelector('#shortcut-more [data-key="115"]').textContent==='F24'`),
    'the keyboard exposes each supported normal HID key exactly once');
  await evaluate(`document.querySelector('#shortcut-keys [data-key="57"]').click();document.getElementById('shortcut-test').click();`);
  await wait('!testPending && document.getElementById("shortcut-feedback").textContent.includes("送信を開始")');
  check(testedMacros.at(-1)[0].key===57,'Caps Lock sends its HID key');
  check(await evaluate(`{const caps=document.querySelector('#shortcut-keys [data-key="57"]');
    caps.click();
    caps.getAttribute('aria-pressed')==='false' && shortcutDraft.key===0 && shortcutDraft.modifiers===7 &&
      !document.getElementById('shortcut-apply').disabled;}`),
    'tapping a selected key again leaves the chosen modifiers active');
  check(await evaluate(`const home=document.querySelector('#shortcut-keys [data-key="74"]');
    home.click();
    const homeKey=shortcutDraft.key;
    home.click();
    homeKey===74 && shortcutDraft.key===0 &&
      !document.querySelector('#shortcut-keys [data-home], #shortcut-keys [data-usage]') &&
      !document.getElementById('shortcut-dialog').textContent.includes('Siri')`),
    'the picker shows the physical Home key without dedicated Home-screen and Siri actions');
  await evaluate(`document.getElementById('shortcut-more').open=true;
    document.querySelectorAll('#shortcut-dialog [data-modifier][aria-pressed="true"]').forEach(button=>button.click());`);
  check(await evaluate('document.getElementById("shortcut-test").disabled && document.querySelectorAll("[data-modifier]").length===8'),
    'all eight modifiers are available and a completely empty report cannot be tested');
  await evaluate(`document.querySelector('#shortcut-more [data-modifier="16"]').click();document.getElementById('shortcut-test').click();`);
  await wait('!testPending && document.getElementById("shortcut-feedback").textContent.includes("送信を開始")');
  check(testedMacros.at(-1)[0].key===0 && testedMacros.at(-1)[0].modifiers===16 &&
    await evaluate('document.getElementById("shortcut-selection").textContent==="右Control"'),
    'a right-side modifier can be sent by itself');
  await evaluate(`document.getElementById('shortcut-cancel').click();document.querySelector('#macro-fields .open-shortcut').click();
    document.querySelector('#shortcut-keys [data-key="11"]').click();
    document.querySelector('#shortcut-modifiers [data-modifier="8"]').click();`);
  check(await evaluate(`document.getElementById('shortcut-selection').textContent==='Control＋Option＋Shift＋Command＋H' &&
    macroDraft.steps[0].key===32`),'the visual keyboard selects a chord without editing the function yet');
  await evaluate(`document.getElementById('shortcut-test').click();`);
  await wait('document.getElementById("shortcut-feedback").textContent.includes("送信を開始")');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'H',code:'KeyH',modifiers:15});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'H',code:'KeyH',modifiers:15});
  check(JSON.stringify(testedMacros.at(-1))===JSON.stringify([{type:'chord',key:11,modifiers:15}]) &&
    await evaluate('document.getElementById("shortcut-received").textContent==="このページで受信: Control＋Option＋Shift＋Command＋H"'),
    'the selected chord is sent without saving and the page reports actual keyboard events separately');
  await evaluate(`document.getElementById('shortcut-delay').click();`);
  await wait('document.getElementById("shortcut-feedback").textContent.includes("5秒後に送信します")');
  check(testedMacros.at(-1)[0].ms===5000 && testedMacros.at(-1)[1].key===11,
    'delayed testing requests a device-side wait followed by the selected chord');
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  check(await evaluate('document.getElementById("shortcut-dialog").scrollWidth <= document.getElementById("shortcut-dialog").clientWidth'),
    'the shortcut keyboard fits a 390 pixel viewport');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'shortcut-keyboard.png'),Buffer.from(shot.data,'base64'));
  await call('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});
  await evaluate(`document.getElementById('shortcut-cancel').click();`);
  check(state.macros[2].steps[0].key===32 && await evaluate('document.getElementById("macro-dialog").open && macroDraft.steps[0].key===32'),
    'closing the nested keyboard returns to the function editor without taking the key');
  await evaluate(`document.querySelector('#macro-fields .open-shortcut').click();document.querySelector('#shortcut-keys [data-key="11"]').click();
    document.getElementById('shortcut-apply').click();document.querySelector('#macro-fields .test-macro').click();`);
  await wait('!testPending && document.getElementById("macro-feedback").textContent.includes("テストを開始")');
  check(testedMacros.at(-1)[0].key===11 && state.macros[2].steps[0].key===32 &&
    await evaluate('macroDraft.steps[0].key===11 && config.macros[2].steps[0].key===32 && document.querySelector("#macro-fields .shortcut-value").textContent.endsWith("H")'),
    'the function test sends the modal draft while the stored function remains intact');
  await evaluate(`const operation=document.querySelector('#macro-fields .step select');
    operation.value='media';operation.dispatchEvent(new Event('change'));`);
  check(await evaluate(`const selects=document.querySelectorAll('#macro-fields .step select');
    selects[0].selectedOptions[0].textContent==='メディアキー' &&
    [...selects[1].options].map(option=>+option.value).join(',')==='233,234,226,205,181,182,183'`),
    'the media picker contains audio and playback keys only');
  await evaluate(`{const operation=document.querySelector('#macro-fields .step select');
    operation.value='chord';operation.dispatchEvent(new Event('change'));}`);
  await evaluate(`document.querySelector('#macro-fields .open-shortcut').click();`);
  check(await evaluate(`const globe=document.querySelector('#shortcut-modifiers [data-globe]');
    globe.click();
    const withGlobe=globe.getAttribute('aria-pressed')==='true' && shortcutDraft.key===30;
    const shift=document.querySelector('#shortcut-modifiers [data-modifier="2"]');
    shift.click();
    const withShift=shortcutDraft.globe && shortcutDraft.modifiers===2;
    shift.click();
    globe.click();
    withGlobe && withShift && globe.getAttribute('aria-pressed')==='false' && shortcutDraft.key===30`),
    'Globe can be combined with a regular key and other modifiers');
  await evaluate(`document.querySelector('#shortcut-modifiers [data-globe]').click();
    document.querySelector('#shortcut-keys [data-key="22"]').click();
    document.getElementById('shortcut-test').click();`);
  await wait('!testPending && document.getElementById("shortcut-feedback").textContent.includes("送信を開始")');
  assert.deepEqual(testedMacros.at(-1), [{type:'chord',key:22,modifiers:0,globe:true}]);
  await evaluate(`document.getElementById('shortcut-apply').click();`);
  check(await evaluate(`macroDraft.steps[0].globe && macroDraft.steps[0].key===22 &&
      document.querySelector('#macro-fields .shortcut-value').textContent==='地球儀＋S'`),
    'the keyboard picker tests and applies Globe plus S as one chord');
  await evaluate(`document.getElementById('discard-macro').click();document.getElementById('add-macro').click();`);
  check(await evaluate(`document.getElementById("macro-dialog").open && config.macros.length===6 &&
    document.querySelectorAll("#macro-list button").length===11`),'adding a function opens a draft without putting it in the list');
  await call('Emulation.setDeviceMetricsOverride',{width:820,height:1180,deviceScaleFactor:1,mobile:true});
  check(await evaluate(`for (let i=0;i<16;i++) {
      [...document.querySelectorAll('#macro-fields button')].find(button=>button.textContent==='ステップ追加').click();
    }
    const editor=document.getElementById('macro-scroll'), toolbar=document.querySelector('#macro-dialog .editor-header');
    editor.scrollHeight>editor.clientHeight && toolbar.getBoundingClientRect().bottom<=editor.getBoundingClientRect().top &&
      toolbar.getBoundingClientRect().top>=0`),
    'a long editor scrolls internally and keeps its save and discard buttons visible on a tablet');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'function-editor.png'),Buffer.from(shot.data,'base64'));
  await call('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});
  await evaluate(`document.getElementById('discard-macro').click();`);
  check(state.macros.length===6 && await evaluate('!document.getElementById("macro-dialog").open && config.macros.length===6'),
    'discarding a new function adds nothing');
  await evaluate(`document.getElementById('add-macro').click();fill('#macro-fields','機能名','');document.getElementById('save-macro').click();`);
  await wait('document.getElementById("macro-feedback").classList.contains("error")');
  check(state.macros.length===6 && await evaluate('document.getElementById("macro-dialog").open && macroDraft.name===""'),
    'a rejected save leaves the editor open and retains the input');
  await evaluate(`fill('#macro-fields','機能名','地球儀テスト');
    {const operation=document.querySelector('#macro-fields .step select');
    operation.value='chord';operation.dispatchEvent(new Event('change'));}
    document.querySelector('#macro-fields .open-shortcut').click();
    document.querySelector('#shortcut-modifiers [data-globe]').click();
    document.querySelector('#shortcut-keys [data-key="30"]').click();
    document.getElementById('shortcut-apply').click();
    macroDraft.steps.push({type:'wait',ms:750},{type:'text',text:'sample'},{type:'media',usage:226});
    document.getElementById('save-macro').click()`);
  await wait('!document.getElementById("macro-dialog").open && saved.macros.length===7');
  check(state.macros.at(-1).name==='地球儀テスト' && state.macros.at(-1).steps[0].globe && state.macros.at(-1).steps[0].key===0 &&
    await evaluate(`{
      const row=document.querySelector('#macro-list li:last-child');
      row.querySelector('strong').textContent==='地球儀テスト' &&
      row.querySelector('.muted').textContent==='地球儀 → 待機 750 ms → 文字列（6文字） → ほか1ステップ';
    }`),'saving adds a card that summarizes the first three steps and counts the rest');
  await evaluate(`openFeature('volume_up');document.getElementById('duplicate-macro').click();`);
  check(state.macros.length===7 && await evaluate(`document.getElementById('macro-dialog').open && macroGroup==='macros' &&
    macroDraft.id!=='volume_up' && macroDraft.name==='音量調整（コピー）' && macroDraft.steps[0].usage===226 &&
    document.getElementById('duplicate-macro').hidden`),
    'duplicating a preset opens an independent custom draft with the original steps');
  await evaluate(`document.getElementById('discard-macro').click();`);
  check(state.macros.length===7 && await evaluate(`!document.getElementById('macro-dialog').open &&
    !document.querySelector('#macro-list li:last-child').textContent.includes('コピー') &&
    document.activeElement.dataset.macroId==='volume_up'`),
    'discarding the duplicate adds nothing and returns focus to the source');
  const originalFunction = cloneJSON(state.macros.at(-1));
  const originalButtons = cloneJSON(state.buttons);
  await evaluate(`openFeature(config.macros.at(-1).id);document.getElementById('duplicate-macro').click();
    fill('#macro-fields','HIDキー番号（10進数）',22);document.getElementById('save-macro').click();`);
  await wait('!document.getElementById("macro-dialog").open && saved.macros.length===8');
  const copy = state.macros.at(-1);
  assert.deepEqual(state.macros.at(-2),originalFunction);
  assert.deepEqual(state.buttons,originalButtons);
  check(copy.id!==originalFunction.id && copy.name==='地球儀テスト（コピー）' &&
    copy.steps[0].key===22 && copy.steps[0].globe &&
    await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow('mode');
      !!document.querySelector('#button-fields option[value="macro:${copy.id}"]')`),
    'saving a duplicate makes it assignable and preserves the source and existing assignments');
  await evaluate(`document.getElementById('discard-button').click();document.querySelector('[data-tab="macros"]').click()`);
  await evaluate(`openFeature(config.macros.at(-1).id);
    document.getElementById('delete-macro').click();document.getElementById('save-macro').click();`);
  await wait('!document.getElementById("macro-dialog").open && saved.macros.length===7');
  const customAction='macro:'+state.macros.at(-1).id;
  await dragAssignment('macro-list','volume_up',customAction);
  await wait('saved.functionOrder.endsWith(",volume_up") && !saving');
  check(state.functionOrder.endsWith(customAction+',volume_up') &&
    await evaluate('document.querySelector("#macro-list li:last-child").dataset.orderId==="volume_up" && !document.getElementById("macro-dialog").open'),
    'a mouse drag moves a preset past a custom function, saves the order and leaves the editor closed');
  rejectNextOrderSave=true;
  await dragAssignment('macro-list','volume_up','volume_down');
  await wait('document.getElementById("message").textContent.includes("並び順を保存できませんでした")');
  check(state.functionOrder.endsWith(',volume_up') &&
    await evaluate('document.querySelector("#macro-list li:last-child").dataset.orderId==="volume_up" && !dirty'),
    'a failed order save restores the previous arrangement');
  const calibratedButtons=cloneJSON(state.buttons), configuredSsid=state.ssid;
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();`);
  await dragAssignment('button-list','power:off','phone_on');
  await wait('saved.buttonOrder.startsWith("call,power:off,phone_on,") && !saving');
  check(state.buttonOrder.startsWith('call,power:off,phone_on,') &&
    await evaluate('document.querySelector("#button-list li:nth-child(2)").dataset.orderId==="power:off" && !document.getElementById("button-dialog").open'),
    'a mouse drag can reorder the fixed power buttons without opening the editor');
  assert.deepEqual(state.buttons,calibratedButtons);
  await evaluate(`chooseSetting('backup');document.getElementById('reset-functions').click();`);
  await wait('!saving && saved.functions[0].name==="音量＋（連続）"');
  assert.deepEqual(state.buttons,calibratedButtons);
  check(state.functions.length===5 && state.functions[0].steps[0].usage===233 && state.macros[0].name==='地図の変更' &&
    state.macros.at(-1).name==='地球儀テスト' && state.outputEnabled && state.ssid===configuredSsid,
    'the settings reset restores all preset steps and names while preserving custom functions and device settings');
  await evaluate(`document.getElementById('close-settings').click();`);
  const powerOffMacro='macro:'+state.macros.at(-1).id;
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow('power:off');
    selectPowerAction(${JSON.stringify(powerOffMacro)});document.getElementById('save-button').click();`);
  await wait(`!document.getElementById('button-dialog').open && saved.powerActions.off===${JSON.stringify(powerOffMacro)}`);
  await evaluate(`document.querySelector('[data-tab="macros"]').click();`);
  check(await evaluate(`openFeature(config.macros.at(-1).id);document.querySelector('#macro-fields .open-shortcut').click();
    document.querySelector('#shortcut-modifiers [data-globe]').getAttribute('aria-pressed')==='true' &&
    !document.querySelector('#shortcut-keys [data-key][aria-pressed="true"]')`),
    'reopening a saved Globe-only chord retains its selection');
  await evaluate(`document.getElementById('shortcut-cancel').click();document.getElementById('delete-macro').click();`);
  check(state.macros.length===7 && await evaluate('document.getElementById("macro-dialog").open && document.getElementById("macro-feedback").textContent.includes("保存すると")'),
    'deletion stays in the editor until the user saves');
  await evaluate(`document.getElementById('discard-macro').click();openFeature(config.macros.at(-1).id);
    document.getElementById('delete-macro').click();document.getElementById('save-macro').click();`);
  await wait('!document.getElementById("macro-dialog").open && saved.macros.length===6');
  check(state.macros.length===6 && state.powerActions.off==='none' && state.powerActions.on==='next',
    'deleting an assigned function clears only its power assignment');
  await evaluate(`chooseSetting('backup');`);
  check(await evaluate(`!document.getElementById('settings-dialog').textContent.includes('パスコード')`),
    'device settings omit retired passcode controls');
  check(await evaluate(`api('backup').then(data=>!('passcode' in data)&&!('wifiPassword' in data)&&!('adminPassword' in data))`),'backup contains no secret fields');
  const imported=fixture();imported.name='復元テスト';imported.ssid='other-network';imported.outputEnabled=true;
  imported.version=1;
  delete imported.powerActions;imported.acc.enabled=true;
  imported.buttons.find(button=>button.id==='mode').shortAction='home';
  const importFile=join(profile,'restore.json');await writeFile(importFile,JSON.stringify(imported));
  const doc=await call('DOM.getDocument');const input=await call('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#restore-file'});
  await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[importFile]});
  await wait('config.name==="復元テスト"');
  check(await evaluate(`dirty && config.version===saved.version && config.outputEnabled===false && config.ssid===saved.ssid &&
    config.buttons.find(button=>button.id==='mode').shortAction==='none' && config.powerActions.off==='power_lock' &&
    document.getElementById('backup-summary').textContent.includes('適用待ち')`),
    'restore migrates a legacy backup, clears retired defaults, disables output and preserves network');
  await evaluate(`document.getElementById('close-settings').click();document.querySelector('[data-tab="macros"]').click();openFeature('maps');
    fill('#macro-fields','機能名','復元後の機能');document.getElementById('save-macro').click();
    document.querySelector('[data-tab="settings"]').click();`);
  check(state.macros[0].name!=='復元後の機能' && await evaluate('config.macros[0].name==="復元後の機能" && previewingConfig && !document.getElementById("macro-dialog").open'),
    'saving a function during restore updates the import draft without applying it to the device');
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();openButtonRow('mode');
    fill('#button-fields','ボタン名','復元後のボタン');document.getElementById('save-button').click();`);
  await wait('!document.getElementById("button-dialog").open');
  check(state.buttons.find(button=>button.id==='mode').name!=='復元後のボタン' &&
    await evaluate(`document.querySelector('#button-list [data-button-id="mode"] strong').textContent==='復元後のボタン' && previewingConfig`),
    'saving a button during restore updates the list and the import draft only');
  await evaluate(`chooseSetting('backup');`);
  const invalid=cloneJSON(imported);invalid.channels=[null,null];await writeFile(importFile,JSON.stringify(invalid));
  await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[importFile]});
  await wait('document.getElementById("message").textContent.includes("不正")');
  check(await evaluate('config.name==="復元テスト" && config.channels[0]!==null'),'malformed import leaves the current draft intact');
  await evaluate(`document.getElementById('cancel-preview').click();document.getElementById('close-settings').click();document.querySelector('[data-tab="buttons"]').click();
    document.getElementById('message').hidden=true;`);
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await new Promise(r=>setTimeout(r,300));
  await call('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
  await evaluate('window.scrollTo(0,0)');
  await touchAssignment('button-list','phone_on','call');
  await wait('saved.buttonOrder.startsWith("phone_on,call,power:off,") && !saving');
  check(state.buttonOrder.startsWith('phone_on,call,power:off,') && await evaluate('!document.getElementById("button-dialog").open'),
    'a mobile long press drag reorders buttons and saves the new order');
  await touchAssignment('button-list','phone_on');
  await wait('document.getElementById("button-dialog").open');
  check(await evaluate('buttonDraft.id==="phone_on"'),'a short tap still opens button details');
  await evaluate(`document.getElementById('discard-button').click();document.querySelector('[data-tab="macros"]').click();window.scrollTo(0,0);`);
  await touchAssignment('macro-list','volume_down','next');
  await wait('saved.functionOrder.startsWith("play_pause,next,volume_down,") && !saving');
  check(state.functionOrder.startsWith('play_pause,next,volume_down,') && await evaluate('!document.getElementById("macro-dialog").open'),
    'a mobile long press drag reorders functions without opening the editor');
  await call('Emulation.setTouchEmulationEnabled',{enabled:false});
  await evaluate(`document.querySelector('[data-tab="buttons"]').click();window.scrollTo(0,0);`);
  check(await evaluate('document.documentElement.scrollWidth <= innerWidth'),'mobile viewport has no horizontal page overflow');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'mobile.png'),Buffer.from(shot.data,'base64'));
  await evaluate(`openButtonRow('mode');`);
  check(await evaluate(`{
    const dialog=document.getElementById('button-dialog'), scroll=document.getElementById('button-scroll');
    const save=document.getElementById('save-button').getBoundingClientRect();
    dialog.getBoundingClientRect().width<=innerWidth && scroll.scrollWidth<=scroll.clientWidth && save.top>=0 && save.bottom<=innerHeight;
  }`),'button details fit the mobile screen and keep saving accessible');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'button-editor.png'),Buffer.from(shot.data,'base64'));
  await evaluate(`document.getElementById('discard-button').click();`);
  await evaluate(`chooseSetting('live');document.getElementById('power-settings').open=true;
    document.getElementById('save-acc').scrollIntoView({block:'end'});`);
  check(await evaluate(`{
    const fields=document.getElementById('acc-fields');
    const save=document.getElementById('save-acc').getBoundingClientRect();
    const scroller=document.getElementById('settings-panels');
    const close=document.getElementById('close-settings').getBoundingClientRect();
    document.documentElement.scrollWidth<=innerWidth && fields.scrollWidth<=fields.clientWidth &&
      scroller.scrollTop>0 && save.top>=scroller.getBoundingClientRect().top && save.bottom<=innerHeight && close.top>=0;
  }`),'the settings modal scrolls to GPIO34 controls on mobile and keeps the close button visible');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'power-settings.png'),Buffer.from(shot.data,'base64'));
  fixtureCsrf='next-boot-csrf';
  await call('Network.clearBrowserCookies');await call('Page.reload');
  await wait('typeof csrf !== "undefined" && csrf==="next-boot-csrf" && !document.getElementById("workspace").hidden && currentStatus !== undefined');
  check(await evaluate('csrf==="next-boot-csrf" && !document.getElementById("login-form")'),'fresh browser retrieves a new device token without a password or session cookie');
  check(state.functionOrder.endsWith(',volume_up') &&
    await evaluate(`!document.querySelector('#macro-list [data-order-id="'+${JSON.stringify(customAction)}+'"]')`) &&
    await evaluate(`document.querySelector('#macro-list li:last-child').dataset.orderId==='volume_up' &&
      document.querySelector('#button-list li:first-child').dataset.orderId==='phone_on'`),
    'a reload restores both saved arrangements and omits deleted functions');
  check(await evaluate(`fetch('/api/stop',{method:'POST'}).then(r=>r.status===403)`),'local access still rejects writes without CSRF');
  await evaluate(`chooseSetting('general');globalThis.editingInput=document.querySelector('#general-fields input[type=text]');editingInput.focus();editingInput.value='端末で入力中';editingInput.dispatchEvent(new Event('input',{bubbles:true}));`);
  await new Promise(r=>setTimeout(r,650));
  check(await evaluate('document.activeElement===editingInput && editingInput.value==="端末で入力中"'),'telemetry polling preserves text field focus and draft input');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  check(await evaluate(`!document.getElementById('settings-dialog').open && document.activeElement.dataset.setting==='general' &&
    document.getElementById('general-summary').textContent===saved.name+' · キー送信 ON · 未保存'`),
    'Escape returns to the settings list and marks the draft without showing it as saved');
  await evaluate(`chooseSetting('general');`);
  check(await evaluate(`editingInput.value==='端末で入力中'`),'reopening a settings item preserves its input');
  await evaluate(`document.getElementById('save-general').click()`);await wait('!dirty');
  check(state.name==='端末で入力中' && await evaluate(`document.getElementById('general-summary').textContent==='端末で入力中 · キー送信 ON'`),
    'local network can save configuration without Web login and the summary updates immediately');
  await evaluate(`chooseSetting('wifi');`);
  check(wifiScanRequests.length===0 && await evaluate(`document.getElementById('wifi-ssid').matches('input') &&
    document.getElementById('choose-wifi-ssid').textContent==='SSIDを選ぶ' &&
    !document.querySelector('#wifi-form button[id="wifi-scan"]')`), 'the Wi-Fi form has manual entry and a chooser without a separate scan button');
  const beforePickerSaves=savedWifiRequests.length;
  wifiScanDropAck=true;wifiScanStallResult=true;
  await evaluate(`fill('#wifi-form','SSID','Manual draft');fill('#wifi-form','Wi-Fiパスワード','draft-pass-123');
    document.getElementById('choose-wifi-ssid').click();`);
  check(await evaluate(`document.getElementById('wifi-picker-dialog').open &&
    document.getElementById('wifi-picker-status').textContent.includes('検索しています')`), 'opening the SSID chooser starts scanning immediately');
  await wait('document.getElementById("wifi-picker-status").textContent.includes("応答を待ちながら")');
  await wait('!document.getElementById("wifi-networks").hidden');
  check(wifiScanRuns===1 && wifiScanRequests.length>=2 && !!wifiScanRequests[0] && wifiScanRequests.every(id=>id===wifiScanRequests[0]) &&
    await evaluate(`document.getElementById('wifi-ssid').value==='Manual draft' && document.getElementById('wifi-password').value==='draft-pass-123' &&
    document.querySelectorAll('#wifi-networks button')[1].textContent.includes('車内 <Wi-Fi> & "SSID"')`),
    'scan recovery keeps the same search and preserves draft input until an SSID is selected');
  await evaluate(`document.querySelectorAll('#wifi-networks button')[1].click();`);
  await wait('!document.getElementById("wifi-picker-dialog").open && document.getElementById("settings-dialog").open && document.activeElement.id==="choose-wifi-ssid"');
  check(await evaluate(`document.getElementById('wifi-ssid').value==='車内 <Wi-Fi> & "SSID"' &&
    !document.getElementById('wifi-password').value && document.getElementById('wifi-open-network').checked`),
    'choosing an open network closes the dialog and fills the exact SSID');
  await evaluate(`document.getElementById('choose-wifi-ssid').click();`);
  await wait('!document.getElementById("wifi-networks").hidden');
  await evaluate(`document.querySelector('#wifi-networks button').click();`);
  check(wifiScanRuns===2 && savedWifiRequests.length===beforePickerSaves &&
    await evaluate(`document.getElementById('wifi-ssid').value==='TestHome24' && !document.getElementById('wifi-open-network').checked && wifiDirty`),
    'reopening the chooser starts a fresh scan and selecting a network leaves it unsaved');
  await evaluate(`
    document.getElementById('wifi-password').value='test-pass-123';document.getElementById('wifi-password').dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('wifi-password').focus();
  `);
  await new Promise(r=>setTimeout(r,650));
  check(await evaluate('document.getElementById("wifi-password").value==="test-pass-123" && document.activeElement.id==="wifi-password"'),'the Wi-Fi password stays populated and focused during polling');
  check(await evaluate('wifiDirty && document.getElementById("save-general").disabled'),'a Wi-Fi draft does not dirty the general settings');
  await evaluate(`document.getElementById('show-wifi-password').click();`);
  check(await evaluate('document.getElementById("wifi-password").type==="text"'),'the entered Wi-Fi password can be revealed');
  const beforeIndependentSave=savedWifiRequests.length;
  await evaluate(`chooseSetting('general');fill('#general-fields','設定名','接続設定中');document.getElementById('save-general').click()`);
  await wait('!dirty');
  check(state.name==='接続設定中' && savedWifiRequests.length===beforeIndependentSave && await evaluate('wifiDirty'),
    'saving device settings does not submit the Wi-Fi draft');
  await evaluate(`chooseSetting('wifi');document.getElementById('wifi-form').requestSubmit()`);await wait('!hasChanges() && currentStatus.wifiSavedSsid==="TestHome24"');
  check(state.ssid==='TestHome24'&&savedWifiRequests.length===beforeIndependentSave+1,'the Wi-Fi form saves and starts the connection');
  check(await evaluate('document.getElementById("wifi-password").value==="test-pass-123"'),'the Wi-Fi password remains populated after saving');
  check(await evaluate('document.getElementById("wifi-saved-state").textContent.includes("TestHome24") && document.getElementById("wifi-connection-state").textContent.includes("接続中")'),'Wi-Fi saved state is distinct from connection progress');
  wifiState='failed';wifiError='認証に失敗しました。パスワードを確認してください。';
  await wait('document.getElementById("wifi-connection-state").textContent.includes("認証に失敗")');
  check(await evaluate('document.getElementById("wifi-saved-state").textContent.includes("保存済み") && document.getElementById("wifi-lan-access").hidden && document.getElementById("wifi-connection-state").classList.contains("error") && document.getElementById("wifi-status-wait").hidden'),'confirmed router failure is red and hides the LAN URL while keeping the saved setting');
  await evaluate(`document.getElementById('wifi-reconnect').click()`);await wait('currentStatus.wifiState==="connecting"');check(wifiAttempts===2,'saved Wi-Fi settings can be retried explicitly');
  wifiState='connected';wifiError='';await wait('!document.getElementById("wifi-lan-access").hidden');
  check(await evaluate('document.getElementById("wifi-lan-url").textContent==="http://192.168.0.45/" && document.getElementById("wifi-lan-detail").textContent.includes("TestHome24")'),'successful connection displays the router-side PC URL and network name');
  statusDelayMs=1800;
  await wait('document.getElementById("live-connection").textContent==="測定値の受信に時間がかかりました"');
  check(await evaluate(`document.getElementById('connection').textContent==='BLE 操作可能' &&
    document.getElementById('wifi-status-wait').hidden && !hasFreshReading()`),
    'a slow status response updates BLE state without allowing late measurements to be captured');
  statusDelayMs=0;
  await wait('hasFreshReading() && document.getElementById("live-connection").hidden');
  failStatus=true;
  await wait('!document.getElementById("wifi-status-wait").hidden');
  check(await evaluate(`document.getElementById('wifi-connection-state').textContent.includes('接続成功') &&
    document.getElementById('wifi-connection-state').classList.contains('stale') &&
    !document.getElementById('wifi-connection-state').classList.contains('error') &&
    document.getElementById('connection').textContent==='本体との通信待ち' &&
    document.getElementById('ble-state').textContent==='操作可能（前回）' &&
    document.getElementById('ble-keyboard').textContent==='使用可能' && document.getElementById('reconnect-ble').disabled`),
    'a failed browser request shows response pending and preserves the last confirmed router and Bluetooth states');
  failStatus=false;
  wifiDisconnectCount=1; wifiLastDisconnectReason=200;
  await wait('document.getElementById("wifi-status-wait").hidden && !document.getElementById("wifi-disconnects").hidden');
  check(await evaluate('document.getElementById("wifi-connection-state").classList.contains("good") && document.getElementById("wifi-disconnects").textContent.includes("理由コード 200")'),
    'successful status clears the waiting message and shows the device-reported router disconnect after recovery');
  await evaluate(`document.getElementById('wifi-panel').scrollIntoView()`);
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'wifi-connected.png'),Buffer.from(shot.data,'base64'));
  await call('Page.reload');await wait('!document.getElementById("workspace").hidden && currentStatus?.wifiSavedSsid==="TestHome24" && document.getElementById("wifi-password").value===""');
  check(await evaluate('document.getElementById("wifi-password").placeholder.includes("登録済み")'),'reload shows the Wi-Fi credential as registered without reading it back');
  await evaluate(`chooseSetting('wifi');document.getElementById('wifi-ssid').value='DifferentNetwork';document.getElementById('wifi-ssid').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('wifi-form').requestSubmit();`);
  await wait('document.getElementById("wifi-feedback").textContent.includes("新しいWi-Fi")');
  check(await evaluate('document.getElementById("wifi-ssid").value==="DifferentNetwork" && wifiDirty'),'failed Wi-Fi save retains the draft and displays a persistent error');
  await evaluate(`document.getElementById('wifi-ssid').value='TestHome24';document.getElementById('wifi-ssid').dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('wifi-form').requestSubmit();`);await wait('!wifiDirty');
  check(!Object.hasOwn(savedWifiRequests.at(-1),'password')&&wifiProfiles[0].passwordSet,'empty password for the saved SSID preserves the stored credential');
  rejectNextWifiSave=true;
  await evaluate(`fill('#wifi-form','Wi-Fiパスワード','updated-pass-123');document.getElementById('wifi-form').requestSubmit();`);
  await wait('document.getElementById("wifi-feedback").textContent.includes("保存できませんでした")');
  check(await evaluate('document.getElementById("wifi-password").value==="updated-pass-123" && wifiDirty'),'Wi-Fi storage failure retains the entered value and unsaved state');
  fixtureCsrf='restarted-token';const priorWifiSaves=savedWifiRequests.length;
  await evaluate(`document.getElementById('wifi-form').requestSubmit()`);await wait('!wifiDirty');
  check(savedWifiRequests.length===priorWifiSaves+1&&await evaluate('csrf==="restarted-token" && document.getElementById("wifi-password").value==="updated-pass-123"'),'device token refresh retries a rejected save once without losing input');
  await evaluate(`document.getElementById('wifi-add').click();fill('#wifi-form','SSID','CarHotspot');
    document.getElementById('wifi-open-network').click();document.getElementById('wifi-form').requestSubmit();`);
  await wait('document.querySelectorAll("#wifi-saved-profiles li").length===2 && !wifiSaving');
  check(wifiProfiles.map(profile=>profile.ssid).join(',')==='TestHome24,CarHotspot' &&
    savedWifiRequests.at(-1).password==='' && wifiProfiles[0].passwordSet && !wifiProfiles[1].passwordSet,
    'adding an open network preserves the original SSID, credential and priority');
  wifiState='connected';wifiConnectedSsid='CarHotspot';
  await wait('document.getElementById("wifi-connection-state").textContent==="接続成功：CarHotspot"');
  check(await evaluate(`document.getElementById('wifi-lan-detail').textContent.includes('CarHotspot') &&
    document.getElementById('wifi-summary').textContent==='CarHotspot ほか1件 · 接続済み' &&
    !JSON.stringify(currentStatus.wifiProfiles).includes('updated-pass-123')`),
    'fallback shows the actual connected SSID without exposing credentials');
  await evaluate(`document.querySelector('[aria-label="CarHotspotを編集"]').click();`);
  check(await evaluate(`document.getElementById('wifi-ssid').value==='CarHotspot' &&
    document.getElementById('wifi-open-network').checked && !document.getElementById('wifi-password').value`),
    'editing a saved profile shows its own password status');
  await evaluate(`document.querySelector('[aria-label="CarHotspotを削除"]').click();`);
  await wait('document.querySelectorAll("#wifi-saved-profiles li").length===1 && !wifiSaving');
  check(wifiProfiles[0].ssid==='TestHome24' && await evaluate('document.getElementById("wifi-ssid").value==="TestHome24"'),
    'deleting one SSID keeps the other and moves the editor to it');
  wifiConnectedSsid='';
  const beforeDesktopFocus=inputModeRequests.length;
  await evaluate(`document.getElementById('wifi-password').focus();document.getElementById('wifi-ssid').focus()`);
  check(inputModeRequests.length===beforeDesktopFocus,'desktop password focus does not pause key output');
  await call('Page.addScriptToEvaluateOnNewDocument',{source:`
    Object.defineProperty(navigator,'platform',{value:'MacIntel'});
    Object.defineProperty(navigator,'maxTouchPoints',{value:5});
  `});
  await call('Page.reload');
  await wait('typeof isTouchEditor !== "undefined" && isTouchEditor && typeof currentStatus !== "undefined" && currentStatus.bleConnected');
  check(await evaluate('!document.querySelector("#input-mode, [data-input-mode]")'),'the input mode buttons are removed');
  delayInputMode=true;delayInputResume=true;
  const beforeTouchTest=testedActions.length, beforeTouchPause=inputModeRequests.length;
  await evaluate(`const volumeId=config.buttons.find(button=>button.shortAction==='volume_up').id;
    openButtonRow(volumeId);
    document.getElementById('button-name-input').focus();
    document.querySelector('#button-fields button[aria-label="短押しをテスト"]').click();`);
  await wait('!inputModeRequest && !testPending');
  check(await evaluate('!activeInputField() && document.getElementById("button-feedback").textContent.includes("テストを開始")') &&
    pausedTestRequests===0 && testedActions.slice(beforeTouchTest).join(',')==='volume_up' &&
    inputModeRequests.slice(beforeTouchPause).map(request=>request.enabled).join(',')==='true,false',
    'one touchscreen test click closes a focused field and waits for its in-flight pause and resume');
  delayInputMode=false;delayInputResume=false;
  await evaluate(`document.getElementById('discard-button').click();`);
  await evaluate(`chooseSetting('wifi');document.getElementById('wifi-password').focus()`);
  await wait('currentStatus.inputModePaused && !inputModeRequest');
  check(await evaluate(`document.activeElement.id==='wifi-password' && currentStatus.bleReady &&
    currentStatus.bleConnected && !currentStatus.bleSuspended && document.getElementById('input-mode-help').textContent.includes('キー送信')`),
    'touchscreen password focus pauses key output while the Bluetooth link and field stay active');
  await wait('!document.getElementById("field-keyboard").hidden');
  await evaluate(`Object.defineProperty(visualViewport,'height',{value:document.documentElement.clientHeight-250,configurable:true});
    visualViewport.dispatchEvent(new Event('resize'));`);
  check(await evaluate(`document.getElementById('field-keyboard').hidden && document.activeElement.id==='wifi-password' &&
    currentStatus.inputModePaused && currentStatus.bleReady`), 'opening the system keyboard keeps Bluetooth ready and hides the fallback keyboard');
  await evaluate(`delete visualViewport.height;visualViewport.dispatchEvent(new Event('resize'));`);
  await evaluate(`globalThis.pressPageKey=(label)=>[...document.querySelectorAll('#field-keyboard button')].find(button=>button.textContent===label).click();
    pressPageKey('ABC');pressPageKey('A');pressPageKey('abc');pressPageKey('b');pressPageKey('1');
    pressPageKey('記号');pressPageKey('!');pressPageKey('空白');pressPageKey('削除');`);
  check(await evaluate('document.activeElement.id==="wifi-password" && document.getElementById("wifi-password").value==="Ab1!" && wifiDirty'),
    'the page keyboard enters a password with case, numbers, symbols and deletion');
  const beforeSwitch=inputModeRequests.length;
  await evaluate(`document.getElementById('wifi-ssid').focus()`);
  await new Promise(resolve=>setTimeout(resolve,350));
  check(inputModeRequests.slice(beforeSwitch).every(request=>request.enabled) &&
    await evaluate('document.activeElement.id==="wifi-ssid" && currentStatus.inputModePaused && currentStatus.bleConnected'),
    'moving between fields keeps key output paused with Bluetooth connected');
  await wait('!document.getElementById("field-keyboard").hidden');
  await evaluate(`document.getElementById('wifi-ssid').select();pressPageKey('0');pressPageKey('2');pressPageKey('4');pressPageKey('6');`);
  check(await evaluate('document.getElementById("wifi-ssid").value==="0246" && document.getElementById("wifi-password").value==="Ab1!" && wifiDirty'),
    'the page keyboard follows focus and enters digits in the SSID field');
  await evaluate(`pressPageKey('完了')`);
  await wait('!currentStatus.inputModePaused && !inputModeRequest');
  check(await evaluate('currentStatus.bleReady && document.getElementById("input-mode-help").hidden && document.getElementById("field-keyboard").hidden'),'finishing input closes the keypad and resumes key output');
  delayInputMode=true;
  const beforeQuickBlur=inputModeRequests.length;
  await evaluate(`document.getElementById('wifi-ssid').focus();document.getElementById('wifi-ssid').blur()`);
  await wait('!inputModeDesired && !inputModeRequest');
  check(inputModeRequests.slice(beforeQuickBlur).map(request=>request.enabled).join(',')==='true,false',
    'a blur during a pending pause still sends a resume');
  delayInputMode=false;
  await evaluate(`document.getElementById('wifi-ssid').focus()`);
  await wait('currentStatus.inputModePaused && !inputModeRequest');
  await evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide'))`);
  await wait('!inputModeRequested && !inputModeRequest');
  check(!inputModePaused && inputModeRequests.at(-1).enabled===false,'leaving the page releases the pause');
  await evaluate(`document.activeElement.blur();window.dispatchEvent(new PageTransitionEvent('pageshow'));`);
  await evaluate(`document.getElementById('cancel-wifi').click();chooseSetting('ble');document.getElementById('ble-name-input').focus()`);
  await wait('currentStatus.inputModePaused && !document.getElementById("field-keyboard").hidden');
  await evaluate(`renderAll()`);
  await wait('!currentStatus.inputModePaused && !inputModeRequest');
  check(await evaluate('document.getElementById("field-keyboard").hidden && currentStatus.bleReady'),
    'replacing an edited field returns the fallback keyboard and resumes output without reconnecting');
  shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(output,'setup-direct.png'),Buffer.from(shot.data,'base64'));
  await evaluate(`chooseSetting('firmware');`);
  check(await evaluate(`document.getElementById('firmware-version').textContent==='1.0.1' &&
    document.getElementById('firmware-repository').textContent==='suzuking001/steering_sw' &&
    document.getElementById('firmware-check').disabled && !document.querySelector('#firmware-panel input')`),
    'firmware panel shows the installed version and the fixed repository');
  wifiState='connected';
  await wait('!document.getElementById("firmware-check").disabled');
  await evaluate(`document.getElementById('firmware-check').click()`);
  await wait('currentStatus.firmware.stage==="checking"');
  check(!firmware.tokenSet && firmwareRequests.join(',')==='firmware/check' && await evaluate('document.getElementById("firmware-install").hidden && document.getElementById("connection").textContent==="BLE 一時停止"'),
    'checking without a token shows the temporary Bluetooth pause and does not begin installation');
  Object.assign(firmware,{stage:'failed',message:'公開リリースが見つかりません。更新元が非公開の場合はGitHubの認証が必要です。'});
  await wait('document.getElementById("firmware-status").textContent.includes("公開リリースが見つかりません")');
  check(await evaluate('!document.getElementById("firmware-check").disabled && document.getElementById("firmware-install").hidden'),
    'an unavailable public release shows an error and leaves the check button enabled');
  await evaluate(`document.getElementById('firmware-check').click()`);
  await wait('currentStatus.firmware.stage==="checking"');
  Object.assign(firmware,{stage:'available',message:'',availableVersion:'1.0.2',size:1500000});
  await wait('!document.getElementById("firmware-install").hidden');
  await evaluate(`chooseSetting('general');fill('#general-fields','設定名','未保存の設定名');chooseSetting('firmware');document.getElementById('firmware-install').click()`);
  check(firmwareRequests.length===2 && await evaluate('document.getElementById("firmware-request-feedback").textContent.includes("未保存")'),
    'unsaved edits are protected from an update restart');
  await evaluate(`chooseSetting('general');document.getElementById('cancel-general').click();chooseSetting('firmware');document.getElementById('firmware-install').click()`);
  await wait('currentStatus.firmware.stage==="downloading"');
  firmware.received=750000;
  await wait('document.getElementById("firmware-progress").value===50');
  check(firmwareRequests.at(-1)==='1.0.2' && await evaluate('!document.getElementById("firmware-progress").hidden && document.getElementById("firmware-check").disabled'),
    'an explicit install targets the checked version and shows download progress');
  Object.assign(firmware,{stage:'idle',version:'1.0.2',availableVersion:'',received:0,size:0,bootChecking:true});
  await wait('document.getElementById("firmware-status").textContent.includes("起動を確認")');
  firmware.bootChecking=false;
  await wait('document.getElementById("firmware-status").textContent.includes("更新が完了")');
  check(await evaluate('document.getElementById("firmware-version").textContent==="1.0.2" && document.getElementById("firmware-summary").textContent==="1.0.2"'),
    'success is shown after the new version reports a healthy boot');
  check(errors.length===0,'no uncaught browser or fixture errors');
  console.log(`${checks} browser checks passed; screenshots: .pio/ui-tests/`);
}catch(error){console.error(error);if(errors.length)console.error(errors);process.exitCode=1;}
finally{if(ws)ws.close();if(chrome){chrome.kill('SIGTERM');await once(chrome,'exit').catch(()=>{});}server.closeAllConnections();server.close();await rm(profile,{recursive:true,force:true,maxRetries:5});}
function cloneJSON(value){return JSON.parse(JSON.stringify(value));}
