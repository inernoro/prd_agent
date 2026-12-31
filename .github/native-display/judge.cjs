const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const {seal, hash} = require('./envelope.cjs')
const root=process.env.RUNNER_TEMP
const folder=path.join(root,'draft')
if(process.argv[2]==='unpack'){
  const data=JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root,'source.gz')),{maxOutputLength:32<<20}))
  for(const name of ['design.json','dist/index.html','tools/states-allow.json']){
    const raw=Buffer.from(data[name],'base64')
    const dest=path.join(folder,name)
    fs.mkdirSync(path.dirname(dest),{recursive:true})
    fs.writeFileSync(dest,raw,{flag:'wx'})
    console.log('AUDIT input',name,hash(raw))
  }
  const model=JSON.parse(fs.readFileSync(path.join(folder,'design.json')))
  assert.equal(model.prototype,'dist/index.html')
  assert.equal(model.screens.length,18)
}else{
  const receipt = path.join(folder,'checks','states.json')
  const report=fs.existsSync(receipt)?fs.readFileSync(receipt):Buffer.from('')
  const log=fs.readFileSync(path.join(root,'result.log'))
  const response=Buffer.from(JSON.stringify({report:report.toString('base64'),log:log.toString('base64')}))
  fs.writeFileSync(path.join(root,'states.bin'),seal(response,Buffer.from(process.env.RETURN_KEY,'base64')),{flag:'wx'})
  const {status,seconds,tried,kinds}=report.length?JSON.parse(report):{}
  console.log('AUDIT result',hash(report),status,seconds,tried,kinds?.length)
}
