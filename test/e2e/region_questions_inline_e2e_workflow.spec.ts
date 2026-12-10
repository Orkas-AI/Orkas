import { expect, test } from './fixtures/orkas';
import { makeMinimalDocx } from '../fixtures/make-minimal-docx';
import { drawRegion } from './fixtures/region-pointer';
import { PDFDocument } from 'pdf-lib';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

function wordSample(): Buffer {
  if (process.env.ORKAS_REGION_SAMPLE) return readFileSync(process.env.ORKAS_REGION_SAMPLE);
  return makeMinimalDocx({
    heading: 'Inline region questions',
    paragraphs: Array.from({ length: 150 }, (_, i) => `Paragraph ${i + 1}: compare the selected passage with the original document.`),
  });
}

test('inline viewer preserves the original document while entering selection', async ({ modelOrkas: app }, info) => {
  // The full journey renders two documents and verifies three sequential
  // Office regions. Keep the individual operation deadlines below.
  test.setTimeout(process.platform === 'win32' ? 240_000 : 180_000);
  const main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Inline selection' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400, 500]); pdf.addPage([400, 500]);
  const word = wordSample();
  const preserved: boolean[] = [];
  let completed = 0;
  for (const [name, bytes] of [['inline.pdf', Buffer.from(await pdf.save())], ['inline.docx', word]] as const) {
    const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name, data: bytes.toString('base64') });
    const resolved = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
    const preview = await app.openPreview(() => main.evaluate(async args => {
      await (window as any).openChatFileViewer(args.path, args.name, { cid: args.cid });
    }, { path: resolved.path, name, cid }));
    await expect(preview.locator('.chat-file-viewer-body > iframe')).toHaveCount(1, { timeout: 30_000 });
    await preview.waitForTimeout(3000);
    const probes = await app.electronApp!.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('preview.html'))!;
      const result = [];
      for (const frame of win.webContents.mainFrame.framesInSubtree) {
        try { result.push(await frame.executeJavaScript(`(() => {
          const v=document.querySelector('pdf-viewer');
          return {kind:location.protocol, tags:Array.from(document.querySelectorAll('body > *')).map(e=>e.tagName),
            pdf:!!v, keys:v?Object.getOwnPropertyNames(v):[], viewport:v?.viewport?Object.getOwnPropertyNames(v.viewport):[],
            dimensions:v?.documentDimensions, screen:v?.viewport?.getPageScreenRect?.(0),
            method:v?.viewport?.getPageScreenRect?.toString(), proto:v?.viewport?Object.getOwnPropertyNames(Object.getPrototypeOf(v.viewport)):[],
            pages:Array.from(document.querySelectorAll('.page')).map(e=>({w:e.offsetWidth,h:e.offsetHeight,rect:e.getBoundingClientRect().toJSON()}))};
        })()`)); }
        catch { result.push({ unavailable: true }); }
      }
      return result;
    });
    await info.attach(name + '-geometry.json', { body: JSON.stringify(probes), contentType: 'application/json' });
    writeFileSync(info.outputPath(name + '-geometry.json'), JSON.stringify(probes, null, 2));
    await preview.evaluate(() => { (window as any).__originalFrame = document.querySelector('.chat-file-viewer-body > iframe'); });
    await preview.locator('.region-question-open').click();
    preserved.push(await preview.evaluate(() => (window as any).__originalFrame === document.querySelector('.chat-file-viewer-body > iframe')));
    await expect(preview.locator('.region-question-panel')).toHaveCount(0);
    await expect(preview.locator('.region-inline-overlay')).toBeVisible();
    await expect(preview.getByRole('button', { name: 'Select with keyboard', exact: true })).toHaveCount(0);
    await expect(preview.locator('.region-question-coordinates')).toHaveCount(0);
    await expect(preview.locator('.region-inline-scope')).toHaveCount(0);
    await expect(preview.locator('.region-inline-help,.region-inline-tooltip')).toHaveCount(0);
    await expect(preview.locator('.region-inline-bar').getByRole('button', {name:'Saved questions',exact:true})).toHaveCount(0);
    await expect(preview.locator('.region-inline-bar')).not.toContainText('Drag to select');
    const g = await preview.evaluate(async () => {
      const r = await (window as any).orkas.invoke('regionQuestions.call', {action:'view_geometry'});
      const f = document.querySelector('iframe')!.getBoundingClientRect();
      return {geometry:r.geometry,frame:{x:f.x,y:f.y}};
    });
    expect(g.geometry.pages.length).toBeGreaterThan(1);
    const p = g.geometry.pages[0];
    await preview.mouse.move(g.frame.x+p.x+p.width*.15,g.frame.y+p.y+p.height*.15);
    await preview.mouse.down();
    await preview.mouse.move(g.frame.x+p.x+p.width*.55,g.frame.y+p.y+p.height*.35,{steps:5});
    await preview.mouse.up();
    const form = preview.locator('.region-inline-form');
    await expect(form).toBeVisible();
    await expect(form.locator('textarea')).toBeFocused();
    await form.locator('textarea').fill('Explain the selected region without changing the original document');
    await expect(form.getByRole('button',{name:'Submit',exact:true})).toBeEnabled({timeout:30_000});
    await preview.screenshot({path:info.outputPath(name+'-inline-en.png')});
    if(name.endsWith('.docx')){
      const win=await app.electronApp!.browserWindow(preview);
      const inspectWord=()=>app.electronApp!.evaluate(async({BrowserWindow})=>{
        const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('preview.html'))!;
        return w.webContents.mainFrame.frames.find(f=>f.name==='orkas-region-document')!.executeJavaScript(`(()=>{
          const p=document.querySelector('.page'),r=p.getBoundingClientRect();
          const walker=document.createTreeWalker(p,NodeFilter.SHOW_TEXT),spans=[];let n;
          while(n=walker.nextNode())for(const token of (n.textContent||'').matchAll(/\\S+/gu)){
            const a=document.createRange();a.setStart(n,token.index);a.setEnd(n,token.index+token[0].length);
            const b=a.getBoundingClientRect();if(b.width&&b.height)spans.push([b.x-r.x,b.y-r.y,b.width,b.height]);}
          return {rect:r.toJSON(),w:p.offsetWidth,h:p.offsetHeight,count:document.querySelectorAll('.page').length,spans};
        })()`);
      });
      const originalWord=await inspectWord();
      for(const lang of ['zh','en','ar']){
        await win.evaluate(w=>w.setContentSize(700,600));
        await preview.evaluate(lang=>(window as any).setLang(lang),lang);
        await expect(form).toBeVisible();
        await expect.poll(async()=>{const r=await form.boundingBox();return !!r&&r.x>=0&&r.y>=0&&r.x+r.width<=701&&r.y+r.height<=601;}).toBe(true);
        expect(await preview.evaluate(()=>(window as any).__originalFrame===document.querySelector('.chat-file-viewer-body > iframe'))).toBe(true);
        await preview.screenshot({path:info.outputPath(name+'-inline-'+lang+'-700x600.png')});
        await expect(preview.locator('.region-inline-bar [role="status"]')).toHaveText(
          lang === 'zh' ? '待提交 0' : lang === 'ar' ? 'بانتظار الإرسال 0' : 'Pending 0');
      }
      await win.evaluate(w=>w.setContentSize(1024,721));await preview.evaluate(()=>(window as any).setLang('en'));
      const resizedWord=await inspectWord();
      await info.attach('word-resize-layout.json',{body:JSON.stringify({originalWord,resizedWord}),contentType:'application/json'});
    }
    app.setModelTextReplies(['Answer from controlled local HTTP.']);
    await form.getByRole('button',{name:'Submit',exact:true}).click();
    await expect.poll(async()=>{
      if(preview.isClosed())return 'closed';
      try{return await form.locator('[role="status"]').innerText({timeout:1000});}
      catch(error){if(preview.isClosed())return 'closed';throw error;}
    },{timeout:30_000}).toBe('closed');
    await expect.poll(()=>main.evaluate<string>('currentCid')).toBe(cid);
    completed += 2;
    await expect(main.locator('.region-question-links')).toHaveCount(completed,{timeout:90_000});
    const batchLink = main.locator('.region-question-links button').last();
    await expect(batchLink).toBeVisible({timeout:90_000});
    await batchLink.click();
    await expect(main.locator('iframe[name="orkas-region-document"]')).toHaveCount(1,{timeout:30_000});
    await expect(main.locator('iframe[name="orkas-region-document"]')).toHaveClass(name.endsWith('.pdf')?'chat-file-viewer-pdf':'chat-file-viewer-office');
    await expect(main.locator('.region-question-highlight.is-target')).toBeVisible({timeout:30_000});
    await expect(main.locator('.region-question-panel')).toHaveCount(0);
    const highlighted=await main.evaluate(async()=>{
      const {geometry}=await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'});
      const f=document.querySelector('iframe[name="orkas-region-document"]')!.getBoundingClientRect();
      const p=geometry.pages[0],r=document.querySelector('.region-question-highlight.is-target')!.getBoundingClientRect();
      return {x:(r.x-f.x-p.x)/p.width,y:(r.y-f.y-p.y)/p.height,width:r.width/p.width,height:r.height/p.height};
    });
    for(const [key,expected] of Object.entries({x:.15,y:.15,width:.4,height:.2})){
      expect(Math.abs(highlighted[key as 'x']-expected)).toBeLessThan(.005);
    }
    await main.screenshot({path:info.outputPath(name+'-inline-reference-en.png')});
    await main.locator('.chat-file-viewer-close').click();
    expect(readFileSync(resolved.path)).toEqual(bytes);
  }
  expect(preserved).toEqual([true, true]);
  await main.locator('.region-question-links').evaluateAll(boxes=>{
    const first=boxes[0].querySelector('button') as HTMLButtonElement;
    const last=boxes[boxes.length-1].querySelector('button') as HTMLButtonElement;
    first.click();last.click();
  });
  await expect(main.locator('iframe[name="orkas-region-document"]')).toHaveClass('chat-file-viewer-office',{timeout:30_000});
  await expect(main.locator('.region-question-highlight.is-target')).toBeVisible({timeout:30_000});
  expect(app.modelRequests).toHaveLength(2);
  const rows=()=>readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const oldWord=rows().filter(r=>r.region_batch_id).at(-1);
  const before=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:oldWord.id})).batch;
  for(const page of [1,2,3]){
    await main.evaluate(async page=>{await (window as any).orkas.invoke('regionQuestions.call',{action:'view_scroll',page});},page);
    await drawRegion(main);
    await main.locator('.region-inline-form textarea').fill('New Word batch, distinct question on page '+page);
    const addButton=main.locator('.region-inline-form').getByRole('button',{name:'Add to batch',exact:true});
    try{await expect(addButton).toBeEnabled({timeout:30_000});}
    catch(error){
      const diagnostic=await app.electronApp!.evaluate(async({BrowserWindow},args)=>{
        const owner=(process as any).mainModule;
        const win=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html'))!;
        const actual=await owner.require(args.root+'/src/main/features/group_chat/region-question-viewer.ts').readViewerGeometry(win.webContents,args.page,false,true);
        const expected=await owner.require(args.root+'/src/main/features/group_chat/region-question-document.ts').renderRegionWordPage(Buffer.from(args.sample,'base64'),args.page);
        const frame=win.webContents.mainFrame.frames.find(f=>f.name==='orkas-region-document')!;
        const styles=await frame.executeJavaScript(`(()=>{
          const p=document.querySelectorAll('.page')[${args.page}-1],r=p.getBoundingClientRect(),s=getComputedStyle(p);
          const walk=document.createTreeWalker(p,NodeFilter.SHOW_TEXT);let n,fonts=[];
          while((n=walk.nextNode())&&fonts.length<5){if(!(n.textContent||'').trim())continue;
            const a=getComputedStyle(n.parentElement);fonts.push({font:a.fontFamily,size:a.fontSize,spacing:a.letterSpacing,align:a.textAlign,zoom:a.zoom,transform:a.transform});}
          return {rect:r.toJSON(),width:p.offsetWidth,height:p.offsetHeight,transform:s.transform,zoom:s.zoom,fonts,
            faces:Array.from(document.fonts).map(f=>({family:f.family,status:f.status})),dpr:devicePixelRatio};
        })()`);
        return {page:args.page,styles,actual:{width:actual.layout?.width,height:actual.layout?.height,count:actual.layout?.spans.length,pageCount:actual.pageCount},
          expected:{width:expected.width,height:expected.height,count:expected.text.length,pageCount:expected.pageCount},
          differences:actual.layout?.spans.flatMap((s:any,i:number):any[]=>{
            const e=expected.text[i];if(!e)return [{index:i,missing:true}];
            const delta=Object.fromEntries(['x','y','width','height'].map(k=>[k,s[k]-e[k]]));
            return s.text!==e.text||Object.values(delta).some((n:any)=>Math.abs(n)>=.0001)?[{index:i,textMatches:s.text===e.text,delta}]:[];
          }).slice(0,12)};
      },{root:process.cwd(),sample:word.toString('base64'),page}).catch(()=>({diagnosticUnavailable:true}));
      writeFileSync(info.outputPath('word-page-layout-difference.json'),JSON.stringify(diagnostic,null,2));
      throw error;
    }
    await addButton.click();
    await expect(main.locator('.region-inline-form')).toBeHidden({timeout:30_000});
    // Check that the selected question reached the draft before changing
    // the active page or submitting the batch.
    await expect(main.locator('.region-inline-count-value')).toHaveText(String(page), { timeout: 30_000 });
  }
  app.setModelTextReplies(['Next batch page one.','Next batch page two.','Next batch page three.']);
  await main.locator('.region-inline-bar').getByRole('button',{name:'Submit all',exact:true}).click();
  await expect(main.locator('.region-question-links')).toHaveCount(8,{timeout:90_000});
  expect(rows().filter(r=>r.from==='user')).toHaveLength(3);expect(app.modelRequests).toHaveLength(5);
  const after=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:oldWord.id})).batch;
  expect(after.items).toEqual(before.items);
  const allowed=new Set<string>();
  for(const row of rows().filter(r=>r.region_batch_id)){
    const batch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:row.id})).batch;
    expect(batch.items).toHaveLength(row.id===rows().filter(r=>r.region_batch_id).at(-1).id?3:1);
    for(const item of batch.items){expect(item.status).toBe('completed');allowed.add(item.region.evidence.imageHash);}
  }
  const sent:string[]=[];
  const scan=(v:any)=>{if(typeof v==='string'&&v.startsWith('data:image/png;base64,'))sent.push(createHash('sha256').update(Buffer.from(v.slice(v.indexOf(',')+1),'base64')).digest('hex'));
    else if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object')Object.values(v).forEach(scan);};
  app.modelRequests.forEach(scan);
  for(const hash of allowed)expect(sent).toContain(hash);
  expect(sent.every(hash=>allowed.has(hash))).toBe(true);
});


