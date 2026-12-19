import test from 'node:test';
import assert from 'node:assert/strict';
import {hash} from '../emergence-builder/author.mjs';
import {planResult, auditEvent} from './author.mjs';
import {validateSource, localMap, isId, publicFailure} from './worker.mjs';
import {capture, validateRoute} from './capture.mjs';
import {embedFrames, inspectMedia} from './media.mjs';
import {makeCourse} from './course.mjs';

test('worker and claim are local and bound to the frozen source', async () => {
  assert.equal(localMap('http://127.0.0.1:5821').hostname, '127.0.0.1');
  assert.throws(() => localMap('https://example.com'));
  assert.throws(() => localMap('http://localhost@example.org'));
  assert.equal(isId('..'), false);
  assert.equal(isId('0'.repeat(32)), true);
  const source = {html:'<p>作品</p>', hash:hash('<p>作品</p>')};
  validateSource({source});
  assert.throws(() => validateSource({source:{...source, html:'<p>改过</p>'}}), /source-mismatch/);
  await assert.rejects(makeCourse({job:{source, turns:[{step:'video'}], artifacts:[{kind:'host',html:'已改变'}]}}), /source-mismatch/);
});

test('only authored direction fields go to MAP', () => {
  const direction = {title:'第一步', detail:'自己观察'};
  assert.deepEqual(planResult({reply:'已规划', directions:[{...direction, extra:10}], html:'ignored'}),
    {reply:'已规划', directions:[direction]});
  assert.throws(() => planResult({directions:[direction,direction]}), /duplicate/);
  assert.throws(() => planResult({directions:[{title:' ',detail:'空'}]}), /invalid/);
});

test('audit and front-end failures omit upstream text, secret and command details', () => {
  const entry = auditEvent({type:'error', message:'sensitive', item:{type:'command_execution',command:'sensitive',output:'sensitive'}});
  assert.equal(entry.event, 'error');
  assert.equal(entry.diagnosticDigest.length, 64);
  assert.doesNotMatch(JSON.stringify(entry), /sensitive/);
  assert.doesNotMatch(publicFailure('sensitive'), /sensitive/);
  assert.match(publicFailure('capture-step-2'), /练习页/);
});

const route = [
  {action:'fill', selector:'#entry', value:'示例'},
  {action:'expect', selector:'#message', text:'示例'},
  {action:'click', selector:'#save'},
  {action:'expect', selector:'#message', text:'已存'},
  {action:'reload'},
  {action:'expect', selector:'#message', text:'已存'}
];
test('the route allows browser actions and visible assertions, not code or open-ended automation', () => {
  validateRoute(route);
  for (const step of [{action:'eval'}, {action:'click',selector:'html >> a'}, {action:'expect',selector:'#entry',text:''}]) {
    assert.throws(() => validateRoute([step,...route]), /capture-/);
  }
  assert.throws(() => validateRoute(route.slice(0,-1)), /capture-route/);
  assert.throws(() => validateRoute([...route,...route,...route,...route]), /capture-route/);
});

test('asset packaging fails on absent images, tampering and payload overflow', () => {
  const bytes = Buffer.from('frame');
  const frame = {file:'frame-01.jpg', bytes, sha256:hash(bytes)};
  const template = '<!doctype html><html><img src="frame-01.jpg"></html>';
  assert.throws(() => embedFrames(template, []), /missing/);
  assert.throws(() => embedFrames(template, [{...frame, bytes:Buffer.from('other')}]), /missing/);
  assert.throws(() => embedFrames(template, [frame]), /not-enough/);
  const huge = Buffer.alloc(1_400_000);
  assert.throws(() => embedFrames(template, [{...frame, bytes:huge, sha256:hash(huge)}]), /large/);
});

// Small browser-only fixtures. The live worker never loads these or accepts ready-made teaching materials.
const webpage = `<!doctype html><html><body><input id="entry"><button id="save">存</button><p id="message"></p><script>
const field=document.querySelector('input'), result=document.querySelector('p');
result.textContent=localStorage.getItem('result');
field.oninput=()=>{result.textContent=field.value};
document.querySelector('button').onclick=()=>{localStorage.setItem('result','已存');result.textContent='已存'};
</script></body></html>`;
const page = `<!doctype html><html><head><style>img{width:100px}</style></head><body>
<img src="frame-01.jpg"><img src="frame-02.jpg"><img src="frame-03.jpg">`;
const player = `<br><button data-lesson-toggle>toggle</button>
<input data-lesson-progress type="range" min="0" max="30" step=".01" value="0">
<script>let playing=false;document.querySelector('button').onclick=()=>playing=!playing;
const slider=document.querySelector('input');
setInterval(()=>{if(playing)slider.valueAsNumber+=.05},50);
function paint(){Array.from(document.images).forEach((image,index)=>image.hidden=index!==Math.floor(slider.valueAsNumber/10))}
slider.oninput=paint;paint()</script></body></html>`;

test('Chrome actually operates the handed-off document, including refresh and a failed assertion', async () => {
  const frames = await capture(webpage, route);
  assert.equal(frames.length, 4);
  assert.deepEqual(frames[3].checks, ['已存']);
  assert.equal(frames[1].next.action, 'click');
  assert.match(frames[3].text,/已存/);
  const wrong = structuredClone(route);
  wrong[1].text = '并未发生';
  await assert.rejects(capture(webpage, wrong), /capture-step-2/);
});

test('Chrome sees original imagery and verifies playable controls on phone and desktop', async () => {
  const frames = await capture(webpage, route);
  const audit = [];
  await inspectMedia('tutorial', embedFrames(page + '</body></html>', frames), frames, x => audit.push(x));
  await inspectMedia('video', embedFrames(page + player, frames), frames, x => audit.push(x));
  assert.deepEqual(audit.filter(x => x.event === 'display.checked').map(x => x.width), [960,390,960,390]);
  assert.equal(audit.filter(x => x.event === 'player.checked').length, 2);
  await assert.rejects(inspectMedia('video', embedFrames(page + player.replace('value="0"','value="3"'),frames),
    frames, () => {}), /media-start/);
  await assert.rejects(inspectMedia('tutorial', embedFrames(page.replace('width:100px','display:none') + '</body></html>',frames),
    frames, () => {}), /media-images-not-visible/);
  await assert.rejects(inspectMedia('video', embedFrames(page + player.replace('slider.oninput=paint;paint()', ''), frames),
    frames, () => {}), /media-static-scenes/);
});
