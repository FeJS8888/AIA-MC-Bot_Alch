import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {NativeBridge} from '../src/native/bridge.js';
import {shoreWorld} from './helpers/shore-world.js';
import {shoreBankWorld} from './helpers/shore-bank-world.js';

async function scenario(w,run,saved={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'mc-shore-')),stateFile=path.join(dir,'state.json');
  await writeFile(stateFile,JSON.stringify(saved));
  const bridge=new NativeBridge({api:w.api,stateFile,executable:process.env.NATIVE_TEST_EXE});
  try{await run(bridge,()=>readFile(stateFile,'utf8').then(JSON.parse));}finally{bridge.close();await rm(dir,{recursive:true,force:true});}
}
for(const [label,options] of [['already surfaced',{}],['eye breathes while feet still need an ascent',{eyeSubmersion:true}],['well requires vertical ascent in the same column before moving sideways',{eyeSubmersion:true,well:true}],['first submerged',{submerged:true}],['beyond one local scan',{shoreX:16}],['around a solid waterside obstacle',{obstacle:true}]])test('water escape reaches supported dry bank: '+label,async()=>{
  const w=shoreWorld(options);
  await scenario(w,async b=>{
    const out=await b.run('survive',{kind:'water_exit'},{onProgress:p=>w.progress.push(p)}).promise;
    assert.equal(w.water(),false);assert.equal(w.under(),false);assert.equal(w.grounded(),true);
    assert.equal(out.result.survival.onLand,true);assert.equal(out.state.shoreRecovery.active,false);
    assert.ok(out.state.anchors['最近上岸点']);assert.equal(w.postures.at(-1).jump,false);
    assert.ok(w.progress.some(p=>p.phase==='shore_reached'));
    assert.ok(w.controls.every(c=>!c.forward||c.ms<=900));
    if(options.submerged)assert.ok(out.state.breathing.lastRecovery);
    if(options.obstacle)assert.ok(Math.abs(w.pos[2])>1);
  });
});
test('breathable water without a reachable bank cannot count as successful escape',async()=>{
  const w=shoreWorld({enclosed:true});
  await scenario(w,async(b,read)=>{
    await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');
    const state=await read();assert.equal(state.shoreRecovery.active,true);assert.equal(state.shoreRecovery.status,'blocked');
    assert.equal(w.water(),true);assert.equal(w.under(),false);assert.equal(w.postures.at(-1).jump,true);
  });
});
test('a blocked swimming control tries other geometry and never reports a landing',async()=>{
  const w=shoreWorld({stuck:true});
  await scenario(w,async(b,read)=>{
    await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');
    assert.equal((await read()).shoreRecovery.active,true);assert.equal(w.water(),true);
    assert.ok(w.controls.length>1&&w.controls.length<150);
  });
});
test('ordinary work resumes the same resource objective only after landing',async()=>{
  const w=shoreWorld({submerged:true});
  await scenario(w,async b=>{
    const out=await b.run('explore_cave',{caveId:'after-water',targets:[{item:'diamond',count:1}]}).promise;
    assert.equal(out.result.stopReason,'target_reached');assert.equal(w.grounded(),true);
    assert.deepEqual(out.state.caveSurveys['after-water'].entry,[3,63,0]);assert.equal(out.state.shoreRecovery.active,false);
  });
});
test('Tac requests a water exit even with full oxygen at the surface',async()=>{
  const w=shoreWorld();await scenario(w,async b=>{
    const decision=await new Promise((resolve,reject)=>{const monitor=b.monitor(d=>{monitor.close();resolve(d);},reject);monitor.send({status:{alive:true,ready:true,health:20,oxygen:400,in_water:true,submerged:false}});});
    assert.equal(decision.urgent,true);assert.equal(decision.kind,'water_exit');
  });
});

