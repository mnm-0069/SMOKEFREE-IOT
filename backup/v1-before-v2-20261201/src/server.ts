import express from'express';import cors from'cors';import{createServer}from'node:http';import{WebSocketServer,WebSocket}from'ws';import{TelemetryEngine,parseTelemetry}from'./telemetry.js';import{HistoryStore}from'./history.js';import{connectSerial,isWristbandPort,listSerialPorts}from'./serial.js';import type{Weights}from'./types.js';
const app=express(),server=createServer(app),wss=new WebSocketServer({server});app.use(cors());app.use(express.json());const engines={demo:new TelemetryEngine(),live:new TelemetryEngine()};let mode:'demo'|'live'='demo',engine=engines.demo;const history=new HistoryStore();let port:any=null,serialError:string|null=null;const logs:{time:string;message:string;level:string}[]=[];let packets=0,currentRate=0;
function log(message:string,level='info'){logs.unshift({time:new Date().toISOString(),message,level});logs.splice(100);console.log(`[${level}] ${message}`);broadcast({type:'log',entry:logs[0]});}
function broadcast(value:unknown){const data=JSON.stringify(value);for(const client of wss.clients)if(client.readyState===WebSocket.OPEN)client.send(data);}
function sendTelemetry(t:unknown){packets++;broadcast(t);}
const rateTimer=setInterval(()=>{currentRate=packets;packets=0;},1000);const freshnessTimer=setInterval(()=>{if(engine.latest){engine.refreshConfidence();broadcast(engine.latest);}},1000);
app.get('/api/health',(_req,res)=>res.json({mode,connected:mode==='live'&&!!port?.isOpen,serialPort:port?.path??null,packetRate:currentRate,latest:engine.latest}));
app.post('/api/mode',async(req,res)=>{const next=req.body?.mode;if(next!=='demo'&&next!=='live')return res.status(400).json({error:'mode must be demo or live'});await setMode(next);res.json({mode,connected:!!port?.isOpen,serialError});});
app.get('/api/ports',async(_req,res)=>{try{res.json(await listSerialPorts());}catch(e){res.status(500).json({error:String(e)});}});
app.get('/api/history',(req,res)=>{const hours=Math.max(1,Math.min(720,Number(req.query.hours)||24));res.json(history.list(Date.now()-hours*3600000));});app.get('/api/logs',(_req,res)=>res.json(logs));
app.post('/api/weights',(req,res)=>{const w=req.body as Weights;if(!w||Object.values(w).some(v=>!Number.isFinite(v)||v<0)||Object.values(w).reduce((a,b)=>a+b,0)!==100)return res.status(400).json({error:'Weights must be non-negative and total exactly 100'});engines.demo.setWeights(w);engines.live.setWeights(w);engine=engines[mode];broadcast({type:'weights',weights:w,latest:engine.latest});res.json({weights:w,latest:engine.latest});});
app.post('/api/baseline/reset',(_req,res)=>{engine.resetBaseline();log('MQ-2 baseline calibration restarted');res.json({ok:true});});
async function setMode(next:'demo'|'live'){if(mode===next&&((next==='demo')||port?.isOpen))return;port?.close?.();port=null;mode=next;engine=engines[next];engine.latest=null;serialError=null;log(`Mode changed to ${next.toUpperCase()}`);if(next==='live'){try{port=await connectSerial(engine,history,sendTelemetry,(m,l)=>log(m,l));}catch(e){serialError=e instanceof Error?e.message:String(e);log(`Serial connection failed: ${serialError}`,'error');}}broadcast({type:'status',mode,connected:!!port?.isOpen,serialError,latest:null});}
const serialRetry=setInterval(async()=>{if(mode==='live'&&port&&!port.isOpen)port=null;if(mode==='live'&&!port){try{const found=await listSerialPorts();if(found.some(isWristbandPort)){port=await connectSerial(engine,history,sendTelemetry,(m,l)=>log(m,l));broadcast({type:'status',mode,connected:!!port?.isOpen,serialError:null});}}catch(e){serialError=e instanceof Error?e.message:String(e);}}},5000);
const demoStartedAt=Date.now();
const demoTimer=setInterval(()=>{
 if(mode!=='demo')return;
 const t=(Date.now()-demoStartedAt)/1000,phase=t%5;
 const gesture=phase>.55&&phase<1.9?Math.sin(((phase-.55)/1.35)*Math.PI):0;
 const gasPulse=Math.sin(t*.16)>.15?180:0;
 const raw=parseTelemetry(JSON.stringify({
  timestamp:t,
  motion:{ax:.04+.08*Math.sin(t*2.1)+1.1*gesture,ay:.08+.05*Math.cos(t*1.6)+.65*gesture,az:1+.04*Math.sin(t*1.4)+.7*gesture,gx:8+20*Math.sin(t*.7)+180*gesture,gy:5+14*Math.cos(t*.6)+70*gesture,gz:3+10*Math.sin(t*.9)+35*gesture},
  heart:{ir:Math.round(22000+Math.sin(t*.2)*2500),bpm:Math.round(108+Math.sin(t*.35)*8)},
  smoke:{raw:Math.round(420+gasPulse+Math.sin(t*2)*5)},
  gps:{valid:true,latitude:30.706735+Math.sin(t*.02)*.0002,longitude:76.754538+Math.cos(t*.02)*.0002,altitude:323.9,satellites:6,hdop:2.54},
  buzzer:{state:false},sensorStatus:{mpu:true,max30102:true}
 }));
 const result=engine.process(raw,'demo');history.add(result);sendTelemetry(result);
},200);
wss.on('connection',socket=>{socket.send(JSON.stringify({type:'status',mode,connected:!!port?.isOpen,serialError}));if(engine.latest)socket.send(JSON.stringify(engine.latest));socket.on('message',async msg=>{try{const data=JSON.parse(msg.toString());if(data.type==='mode'&&(data.mode==='demo'||data.mode==='live'))await setMode(data.mode);if(data.type==='weights'){const w=data.weights as Weights;if(Object.values(w).reduce((a,b)=>a+b,0)===100&&Object.values(w).every(x=>Number.isFinite(x)&&x>=0)){engines.demo.setWeights(w);engines.live.setWeights(w);engine=engines[mode];broadcast({type:'weights',weights:w,latest:engine.latest});}}if(data.type==='baseline:reset')engine.resetBaseline();}catch(e){log(`WebSocket command error: ${String(e)}`,'error');}});});
const portNumber=Number(process.env.PORT||8787);server.listen(portNumber,'127.0.0.1',()=>log(`Wristband API and WebSocket listening on http://localhost:${portNumber}`));process.on('SIGINT',()=>{clearInterval(demoTimer);clearInterval(serialRetry);clearInterval(rateTimer);clearInterval(freshnessTimer);port?.close?.();server.close(()=>process.exit(0));});