test('inline batch editing, Esc recovery and original scroll/zoom do not reset the document', async ({ modelOrkas: app }, info) => {
  test.setTimeout(180_000);
  const main=app.page!; await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Inline batch recovery'})).conversation.conversation_id;
  const pdf=await PDFDocument.create(); for(let i=0;i<4;i++)pdf.addPage([400,500]);
  const upload=await app.invoke<any>('conversations.attachments.upload',{cid,name:'inline-batch.pdf',data:Buffer.from(await pdf.save()).toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:upload.info.name});
  const source=(await app.invoke<any>('regionQuestions.call',{action:'open',cid,path:resolved.path})).source;
  const preview=await app.openPreview(()=>main.evaluate(async args=>{await (window as any).openChatFileViewer(args.path,'inline-batch.pdf',{cid:args.cid});},{path:resolved.path,cid}));
  await expect.poll(async()=>preview.evaluate(async()=>!!(await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry)).toBe(true);
  const setState=()=>app.electronApp!.evaluate(async({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('preview.html'))!;
    const frame=win.webContents.mainFrame.framesInSubtree.find(f=>f.url.startsWith('chrome-extension://'))!;
    return frame.executeJavaScript(`(()=>{const v=document.querySelector('pdf-viewer').viewport_;v.setZoom(1.25);v.goToPage(1);return true;})()`);
  });
  await setState();
  const geometry=()=>preview.evaluate(async()=> (await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry);
  const before=await geometry();
  await preview.evaluate(()=>(window as any).__originalFrame=document.querySelector('iframe'));
  await preview.locator('.region-question-open').click();
  expect(await preview.evaluate(()=>(window as any).__originalFrame===document.querySelector('iframe'))).toBe(true);
  expect(await geometry()).toEqual(before);
  await drawRegion(preview);
  const form=preview.locator('.region-inline-form'), field=form.locator('textarea');
  await expect(form).toBeVisible();await field.fill('Keep this unsent edit');
  await field.press('Escape');await expect(form).toBeHidden();
  await preview.locator('.region-question-open').click();await expect(form).toBeVisible();
  await expect(field).toHaveValue('Keep this unsent edit');
  await expect(preview.locator('.region-question-highlight.is-active')).toHaveCount(1);
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft.items).toHaveLength(0);
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  const add = async (text: string, count: number) => {
    await drawRegion(preview);
    await field.fill(text);
    await form.getByRole('button', { name: 'Add to batch', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 30_000 });
    await expect(preview.locator('.region-inline-count-value')).toHaveText(String(count), { timeout: 30_000 });
  };
  await add('Batch one', 1);
  await add('Batch two', 2);
  const first=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(first.items.map((r:any)=>r.question)).toEqual(['Batch one','Batch two']);
  await preview.locator('.region-inline-marks button[aria-label="Edit 1"]').click();await field.fill('Batch one edited');
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();await expect(form).toBeHidden({timeout:30_000});
  const updated=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(updated.items[0].id).toBe(first.items[0].id);expect(updated.items[0].question).toBe('Batch one edited');
  await preview.locator('.region-inline-marks button[aria-label="Edit 2"]').click();await form.getByRole('button',{name:'Delete',exact:true}).click();
  await expect(form).toBeHidden();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft.items.map((r:any)=>r.id)).toEqual([first.items[0].id]);
  await drawRegion(preview);await field.fill('Scroll-preserved input');
  const g=await geometry();const clip=await preview.locator('.region-inline-overlay').boundingBox();
  // Scroll within the original native viewer, not a replacement page image.
  await preview.mouse.move(clip!.x+clip!.width-80,clip!.y+clip!.height*.5);
  await preview.mouse.wheel(0,700);
  await expect.poll(async()=>JSON.stringify((await geometry()).pages)).not.toBe(JSON.stringify(g.pages));
  await expect(form).toBeHidden();
  await preview.mouse.wheel(0,-700);
  await expect(form).toBeVisible();await expect(field).toHaveValue('Scroll-preserved input');
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  for(const page of [3,4]){
    await preview.evaluate(async page=>{await (window as any).orkas.invoke('regionQuestions.call',{action:'view_scroll',page});},page);
    await add('Distinct PDF question on page ' + page, page - 1);
  }
  for(const lang of ['zh','en','ar']){
    await preview.evaluate(lang=>(window as any).setLang(lang),lang);
    await preview.screenshot({path:info.outputPath('inline-batch-'+lang+'.png')});
    expect(await preview.locator('.region-inline-bar').evaluate(e=>e.scrollWidth<=e.clientWidth+1)).toBe(true);
  }
  await preview.evaluate(()=>(window as any).setLang('en'));
  app.setModelTextReplies(['Batch result one.','Batch result two.','Batch result three.']);await preview.locator('.region-inline-bar').getByRole('button',{name:'Submit all',exact:true}).click();
  await expect(main.locator('.region-question-links')).toHaveCount(4,{timeout:60_000});
  expect(app.modelRequests.length).toBe(3);
});


