import { expect, test } from './fixtures/orkas';
import { drawRegion } from './fixtures/region-pointer';
import { makeMinimalPptx, makeReorderedSheetsXlsx } from '../fixtures/make-minimal-office';
import { makeMinimalDocx } from '../fixtures/make-minimal-docx';
import AdmZip from 'adm-zip';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { createHash } from 'node:crypto';

// Real native OfficeCLI/Chromium/IPC/store/bus; only the HTTP answer is controlled.
function macro(bytes: Buffer, from: string, to: string) {
  const zip = new AdmZip(bytes);
  zip.updateFile('[Content_Types].xml', Buffer.from(zip.readAsText('[Content_Types].xml').replace(from, to)));
  return zip.toBuffer();
}
const deck = () => makeMinimalPptx({ placed: true, slides: [['FIRST_SLIDE'], ['SECOND_SLIDE']] });
const samples = [
  { name: 'region.pptx', bytes: deck, page: 2 },
  { name: 'region.xlsx', bytes: makeReorderedSheetsXlsx, page: 2 },
  { name: 'region.pptm', bytes: () => macro(deck(), 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml', 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml'), page: 2 },
  { name: 'region.xlsm', bytes: () => macro(makeReorderedSheetsXlsx(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'), page: 2 },
  { name: 'region.docm', bytes: () => macro(makeMinimalDocx({ heading: 'MACRO WORD', paragraphs: ['Question source content.'] }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'application/vnd.ms-word.document.macroEnabled.main+xml'), page: 1 },
];
for (const sample of samples) test('additional Office inline region ' + sample.name, async ({ modelOrkas: app }, info) => {
  test.setTimeout(150_000);
  const main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Other Office regions' })).conversation.conversation_id;
  const bytes = sample.bytes();
  const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name: sample.name, data: bytes.toString('base64') });
  const resolved = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  const preview = await app.openPreview(() => main.evaluate(async args => {
    await (window as any).openChatFileViewer(args.path, args.name, { cid: args.cid });
  }, { path: resolved.path, name: sample.name, cid }));
  const frame = preview.locator('iframe[name="orkas-region-document"],iframe[name="orkas-region-preview"]');
  await expect(frame).toBeVisible({ timeout: 30_000 });
  await expect(preview.locator('.region-question-open')).toBeVisible();
  await preview.evaluate(() => { (window as any).__originalFrame = document.querySelector('iframe'); });
  // Scroll/select through the original viewer before entering draw mode.
  if(sample.page===2){
    const native=preview.frameLocator('iframe[name="orkas-region-document"],iframe[name="orkas-region-preview"]');
    if(sample.name.startsWith('region.ppt')){
      // OfficeCLI hides native thumbnails on navigator.webdriver. Exercise
      // its ordinary interactive CSS state, without changing production HTML
      // or force-clicking an invisible control.
      await native.locator('html').evaluate(async el=>{
        el.classList.remove('headless');
        window.dispatchEvent(new Event('resize'));
        await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      });
    }
    const control=native.locator(sample.name.startsWith('region.xls')?'.sheet-tab[data-sheet="1"]':'.thumb[data-slide="2"]');
    await control.click();await expect(control).toHaveClass(/active/);
  }
  await expect.poll(() => preview.evaluate(async page => {
    const r = await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_scroll', page });
    return !!r.geometry;
  }, sample.page), { timeout: 30_000 }).toBe(true);
  const before = await preview.evaluate(async () => (await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' })).geometry);
  await preview.locator('.region-question-open').click();
  await expect(preview.locator('.region-inline-overlay')).toBeVisible();
  expect(await preview.evaluate(() => (window as any).__originalFrame === document.querySelector('iframe'))).toBe(true);
  await expect(preview.locator('.region-question-panel')).toHaveCount(0);
  const after = await preview.evaluate(async () => (await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' })).geometry);
  expect(after).toEqual(before);
  const p = after.pages.find((p: any) => p.page === sample.page);
  const f = after.format==='preview'?{x:0,y:0}:(await frame.boundingBox())!;
  const c = after.clip;
  const x = Math.max(p.x, c.x), y = Math.max(p.y, c.y);
  const w = Math.min(p.x+p.width,c.x+c.width)-x, h = Math.min(p.y+p.height,c.y+c.height)-y;
  expect(w).toBeGreaterThan(10); expect(h).toBeGreaterThan(10);
  await preview.mouse.move(f.x+x+w*.1, f.y+y+h*.1); await preview.mouse.down();
  await preview.mouse.move(f.x+x+w*.8, f.y+y+h*.7, { steps: 5 }); await preview.mouse.up();
  const form = preview.locator('.region-inline-form');
  await expect(form.locator('textarea')).toBeFocused();
  await form.locator('textarea').fill('Explain only this selection');
  await expect(form.getByRole('button', { name: 'Submit', exact: true })).toBeEnabled({ timeout: 30_000 });
  expect(await form.evaluate(el => {
    const r=el.getBoundingClientRect(),b=document.querySelector('.region-inline-bar')!.getBoundingClientRect();
    return r.bottom < b.top;
  })).toBe(true);
  await preview.screenshot({ path: info.outputPath(sample.name+'-inline.png') });
  app.setModelTextReplies(['Controlled selected-region answer.']);
  await form.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect.poll(() => main.evaluate<string>('currentCid'), { timeout: 30_000 }).toBe(cid);
  await expect(main.locator('.region-question-links')).toHaveCount(2, { timeout: 90_000 });
  expect(app.modelRequests).toHaveLength(1);
  const firstRows=readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const firstBatchId=firstRows.find(r=>r.region_batch_id).id;
  await expect.poll(async()=>{const b=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:firstBatchId})).batch;return b.acceptance.status==='accepted'&&b.items.every((i:any)=>i.status==='completed');},{timeout:30_000}).toBe(true);
  if(sample.name.startsWith('region.xls')){
    const rows=readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
    const batch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:rows.find(r=>r.region_batch_id).id})).batch;
    const location=(await app.invoke<any>('regionQuestions.call',{action:'locate',cid,batchId:batch.id,regionId:batch.items[0].region.id})).location;
    // The selected fixture area is below its only populated row: independently
    // require blank source pixels, not the overlapping question form/buttons.
    const stats=await sharp(Buffer.from(location.pngBase64,'base64')).removeAlpha().stats();
    expect(stats.channels.every(c=>c.min===255&&c.max===255)).toBe(true);
    const hashes:string[]=[];const scan=(value:any)=>{if(typeof value==='string'&&value.startsWith('data:image/png;base64,'))hashes.push(createHash('sha256').update(Buffer.from(value.split(',')[1],'base64')).digest('hex'));else if(Array.isArray(value))value.forEach(scan);else if(value&&typeof value==='object')Object.values(value).forEach(scan);};
    app.modelRequests.forEach(scan);expect(hashes.length).toBeGreaterThan(0);expect(hashes.every(h=>h===batch.items[0].region.evidence.imageHash)).toBe(true);
  }

  let sourceView=main;
  if(sample.name.startsWith('region.xls'))sourceView=await app.openPreview(()=>main.locator('.region-question-links button').last().click());
  else await main.locator('.region-question-links button').last().click();
  await expect(sourceView.locator('.region-question-highlight.is-target')).toBeVisible({ timeout: 30_000 });
  const located = await sourceView.evaluate(async () => (await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' })).geometry);
  expect(located.pageCount).toBe(sample.name.endsWith('docm') ? 1 : 2);
  await sourceView.screenshot({ path: info.outputPath(sample.name+'-reference.png') });
  expect(readFileSync(resolved.path)).toEqual(bytes);
  const rows = readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  expect(rows.filter(r=>r.from==='user' && r.region_batch_id)).toHaveLength(1);
  const row=rows.find(r=>r.region_batch_id);
  const batch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:row.id})).batch;
  expect(batch.items[0].region.page).toBe(sample.page);
  expect(batch.items[0].status).toBe('completed');
  const allowed=new Set<string>([batch.items[0].region.evidence.imageHash]);
  if(sample.name==='region.xlsx'||sample.name==='region.pptx'){
    // Native worksheet/deck navigation between questions must retain separate
    // identities and use a new batch without rerunning the completed item.
    for(const page of [1,2]){
      await sourceView.evaluate(async page=>{await (window as any).orkas.invoke('regionQuestions.call',{action:'view_scroll',page});},page);
      await drawRegion(sourceView);
      const input=sourceView.locator('.region-inline-form');
      await input.locator('textarea').fill('Distinct next-batch question '+page);
      const add=input.getByRole('button',{name:'Add to batch',exact:true});
      await expect(add).toBeEnabled({timeout:30_000});await add.click();
      await expect(input).toBeHidden({timeout:30_000});
      // Capture temporarily hides the form before the draft is saved. Moving
      // the viewer then invalidates the page geometry of the in-flight crop.
      await expect(sourceView.locator('.region-inline-count-value')).toHaveText(String(page), { timeout: 30_000 });
    }
    app.setModelTextReplies(['First new item.','Second new item.']);
    await sourceView.locator('.region-inline-bar').getByRole('button',{name:'Submit all',exact:true}).click();
    // One user-batch reference group, not one user group per question:
    // the first single owns 2 groups; the next two-item batch owns 3.
    await expect(main.locator('.region-question-links')).toHaveCount(5,{timeout:90_000});
    expect(app.modelRequests).toHaveLength(3);
    const current=readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
    expect(current.filter(r=>r.from==='user')).toHaveLength(2);
    expect((await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:row.id})).batch.items).toEqual(batch.items);
    const next=current.filter(r=>r.region_batch_id).at(-1);
    const nextBatch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:next.id})).batch;
    expect(nextBatch.items.map((i:any)=>i.region.page)).toEqual([1,2]);
    for(const item of nextBatch.items){expect(item.status).toBe('completed');allowed.add(item.region.evidence.imageHash);}
  }
  const sent:string[]=[];
  const scan=(v:any)=>{if(typeof v==='string'&&v.startsWith('data:image/png;base64,'))sent.push(createHash('sha256').update(Buffer.from(v.slice(v.indexOf(',')+1),'base64')).digest('hex'));
    else if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object')Object.values(v).forEach(scan);};
  app.modelRequests.forEach(scan);
  for(const hash of allowed)expect(sent).toContain(hash);
  expect(sent.every(hash=>allowed.has(hash))).toBe(true);
});
