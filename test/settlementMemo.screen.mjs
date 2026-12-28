import './emulatorConfig.mjs';
import {browserOrigin} from './emulatorConfig.mjs';
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {recordAppReadChange} from '../functions/lib/appReadChanges.js';
const require=createRequire(new URL('../functions/package.json',import.meta.url));
const {initializeApp}=require('firebase-admin/app'),{getFirestore}=require('firebase-admin/firestore');
const db=getFirestore(initializeApp({projectId:'demo-clean-manager'},'finance-form'));
const root='companies/qa_pagination';
const day=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Seoul'});
const browser=process.env.QA_APP_CDP ? await puppeteer.connect({browserURL:process.env.QA_APP_CDP}) : await puppeteer.launch({headless:true,args:['--window-position=-32000,-32000']});
const page=process.env.QA_APP_CDP ? (await browser.pages())[0] : await browser.newPage();await page.setViewport({width:430,height:1000,deviceScaleFactor:2});
const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',message=>{if(message.type()==='error'&&message.text().includes('controlled input'))errors.push(message.text());});page.on('dialog',async d=>{console.log('dialog',d.message());await d.dismiss();});
async function context(source){return page.evaluate(source=>{for(const el of document.querySelectorAll('*')){const k=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));let f=k&&el[k];while(f){const ctx=f.memoizedProps?.value;if(ctx?.openModal)return new Function('ctx',source)(ctx);f=f.return;}}throw Error('Provider missing');},source);}
const wait=text=>page.waitForFunction(text=>document.body.innerText.includes(text),{timeout:30000},text);
async function click(text){await page.evaluate(text=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);if(!b)throw Error('Button missing '+text);b.click();},text);}
async function fill(label,value){const input=await page.$(`input[aria-label="${label}"]`);assert.ok(input,label);await input.focus();await input.evaluate(element=>element.select());await input.press('Backspace');await input.type(value);await page.waitForFunction((label,value)=>document.querySelector(`input[aria-label="${label}"]`)?.value.replaceAll(',','')===value,{},label,value);}
async function opened(source){await context(source);await page.waitForSelector('input[placeholder="일정을 입력하세요."]');}
async function saved(){await page.waitForFunction(()=>!document.querySelector('input[placeholder="일정을 입력하세요."]'),{timeout:30000});}
async function announce(id,before){const ref=db.doc(root+'/events/'+id);await recordAppReadChange(db,{id:randomUUID(),params:{companyId:'qa_pagination',id},data:{before,after:await ref.get()}},'events');await page.waitForNetworkIdle({idleTime:500,timeout:10000}).catch(()=>{});}
async function login(identifier){await page.goto(browserOrigin,{waitUntil:'domcontentloaded'});await page.waitForSelector('input[placeholder="아이디 또는 전화번호"]');await page.type('input[placeholder="아이디 또는 전화번호"]',identifier);await page.waitForSelector('input[placeholder="비밀번호"]');await page.type('input[placeholder="비밀번호"]','qa-local-only');await click('로그인');await wait('QA 페이지네이션');}
try{
 await login('qaowner');await page.evaluate(()=>localStorage.setItem('lastEventInputMode','direct'));
 await opened(`ctx.openModal('${day}');`);
 const title='청소비 입력 검증 '+Date.now();await page.type('input[placeholder="일정을 입력하세요."]',title);
 await click('팀배정');await click('입주청소팀');
 assert.equal(await page.$('input[aria-label="청소비"]'),null,'default collapsed');
 const selector='textarea[aria-label="정산 비공개 메모"]';
 await page.waitForSelector(selector);await page.type(selector,'PRIVATE-QA');
 await page.screenshot({path:'test/.artifacts/finance-accordion-collapsed.png'});
 await click('청소비·정산 입력선택');
 await fill('청소비','350000');await fill('팀장 지급액','200000');
 await click('+ 비용 추가');await fill('추가 비용 1 항목','주차비');await fill('추가 비용 1 금액','10000');await wait('140,000원');
 await page.screenshot({path:'test/.artifacts/finance-accordion-expanded.png'});
 await click('저장');await saved();
 const docs=await db.collection(root+'/events').where('title','==',title).get();assert.equal(docs.size,1);const ref=docs.docs[0].ref,id=ref.id;
 const first=docs.docs[0].data();assert.equal(first.finance.revenue,350000);assert.equal(first.finance.leaderPay.amount,200000);assert.equal(first.finance.extraCosts[0].amount,10000);
 console.log('PASS collapsed/expanded real form; leader amount, extra cost and 140000 profit persist');
 await announce(id,null);
 await opened(`ctx.openModal('${day}',${JSON.stringify(id)});`);
 const memo=ref.collection('private').doc('settlement');
 assert.equal((await memo.get()).data().text,'PRIVATE-QA');
 assert.ok(!JSON.stringify(first).includes('PRIVATE-QA'));
 await page.waitForFunction(sel=>document.querySelector(sel)?.value==='PRIVATE-QA',{},selector);
 assert.equal(await page.$('input[aria-label="청소비"]'),null,'edit memo with settlement accordion collapsed');
 await page.focus(selector);await page.keyboard.press('End');await page.keyboard.type('-edited');
 await click('저장');await saved();
 assert.equal((await memo.get()).data().text,'PRIVATE-QA-edited');
 await context("ctx.setDetEv(ctx.events.find(e=>e.id==='"+id+"'));");
 await wait("정산 비공개 메모 보기");await click("정산 비공개 메모 보기");await wait("PRIVATE-QA-edited");
 console.log('PASS admin create, edit and detail');
 await page.evaluate(async()=>{const {endSession}=await import('/src/lib/appAuth.js');await endSession();});await login('01000001234');await opened(`ctx.openModal('${day}','${id}');`);
 assert.equal(await page.$('section[aria-label="청소비·정산 입력"]'),null);assert.deepEqual(errors,[]);
 for(const user of ['qa_staff','qa_other']){
   if(user==='qa_other'){
     const role={role:'팀원',memberships:[{team:'입주청소팀',role:'팀원'}]};
     await db.doc(root+'/users/qa_other').update(role);
     await db.doc('staffs/qa_other').update(role);
     await page.evaluate(async()=>{const {endSession}=await import('/src/lib/appAuth.js');await endSession();});
     await login('01000001235');await opened(`ctx.openModal('${day}','${id}');`);
   }
   assert.equal(await page.$(selector),null);
   assert.ok(!await context("return JSON.stringify(ctx.events).includes('PRIVATE-QA')"));
   const codes=await page.evaluate(async eventId=>{
     const {functions}=await import('/src/firebase.js');
     const {httpsCallable}=await import('/node_modules/.vite/deps/firebase_functions.js');
     const call=httpsCallable(functions,'eventSettlementMemo');
     return Promise.all([{}, {text:'blocked',revision:2}].map(patch=>call({companyId:'qa_pagination',eventId,...patch}).then(()=>true,e=>e.code)));
   },id);
   assert.deepEqual(codes,['functions/permission-denied','functions/permission-denied']);
 }
 console.log('PASS ordinary staff cannot see financial editor; browser errors empty');
}finally{if(process.env.QA_APP_CDP)browser.disconnect();else await browser.close();await db.terminate();}