test('pointer selection and keyboard editing of rotated CropBox references retain normalized geometry', async ({ modelOrkas: app }, info) => {
  test.setTimeout(180_000);
  const main=app.page!;await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Inline keyboard and rotation'})).conversation.conversation_id;
  const pdf=await PDFDocument.create(),p=pdf.addPage([500,600]);p.setCropBox(30,40,420,500);
  p.setRotation((await import('pdf-lib')).degrees(90));pdf.addPage([400,500]);
  const bytes=Buffer.from(await pdf.save());
  const uploaded=await app.invoke<any>('conversations.attachments.upload',{cid,name:'inline-keyboard.pdf',data:bytes.toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:uploaded.info.name});
  const source=(await app.invoke<any>('regionQuestions.call',{action:'open',cid,path:resolved.path})).source;
  await main.evaluate(async source=>{const w=window as any;await w.loadConversations();await w.setView('conversation',source.conversationId);await w.RegionQuestions.openSource(source);},source);
  const reach=async(target:ReturnType<typeof main.locator>)=>{
    await expect(target).toBeVisible();
    for(let i=0;i<100;i++){if(await target.evaluate(e=>document.activeElement===e))return;await main.keyboard.press('Tab');}
    throw Error('Inline keyboard action is not in the reachable tab order');
  };
  const activate=async(target:ReturnType<typeof main.locator>)=>{await reach(target);await main.keyboard.press('Enter');};
  await drawRegion(main);
  await expect(main.getByRole('button',{name:'Select with keyboard',exact:true})).toHaveCount(0);
  const form=main.locator('.region-inline-form'),field=form.locator('textarea');
  await reach(field);await main.keyboard.press('ControlOrMeta+Enter');
  await expect(form.locator('[role="status"]')).toContainText('1–1000');
  await main.keyboard.insertText('Cancel this unsaved region');
  await activate(form.getByRole('button',{name:'Cancel',exact:true}));
  await expect(form).toBeHidden();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft.items).toHaveLength(0);
  await drawRegion(main);await reach(field);
  await main.keyboard.insertText('Pointer-selected rotated content');
  await activate(form.getByRole('button',{name:'Add to batch',exact:true}));await expect(form).toBeHidden({timeout:30_000});
  const marker=main.locator('.region-inline-marks button[aria-label="Edit 1"]');
  await activate(marker);await reach(field);await main.keyboard.press('ControlOrMeta+A');await main.keyboard.insertText('Discard this edit');
  await activate(form.getByRole('button',{name:'Cancel',exact:true}));
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft.items[0].question).toBe('Pointer-selected rotated content');
  await activate(marker);await reach(field);await main.keyboard.press('ControlOrMeta+A');await main.keyboard.insertText('Edited rotated question');
  await activate(form.getByRole('button',{name:'Add to batch',exact:true}));await expect(form).toBeHidden({timeout:30_000});
  const saved=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(saved.items[0].question).toBe('Edited rotated question');
  app.setModelTextReplies(['Keyboard reply.']);await activate(main.locator('.region-inline-bar').getByRole('button',{name:'Submit all',exact:true}));
  await expect(main.locator('.region-question-links')).toHaveCount(2,{timeout:60_000});
  await activate(main.locator('.region-question-links button').last());
  const target=main.locator('.region-question-highlight.is-target');await expect(target).toBeVisible({timeout:30_000});
  const assertGeometry=async()=>{
    const actual=await main.evaluate(async()=>{
      const {geometry}=await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'});
      const frame=document.querySelector('iframe[name="orkas-region-document"]')!.getBoundingClientRect();
      const p=geometry.pages[0],r=document.querySelector('.region-question-highlight.is-target')!.getBoundingClientRect();
      return {x:(r.x-frame.x-p.x)/p.width,y:(r.y-frame.y-p.y)/p.height,width:r.width/p.width,height:r.height/p.height};
    });
    for(const key of ['x','y','width','height'])expect(Math.abs(actual[key as 'x']-saved.items[0].rect[key])).toBeLessThan(.005);
  };
  await assertGeometry();await main.screenshot({path:info.outputPath('inline-keyboard-rotated-reference-en.png')});
  await activate(main.locator('.chat-file-viewer-close'));
  expect(await main.evaluate<string>('currentCid')).toBe(cid);expect(readFileSync(resolved.path)).toEqual(bytes);
});


