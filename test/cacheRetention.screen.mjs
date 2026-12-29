import puppeteer from 'puppeteer';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
const server=await createServer({server:{host:'127.0.0.1',port:0}});
await server.listen();
const browser=await puppeteer.launch({headless:true});
try {
  const page=await browser.newPage();
  await page.goto(server.resolvedUrls.local[0]+'src/lib/cacheWindow.js');
  const result=await page.evaluate(async()=>{
    const c=await import('/src/lib/scheduleCache.js');
    const w=await import('/src/lib/cacheWindow.js');
    localStorage.setItem('loginUser','test');
    function key(days) {
      const date=new Date(Date.now()+days*86400000).toISOString().slice(0,10);
      return JSON.stringify(['calendar-v2','test','org','scope',false,[{from:date,to:date}],'']);
    }
    const row={revision:5,events:[{id:'a'}]};
    const r=[await c.writeScheduleCache(key(-50),row),await c.writeScheduleCache(key(100),row)];
    await c.writeScheduleCache(key(0),row);
    w.setPastMonths(1);
    await c.pruneScheduleCache();
    w.setPastMonths(3);
    r.push(await c.readScheduleCache(key(-50)),(await c.readScheduleCache(key(0))).data.revision);
    await c.clearScheduleCache();
    r.push(await c.readScheduleCache(key(0)));
    return r;
  });
  assert.deepEqual(result,[true,false,null,5,null]);
  console.log('IndexedDB retention OK');
} finally {await browser.close();await server.close();}
