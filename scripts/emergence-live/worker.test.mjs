import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepare, result} from './worker.mjs';

const ids = ['a','b','c','d'].map(x=>x.repeat(32));
const job={id:ids[0],requestId:ids[1],step:'classify',ideas:[
  {id:ids[2],text:'整理反馈',role:'build',unrelated:'非公开资料'},
  {id:ids[3],text:'培训',role:'teach'},
]};
test('only the requested public fields reach the agent',()=>{
  const msg=prepare({...job,notes:['不属于本批的补充'],secret:'工作器凭据'});
  assert.ok(msg.includes('整理反馈')&&msg.includes('培训'));
  for(const hidden of ['不属于本批的补充','工作器凭据','非公开资料',...ids])assert.ok(!msg.includes(hidden));
  assert.throws(()=>prepare({...job,id:'../other'}));
  assert.throws(()=>prepare({...job,ideas:[]}));
});
test('group membership follows the response, not order of input or role',()=>{
  const groups=[{title:'一组',numbers:[2,1]}];
  assert.deepEqual(result(job,{groups}),{groups:[{title:'一组',ideaIds:[ids[3],ids[2]]}]});
  for(const numbers of [[0,1],[3],[1,1],[2],[],[1,'2']])assert.throws(()=>result(job,{groups:[{title:'一组',numbers}]}));
  assert.throws(()=>result(job,{groups:[{title:'甲',numbers:[1]},{title:'甲',numbers:[2]}]}));
});
test('a handoff includes exactly the selected idea, contributions and follow-up',()=>{
  const take={...job,step:'take',ideas:job.ideas.slice(0,1),notes:['提醒负责人'],words:'按日期'};
  const prompt=prepare(take);
  assert.ok(prompt.includes('按日期')&&prompt.includes('提醒负责人')&&!prompt.includes('培训'));
  assert.throws(()=>prepare({...take,ideas:job.ideas}));
  const directions=['汇总','指派','回看'].map(title=>({title,detail:'独立的测试说明'}));
  assert.deepEqual(result(take,{directions}),{directions});
  assert.throws(()=>result(take,{directions:directions.slice(0,2)}));
  assert.throws(()=>result(take,{directions:directions.map(x=>({...x,title:'重复'}))}));
});
