const c=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const hash=b=>c.createHash('sha256').update(b).digest('hex')
function create(dir) {
 const pair=c.generateKeyPairSync('rsa',{modulusLength:3072})
 fs.writeFileSync(path.join(dir,'session.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'})
 fs.writeFileSync(path.join(dir,'public.der'),pair.publicKey.export({type:'spki',format:'der'}))
}
function seal(bytes,pub) {
 const publicKey=c.createPublicKey({key:pub,type:'spki',format:'der'})
 assert.equal(publicKey.asymmetricKeyDetails.modulusLength,3072)
 const key=c.randomBytes(32),iv=c.randomBytes(12)
 const wrapped=c.publicEncrypt({key:publicKey,oaepHash:'sha256',padding:c.constants.RSA_PKCS1_OAEP_PADDING},key)
 const cipher=c.createCipheriv('aes-256-gcm',key,iv)
 const payload=Buffer.concat([cipher.update(bytes),cipher.final()])
 return Buffer.concat([wrapped,iv,cipher.getAuthTag(),payload])
}
function unseal(bytes,privateKey) {
 const key=c.privateDecrypt({key:privateKey,oaepHash:'sha256',padding:c.constants.RSA_PKCS1_OAEP_PADDING},bytes.subarray(0,384))
 const cipher=c.createDecipheriv('aes-256-gcm',key,bytes.subarray(384,396))
 cipher.setAuthTag(bytes.subarray(396,412))
 return Buffer.concat([cipher.update(bytes.subarray(412)),cipher.final()])
}
async function receive(dir) {
 const url='https://api.github.com/repos/'+process.env.GITHUB_REPOSITORY
 const headers={Authorization:'Bearer '+process.env.GITHUB_TOKEN, 'X-GitHub-Api-Version':'2022-11-28'}
 const get=async p=>fetch(url+p,{headers,redirect:'error',signal:AbortSignal.timeout(20000)})
 for(let i=0;i<75;i++){
  const r=await get('/contents/.github/native-display-response.json?ref='+encodeURIComponent(process.env.GITHUB_REF_NAME))
  if (r.ok) {
   const input=JSON.parse(Buffer.from((await r.json()).content,'base64'))
   if(input.run===process.env.GITHUB_RUN_ID && input.attempt===process.env.GITHUB_RUN_ATTEMPT) {
    assert.ok(/^[a-f0-9]{40}$/.test(input.id))
    const res=await get('/git/blobs/'+input.id)
    assert.equal(res.status,200)
    const payload=Buffer.from((await res.json()).content,'base64')
    const source=unseal(payload,fs.readFileSync(path.join(dir,'session.pem')))
    assert.equal(hash(source),process.env.INPUT_HASH)
    fs.writeFileSync(path.join(dir,'source.gz'),source,{flag:'wx'})
    fs.unlinkSync(path.join(dir,'session.pem'))
    console.log('AUDIT verified input')
    return
   }
  }else if(r.status!==404) throw Error('Input reference status '+r.status)
  await new Promise(res=>setTimeout(res,4000))
 }
 throw Error('Missing encrypted input')
}
module.exports={hash,create,unseal,seal}
if(require.main===module){
 if(process.argv[2]==='init')create(process.argv[3])
 if(process.argv[2]==='receive')receive(process.argv[3]).catch(e=>{console.error(e.message.slice(0,110)); process.exitCode=1})
}
