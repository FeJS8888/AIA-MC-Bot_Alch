import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {NativeBridge} from '../src/native/bridge.js';

async function scenario(api,run,saved={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'mc-combat-aim-'));
  const stateFile=path.join(dir,'state.json');await writeFile(stateFile,JSON.stringify(saved));
  const b=new NativeBridge({api,stateFile,executable:process.env.NATIVE_TEST_EXE});
  try{await run(b);}finally{b.close();await rm(dir,{recursive:true,force:true});}
}
async function monitor(b,snapshot){return new Promise((resolve,reject)=>{const m=b.monitor(result=>{m.close();resolve(result);},reject);m.send(snapshot);});}
test('native Tac ignores passive daytime spiders but permits a confirmed attacker',async()=>{
  await scenario({},async b=>{const snap={status:{alive:true,ready:true,health:20,is_day:true,pos:[.5,64,.5]},entities:[{id:7,name:'spider',type:'hostile',pos:[2.5,64,.5],dist:2}]};assert.equal((await monitor(b,snap)).urgent,false);snap.entities[0].confirmed_attacker=true;assert.equal((await monitor(b,snap)).kind,'combat');});
});
test('native Tac chases ranged targets and lets a surrounding pack preempt combat',async()=>{
  await scenario({},async b=>{
    const status={alive:true,ready:true,health:20,pos:[.5,64,.5]};
    const skeleton={id:7,name:'skeleton',type:'hostile',pos:[8.5,64,.5],dist:8};
    const chase=await monitor(b,{status,entities:[skeleton]});
    assert.equal(chase.kind,'combat');
    assert.equal(chase.priority,76);
    const pack=[
      {id:7,name:'zombie',type:'hostile',pos:[2.5,64,.5],dist:2},
      {id:8,name:'zombie',type:'hostile',pos:[-.5,64,.5],dist:1},
      {id:9,name:'skeleton',type:'hostile',pos:[.5,64,3.5],dist:3}
    ];
    const retreat=await monitor(b,{status,entities:pack});
    assert.equal(retreat.kind,'surrounded');
    assert.ok(retreat.priority>chase.priority);
  });
});
test('unchanged wall geometry hands Tac to protection, movement rearms ordinary combat',async()=>{
  await scenario({},async b=>{const snap={status:{alive:true,ready:true,health:20,pos:[.5,64,.5]},entities:[{id:7,name:'spider',type:'hostile',pos:[2.5,64,.5],dist:2}],nativeCombat:{last:{entityId:7,stopReason:'sight_blocked',botPos:[.5,64,.5],targetPos:[2.5,64,.5]}}};assert.equal((await monitor(b,snap)).kind,'blocked_threat');snap.entities[0].pos=[2.5,64,1.5];assert.equal((await monitor(b,snap)).kind,'combat');});
});

test('Tac selects the nearest direct threat, regardless of entity order',async()=>{
  await scenario({},async b=>{
    const status={alive:true,ready:true,health:20,on_ground:true,pos:[0,64,0]};
    const mob=(id,name,pos,extra={})=>({id,name,pos,type:'hostile',...extra});
    const entities=[mob(6,'zombie',[0,67,0]),mob(5,'skeleton',[4,64,0],{health:0}),mob(12,'skeleton',[9,64,0]),mob(9,'skeleton',[8,64,0]),mob(8,'skeleton',[-8,64,0])];
    for(const ordered of [entities,entities.toReversed()]){
      const decision=await monitor(b,{status,entities:ordered});
      assert.equal(decision.kind,'combat');assert.equal(decision.params.entity_id,8);
    }
  });
});

const mob=(id,x)=>({id,name:'skeleton',type:'hostile',pos:[x,64,0]});
const killed={killed:true,hits:7,ms:5200,inventory:{rotten_flesh:2}};
function attackWorld(entities,attack){
  const calls=[];
  const api={async request(url,{method,body}){
    if(url==='/status')return {result:{alive:true,ready:true,on_ground:true,health:20,pos:[0,64,0]}};
    if(url==='/inventory'||url==='/posture')return {result:{}};
    if(url==='/get_entities')return {result:{entities}};
    assert.equal(url,'/attack');assert.equal(method,'POST');calls.push(body);return await attack();
  }};
  return {api,calls};
}
for(const [label,params,id] of [['nearest',{},8],['previously locked',{entity_id:9},9]])test('one server attack follows the '+label+' threat and reports the server result',async()=>{
  const w=attackWorld([mob(9,10),mob(8,8)],()=>({result:killed}));
  await scenario(w.api,async b=>{
    const out=await b.run('jump_attack',params).promise;
    assert.deepEqual(w.calls,[{entity_id:id,timeout:20000}]);
    assert.deepEqual(out.result,{...killed,entityId:id,stopReason:'target_killed'});
    assert.deepEqual(out.state.combat.last,out.result);
  });
});
test('a missing locked target is not replaced by another visible mob',async()=>{
  const w=attackWorld([mob(8,8)],()=>assert.fail('unexpected attack'));
  await scenario(w.api,async b=>{const out=await b.run('jump_attack',{entity_id:9}).promise;assert.equal(out.result.stopReason,'no_direct_threat');});
});
for(const [reason,response] of [
  ['attack_timeout',{result:{killed:false,hits:0,ms:20000,inventory:{}}}],
  ['target_left_view',{ok:false,error:{code:'no_such_entity',message:'gone'}}]
])test('server attack ends after one request on '+reason,async()=>{
  const w=attackWorld([mob(8,8)],()=>response);
  await scenario(w.api,async b=>{const out=await b.run('jump_attack',{entity_id:8}).promise;assert.equal(out.result.stopReason,reason);assert.notEqual(out.result.killed,true);assert.equal(w.calls.length,1);});
});
test('interrupting a running pursuit sends stop to the server',async()=>{
  let started,finish,stops=0;const waiting=new Promise(r=>started=r);
  const w=attackWorld([mob(8,8)],()=>new Promise(resolve=>{finish=resolve;started();}));
  w.api.stop=async()=>{stops++;finish({result:{killed:false,hits:0,interrupted_by:'stop'}});};
  await scenario(w.api,async b=>{const job=b.run('jump_attack',{entity_id:8});await waiting;await job.cancel();await assert.rejects(job.promise,{code:'cancelled'});assert.equal(stops,1);});
});

test('a partial attack interrupted by death propagates to recovery',async()=>{
  const w=attackWorld([mob(8,8)],()=>({result:{killed:false,hits:2,interrupted_by:'death'}}));
  await scenario(w.api,async b=>{await assert.rejects(b.run('jump_attack',{entity_id:8}).promise,{code:'dead'});assert.equal(w.calls.length,1);});
});