test('twenty inline drafts remain editable without truncation across restart and account isolation', async ({ modelOrkas: app }, info) => {
  test.setTimeout(180_000);let main=app.page!;
  const cid=(await app.invoke<any>('conversations.create',{title:'Inline capacity and persistence'})).conversation.conversation_id;
  const pdf=await PDFDocument.create();pdf.addPage([400,500]);const bytes=Buffer.from(await pdf.save());
  const uploaded=await app.invoke<any>('conversations.attachments.upload',{cid,name:'inline-capacity.pdf',data:bytes.toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:uploaded.info.name});
  const source=(await app.invoke<any>('regionQuestions.call',{action:'open',cid,path:resolved.path})).source;
  const page=(await app.invoke<any>('regionQuestions.call',{action:'page',source,page:1})).page;
  for(let i=0;i<20;i++){
    expect((await app.invoke<any>('regionQuestions.call',{action:'save',source,revision:i,page:1,pageHash:page.pageHash,
      rect:{x:.1,y:.1,width:.5,height:.3},question:i===19?'界'.repeat(1000):'Persisted draft '+(i+1)})).ok).toBe(true);
  }
  const saved=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  const show=async()=>{
    await main.evaluate(async source=>{const w=window as any;w.setLang('en');await w.loadConversations();await w.setView('conversation',source.conversationId);await w.RegionQuestions.openSource(source);},source);
    await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(20,{timeout:30_000});
    await expect(main.getByRole('button',{name:'Select with keyboard',exact:true})).toHaveCount(0);
  };
  await show();
  await drawRegion(main, false);
  await expect(main.locator('.region-inline-form')).toBeHidden();
  await expect(main.locator('.ui-toast').filter({hasText:'20'}).last()).toBeVisible();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft).toEqual(saved);
  const rejected=await app.invoke<any>('regionQuestions.call',{action:'save',source,revision:saved.revision,page:1,pageHash:page.pageHash,
    rect:{x:.1,y:.1,width:.2,height:.2},question:'Forbidden twenty-first'});
  expect({ok:rejected.ok,code:rejected.code}).toEqual({ok:false,code:'batch_limit'});
  await main.locator('.region-inline-marks button[aria-label="Edit 1"]').click();
  const form=main.locator('.region-inline-form');await form.locator('textarea').fill('界'.repeat(1001));
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();
  await expect(form.locator('[role="status"]')).toContainText('1–1000');await expect(form.locator('textarea')).toHaveValue('界'.repeat(1001));
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft).toEqual(saved);
  await main.screenshot({path:info.outputPath('inline-capacity-20-en.png')});
  main=await app.relaunch();await show();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft).toEqual(saved);
  await app.switchLocalUser('inline-other-account',{nickname:'Other test account',email:'other@example.invalid'});
  const denied=await app.invoke<any>('regionQuestions.call',{action:'draft',source});expect(denied.ok).toBe(false);expect(denied.draft).toBeUndefined();
  main=await app.switchLocalUser('account-e2e',{nickname:'Original test account',email:'original@example.invalid'});await show();
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft).toEqual(saved);
  expect(readFileSync(resolved.path)).toEqual(bytes);expect(app.modelRequests).toHaveLength(0);
});


