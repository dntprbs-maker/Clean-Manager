import './emulatorConfig.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const require=createRequire(new URL('../functions/package.json',import.meta.url));
const sdk=path=>import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/'+path+'.js')));
const {Client}=await sdk('client/index');
const {InMemoryTransport}=await sdk('inMemory');
process.env.GCLOUD_PROJECT='demo-clean-manager';
const {createMcpServer}=await import('../functions/mcp/server.js');
const {getDb}=await import('../functions/mcp/lib/db.js');
const db=getDb(), eventId='qaMemo'+Date.now(), company='qa_pagination';
const ref=db.doc('companies/'+company+'/events/'+eventId);
await ref.set({title:'메모 검증',calId:'team1',start:'2026-11-05',end:'2026-11-05'});
for(const admin of [true,false]){
 const scopes=['events:read','finance:read','finance:write'];
 if(admin)scopes.push('admin');
 const server=createMcpServer(company,{agentId:'qa',label:'qa',scopes});
 const [a,b]=InMemoryTransport.createLinkedPair();
 const client=new Client({name:'qa',version:'1'});
 await server.connect(a);await client.connect(b);
 const names=(await client.listTools()).tools.map(t=>t.name);
 const call=(name,args={})=>client.callTool({name,arguments:{eventId,...args}});
 for(const name of ['get_settlement_memo','set_settlement_memo'])assert.equal(names.includes(name),admin);
 if(admin){
   assert.equal((await call('set_settlement_memo',{text:'PRIVATE-QA',revision:0})).isError,undefined);
   assert.ok((await call('set_settlement_memo',{text:'conflict',revision:0})).isError);
   assert.equal(JSON.parse((await call('get_settlement_memo')).content[0].text).text,'PRIVATE-QA');
 }else assert.ok((await call('get_settlement_memo')).isError);
 for(const name of ['get_event','get_event_finance','set_event_finance']){
   const result=await call(name,name==='set_event_finance'?{revenue:123}:{});
   assert.ok(!result.isError,result.content[0].text);
   assert.ok(!JSON.stringify(result).includes('PRIVATE-QA'));
 }
 await client.close();await server.close();
}
assert.equal((await ref.collection('private').doc('settlement').get()).data().text,'PRIVATE-QA');
console.log('PASS private memo MCP, stale write denial and ordinary responses');
await db.terminate();
