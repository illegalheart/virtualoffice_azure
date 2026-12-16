const fs=require('node:fs'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const WS=require('ws')
const port=5186, origin='http://localhost:'+port
const random=()=>crypto.randomBytes(24).toString('hex')
const password=random(),code=random(),hash=s=>crypto.createHash('sha256').update(s)
const env={...process.env,PORT:String(port),WEBSITE_HOSTNAME:'',OFFICE_GATE_HASH:hash(password).digest('hex'),OFFICE_SETUP_HASH:hash(code).digest('base64url')}
let p,ws,cookie=''
async function launch(){
 p=spawn(process.execPath,['server.cjs'],{env,stdio:['ignore','pipe','inherit']})
 await Promise.race([once(p.stdout,'data'),once(p,'exit').then(()=>{throw Error('server exited')})])
}
async function api(op,params={}){
 const res=await fetch(origin+'/api',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({op,...params})})
 const body=await res.json()
 assert.equal(res.status,200,body.error)
 if(res.headers.has('set-cookie'))cookie+='; '+res.headers.get('set-cookie').split(';')[0]
 return body
}
async function run(){
 assert(!fs.existsSync('local-data/office.sqlite'),'Run in a clean test directory')
 await launch()
 assert.equal((await fetch(origin)).status,401)
 const gate=await fetch(origin+'/gate',{method:'POST',body:new URLSearchParams({password}),redirect:'manual'})
 assert.equal(gate.status,303)
 cookie=gate.headers.get('set-cookie').split(';')[0]
 for(const f of ['0','1','2','shared-server','shared-rooftop','shared-cafeteria']){
  const r=await fetch(origin+'/'+f+'.png',{headers:{Cookie:cookie}})
  assert.equal(r.status,200)
  assert((await r.arrayBuffer()).byteLength>1000)
 }
 assert.equal((await api('init')).first,true)
 await api('register',{name:'検証 太郎',email:'test@example.com',password:random(),code})
 const data=await api('state')
 data.sizes=[4,1]
 await api('manage',{rev:data.rev||0,value:data})
 ws=new WS(origin.replace('http','ws')+'/ws',{headers:{Cookie:cookie,Origin:origin},handshakeTimeout:4000})
 const [message]=await once(ws,'message')
 assert.equal(JSON.parse(message).state.sizes[0],4)
 ws.terminate()
 p.kill();await once(p,'exit')
 await launch()
 assert.equal((await api('state')).sizes[0],4)
 console.log('Gate, backgrounds, master, office settings, live sync and persistence OK')
 if(process.env.UI_TEST)await require(process.env.UI_TEST)(origin,cookie)
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{ws?.terminate();p?.kill()})
