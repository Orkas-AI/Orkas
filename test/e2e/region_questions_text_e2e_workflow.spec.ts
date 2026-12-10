import { expect, test } from './fixtures/orkas';
import { readFileSync } from 'node:fs';
import { expectSelectedText } from './fixtures/region-text';

test('partial-word drags never inherit word or sentence selection granularity', async ({modelOrkas:app},info)=>{
  test.setTimeout(120_000);
  const main=app.page!;
  const cid=(await app.invoke<any>('conversations.create',{title:'Exact selection'})).conversation.conversation_id;
  const name='precise.txt',text='Alpha chosen words Omega.\nSecond selected line.';
  const upload=await app.invoke<any>('conversations.attachments.upload',{cid,name,data:Buffer.from(text).toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:upload.info.name});
  const page=await app.openPreview(()=>main.evaluate(async a=>{
    await (window as any).openChatFileViewer(a.path,a.name,{cid:a.cid});
  },{path:resolved.path,name,cid}));
  await page.evaluate(()=>(window as any).setLang('en'));
  await page.locator('.region-question-open').click();
  const form=page.locator('.region-inline-form');
  for(const [start,end,clickCount] of [[8,11,3],[6,18,2],[8,35,1]]){
    const points=await page.locator('.chat-file-viewer-text').evaluate((el,{start,end})=>{
      const n=el.firstChild!,r=document.createRange();
      r.setStart(n,start);r.setEnd(n,start+1);const a=r.getBoundingClientRect();
      r.setStart(n,end-1);r.setEnd(n,end);const b=r.getBoundingClientRect();
      return {a:{x:a.left+.1,y:a.top+a.height/2},b:{x:b.right-.1,y:b.top+b.height/2}};
    },{start,end});
    await page.mouse.move(points.a.x,points.a.y);
    await page.mouse.down({clickCount});
    await page.mouse.move(points.b.x,points.b.y,{steps:8});
    expect(await page.evaluate(()=>window.getSelection()?.toString())).toBe(text.slice(start,end));
    await page.mouse.up({clickCount});
    await expectSelectedText(page,text.slice(start,end));
    await form.locator('textarea').fill('Keep this exact selection');
    await expectSelectedText(page,text.slice(start,end));
    await form.getByRole('button',{name:'Add to batch',exact:true}).click();
    await expect(page.locator('.region-inline-count-value')).toHaveText('1');
    const managed=await app.invoke<any>('regionQuestions.call',{action:'manage',cid});
    const saved=await app.invoke<any>('regionQuestions.call',{action:'draft',source:managed.drafts[0].source});
    expect(saved.draft.items.at(-1).evidence.text).toBe(text.slice(start,end));
    // Remove the saved marker before another drag starts at the same glyph.
    await page.evaluate(async ({source,revision,regionId})=>(window as any).orkas.invoke('regionQuestions.call',
      {action:'delete',source,revision,regionId}),
      {source:managed.drafts[0].source,revision:saved.draft.revision,regionId:saved.draft.items[0].id});
    await expect(page.locator('.region-inline-count-value')).toHaveText('0');
  }
  await page.screenshot({path:info.outputPath('precise-selection.png')});
});
for (const name of ['selection.txt','selection.md','selection.py']) test('text-first selection, source evidence and blank-origin screenshot '+name, async ({modelOrkas:app},info)=>{
  test.setTimeout(120_000);
  const main=app.page!;
  await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Text-first selection'})).conversation.conversation_id;
  const bytes=Buffer.from('Alpha chosen words Omega\n\nSecond selected line\n\n'+'Scrolling paragraph.\n\n'.repeat(50));
  const upload=await app.invoke<any>('conversations.attachments.upload',{cid,name,data:bytes.toString('base64')});
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:upload.info.name});
  const page=await app.openPreview(()=>main.evaluate(async a=>{
    await (window as any).openChatFileViewer(a.path,a.name,{cid:a.cid});
  },{path:resolved.path,name,cid}));
  const content=page.locator('.ctx-viewer-md,.chat-file-viewer-md,.chat-file-viewer-text').first();
  await expect(content).toBeVisible();
  await expect(page.locator('.region-inline-root')).toHaveCount(0);
  await page.locator('.region-question-open').click();
  await expect(page.locator('.region-inline-overlay')).toBeVisible();
  const points=await content.evaluate(el=>{
    const w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n:Node|null;
    while(n=w.nextNode()) if(n.textContent?.includes('chosen words')){
      const start=n.textContent.indexOf('chosen words'),r=document.createRange();
      r.setStart(n,start);r.setEnd(n,start+1);const a=r.getBoundingClientRect();
      r.setStart(n,start+11);r.setEnd(n,start+12);const b=r.getBoundingClientRect();
      const bPoint={x:b.right-.1,y:b.y+b.height/2};
      r.setStart(n,start+6);r.setEnd(n,start+7);const space=r.getBoundingClientRect();
      const next=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let line:Node|null;
      while(line=next.nextNode())if(line.textContent?.includes('Second selected line')){
        const offset=line.textContent.indexOf('Second selected line')+19,q=document.createRange();
        q.setStart(line,offset);q.setEnd(line,offset+1);const c=q.getBoundingClientRect();
        return {a:{x:a.x+.1,y:a.y+a.height/2},b:bPoint,space:{x:space.x+.1,y:space.y+space.height/2},line:{x:c.right-.1,y:c.y+c.height/2}};
      }
      throw new Error('Second line missing');
    }
    throw new Error('Text fixture missing');
  });
  // A click is not a question; text starts remain native until a real drag.
  await page.mouse.click(points.a.x,points.a.y);
  await expect(page.locator('.region-inline-form')).toBeHidden();
  const form=page.locator('.region-inline-form');
  await page.mouse.move(points.space.x,points.space.y);await page.mouse.down();
  await page.mouse.move(points.b.x,points.b.y,{steps:8});await page.mouse.up();
  // The press is on the leading edge of the interior space: preserve it too.
  await expectSelectedText(page,' words');
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.mouse.move(points.a.x,points.a.y);await page.mouse.down();
  await page.mouse.move(points.line.x,points.line.y,{steps:8});await page.mouse.up();
  await expectSelectedText(page,'chosen words Omega','Second selected line');
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.mouse.move(points.a.x,points.a.y);await page.mouse.down();
  await page.mouse.move(points.b.x,points.b.y,{steps:8});await page.mouse.up();
  await expect(form).toBeVisible();
  await expectSelectedText(page,'chosen words');
  await expect(form.locator('textarea')).toBeFocused();
  await form.locator('textarea').fill('Explain exactly these words');
  // Exercise the native copy command without touching the user's OS clipboard.
  await content.evaluate(el=>{
    el.setAttribute('tabindex','-1');(el as HTMLElement).focus();
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n:Node|null;const range=document.createRange();while(n=walker.nextNode())if(n.textContent?.includes('chosen words')){const i=n.textContent.indexOf('chosen words');range.setStart(n,i);range.setEnd(n,i+12);break;}
    const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);
    document.addEventListener('copy',e=>{
      e.preventDefault();(window as any).__textCopy=window.getSelection()?.toString();
    },{once:true});
  });
  await page.keyboard.press(process.platform==='darwin'?'Meta+c':'Control+c');
  expect(await page.evaluate(()=>(window as any).__textCopy)).toBe('chosen words');
  await form.locator('textarea').focus();
  const reading=await content.boundingBox();
  await page.mouse.move(reading!.x+reading!.width-20,reading!.y+Math.min(200,reading!.height/2));
  await page.mouse.wheel(0,120);
  await expect.poll(()=>content.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
  await page.mouse.wheel(0,-120);
  await expect.poll(()=>content.evaluate(el=>el.scrollTop)).toBe(0);
  await expect(form).toBeVisible();
  await expect(form.locator('textarea')).toHaveValue('Explain exactly these words');
  // Escape and re-entry retain the unsaved selection and question.
  await page.keyboard.press('Escape');
  await page.locator('.region-question-open').click();
  await expect(form.locator('textarea')).toHaveValue('Explain exactly these words');
  await expectSelectedText(page,'chosen words');
  await expect(form.getByRole('button',{name:'Select again',exact:true})).toHaveCount(0);
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(form).toBeHidden();
  // Cancel removes only the transient selection; a new drag starts a fresh question.
  await page.mouse.move(points.a.x,points.a.y);await page.mouse.down();
  await page.mouse.move(points.b.x,points.b.y,{steps:8});await page.mouse.up();
  await expect(form.locator('textarea')).toHaveValue('');
  await form.locator('textarea').fill('Explain exactly these words');
  await expectSelectedText(page,'chosen words');
  await page.screenshot({path:info.outputPath(name+'-text-first.png')});
  if(name.endsWith('.md')){
    const win=await app.electronApp!.browserWindow(page);
    await win.evaluate(w=>w.setContentSize(700,600));
    await page.evaluate(()=>(window as any).setLang('zh'));
    await expect(form.getByRole('button',{name:'重新选择',exact:true})).toHaveCount(0);
    // Reflow must keep the highlight on the actual words, not scale the old box.
    await expect.poll(()=>content.evaluate(el=>{
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n:Node|null;
      while(n=walker.nextNode())if(n.textContent?.includes('chosen words')){
        const i=n.textContent.indexOf('chosen words'),r=document.createRange();
        r.setStart(n,i);r.setEnd(n,i+12);
        const text=r.getBoundingClientRect(),mark=document.querySelector('.region-question-highlight.is-active')!.getBoundingClientRect();
        return Math.max(Math.abs(text.x-mark.x),Math.abs(text.y-mark.y),Math.abs(text.width-mark.width));
      }
      return 1000;
    })).toBeLessThan(1);
    await page.screenshot({path:info.outputPath(name+'-text-first-zh-700x600.png')});
    await win.evaluate(w=>w.setContentSize(480,560));
    for(const lang of ['zh','en','ar']){
      await page.evaluate(lang=>(window as any).setLang(lang),lang);
      await expect(form).not.toContainText('region_questions.');
      expect(await form.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&el.scrollWidth<=el.clientWidth;
      })).toBe(true);
      await page.screenshot({path:info.outputPath(name+'-text-first-'+lang+'-480x560.png')});
    }
    await page.evaluate(()=>(window as any).setLang('en'));
  }
  await form.getByRole('button',{name:'Add to batch',exact:true}).click();
  await expect(form).toBeHidden();
  await expect(page.locator('.region-inline-count-value')).toHaveText('1');
  const saved=await page.evaluate(async()=>{
    const api=(window as any).orkas;
    const geometry=await api.invoke('regionQuestions.call',{action:'view_geometry'});
    const path=(window as any)._viewerCurrentPath;
    return {geometry:geometry.geometry,path};
  });
  const managed=await app.invoke<any>('regionQuestions.call',{action:'manage',cid});
  const stored=await app.invoke<any>('regionQuestions.call',{action:'draft',source:managed.drafts[0].source});
  expect(stored.draft.items[0].evidence.text).toBe('chosen words');
  expect(stored.draft.items[0].page).toBe(1);
  expect(stored.draft.items[0].question).toBe('Explain exactly these words');
  // A valid-looking offset must not select unrelated text under this rectangle.
  const rejected=await page.evaluate(async source=>{
    const api=(window as any).orkas;
    const d=await api.invoke('regionQuestions.call',{action:'draft',source});
    const r=d.draft.items[0],p=await api.invoke('regionQuestions.call',{action:'view_page',source,page:1});
    return api.invoke('regionQuestions.call',{action:'save',source,revision:d.draft.revision,page:1,
      pageHash:p.page.pageHash,rect:r.rect,textRange:{start:0,end:5},question:'Must not save'});
  },managed.drafts[0].source);
  expect(rejected).toMatchObject({ok:false,code:'region_unlocatable'});
  await expect(page.locator('.region-inline-count-value')).toHaveText('1');
  // A margin start stays a rectangle even after crossing text.
  const clip=saved.geometry.clip;
  await page.mouse.move(clip.x+2,points.a.y+25);await page.mouse.down();
  await page.mouse.move(points.b.x,points.a.y+60,{steps:8});await page.mouse.up();
  await expect(form).toBeVisible();
  await expect(form.locator('.region-inline-quote')).toHaveCount(0);
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(form).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('.region-inline-root')).toBeHidden();
  await page.locator('.region-question-open').click();
  app.setModelTextReplies(['Controlled text-selection answer.']);
  await page.getByRole('button',{name:'Submit all',exact:true}).click();
  await expect(main.locator('.region-question-links')).toHaveCount(2,{timeout:90_000});
  expect(app.modelRequests).toHaveLength(1);
  expect(JSON.stringify(app.modelRequests)).toContain('chosen words');
  const rows=readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const batch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:rows.find(r=>r.region_batch_id).id})).batch;
  expect(batch.items[0].status).toBe('completed');
  expect(batch.items[0].region.evidence.text).toBe('chosen words');
  const reference=await app.openPreview(()=>main.locator('.region-question-links button').last().click());
  await expect(reference.locator('.region-question-highlight.is-target')).toBeVisible({timeout:30_000});
  await reference.close();
});
