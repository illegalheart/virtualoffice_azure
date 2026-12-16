'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { WebSocketServer } = require('ws')
const { gzipSync } = require('node:zlib')
const { OFFICE_GATE_HASH, OFFICE_SETUP_HASH, WEBSITE_HOSTNAME, PORT=5186 } = process.env
const origin = WEBSITE_HOSTNAME ? 'https://' + WEBSITE_HOSTNAME : 'http://localhost:' + PORT
if(!/^[a-f0-9]{64}$/.test(OFFICE_GATE_HASH||'') || !/^[A-Za-z0-9_-]{43}$/.test(OFFICE_SETUP_HASH||''))
  throw Error('Set OFFICE_GATE_HASH (hex) and OFFICE_SETUP_HASH (base64url) before startup')
const folder = WEBSITE_HOSTNAME ? '/home/data/muse' : path.join(__dirname,'local-data')
fs.mkdirSync(folder,{recursive:true})
const db = new DatabaseSync(path.join(folder,'office.sqlite'))
db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE;')
const wss = new WebSocketServer({noServer:true, maxPayload:2048})
let office, ready, alarm, deadline
const ctx = {
  storage:{
    sql:{exec(query,...args){
      const rows=db.prepare(query).all(...args)
      return {toArray:()=>rows}
    }},
    transactionSync(fn){
      db.exec('BEGIN IMMEDIATE')
      try {const result=fn(); db.exec('COMMIT');return result}
      catch(e){db.exec('ROLLBACK');throw e}
    },
    async getAlarm(){return deadline},
    async setAlarm(t){
      clearTimeout(alarm)
      deadline=t
      alarm=setTimeout(()=>{deadline=null;ctx.waitUntil(office.alarm())},Math.max(0,t-Date.now()))
    }
  },
  blockConcurrencyWhile(fn){ready=fn()},
  waitUntil(p){p.catch(()=>console.error('Background task failed'))},
  getWebSockets(){return Array.from(wss.clients).filter(ws=>ws.readyState===1)},
  upgrade(uid,exp){return {attachment:{uid,exp}}}
}
const env={
  ...Object.fromEntries(Object.entries(process.env).filter(([k])=>k.startsWith('OAUTH_'))),
  OFFICE:{idFromName:name=>name,get:()=>office},
  IMAGES:{async get(key){
    if(!/^virtualoffice-([012]|shared-(cafeteria|rooftop|server))\.png$/.test(key))return null
    return fs.promises.readFile(path.join(__dirname,'images',key.slice(14).replace(/^(2|shared-\w+)\.png$/, '$1.svg')))
  }}
}
function request(req,body){
  const headers=new Headers(req.headers)
  const ip=WEBSITE_HOSTNAME && req.headers['x-forwarded-for']?.split(',').at(-1).trim()
  headers.set('cf-connecting-ip',(ip||req.socket.remoteAddress).replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/,'$1'))
  return new Request(origin+req.url,{method:req.method,headers,body})
}
async function start(){
  const {default:worker,Office}=await import('./office.mjs')
  office=new Office(ctx,env)
  await ready
  const server=http.createServer(async(req,res)=>{
    try {
      if(req.url==='/health'){res.writeHead(200,{'Cache-Control':'no-store'});return res.end('ok')}
      if(!['GET','POST','HEAD'].includes(req.method))return res.writeHead(405).end()
      let size=0,chunks=[]
      for await(const chunk of req){
        size+=chunk.length
        if(size>400000)return res.writeHead(413).end()
        chunks.push(chunk)
      }
      const result=await worker.fetch(request(req,req.method==='POST'?Buffer.concat(chunks):undefined),env)
      if(result.attachment)return res.writeHead(426).end()
      const headers=Object.fromEntries(result.headers)
      if(headers['set-cookie'])headers['set-cookie']=result.headers.getSetCookie()
      let data=Buffer.from(await result.arrayBuffer())
      if(headers['content-type']==='image/png'){
        headers['cache-control']='private, max-age=86400'
        if(data[0]===60)headers['content-type']='image/svg+xml'
      }
      if(['application/javascript','text/javascript','text/css'].includes(headers['content-type']?.split(';')[0])){
        headers.vary='Accept-Encoding'
        if(/\bgzip\b/.test(req.headers['accept-encoding']||'')){
          data=gzipSync(data);headers['content-encoding']='gzip'
        }
      }
      res.writeHead(result.status,headers).end(data)
    } catch(e){console.error('HTTP failure',e.code||e.name);res.writeHead(500).end()}
  })
  server.on('upgrade',async(req,socket,head)=>{
    socket.on('error',()=>socket.destroy())
    try{
      if(req.url!=='/ws'||req.headers.origin!==origin)return socket.destroy()
      const {attachment}=await worker.fetch(request(req),env)
      if(!attachment)return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      wss.handleUpgrade(req,socket,head,ws=>{
        ws.deserializeAttachment=()=>attachment
        ws.on('message',data=>office.webSocketMessage(ws,data.toString()))
        ws.on('close',()=>office.webSocketClose(ws))
        ws.on('error',()=>ws.terminate())
        office.seen.set(attachment.uid,Date.now())
        ctx.waitUntil(office.ensureAlarm())
        office.broadcast()
      })
    } catch{socket.destroy()}
  })
  server.listen(Number(PORT),WEBSITE_HOSTNAME?'0.0.0.0':'127.0.0.1',()=>console.log('Office listening'))
}
start().catch(e=>{console.error(e.message);process.exit(1)})
