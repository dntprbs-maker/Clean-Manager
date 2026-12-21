import test from 'node:test';
import assert from 'node:assert/strict';
import {transfer,moveFields,inbox} from '../lib/calendarTransfer.js';

function fixture(){
 const writes=[];
 const row=(id,data)=>({id,data:()=>data,ref:id});
 const rows={cals:[row('a',{label:'A'}),row('b',{label:'B'}),row(inbox.id,inbox),row('p',{label:'P',personal:true})],
 events:[row('active',{}),row('gone',{status:'deleted'})],users:[]};
 const db={doc:()=>db,collection:name=>({doc:id=>id,where:()=>name,name}),
 runTransaction:fn=>fn({get:async r=>r==='config'?row(r,{teams:['A','B']}):typeof r==='string'&&r.includes('__')?row(r,{}):{docs:rows[r.name||r]},
 update:(...a)=>writes.push(a),delete:id=>writes.push([id])})};
 return {writes,call:args=>transfer(db,'company',args)};
}
test('preview, stale revision, default archive and destinations',async()=>{
 const {writes,call}=fixture();
 const plan=await call({team:'A'});
 assert.equal(plan.count,1);
 assert.deepEqual(plan.choices,[{id:'b',label:'B'}]);
 await assert.rejects(call({team:'A',revision:'old',destination:'delete',confirmDelete:true}));
 assert.equal(writes.length,0);
 await call({team:'A',revision:plan.revision,destination:inbox.id});
 assert.deepEqual(writes,[['active',{calId:inbox.id,team:'미분류'}],['a'],['config',{teams:['B']}]]);
});
test('deletion requires confirmation, bulk move preserves inbox',async()=>{
 for(const team of ['A',null]){
 const {writes,call}=fixture();
 const {revision}=await call({team});
 await assert.rejects(call({team,revision,destination:'delete'}));
 if(team){
 await call({team,revision,destination:'delete',confirmDelete:true});
 assert.deepEqual(writes[0],['active']);
 }else{
 await assert.rejects(call({team,revision,destination:'delete',confirmDelete:true}));
 await call({team,revision,destination:'b'});
 assert.deepEqual(writes,[['active',{calId:'b',team:'B'}]]);
 }
 }
});
test('import and exceptions',()=>{
 const patch=moveFields({source:'ics_import',calId:'a',exceptions:{'2026-12-14':{calId:'a',title:'x'},'2026-12-15':{_deleted:true}}},inbox);
 assert.equal(patch.source,'archived_import');
 assert.equal(patch['exceptions.2026-12-14'].title,'x');
 assert.equal(patch['exceptions.2026-12-14'].calId,inbox.id);
 assert.equal(patch['exceptions.2026-12-15'],undefined);
});