test('native wheel passes through drawing mode and rectangles move and resize before saving', async ({ modelOrkas: app }, info) => {
  test.setTimeout(120_000);const main=app.page!;await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Inline native wheel and handles'})).conversation.conversation_id;
  const pdf=await PDFDocument.create();for(let i=0;i<3;i++)pdf.addPage([400,500]);const bytes=Buffer.from(await pdf.save());
  const uploaded=await app.invoke<any>('conversations.attachments.upload',{cid,name:'inline-handles.pdf',data:bytes.toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:uploaded.info.name});
  const source=(await app.invoke<any>('regionQuestions.call',{action:'open',cid,path:resolved.path})).source;
  await main.evaluate(async source=>{const w=window as any;await w.loadConversations();await w.setView('conversation',source.conversationId);await w.RegionQuestions.openSource(source);},source);
  await expect.poll(() => main.evaluate(async () => !!(await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry), {timeout:30_000}).toBe(true);
  const geometry=()=>main.evaluate(async()=>{
    const {geometry}=await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'});
    const r=document.querySelector('iframe[name="orkas-region-document"]')!.getBoundingClientRect();
    return {g:geometry,frame:{x:r.x,y:r.y}};
  });
  const initial=await geometry(),clip=await main.locator('.region-inline-overlay').boundingBox();
  await main.evaluate(()=>{(window as any).__wheelProbe=[];window.addEventListener('wheel',e=>(window as any).__wheelProbe.push({dy:e.deltaY,target:(e.target as HTMLElement).className}),true);});
  await main.mouse.move(clip!.x+clip!.width*.8,clip!.y+clip!.height*.5);await main.mouse.wheel(0,300);
  const nativeWheel = await app.electronApp!.evaluate(async({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html'))!;
    const f=win.webContents.mainFrame.framesInSubtree.find(f=>f.url.startsWith('chrome-extension://'))!;
    return f.executeJavaScript(`(()=>{const v=document.querySelector('pdf-viewer').viewport_;return {scrollBy:v.scrollBy.toString(),scrollTo:v.scrollTo.toString(),setZoom:v.setZoom.toString(),position:v.position,onWheel:v.onWheel_.toString()};})()`);
  });
  writeFileSync(info.outputPath('native-wheel-probe.json'),JSON.stringify({nativeWheel,events:await main.evaluate(()=>(window as any).__wheelProbe)},null,2));
  await expect.poll(async()=>(await geometry()).g.pages[0].y).toBeLessThan(initial.g.pages[0].y-100);
  await main.evaluate(async()=>{await (window as any).orkas.invoke('regionQuestions.call',{action:'view_scroll',page:1});});
  const {g,frame}=await geometry(),p=g.pages[0];
  const x=frame.x+p.x+p.width*.15,y=frame.y+p.y+p.height*.15;
  await main.mouse.move(x,y);await main.mouse.down();await main.mouse.move(x+p.width*.3,y+p.height*.15,{steps:5});await main.mouse.up();
  const form=main.locator('.region-inline-form');await expect(form).toBeVisible();await form.locator('textarea').fill('Moved and resized actual selection');
  const active=main.locator('.region-question-highlight.is-active');
  type MarkerBox = NonNullable<Awaited<ReturnType<typeof active.boundingBox>>>;
  const activeBox = async (): Promise<MarkerBox> => {
    // Geometry polling replaces the marker. Capture a visible rectangle in
    // one sample so a detached marker cannot send the pointer to the origin.
    let box: MarkerBox | null = null;
    await expect.poll(async () => {
      box = await active.boundingBox();
      return !!box && box.width > 0 && box.height > 0;
    }).toBe(true);
    return box!;
  };
  const a=await activeBox();
  await main.mouse.move(a.x+a.width*.5,a.y+8);await main.mouse.down();await main.mouse.move(a.x+a.width*.5+20,a.y+28,{steps:5});await main.mouse.up();
  await expect.poll(async()=>(await active.boundingBox())?.x ?? -Infinity).toBeGreaterThan(a.x+15);
  const moved=await activeBox();const handle=main.locator('.region-inline-resize');
  // Geometry polling replaces markers. Read the handle in one locator action
  // after it is visible rather than assuming a detached frame still has a box.
  await expect(handle).toBeVisible();
  const h=await handle.evaluate(e=>e.getBoundingClientRect().toJSON());
  await main.mouse.move(h.x+h.width/2,h.y+h.height/2);await main.mouse.down();await main.mouse.move(h.x+h.width/2+30,h.y+h.height/2+20,{steps:5});await main.mouse.up();
  await expect.poll(async()=>(await active.boundingBox())?.width ?? 0).toBeGreaterThan(moved.width+20);
  const final=await activeBox();await main.screenshot({path:info.outputPath('inline-move-resize-en.png')});
  const bar=main.locator('.region-inline-bar');
  await expect(bar.getByRole('status')).toHaveText('Pending 0');
  await bar.getByRole('button',{name:'Exit selection',exact:true}).click();
  await expect(form).toBeHidden();
  await expect(handle).toBeHidden({timeout:3000});
  await expect(main.locator('.region-inline-root')).toBeHidden();
  await expect(active).toBeHidden();
  expect(await main.evaluate(()=>(window as any).RegionQuestions.isEditing())).toBe(false);
  expect(await main.evaluate(({x,y})=>document.elementFromPoint(x,y)?.tagName,
    {x:final.x+final.width*.5,y:final.y+final.height*.5})).toBe('IFRAME');
  await main.mouse.move(final.x+final.width*.5,final.y+8);await main.mouse.down();
  await main.mouse.move(final.x+final.width*.5+18,final.y+20,{steps:5});await main.mouse.up();
  await main.screenshot({path:info.outputPath('inline-browsing-with-unsaved-en.png')});
  await main.locator('.region-question-open').click();
  await expect(form).toBeVisible();
  const resumed=await activeBox();
  expect(Math.abs(resumed.x-final.x)).toBeLessThan(.5);
  expect(Math.abs(resumed.y-final.y)).toBeLessThan(.5);
  await expect(form.locator('textarea')).toHaveValue('Moved and resized actual selection');
  await expect(handle).toBeVisible();
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();await expect(form).toBeHidden({timeout:30_000});
  const saved=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(saved.items).toHaveLength(1);
  expect(Math.abs(saved.items[0].rect.x-(final.x-frame.x-p.x)/p.width)).toBeLessThan(.005);
  expect(Math.abs(saved.items[0].rect.width-final.width/p.width)).toBeLessThan(.005);
  await main.locator('.region-inline-marks button[aria-label="Edit 1"]').click();
  await expect(form.locator('textarea')).toHaveValue('Moved and resized actual selection');
  await expect(active).toHaveClass(/is-fixed/);
  await expect(active.locator('.region-inline-resize')).toHaveCount(0);
  const original=await activeBox();
  await main.mouse.move(original.x+original.width*.5,original.y+8);await main.mouse.down();
  await main.mouse.move(original.x+original.width*.5+18,original.y+20,{steps:5});await main.mouse.up();
  const edited=await activeBox();
  expect(Math.abs(edited.x-original.x)).toBeLessThan(.5);
  expect(Math.abs(edited.y-original.y)).toBeLessThan(.5);
  await form.locator('textarea').fill('Edited question keeps its saved evidence');
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();await expect(form).toBeHidden({timeout:30_000});
  const changed=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(changed.items).toHaveLength(1);expect(changed.items[0].id).toBe(saved.items[0].id);
  expect(changed.items[0].question).toBe('Edited question keeps its saved evidence');
  expect(changed.items[0].rect).toEqual(saved.items[0].rect);
  expect(changed.items[0].evidence).toEqual(saved.items[0].evidence);
  await main.screenshot({path:info.outputPath('inline-saved-region-edit-en.png')});
  const beforeZoom=(await geometry()).g.pages[0].width;
  await main.mouse.move(clip!.x+clip!.width*.8,clip!.y+clip!.height*.5);
  await main.keyboard.down('Control');await main.mouse.wheel(0,-90);await main.keyboard.up('Control');
  await expect.poll(async()=>(await geometry()).g.pages[0].width).toBeGreaterThan(beforeZoom*1.1);
  expect(readFileSync(resolved.path)).toEqual(bytes);expect(app.modelRequests).toHaveLength(0);
});


for (const extension of ['pdf', 'md', 'docx']) test(`quiet toolbar and Escape preserve the pending ${extension} selection`, async ({ modelOrkas: app }, info) => {
  test.setTimeout(120_000);
  const main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', {title:'Selection cancellation'})).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400,500]); pdf.addPage([400,500]);
  const bytes = extension === 'pdf' ? Buffer.from(await pdf.save()) : extension === 'docx'
    ? wordSample()
    : Buffer.from('# Selection cancellation\n\n' + 'Preserve the original document and saved question.\n\n'.repeat(40));
  const upload = await app.invoke<any>('conversations.attachments.upload', {cid,name:'cancel.'+extension,data:bytes.toString('base64')});
  const resolved = await app.invoke<any>('attachments.absPath', {cid,name:upload.info.name});
  const preview = await app.openPreview(() => main.evaluate(async args => {
    await (window as any).openChatFileViewer(args.path,args.name,{cid:args.cid});
  }, {path:resolved.path,name:upload.info.name,cid}));
  await drawRegion(preview);
  // Preview-backed formats must resolve in the window which owns the preview.
  const opened = await preview.evaluate(async args => (window as any).orkas.invoke('regionQuestions.call',
    {action:'open',cid:args.cid,path:args.path}), {cid,path:resolved.path});
  expect(opened.ok).toBe(true);
  const source = opened.source;
  await preview.evaluate(() => { (window as any).__browseDocument = document.querySelector('.chat-file-viewer-body')!.firstElementChild; });
  const bar = preview.locator('.region-inline-bar'), form = preview.locator('.region-inline-form');
  await expect(bar.getByRole('status')).toHaveText('Pending 0');
  await expect(preview.locator('.region-inline-help,.region-inline-tooltip')).toHaveCount(0);
  await expect(bar.getByRole('button',{name:'Saved questions',exact:true})).toHaveCount(0);
  const field = form.locator('textarea');
  await field.fill('Previously saved question');
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();
  await expect(form).toBeHidden({timeout:30_000});
  // Native capture temporarily hides chrome before the disk save completes.
  // Observe the owning durable result, not that intermediate visual state.
  await expect.poll(async () => (await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft.items.length).toBe(1);
  const saved = (await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(saved.items).toHaveLength(1);
  await bar.getByRole('button',{name:'Exit selection',exact:true}).click();
  // Normal browsing has no selection chrome or clickable saved markers.
  // The original viewer and its header entry remain usable without a reload.
  await expect(preview.locator('.region-inline-root')).toBeHidden();
  await expect(bar).toBeHidden();
  await expect(preview.locator('.region-inline-marks button')).toBeHidden();
  await expect(preview.locator('.region-question-open')).toBeVisible();
  expect(await preview.locator('.region-inline-overlay').evaluate(e=>getComputedStyle(e).pointerEvents)).toBe('none');
  const geometry = () => preview.evaluate(async () =>
    (await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry);
  const beforeBrowse = await geometry();
  const clip = beforeBrowse.clip;
  const offset = await preview.evaluate(() => {
    const r = document.querySelector('iframe')?.getBoundingClientRect();
    return r ? {x:r.x,y:r.y} : {x:0,y:0};
  });
  const point = {x:offset.x+clip.x+clip.width*.7,y:offset.y+clip.y+clip.height*.5};
  expect(await preview.evaluate(({x,y})=>!!document.elementFromPoint(x,y)?.closest('.region-inline-root'),point)).toBe(false);
  await preview.mouse.move(point.x,point.y); await preview.mouse.wheel(0,220);
  await expect.poll(async () => (await geometry()).pages[0].y).toBeLessThan(beforeBrowse.pages[0].y-20);
  await expect(preview.locator('.region-inline-root')).toBeHidden();
  expect(await preview.evaluate(() => (window as any).__browseDocument === document.querySelector('.chat-file-viewer-body')!.firstElementChild)).toBe(true);
  await preview.screenshot({path:info.outputPath('normal-browsing-'+extension+'-en.png')});
  await preview.evaluate(async () => { await (window as any).orkas.invoke('regionQuestions.call',{action:'view_scroll',page:1}); });
  await preview.locator('.region-question-open').click();
  // Cancel a live drag with the mouse still held, then release it. No delayed
  // geometry response or pointer-up may reopen the cancelled editor.
  const box = (await preview.locator('.region-inline-overlay').boundingBox())!;
  await preview.mouse.move(box.x+box.width*.75,box.y+box.height*.55);
  await preview.mouse.down(); await preview.mouse.move(box.x+box.width*.5,box.y+box.height*.45,{steps:5});
  await expect(preview.locator('.region-question-highlight.is-active')).toBeVisible();
  await preview.keyboard.press('Escape'); await preview.mouse.up();
  await expect(preview.locator('.region-inline-root')).toBeHidden();
  await preview.locator('.region-question-open').click();
  await expect(form).toBeHidden();
  await expect(preview.locator('.region-question-highlight.is-active')).toHaveCount(0);
  await bar.getByRole('button',{name:'Exit selection',exact:true}).click();
  await drawRegion(preview); await field.fill('Pending new question');
  await field.press('Escape');
  await expect(preview.locator('.region-inline-root')).toBeHidden();
  await preview.locator('.region-question-open').click();
  await expect(field).toHaveValue('Pending new question');
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(form).toBeHidden();
  await preview.locator('.region-inline-marks button[aria-label="Edit 1"]').click();
  await expect(field).toHaveValue('Previously saved question');
  await field.fill('Pending edit of saved question'); await field.press('Escape');
  expect((await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft).toEqual(saved);
  await expect(preview.locator('.region-inline-root')).toBeHidden();
  await preview.locator('.region-question-open').click();
  await expect(field).toHaveValue('Pending edit of saved question');
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(preview.locator('.region-inline-marks button[aria-label="Edit 1"]')).toBeVisible();
  for (const lang of ['zh','en']) {
    await preview.evaluate(lang=>(window as any).setLang(lang),lang);
    await expect(bar.getByRole('status')).toHaveText(lang === 'zh' ? '待提交 1' : 'Pending 1');
    await preview.screenshot({path:info.outputPath('quiet-'+extension+'-'+lang+'.png')});
  }
  expect(readFileSync(resolved.path)).toEqual(bytes);
  expect(app.modelRequests).toHaveLength(0);
});