test('a solid bank becomes a two-block-high landing and the bot actually climbs out',async()=>{
  const w=shoreBankWorld();await scenario(w,async b=>{const out=await b.run('survive',{kind:'water_exit'},{onProgress:p=>w.progress.push(p)}).promise;
    assert.equal(out.result.survival.onLand,true);assert.equal(w.grounded(),true);assert.equal(w.water(),false);assert.equal(w.digs.length,2);
    const q=out.state.shoreRecovery.landingExcavation.target;assert.equal(q[1],63);assert.equal(w.block([q[0],62,q[2]]),'stone');assert.deepEqual(w.digs.map(p=>p[1]),[64,63]);
    assert.equal(out.state.shoreRecovery.landingExcavation.complete,true);assert.ok(w.progress.some(p=>p.phase==='shore_landing_excavated'));assert.equal(w.postures.at(-1).jump,false);
  });
});
for(const [label,options] of [['high stone bank without a pick',{bankHeight:68}],['mapped dry bank but movement is stalled',{needsStep:true}],['bank initially out of placement range',{bankHeight:68,shoreX:5}]])test('a verified foothold gets the swimmer out: '+label,async()=>{
  const w=shoreWorld({shoreX:2,materials:3,...options});await scenario(w,async b=>{
    const out=await b.run('survive',{kind:'water_exit'},{onProgress:p=>w.progress.push(p)}).promise;
    assert.equal(out.result.survival.onLand,true);assert.ok(w.grounded());assert.equal(w.water(),false);
    assert.equal(w.places.length,1);assert.equal(w.block(w.places[0]),'cobblestone');
    assert.deepEqual(w.pos.map(Math.floor),w.places[0].map((v,i)=>v+(i===1?1:0)));
    const phases=w.progress.map(p=>p.phase);assert.ok(phases.includes('shore_step_placed'));assert.ok(phases.indexOf('shore_reached')>phases.indexOf('shore_step_placed'));
    if(options.needsStep)assert.ok(phases.indexOf('shore_swim')<phases.indexOf('shore_step_placed'));
  });
});
test('an ordinary bank consumes no building blocks',async()=>{
  const w=shoreWorld({materials:3});await scenario(w,async b=>{await b.run('survive',{kind:'water_exit'}).promise;assert.ok(w.grounded());assert.deepEqual(w.places,[]);});
});
test('an unconfirmed bank cut falls back to a verified foothold',async()=>{
  const w=shoreWorld({shoreX:2,bankHeight:68,materials:2}),request=w.api.request.bind(w.api);let rejected=0;
  w.api.request=async(url,options)=>{
    if(url==='/inventory')return {ok:true,result:{items:[{name:'stone_pickaxe',count:1,slot:36},{name:'cobblestone',count:2,slot:37}]}};
    if(url==='/status'){const s=await request(url,options);s.result.held={name:'stone_pickaxe',slot:36};return s;}
    if(url==='/dig'){rejected++;return {ok:false,error:{code:'dig_unconfirmed',message:'bank unchanged'}};}
    return request(url,options);
  };
  await scenario(w,async b=>{await b.run('survive',{kind:'water_exit'}).promise;assert.ok(rejected>0);assert.equal(w.places.length,1);assert.ok(w.grounded());});
});
test('placing a step without landing is not success and retries share the block budget',async()=>{
  const w=shoreWorld({shoreX:2,bankHeight:68,materials:8,stuck:true});await scenario(w,async(b,read)=>{
    for(let i=0;i<2;i++)await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');
    assert.ok(w.places.length>0&&w.places.length<=2);assert.equal((await read()).shoreRecovery.active,true);assert.equal(w.grounded(),false);
  });
});
test('a place receipt without a world change is not a usable step',async()=>{
  const w=shoreWorld({shoreX:2,bankHeight:68,materials:2,stuck:true}),request=w.api.request.bind(w.api);let receipts=0;
  w.api.request=async(url,opts)=>{if(url==='/place'){receipts++;return {ok:true,result:{placed:'cobblestone'}};}return request(url,opts);};
  await scenario(w,async(b,read)=>{
    await assert.rejects(b.run('survive',{kind:'water_exit'},{onProgress:p=>w.progress.push(p)}).promise,e=>e.code==='no_shore_route');
    assert.ok(receipts>0);assert.ok(w.progress.some(p=>p.code==='place_not_applied'));assert.ok(!w.progress.some(p=>p.phase==='shore_step_placed'));
    assert.equal((await read()).shoreRecovery.active,true);assert.ok(w.water());
  });
});
for(const locallyProtected of [false,true])test('denied shoreline construction remains afloat, not landed: '+locallyProtected,async()=>{
  const w=shoreWorld({shoreX:2,bankHeight:68,materials:3,stuck:true,denyPlacement:true});await scenario(w,async(b,read)=>{
    await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');
    assert.equal((await read()).shoreRecovery.status,'blocked');assert.equal(w.postures.at(-1).jump,true);
    if(locallyProtected)assert.deepEqual(w.places,[]);else {assert.ok(w.places.length);assert.equal(new Set(w.places.map(q=>q.join(','))).size,w.places.length);}
  },locallyProtected?{workareas:[{dimension:'overworld',min:[-3,60,-3],max:[3,65,3]}]}:{});
});
for(const [label,options]of [['water behind the bank',{leak:'water'}],['lava behind the bank',{leak:'lava'}],['no solid landing floor',{unsupported:true}],['loose roof above the cut',{looseRoof:true}],['no pick for a stone bank',{noTool:true}]])test('bank excavation refuses '+label,async()=>{
  const w=shoreBankWorld(options);await scenario(w,async(b,read)=>{await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');assert.equal(w.digs.length,0);assert.equal((await read()).shoreRecovery.active,true);assert.equal(w.water(),true);});
});
test('protected workarea blocks are preserved when making an emergency landing',async()=>{
  const w=shoreBankWorld();await scenario(w,async b=>{await assert.rejects(b.run('survive',{kind:'water_exit'}).promise,e=>e.code==='no_shore_route');assert.equal(w.digs.length,0);},{workareas:[{dimension:'overworld',min:[-4,63,-4],max:[4,65,4]}]});
});
test('an obstructed upper bank block is exposed from the lower opening before retrying',async()=>{
  const w=shoreBankWorld({hiddenHead:true});await scenario(w,async b=>{const out=await b.run('survive',{kind:'water_exit'}).promise;assert.equal(out.result.survival.onLand,true);assert.equal(w.failed.length,1);assert.deepEqual(w.digs.map(p=>p[1]),[63,64]);});
});
test('an interrupted half-cut landing is finished without digging its head space again',async()=>{
  const target=[1,63,0],w=shoreBankWorld({removed:[[1,64,0]]});await scenario(w,async b=>{const out=await b.run('survive',{kind:'water_exit'}).promise;assert.equal(out.result.survival.onLand,true);assert.deepEqual(w.digs,[target]);assert.deepEqual(out.state.shoreRecovery.landingExcavation.target,target);},{shoreRecovery:{active:true,dimension:'overworld',entry:[.5,62.5,.5],visited:{},landingExcavation:{target,complete:false}}});
});
